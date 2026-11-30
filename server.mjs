#!/usr/bin/env node
/**
 * Sage → OpenAI 兼容反向代理（零依赖，Node >= 18）
 *
 * 把「齿科经营管理系统」内置的 Sage AI 助手（POST /api/sage/jobs + SSE）封装成
 * OpenAI Chat Completions 兼容接口，供 Cherry Studio / ChatBox / Claude Code 等客户端使用。
 *
 * 用法：
 *   SAGE_SESSION=你的qmx_session值 node server.mjs
 * 可选：SAGE_USERNAME / SAGE_PASSWORD（Cookie 过期自动登录）、PROXY_API_KEY（鉴权）、HOST / PORT（监听）
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';

// ---------- 配置 ----------
const BASE = (process.env.SAGE_BASE_URL || 'http://121.41.237.90:4173').replace(/\/+$/, '');
let SESSION = process.env.SAGE_SESSION || ''; // qmx_session 的值
const USERNAME = process.env.SAGE_USERNAME || '';
const PASSWORD = process.env.SAGE_PASSWORD || '';
const PROXY_KEY = process.env.PROXY_API_KEY || '';
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1'; // 对外开放设为 0.0.0.0 时，务必同时设置 PROXY_API_KEY
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 300_000);
const POLL_MS = 1500;
const MODEL_ALIAS = process.env.MODEL_ALIAS || 'sage';

let cookie = SESSION ? `qmx_session=${SESSION}` : '';
let csrfToken = '';

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- 上游会话管理 ----------
function absorbSetCookie(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const sc of list) {
    const m = /qmx_session=([^;]+)/.exec(sc);
    if (m && m[1] !== SESSION) {
      SESSION = m[1];
      cookie = `qmx_session=${SESSION}`;
      log('session cookie 已更新');
    }
  }
}

async function fetchMe() {
  const res = await fetch(`${BASE}/api/auth/me`, {
    headers: { accept: 'application/json', cookie },
  });
  absorbSetCookie(res);
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  if (!body?.ok) return null;
  if (body.data?.csrfToken) csrfToken = body.data.csrfToken;
  return body.data;
}

async function login() {
  if (!USERNAME || !PASSWORD) return false;
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  absorbSetCookie(res);
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.ok === false) {
    throw new Error(`自动登录失败: HTTP ${res.status} ${body?.error?.message || ''}`);
  }
  log('已自动登录:', body?.data?.user?.displayName || USERNAME);
  await fetchMe(); // 刷新 CSRF token
  return true;
}

async function ensureSession() {
  if (await fetchMe()) return;
  if (await login()) return;
  throw new Error('会话无效：请更新 SAGE_SESSION（浏览器 F12 → Network → 任意请求的 qmx_session Cookie），或配置 SAGE_USERNAME / SAGE_PASSWORD');
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function apiGet(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { accept: 'application/json', cookie } });
  absorbSetCookie(res);
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new ApiError(401, '上游会话已过期，请更新 SAGE_SESSION 或配置登录账号');
  if (!res.ok || body.ok === false) throw new ApiError(res.status, body?.error?.message || `上游错误 HTTP ${res.status}`);
  return body.data;
}

async function createJob(question) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${BASE}/api/sage/jobs`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'X-CSRF-Token': csrfToken,
        cookie,
      },
      body: JSON.stringify({
        question,
        page: {},
        attachmentIds: [],
        requestKey: randomUUID(),
      }),
    });
    absorbSetCookie(res);
    const body = await res.json().catch(() => ({}));
    if (body?.error?.code === 'CSRF_REQUIRED') {
      lastErr = new ApiError(403, 'CSRF 校验失败，正在刷新会话重试');
      await ensureSession();
      continue;
    }
    if (res.status === 401) throw new ApiError(401, '上游会话已过期，请更新 SAGE_SESSION 或配置登录账号');
    if (!res.ok || body.ok === false) throw new ApiError(res.status, body?.error?.message || `创建任务失败 HTTP ${res.status}`);
    return body.data;
  }
  throw lastErr;
}

// ---------- SSE 解析 ----------
async function subscribeJob(jobId, onJob, onAccess, signal) {
  const res = await fetch(`${BASE}/api/sage/jobs/${encodeURIComponent(jobId)}/events`, {
    headers: { accept: 'text/event-stream', cookie },
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`SSE 订阅失败 HTTP ${res.status}`);
  absorbSetCookie(res);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      if (event === 'access') return onAccess();
      if (event === 'job') {
        const stop = onJob(JSON.parse(data));
        if (stop) return;
      }
    }
  }
}

async function pollJob(jobId, onJob, signal) {
  for (;;) {
    if (signal.aborted) return;
    const job = await apiGet(`/api/sage/jobs/${encodeURIComponent(jobId)}`);
    if (onJob(job)) return;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

const isFinal = (job) => job?.status === 'done' || job?.status === 'failed' || job?.status === 'cancelled';
const jobText = (job) => job?.result?.answer ?? job?.partialAnswer ?? '';

/**
 * 监听任务直到完成。
 * onDelta(text) 收到增量文本；onDone(job) / onFail(err) 收尾。
 * SSE 失败自动退回轮询。
 */
