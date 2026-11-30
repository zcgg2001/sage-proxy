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
# HOST=0.0.0.0                               # 监听地址（默认 127.0.0.1 仅本机；对外开放务必配 PROXY_API_KEY）
# PORT=8787                                  # 监听端口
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

## 服务器部署（Linux + systemd，Node >= 18）

```bash
# 1) 克隆到服务器
git clone https://github.com/zcgg2001/sage-proxy.git /opt/sage-proxy

# 2) 环境变量放独立文件，避免留在命令行历史里
sudo tee /etc/sage-proxy.env >/dev/null <<'EOF'
SAGE_USERNAME=admin            # 建议配账号密码：Cookie 过期自动重新登录
SAGE_PASSWORD=你的密码
# SAGE_BASE_URL=http://127.0.0.1:4173   # 与齿科系统同机部署时用这个；不同机填系统地址
HOST=0.0.0.0                   # 允许外部访问（仅本机用请删掉，默认 127.0.0.1）
PORT=8787
PROXY_API_KEY=sk-改成强随机串   # 对外开放时必配！否则任何人都能消耗你的额度
EOF
sudo chmod 600 /etc/sage-proxy.env

# 3) systemd 常驻 + 开机自启
sudo tee /etc/systemd/system/sage-proxy.service >/dev/null <<'EOF'
[Unit]
Description=Sage OpenAI-compatible proxy
After=network.target

[Service]
WorkingDirectory=/opt/sage-proxy
EnvironmentFile=/etc/sage-proxy.env
ExecStart=/usr/bin/node server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now sage-proxy
systemctl status sage-proxy --no-pager
```

- 对外访问：云服务器安全组/防火墙放行 `PORT`，客户端填 `http://服务器IP:8787/v1` + 你设的 `PROXY_API_KEY`
- 仅自己用：保持默认 `127.0.0.1` 不开端口，用 SSH 隧道：`ssh -L 8787:127.0.0.1:8787 user@服务器`，本地照常访问 `http://127.0.0.1:8787/v1`
- `ExecStart` 里的 node 路径用 `which node` 确认，nvm 安装的不在 `/usr/bin` 下

## 重要限制（务必了解）

- **这不是裸的 DeepSeek 接口。** Sage 是挂在门诊业务数据上的智能体：模型、推理参数由系统「系统设置 → 模型设置」决定（当前为 `deepseek-chat`），接口侧的 `temperature` / `max_tokens` 等参数会被忽略；回答可能带业务工具调用过程（“正在分析”等），通用问答没问题，但效果 ≠ 直接调 DeepSeek 官方 API。
- **每次请求都会在系统里新建一个会话**（网页 Sage 面板的历史里能看到），高频调用会留下大量会话记录。
- `qmx_session` 会过期。建议直接配置 `SAGE_USERNAME` / `SAGE_PASSWORD`，代理会在过期时自动重新登录；不配则过期后需手动更新 Cookie。
- 只对你有权使用的系统这么干：额度（模型设置里的“生成额度”）归属该部署/门诊，把额度转作他用通常违反产品使用条款，请确认你有授权，且别拿来对外售卖或高并发薅取。
