# 安全注意事项

[返回目录](README.md) · [部署详解](deployment.md) · [登录与鉴权详解](authentication.md)

## 1. `/data` 目录里的东西都是机密

`/data`（默认映射卷或宿主机目录）里保存了三类敏感数据：

- `credentials.json`：里面有你的 **Ed25519 设备私钥**、上游 `access_token` 和 `refresh_token`。拿到这个文件的人，在会话有效期内可以冒充你的网关去消费你的 Cherry 订阅额度。
- `api-key.txt`：网关 API Key（未用环境变量固定 Key 时）。拿到它可以调用你的网关、查看账号状态、甚至触发重新登录/退出。
- `machine-id`：设备机器标识种子，用于派生 `machine_code`。

防护措施（代码已内置）：

- 写入使用临时文件 + 原子重命名（避免写到一半断电产生损坏 JSON），文件创建权限 `0600`。
- `.gitignore` 已排除 `/data/`、`/data*/`、`.env`、`.env.*`（保留 `.env.example`）；`.dockerignore` 也排除了 `data` 和 `.env*`。
- `Dockerfile` 只 `COPY package.json` 和 `src`，**不会**把你本地的 `data/` 打进镜像。

你需要注意的事：

- **永远不要**把 `credentials.json`、`api-key.txt` 或整个 `/data` 打包发给别人、贴到 Issue 或提交到公开仓库。排查问题时如需发日志，先把日志里的任何 `cs-sk-` 完整值打码。
- 如果怀疑泄露：网关 Key 泄露可以通过设置新的 `CHERRY_GATEWAY_API_KEY` 环境变量（或删掉 `/data/api-key.txt` 重启重新生成）来换 Key；Cherry 会话泄露则去 `/admin` 点 **退出 Cherry 登录** 或在 Cherry 账号端下线会话，再重新授权。

## 2. 网关自身的鉴权与日志脱敏细节

- **API Key 常数时间比较**：网关比较客户端提交的 Key 时，先对两边做 SHA-256 再用 `crypto.timingSafeEqual` 比较摘要，避免直接逐字节比较带来的时序侧信道。
- **浏览器本地存储**：`/admin` 页面把 Key 存在当前浏览器的存储里（勾选记住时用 `localStorage`，否则用 `sessionStorage`），只向同源 `/admin/*` 发起 `fetch` 请求，不会发给第三方域名。
- **安全响应头**：
  - `/admin` HTML 响应带严格 `Content-Security-Policy`（`default-src 'none'`、`connect-src 'self'`、`frame-ancestors 'none'` 等，禁止外部脚本/样式和 iframe 嵌套，防点击劫持）、`x-frame-options: DENY`、`x-content-type-options: nosniff`。
  - JSON 响应带 `cache-control: no-store`，避免浏览器或中间缓存把包含账号状态的 `/admin/status` 响应缓存下来给别人看。
- **上游请求头隔离与防重定向泄露**：发给 Cherry Cloud 的请求会剥离客户端的 `Authorization`、`x-api-key`、`Cookie` 等敏感头，替换为网关自己签名的头和会话 Token；请求设置 `redirect: 'error'`，不会跟随上游 302 跳转到未知主机从而把签名头/Bearer 泄露给第三方。
- **日志默认脱敏**：
  - 启动时只打印掩码后的 API Key（`CHERRY_GATEWAY_PRINT_API_KEY=1` 才打印完整 Key）。
  - 访问日志只记录 `path`（不含 query string），所以即使 `GET /cloud-auth/callback?handoff_code=...` 被调用，URL 里的 `handoff_code` 也不会落进日志。
  - `/healthz` 和 `/health` 的成功探测不写访问日志。

## 3. 端口暴露建议（重要）

### 场景 A：只给同一台 NAS 上的应用用（最安全）

宿主机绑定 `127.0.0.1`：

```bash
-p 127.0.0.1:23333:23333
```

- NAS 本机的 Hermes 原生应用可以直接访问 `http://127.0.0.1:23333/v1`。
- 局域网其他设备扫不到这个端口；远程电脑访问管理页可以用 `ssh -L 23333:127.0.0.1:23333 user@NAS` 隧道。

### 场景 B：给局域网内其他设备用

宿主机绑 `0.0.0.0`（或 `-p 23333:23333`）：

- 网关虽然要 API Key，但它跑的是 **HTTP 明文**。在同一局域网（尤其是不可信 Wi-Fi）里，抓包能看到 `Authorization: Bearer cs-sk-...` 和对话内容。
- 建议只在可信家庭内网开放，并在路由器/NAS 防火墙限制可访问的来源 IP；不要把路由器上的 `23333` 直接端口转发到公网。

### 场景 C：跨公网使用

- **优先走加密隧道**：Tailscale、WireGuard、ZeroTier，或者 Cloudflare Tunnel 配合访问控制。这样网关本身继续只监听内网/本机。
- **或套 HTTPS 反向代理**：用 Nginx、Caddy、fnOS 反向代理或 Cloudflare 在前面终结 TLS（`https://...` 转发到 `http://127.0.0.1:23333`），并开启长连接/SSE 支持（Caddy 默认支持良好；Nginx 需关闭 `proxy_buffering` 以便 SSE 实时吐字：`proxy_buffering off;`）。网关裸 HTTP 端口保持只绑 `127.0.0.1`。

## 4. 它不是多租户系统

网关的设计前提是**你自己用（或完全信任的极少数人用）**：

- 所有客户端共用**同一个网关 API Key**。
- 拿到这个 Key 的人不仅能调模型花你的额度，还能调用 `/admin/login/start`、`/admin/login/complete` 和 `/admin/logout` 改变网关背后的 Cherry 登录账号、把你退出登录。
- 所以不要把它做成一个公开网站分发给陌生人共用，也不要把网关 Key 写进会对外公开的网页前端里让访客直接填。

## 5. 账号与合规风险提醒

- 本项目是非官方社区工具，复用了 Cherry Studio 桌面客户端公开的协议参数与签名方式。Cherry 官方如果调整接口、加强风控或更改服务条款，工具可能失效，账号也可能面临限制风险。
- 请自行阅读并遵守 Cherry 的服务条款；订阅套餐的使用额度、调用频率限制都以 Cherry Cloud 服务端规则为准。