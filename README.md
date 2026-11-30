# Sage 反代（OpenAI 兼容 API）

把「齿科经营管理系统」（默认 `http://121.41.237.90:4173`）内置的 **Sage AI 助手**反代成 OpenAI 兼容接口，用你在系统里的账号会话消耗其 AI 额度，供任何支持自定义 OpenAI 接口的客户端使用（Cherry Studio、ChatBox、Claude Code、脚本等）。

## 原理

Sage 的真实调用链（从该系统前端 JS 逆向确认）：

1. `GET  /api/auth/me` —— 携带 `qmx_session` Cookie，返回 `csrfToken`
2. `POST /api/sage/jobs` —— 发起提问，需要 `X-CSRF-Token` 头；
   请求体 `{question, page:{}, attachmentIds:[], requestKey:<uuid>}`
3. `GET  /api/sage/jobs/{id}/events` —— SSE 事件流，`event: job` 帧里的 `partialAnswer` 即增量回答；
   `status` 为 `done / failed / cancelled` 时结束
4. 额度/用量：`GET /api/sage/management`（按月、按模型统计 token 用量）

本代理把 OpenAI 的 `POST /v1/chat/completions` 翻译成上面这条链：多轮 `messages` 会被拍平成单个 `question`（每次请求新建会话），SSE 帧转成 OpenAI 流式 chunk。

## 使用

```bash
# 必填：qmx_session 的值（浏览器 F12 → Network → 任意请求的 Cookie 里复制）
SAGE_SESSION=你的qmx_session值 node server.mjs

# 可选环境变量
# SAGE_BASE_URL=http://121.41.237.90:4173   # 系统地址
# SAGE_USERNAME=admin SAGE_PASSWORD=***     # Cookie 过期时自动重新登录（推荐配置）
# PROXY_API_KEY=sk-xxx                      # 给本代理加鉴权，防止局域网他人调用
# PORT=8787                                  # 监听端口（默认只监听 127.0.0.1）
# MODEL_ALIAS=sage                           # 对外展示的模型别名
# JOB_TIMEOUT_MS=300000                     # 单次任务超时
```

验证：

```bash
curl http://127.0.0.1:8787/v1/models
curl http://127.0.0.1:8787/v1/usage     # 查看当月额度消耗（按模型 token 统计）
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"deepseek-chat","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

客户端配置（Cherry Studio 等）：
- API 地址：`http://127.0.0.1:8787/v1`
- API Key：随便填（除非你设了 `PROXY_API_KEY`）
- 模型：`sage` 或 `deepseek-chat`（均映射到系统「模型设置」里配置的那个模型）

## 重要限制（务必了解）

- **这不是裸的 DeepSeek 接口。** Sage 是挂在门诊业务数据上的智能体：模型、推理参数由系统「系统设置 → 模型设置」决定（当前为 `deepseek-chat`），接口侧的 `temperature` / `max_tokens` 等参数会被忽略；回答可能带业务工具调用过程（“正在分析”等），通用问答没问题，但效果 ≠ 直接调 DeepSeek 官方 API。
- **每次请求都会在系统里新建一个会话**（网页 Sage 面板的历史里能看到），高频调用会留下大量会话记录。
- `qmx_session` 会过期。建议直接配置 `SAGE_USERNAME` / `SAGE_PASSWORD`，代理会在过期时自动重新登录；不配则过期后需手动更新 Cookie。
- 只对你有权使用的系统这么干：额度（模型设置里的“生成额度”）归属该部署/门诊，把额度转作他用通常违反产品使用条款，请确认你有授权，且别拿来对外售卖或高并发薅取。