async function runJob(job, onDelta, onDone, onFail, signal) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  let lastText = '';
  let finished = false;

  const handle = (j) => {
    if (finished) return true;
    if (Date.now() > deadline) {
      finished = true;
      onFail(new ApiError(504, `任务超时（>${JOB_TIMEOUT_MS / 1000}s）`));
      return true;
    }
    if (j.status === 'failed') {
      finished = true;
      onFail(new ApiError(502, j.error || j.progress || '任务失败'));
      return true;
    }
    const text = j.status === 'cancelled' ? lastText : jobText(j);
    if (text.length > lastText.length && text.startsWith(lastText)) {
      onDelta(text.slice(lastText.length));
      lastText = text;
    }
    if (j.status === 'done' || j.status === 'cancelled') {
      finished = true;
      onDone(lastText);
      return true;
    }
    return false;
  };

  try {
    await subscribeJob(
      job.id,
      (j) => handle(j),
      () => {
        finished = true;
        onFail(new ApiError(403, '上游授权范围变化，任务中断（access 事件）'));
      },
      signal
    );
  } catch {
    // SSE 中断（连接结束/网络波动）：轮询兜底
  }
  if (!finished) await pollJob(job.id, handle, signal);
}

// ---------- OpenAI 兼容层 ----------
function flattenMessages(messages) {
  const out = [];
  for (const m of messages || []) {
    let content = m.content ?? '';
    if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
    if (!content) continue;
    if (m.role === 'system') out.push(`[系统指令]\n${content}`);
    else if (m.role === 'assistant') out.push(`[助手此前的回答]\n${content}`);
    else if (m.role === 'tool') out.push(`[工具结果]\n${content}`);
    else out.push(`[用户提问]\n${content}`);
  }
  // 单条用户消息：原样直传，避免多余包装
  const userMsgs = (messages || []).filter((m) => m.role === 'user');
  if ((messages || []).length === 1 && userMsgs.length === 1) {
    let c = messages[0].content ?? '';
    if (Array.isArray(c)) c = c.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
    return c;
  }
  return out.join('\n\n');
}

function okJson(res, obj) {
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function errJson(res, status, message) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify({ error: { message, type: 'sage_proxy_error', code: status } }));
}

const chunk = (id, model, delta, finish = null) =>
  `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

async function handleChatCompletions(req, res, body) {
  const model = body.model || MODEL_ALIAS;
  const id = 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24);
  const question = flattenMessages(body.messages);
  if (!question.trim()) return errJson(res, 400, 'messages 为空');

  const job = await createJob(question);
  const ctl = new AbortController();
  req.on('close', () => ctl.abort());

  if (body.stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    res.write(chunk(id, model, { role: 'assistant', content: '' }));
    await runJob(
      job,
      (delta) => res.write(chunk(id, model, { content: delta })),
      () => {
        res.write(chunk(id, model, {}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
      },
      (err) => {
        res.write(`data: ${JSON.stringify({ error: { message: err.message, type: 'sage_proxy_error' } })}\n\n`);
        res.end();
      },
      ctl.signal
    );
    return;
  }

  await runJob(
    job,
    () => {},
    (text) =>
      okJson(res, {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      }),
    (err) => errJson(res, err.status || 502, err.message),
    ctl.signal
  );
}

// ---------- HTTP 服务 ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
    });
    return res.end();
  }
  if (PROXY_KEY) {
    const auth = req.headers['authorization'] || '';
    const key = (auth.replace(/^Bearer\s+/i, '') || req.headers['x-api-key'] || '').trim();
    if (key !== PROXY_KEY) return errJson(res, 401, '无效的 API Key（本代理已启用鉴权）');
  }

  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    return okJson(res, {
      object: 'list',
      data: [
        { id: MODEL_ALIAS, object: 'model', created: 0, owned_by: 'sage' },
        { id: 'deepseek-chat', object: 'model', created: 0, owned_by: 'sage' },
      ],
    });
  }

  // 额度/用量查询（来自 Sage 管理接口）
  if (req.method === 'GET' && (url.pathname === '/v1/usage' || url.pathname === '/usage')) {
    return apiGet('/api/sage/management')
      .then((d) =>
        okJson(res, {
          month: d?.month,
          capabilities: d?.capabilities,
          tasks: d?.tasks,
          completed: d?.completed,
          failed: d?.failed,
          models: (d?.models || []).map((m) => ({
            model: m.model,
            tasks: m.tasks,
            prompt_tokens: m.promptTokens,
            completion_tokens: m.completionTokens,
            total_tokens: m.totalTokens,
          })),
        })
      )
      .catch((e) => errJson(res, e.status || 502, e.message));
  }

  if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
    let raw = '';
    req.on('data', (d) => (raw += d));
    return req.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return errJson(res, 400, '请求体不是合法 JSON');
      }
      handleChatCompletions(req, res, body).catch((e) => {
        log('请求失败:', e.message);
        if (!res.headersSent) errJson(res, e.status || 500, e.message);
        else res.end();
      });
    });
  }

  errJson(res, 404, `未知路由 ${req.method} ${url.pathname}`);
});

ensureSession()
  .then(() => {
    server.listen(PORT, HOST, () =>
      log(`Sage 反代已启动: http://${HOST}:${PORT}/v1  (模型名: ${MODEL_ALIAS})`)
    );
  })
  .catch((e) => {
    console.error('启动失败:', e.message);
    process.exit(1);
  });
