# 运行原理与代码架构

[返回目录](README.md) · [API 接口详解](api-reference.md) · [登录与鉴权详解](authentication.md)

## 1. 它到底是什么，不是什么

cherry-gateway **不是**把一个完整的 Cherry Studio（Electron 桌面客户端）装进容器里跑。它做的事情是把 Cherry Studio 开源代码里负责「连接 Cherry Cloud」的那一层抽出来，用纯 Node.js 原生模块（`node:http`、`fetch`、`node:crypto`）重写成一个小型无头服务。

- **不包含** Electron、Chromium、GUI，也不执行任何本地模型推理。
- **复用** Cherry Studio 桌面端的登录与签名协议，以桌面端客户端身份向 Cherry Cloud 请求授权、换取 Token、刷新会话、拉取模型目录和转发推理请求。
- **对外**在本地监听 HTTP 端口（默认 `23333`），暴露 OpenAI 兼容和 Anthropic 兼容接口，用网关自己的 `cs-sk-...` API Key 保护。
- **额度与模型**完全由 Cherry Cloud 按账号权益决定；网关不生成内容、不做计费，也不做 OpenAI 与 Anthropic 之间的报文格式转换。

```text
 Hermes / OpenAI SDK / Cherry Studio / 其他 Agent
      │  HTTP（Authorization: Bearer cs-sk-... 或 x-api-key）
      ▼
 ┌──────────────────────────────────────────────────────┐
 │ cherry-gateway（Node.js 原生 http 服务，默认 :23333） │
 │  • 本地网关 API Key 鉴权（timingSafeEqual 比较）      │
 │  • /admin 静态管理页 + /admin/* 登录管理 API          │
 │  • 路由表校验模型 endpoint_type，模型前缀剥离         │
 │  • 模型目录缓存 + 请求签名 + Token 自动刷新           │
 │  • 推理流式透传（SSE）+ 客户端断开中止上游请求        │
 └──────────────────────────────────────────────────────┘
      │  HTTPS（Cherry 设备签名 + Bearer Access Token）
      ▼
 Cherry Cloud（默认 https://cloud.cherryai.com.cn）
```

## 2. 两种签名：客户端签名与设备签名

项目里用到了两套凭证签名，别混淆（都在 `src/crypto.js` 和 `src/cloud.js` 中实现）：

### 2.1 客户端签名（Client HMAC 签名）

用于**登录前/登录接口本身**（如创建授权、兑换授权码、未登录时拉取公开模型目录）：

- 携带固定客户端标识 `CLIENT_ID = 'cherry-studio'`。
- 计算 `HMAC-SHA256(CLIENT_SECRET, method + '\n' + path + '\n' + query + '\n' + CLIENT_ID + '\n' + timestamp + '\n' + body)`。
- 放在请求头 `X-Client-ID`、`X-Timestamp`、`X-Signature` 中。
- `CLIENT_SECRET` 是 Cherry Studio 桌面客户端公开内置的常量（所有桌面端用户都一样），**不是你的个人密钥**。
- 客户端版本号通过 `CHERRY_CLIENT_VERSION`（默认 `2.2.9`）传给上游；上游如果强制要求新版客户端会返回 `426`，此时改这个环境变量即可，不用改代码。

### 2.2 设备签名（Ed25519 签名）

首次发起登录时，程序会在本地生成一对 **Ed25519** 密钥（`createDeviceKeyPair`），并连同从系统读取的 Machine ID 一起使用：

- **Machine ID 来源**（`src/machineId.js`）：
  1. 环境变量 `CHERRY_MACHINE_ID`（必须是 32 位 hex，全 0 或全 f 会被拒绝）优先；
  2. Windows 读注册表 `MachineGuid`；
  3. Linux 读 `/var/lib/dbus/machine-id` 或 `/etc/machine-id`；
  4. 都没有时（比如精简容器里）生成随机 UUID 持久化到 `/data/machine-id`。
- **Machine Code**：对 `platform + '\0' + machineId` 用固定 key 做 `HMAC-SHA256` 后转 base64url，作为设备的机器指纹（`machine_code`），避免把系统原始 Machine ID 直接发给上游。
- 登录请求会把 `device_public_key`（Ed25519 公钥的 base64url）和 `machine_code` 提交给 Cherry Cloud 绑定；换回会话后会话记录里保存上游分配的 `deviceId` 与账号信息。
- 之后每次访问需要登录态的上游接口，都用**设备私钥**签名，请求头包含：
  - `Cherry-Device-ID`
  - `Cherry-Machine-Code`
  - `Cherry-Request-ID`（每次随机 UUID）
  - `Cherry-Timestamp`（秒级时间戳）
  - `Cherry-Body-SHA256`（请求体 SHA-256 hex）
  - `Cherry-Signature-Version: 2`（规范串前缀为 `cherry-device-signature-v2`）
  - `Cherry-Signature`（Ed25519 签名的 base64url，覆盖上述字段、请求路径 query 和 Idempotency-Key）
