# 常见问题排查

[返回目录](README.md) · [部署详解](deployment.md) · [API 接口与状态码](api-reference.md#本地常见错误状态码速查)

## 1. 调用接口时报错

### `401` + `invalid_api_key`（Invalid API key）
- **含义**：你连 Cherry 账号那一步都没走到，是**发给网关的 Key 不对**。
- **排查**：
  - 确认客户端填的是 `cs-sk-...` 网关 Key，而不是 Cherry 账号密码或别的平台的 Key。
  - 如果你最近改过 `CHERRY_GATEWAY_API_KEY` 环境变量或重建容器时没挂载 `/data` 导致重新生成了 Key，运行 `docker exec cherry-gateway node /app/src/index.js apikey` 看当前真正生效的 Key。
  - 检查客户端 Base URL 有没有拼错（要拼到 `/v1` 或按客户端要求配置，别拼到别的路径）。

### `503` + `not_signed_in`（Cherry account is not signed in）
- **含义**：网关 Key 验证通过了，但网关还没有登录你的 Cherry 账号。
- **解决**：打开 `http://<网关地址>:23333/admin` 完成一次 Cherry 账号授权（或执行 CLI `login`），不用换 API Key，也不用重启容器。

### `401` + `session_required` / `session_expired`
- **含义**：以前登录过，但 Cherry 会话已过期或被吊销（比如改了 Cherry 密码、在别处强制下线、会话达到最长有效期）。
- **解决**：到 `/admin` 重新授权一次即可。登录态会自动续期短期 `access_token`，所以这一般只在长期会话失效时出现。
- **注意区分**：如果刷新 Token 只是临时网络抖动、上游暂时不可用，网关返回的是 `502 refresh_failed`（不会把你本地会话清掉），稍后客户端重试即可。

### `400` 提示 `does not support /v1/messages` / `does not support /v1/chat/completions`
- **含义**：调用的模型 `endpoint_type` 和你打到的网关路由不一致。例如 Cherry 很多订阅模型是 `openai-chat-completions`，只支持 `/v1/chat/completions`，你往 Anthropic 协议的 `/v1/messages` 打就会报这个错。
- **解决**：先 `GET /v1/models` 看每个模型 `endpoint_type`：
  - `openai-chat-completions` → 客户端配 OpenAI 兼容模式，请求 `/v1/chat/completions`。
  - `anthropic-messages` → 客户端配 Anthropic 模式，请求 `/v1/messages`。
- 如果你用的是只认 Anthropic 协议的客户端（如 Claude Code）而可用模型全是 `openai-chat-completions`，这个网关不会替你转换协议，客户端需要支持 OpenAI Chat Completions 接口才能用这些模型。

### `404` + `model_not_found`（Model ... is not available for this Cherry account）
- **含义**：当前 Cherry 账号权益列表里查不到这个模型名（打错字、用了别的套餐专属模型、或者刚买的模型权益缓存还没刷新）。
- **解决**：复制 `GET /v1/models` 或 `/admin` 模型列表里的准确 `id`（带前缀或裸 ID 都行）。网关遇到陌生模型 ID 会自动触发一次强制刷新（有 5 秒最小间隔），仍查不到说明账号确实没有这个模型的调用权限。

### `426` / `CLIENT_VERSION_UNSUPPORTED`
- **含义**：Cherry Cloud 风控或版本策略升级，认为当前模拟的客户端版本号（默认 `2.2.9`）太旧了。
- **解决**：查一下当前 Cherry Studio 桌面端最新正式版版本号（比如 `2.3.x`），在 Compose / 环境变量里把 `CHERRY_CLIENT_VERSION` 改成它并重启容器。

### `429` / `QUOTA_EXHAUSTED`
- **含义**：Cherry 订阅的用量额度池耗尽或触发了频率限制。额度窗口与恢复时间完全由 Cherry 服务端决定，网关无法绕过或扩容。
- **行为**：网关会自动失效本地模型缓存并透传上游的 `429` 和 `retry-after`（如果有）。等配额窗口重置或切换其他还有额度的模型。

### `502` / `refresh_failed` 或 `upstream_error`
- `refresh_failed`：网关向 Cherry Cloud 刷新 Token 失败（网络抖动、代理断流或上游临时异常），**本地凭据没被删**。稍等几十秒重试；如果持续出现，检查 NAS 到 `cloud.cherryai.com.cn` 的网络连通性、DNS 或代理设置。
- `upstream_error`：上游返回非预期错误或连接中断，查看容器日志（见下文）获取具体状态码和 `x-request-id`。

### `504` / `upstream_timeout`
- **含义**：推理请求发出去后，在默认 120 秒内上游连响应头都没返回（慢思考模型排队、长上下文预填充慢或网络卡死）。
- **解决**：调大 `CHERRY_GATEWAY_INFERENCE_FIRST_BYTE_TIMEOUT_MS`（毫秒，比如 `300000` = 5 分钟）后重启容器。这个超时只卡「等响应头」，流式正文一旦开始输出就不受它限制。

### `413` / `payload_too_large` 或 `408` / `request_timeout`
- `413`：单次请求体超过默认 64MB（比如一次塞了很多大 base64 图片/附件）。确有需要就调大 `CHERRY_GATEWAY_MAX_BODY_BYTES`。
- `408`：客户端发请求体太慢，60 秒还没传完。检查客户端网络或上传带宽。

## 2. 容器与部署问题

### 容器一直在重启（Restarting）
1. 看日志拿报错行：fnOS 的 Docker 容器详情里有「日志」标签页；SSH 下执行 `docker logs cherry-gateway --tail 100`。
2. 常见原因：
   - **端口被占用**：宿主端口 `23333` 已被别的容器或程序占用（日志里 `EADDRINUSE`）。把 `-p` 或 `.env` 里的宿主端口换成别的（如 `23334:23333`）。
   - **挂载目录权限问题**：`/data` 映射到了一个容器内用户写不进去的目录（日志里 `EACCES` / `EPERM`），给映射目录放开写权限或换一个空目录/命名卷。
   - 用错了本地源码目录挂载导致文件版本不一致（如果你是自己魔改的挂载，恢复使用官方镜像默认启动命令）。

### 电脑浏览器打不开 `/admin`，但 NAS 本机或 curl 能通
- 十有八九是端口映射绑在了 `127.0.0.1`（例如 `-p 127.0.0.1:23333:23333`）。只绑本机回环时，外部电脑网络包进不来。
- 解决：确认需要局域网访问后改成 `0.0.0.0`（Compose 里 `.env` 设 `CHERRY_BIND_HOST=0.0.0.0` 再 `docker compose up -d`），同时确认 NAS 防火墙允许局域网访问该端口。

### `docker compose exec` 报 `service "cherry-gateway" is not running` 或找不到项目
- 如果你当初是用 `docker run` 起的（不是 `docker compose up` 起的），`docker compose exec` 在找不到对应 Compose 项目时会报错。
- 换成通用的 `docker exec -it cherry-gateway ...` 即可，两者对容器本身要求完全一样。

### 升级镜像后要求重新登录、API Key 变了
- 检查是不是 `/data` 没做持久化挂载（尤其是直接用 `docker run` 没加 `-v` 或用了匿名卷，升级重建容器后挂到了新卷）。
- 用固定卷名或固定 NAS 目录重新挂载 `/data`。如果以前的卷名还在，可以用 `docker volume ls` 找到它挂回去恢复凭据。

### `ghcr.io` 拉取超时（dial tcp / i/o timeout）
- 说明 NAS 所在网络访问 `ghcr.io` 受限。按 [部署详解 - 国内网络拉取慢或失败的解决办法](deployment.md#5-国内网络拉取-ghcrio-慢或失败的解决办法) 处理：配代理/加速、换国内镜像仓库地址（`CHERRY_GATEWAY_IMAGE`）、或在别的机器上 `docker save` 后离线 `docker load`。

## 3. 如何查看网关日志

网关默认输出：

- 启动信息（地址、管理页地址、**掩码后**的 API Key、当前 Cherry 登录状态提示）。
- 访问日志（默认开启）：`request id=<x-request-id> method=... path=... status=... ms=...`
  - 注意日志只记录 `pathname`（例如 `/v1/chat/completions`），**不会记录 query 参数**，所以回调里的 `handoff_code` 不会写进访问日志。
  - `/healthz` 和 `/health` 的正常探测不刷日志，避免每 30 秒健康检查把日志刷满。
- 登录与错误警告日志（如热加载了新凭据、模型列表加载失败、请求失败堆栈）。

调整日志详细程度：设置环境变量 `CHERRY_GATEWAY_LOG=debug`（或 `warn` / `error` 减少输出），`CHERRY_GATEWAY_ACCESS_LOG=false` 可关闭访问日志。

查某次报错：把客户端报错响应头里的 `x-request-id` 复制出来，在日志里搜索这个 ID 对照具体请求。