- 客户端发来的任何 `Cherry-*` 签名头、`Authorization`、`x-api-key` 都不会被透传给上游——上游只会收到网关自己重新计算的签名和会话 Token。

## 3. 登录会话生命周期

1. **发起授权**：`POST {origin}/api/v1/desktop/authorizations`
   - 本地生成随机 `state`、PKCE `code_verifier` 与 `code_challenge`（S256）。
   - 提交 `state`、`code_challenge`、`device_public_key`、`machine_code`、`platform`、`client_version` 等。
   - 上游返回 `authorization_id`、`authorization_url`、`expires_at`。
2. **用户在浏览器授权**：打开 `authorization_url` 登录 Cherry 账号并确认。
3. **回调与换码**：
   - 浏览器最终跳转到 `http://127.0.0.1:<port>/cloud-auth/callback?authorization_id=...&state=...&handoff_code=...`（容器/远程 NAS 场景下这个地址打不开是正常的）。
   - 网关解析出 `handoff_code`（并严格核对 `state`、`authorization_id`、拒绝 `error` 参数）。
   - 调用 `POST /api/v1/desktop/authorizations/{authorization_id}/exchange`，提交 `state`、`handoff_code`、`code_verifier`。
   - 换回的 `token_set`（`access_token`、`refresh_token`、`session_id`、有效期等）和 `account` 信息写入 `/data/credentials.json`。
4. **会话存储**：`/data/credentials.json` 原子写入（先写临时文件再改名），文件权限 `0600`。内容包括 `devicePublicKey`、`devicePrivateKey` 和 `session`。退出登录（logout）只清掉 `session`，**保留 `devicePublicKey` / `devicePrivateKey` 设备密钥**，避免每次重登在 Cherry 账号下累积一堆重复设备。

## 4. Token 自动刷新与重试策略

`src/cloud.js` 的 `activeSession` / `authenticatedFetch` 逻辑：

- **提前刷新余量**：`access_token` 距离过期不足 60 秒（`ACCESS_TOKEN_REFRESH_SKEW_MS`）就提前刷新，不等到过期那一刻。
- **单飞去重**：多个并发请求同时发现要刷新时，共享同一个 `refreshPromise`，不会同时发出多个刷新请求把对方挤掉。
- **刷新接口**：`POST {apiOrigin}/api/v1/product-sessions/refresh`（带设备签名，不带 Bearer）。
- **安全清除会话**：如果刷新返回明确表示会话失效（401 `AUTH_REQUIRED`、`SESSION_EXPIRED`、要求重新登录或账号封禁），只有确认 `this.session === session`（刷新期间没有新登录把会话换掉）才执行 `clearSession()`。旧的刷新失败不会误删刚登录的新会话。
- **401 自动重试一次**：已登录请求遇到 `401` 且 `cherry-error-code: AUTH_REQUIRED` 时，强制刷新一次 Token 并用**同一个 `Idempotency-Key`** 重放请求（`409 REQUEST_REPLAYED` 也会走这个重放分支）。`Idempotency-Key` 在第一次发请求时就生成，保证重试不会被上游当成两次扣费调用。
- **额度/权限相关 403 自动失效模型缓存**：遇到 `ENTITLEMENT_INACTIVE`、`AMD_ACTIVATION_REQUIRED`、`AMD_CREDENTIAL_INVALID` 或配额拒绝时清空本地模型缓存，下次拉取最新权益。

## 5. 模型权益、缓存与 `endpoint_type` 校验

- 模型目录来自 `GET /v1/models?limit=1000&catalog=full`，账号权益来自 `GET /api/v1/account`。
- 网关复刻 Cherry Studio 的投影逻辑过滤出当前账号可用模型：处于 `active` 状态的 entitlement 对应的 `model_ids`、标记为 `standalone` 的模型、以及无需激活的 AMD 模型；并根据 `quota_pools` 各窗口 `used_units < limit_units` 计算 `quota_exhausted` 标记。
- 模型列表默认缓存 60 秒（`CHERRY_GATEWAY_MODEL_CACHE_TTL_MS`），并发请求合并为一个 `modelSyncPromise`。
- 客户端请求未知模型 ID 时，如果距上次同步超过 5 秒会强制重新同步一次再查，防止刚开通的模型因缓存查不到。
- 路由表（`src/gateway.js`）硬编码三个推理端点的格式与允许的 `endpoint_type`：

| 路由 | 响应错误格式 | 要求模型的 `endpoint_type` | 上游路径 |
|---|---|---|---|
| `POST /v1/chat/completions` | OpenAI `{ error: ... }` | `openai-chat-completions` | `/v1/chat/completions` |
| `POST /v1/messages` | Anthropic `{ type: 'error', ... }` | `anthropic-messages` | `/v1/messages` |
| `POST /v1/messages/count_tokens` | Anthropic `{ type: 'error', ... }` | `anthropic-messages` | `/v1/messages/count_tokens` |

**不做跨协议转换**：模型 ID 匹配的 `endpoint_type` 不符时，在到达上游前直接返回 `400`，保护上游也给出明确提示。转发前会把模型名里的网关前缀（默认 `cherryai-subscription:`）去掉，传给上游裸 `model.id`。

## 6. 流式转发、超时与断连取消

- **SSE 长连接**：`server.requestTimeout = 0`、`server.timeout = 0`，避免 Node 默认超时把长时间的流式输出掐断。
- **首字节超时**：推理请求只在「等待上游返回响应头」阶段受 `CHERRY_GATEWAY_INFERENCE_FIRST_BYTE_TIMEOUT_MS`（默认 120000 ms）约束；上游响应头一到就清除该计时器，所以长流不会被中途切断。超时未收到响应头返回 `504`（code `upstream_timeout`）。
- **控制面请求超时**：拉模型列表、账号信息、登录/刷新等非推理请求统一受 `CHERRY_CLOUD_CONTROL_TIMEOUT_MS`（默认 30000 ms）超时约束。
- **客户端断开联动取消**：网关监听响应流的 `close` 事件（并判断 `!res.writableEnded`），客户端中途关页面/断网时会触发 `AbortController.abort()` 取消上游 fetch，避免客户端都走了上游还在烧你的额度。正常完成的响应不会误触发取消。
- **请求体大小与读取超时**：默认最大 64MB（`CHERRY_GATEWAY_MAX_BODY_BYTES`），超限返回 `413 payload_too_large`；读 body 超过 60 秒未完成返回 `408 request_timeout`。
- **`/healthz` 纯本地**：只返回进程存活、是否已登录和运行秒数，不会触发上游请求或 Token 刷新（适合 Docker healthcheck）。

## 7. 并发与竞态防护设计

- **登录协调器 `LoginCoordinator`**（`src/loginFlow.js`）：
  - 严格解析回调输入（完整 URL、query 字符串、纯 `handoff_code` 均可），`handoff_code` 需匹配 `^[A-Za-z0-9_-]{20,}$`。
  - 同一个 `handoff_code` 并发提交复用同一个兑换 Promise（不会重复兑换导致第二次报授权码失效）。
  - 正在兑换 A 码时来了不同的 B 码，返回 `409 LOGIN_EXCHANGE_IN_PROGRESS`。
  - 代次（generation）机制：发起新授权、登出或取消后，之前未完成的兑换回来后不会写入会话（返回 `409 LOGIN_SUPERSEDED`），登出后不会被迟到响应“复活”登录态。
  - 过期授权、缺少 pending 授权返回明确的 `400`。
- **外部 CLI 登录热加载**：`CherryCloudClient` 每 5 秒（`storeReloadMs`）检查一次 `/data/credentials.json` 的 `mtime`。如果网关当前未登录且发现凭据文件被外部（例如另开的 CLI `login` 进程）写入，会自动加载到内存，不需要重启容器。

## 8. 源码模块一览

| 文件 | 职责 |
|---|---|
| `src/index.js` | CLI 入口（`serve`/`login`/`status`/`models`/`logout`/`apikey`）、服务启动与优雅退出、掩码日志 |
| `src/config.js` | 解析环境变量为配置对象（布尔开关、正整数与端口 0 支持） |
| `src/store.js` | 凭据与 `api-key.txt` 的读写、原子落盘、`0600` 权限、掩码函数 |
| `src/crypto.js` | Ed25519 密钥对与设备签名、客户端 HMAC 签名、PKCE、Machine Code 派生、幂等键 |
| `src/machineId.js` | 稳定 Machine ID 解析与持久化 |
| `src/cloud.js` | Cherry Cloud 协议客户端（授权、刷新、签名请求、模型权益过滤与缓存） |
| `src/loginFlow.js` | 回调 URL/参数解析、`LoginCoordinator` 登录状态机 |
| `src/gateway.js` | HTTP 路由、鉴权、请求体验证与限大小、上游转发与错误规范化、`/admin` 管理 API |
| `src/adminPage.js` | 内嵌单页管理页 HTML/CSS/JS（零外部 CDN，带 CSP） |
| `src/logger.js` | 按级别过滤的简单日志器 |