# API 接口与客户端接入详解

[返回目录](README.md) · [登录与鉴权详解](authentication.md) · [常见问题排查](troubleshooting.md)

## 1. 所有 HTTP 路由一览

| 方法 | 路径 | 鉴权要求 | 说明 |
|---|---|---|---|
| `GET` | `/` | 公开 | 服务简介 JSON：`{ name, ok, admin: "/admin" }` |
| `GET` | `/healthz`、`/health` | 公开 | 纯本地健康探针：`{ ok: true, signed_in, uptime_seconds }`，不访问上游 |
| `GET` | `/admin`、`/admin/` | 页面公开 | 管理页 HTML（内部所有数据请求都需网关 Key） |
| `GET` | `/admin/status` | 网关 Key | 登录状态、账号信息、会话到期时间、模型列表、`public_callback`、待授权状态 |
| `POST` | `/admin/login/start` | 网关 Key | 发起 Cherry 授权（body 可为 `{}` 或 `{"callback_port": N}`） |
| `POST` | `/admin/login/complete` | 网关 Key | 提交回调 URL 或 `handoff_code` 完成登录 |
| `POST` | `/admin/logout` | 网关 Key | 退出 Cherry 登录、取消未完成授权，保留设备密钥 |
| `GET` | `/v1/models` | 网关 Key | OpenAI 兼容模型列表（只返回当前账号有权益的模型） |
| `POST` | `/v1/chat/completions` | 网关 Key | OpenAI 聊天补全（流式 SSE / 非流式） |
| `POST` | `/v1/messages` | 网关 Key | Anthropic Messages 接口 |
| `POST` | `/v1/messages/count_tokens` | 网关 Key | Anthropic Token 计数接口 |
| `OPTIONS` | 任意路径 | 公开 | CORS 预检，返回 `204` |
| `GET` | `/cloud-auth/callback` | 公开（默认关闭） | 默认返回 `404`，开启 `CHERRY_GATEWAY_PUBLIC_CALLBACK=1` 后可用 |

通用说明：

- 携带 `x-request-id`（长度 ≤ 128）请求头时响应头会原样回传，否则网关生成一个 UUID 放在 `x-request-id` 响应头里，方便对照日志排查。
- 响应默认带 `cache-control: no-store` 和宽松的 CORS 头（`access-control-allow-origin: *`）。`/admin` 页面额外带严格 `Content-Security-Policy`、`x-frame-options: DENY`、`x-content-type-options: nosniff`。
- 除推理长流外，所有响应都是 JSON（回调路由除外，它返回纯文本）。
- `/admin/*` 下的非 POST/GET 正确组合或拼错路径会返回 `404`（`/admin/*` 未知子路径返回 `{ "error": { "message": "..." } }`）；推理路径发了不支持的 HTTP 方法（比如对 `/v1/models` 发 POST）返回 `405`。

## 2. `/v1/models` 返回字段

返回标准 OpenAI `object: "list"` 结构，`data` 数组每项包含：

- `id`：带前缀的模型名，例如 `cherryai-subscription:deepseek-v4.1-flash-1214`（前缀可用 `CHERRY_GATEWAY_MODEL_PREFIX` 改）
- `object: "model"`、`created`（秒级时间戳）、`owned_by: "cherryai-subscription"`
- `name` / `display_name`：展示名
- `context_length`：上下文窗口大小
- `max_output_tokens`：最大输出 token 数
- `capabilities`、`endpoint_type`、`quota_exhausted`（扩展字段）

在调用推理前看 `endpoint_type` 就能知道这个模型该走 `/v1/chat/completions` 还是 `/v1/messages`；`quota_exhausted: true` 表示当前配额窗口已耗尽（但窗口可能之后重置）。

## 3. 推理请求体与模型名规则

- **模型名前缀**：请求里的 `model` 如果带配置的前缀（默认 `cherryai-subscription:`），网关会先剥掉前缀再去匹配；直接写裸模型 ID（如 `deepseek-v4.1-flash-1214`）也可以。查不到模型返回 `404`（code `model_not_found`）。
- **请求体**：必须是 JSON 对象且含非空字符串 `model` 字段，否则返回 `400`。
- **转发方式**：把 `model` 替换为裸上游模型 ID 后原样转发给 Cherry Cloud 对应路径，保留消息、`stream`、`max_tokens`、`temperature`、工具调用等字段，**不修改消息内容，也不做格式互转**。
- **鉴权与透传头隔离**：客户端的 `Authorization`、`x-api-key`、`Cookie`、Hop-by-hop 头（`connection`、`transfer-encoding` 等）和 `Idempotency-Key` 不会原样发给上游；网关自己生成/管理上游鉴权、设备签名与幂等键。`anthropic-version`（默认补 `2023-06-01`）等协议头按协议转发。
- **流式请求**：传 `"stream": true` 时上游以 SSE 返回，网关流式透传（不缓存整个回答），正常以 `data: [DONE]`（OpenAI 流）结束。
- **客户端取消**：客户端中途断开连接时网关会立即取消上游请求。

## 4. 错误格式：OpenAI 协议 vs Anthropic 协议

网关对本地产生的错误和上游 JSON 错误都尽量按**客户端所用接口的协议**来格式化，但两种格式的字段不一样：

### OpenAI 格式（来自 `/v1/chat/completions`、`/v1/models` 和 `/admin/*`）

```json
{
  "error": {
    "message": "Model \"xxx\" is not available for this Cherry account",
    "type": "invalid_request_error",
    "param": null,
    "code": "model_not_found"
  }
}
```

### Anthropic 格式（来自 `/v1/messages`、`/v1/messages/count_tokens`）

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "Model \"xxx\" does not support /v1/messages (endpoint type: openai-chat-completions)"
  }
}
```

**这就是为什么在 `/v1/messages` 报错时，你在 JSON body 里看不到 `model_endpoint_mismatch` 这个字符串**：Anthropic 官方错误结构只有 `type` 和 `message`，没有 `code` 字段（OpenAI 格式才有 `error.code`）。`model_endpoint_mismatch` 是网关内部/OpenAI 格式使用的错误码名；在 Anthropic 格式下请根据 HTTP `400` 状态和 `message` 中的 `does not support ... (endpoint type: ...)` 判断。

### 本地常见错误状态码速查

| HTTP 状态码 | code（OpenAI 格式 `error.code`） | 场景 |
|---|---|---|
| `400` | `invalid_request_error` 或上游 code | body 不是合法 JSON、缺 `model`、`model_endpoint_mismatch`（走 `/v1/messages` 的模型不支持该端点）、回调参数不匹配等 |
| `401` | `invalid_api_key` | **网关 API Key 错了**（`/v1/*` 或 `/admin/*` 认证失败） |
| `401` | `session_required` / `session_expired` | 网关里的 Cherry 会话已过期或被清除，需要重新登录 Cherry |
| `404` | `not_found` / `model_not_found` | 路径不存在，或模型不在当前账号权益列表中 |
| `405` | `null` | 对已知路径用了不允许的 HTTP 方法（如 GET `/v1/chat/completions`） |
| `408` | `request_timeout` | 读取客户端请求体超过 60 秒未完成 |
| `409` | `LOGIN_EXCHANGE_IN_PROGRESS` / `LOGIN_SUPERSEDED` | 登录管理接口并发冲突或登录代次被更新覆盖 |
| `413` | `payload_too_large` | 请求体超过 `CHERRY_GATEWAY_MAX_BODY_BYTES`（默认 64MB） |
| `426` | `CLIENT_VERSION_UNSUPPORTED` | 上游要求升级 Cherry Studio 客户端版本号 |
| `429` | 上游透传（如配额耗尽） | 账号订阅配额耗尽或触发限流；上游拒绝时会带上 `retry-after` 信息 |
| `503` | `not_signed_in` | 还没登录 Cherry 账号就去调 `/v1/models` 或推理接口（`type` 为 `authentication_error`） |
| `502` | `refresh_failed` / `upstream_error` | Cherry Token 刷新临时失败（上游网络抖动，非会话失效）或上游请求异常 |
| `504` | `upstream_timeout` | 推理请求等待上游首个响应头超时（默认 120 秒） |

> 注意 `503 not_signed_in` 和 `401 invalid_api_key` 的区别：`503 not_signed_in` 表示网关本身工作正常、网关 Key 也验证通过了，只是还没登录 Cherry 账号。

## 5. 客户端接入示例

### 5.1 Hermes（YAML 配置）

```yaml
providers:
  cherryai:
    base_url: http://127.0.0.1:23333/v1   # 网关与 Hermes 同一台机器且绑定 127.0.0.1 时
    api_key: cs-sk-你的网关Key
    api_mode: chat_completions
model:
  provider: cherryai
  default: cherryai-subscription:deepseek-v4.1-flash-1214
```

如果 Hermes 是 Docker 容器跑的，把 `base_url` 里的 `127.0.0.1` 换成 NAS 局域网 IP（见下方 Docker 网络注意事项）。

### 5.2 OpenAI 官方 Python / Node SDK

Python：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://192.168.1.100:23333/v1",  # 换成你的 NAS 地址
    api_key="cs-sk-你的网关Key",
)

resp = client.chat.completions.create(
    model="cherryai-subscription:deepseek-v4.1-flash-1214",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
```

流式调用只要把 `stream=True` 传给 `client.chat.completions.create(...)` 即可。

### 5.3 Anthropic 客户端 / SDK

只有当 `/v1/models` 里对应模型的 `endpoint_type` 为 `anthropic-messages` 时，才适合用只支持 Anthropic Messages 协议的客户端（比如 Claude Code）调用 `/v1/messages`。配置 Base URL 为网关根地址（按客户端要求决定是否带 `/v1`）并填网关 Key。

如果客户端发的是 Anthropic 格式而模型只支持 `openai-chat-completions`：本网关**不会**自动把 Anthropic 请求体翻译成 OpenAI 格式。你可以换支持 `anthropic-messages` 的模型，或让客户端走 OpenAI 兼容模式（`chat_completions`）。

## 6. Docker 网络注意事项

1. **容器里的 `127.0.0.1` 指容器自己**：客户端容器想访问宿主机（NAS）上的网关，`http://127.0.0.1:23333` 一定不通（连的是客户端容器自己的 23333 端口）。
2. **优先直接用 NAS 的局域网 IP**：例如 `http://192.168.1.100:23333/v1`，要求网关宿主端口对局域网开放（绑定 `0.0.0.0` 或 NAS 内网 IP），并且 NAS 防火墙放行该端口。同桥接网络的容器访问宿主机 LAN IP 通常最直观、跨平台都好用。
3. **`host.docker.internal` 在 Linux 上的坑**：Windows / macOS 的 Docker Desktop 默认内置这个域名；纯 Linux Docker Engine 不一定默认解析它。想用它在 Linux 上解析，需要：
   - `docker run` 加 `--add-host=host.docker.internal:host-gateway`；或
   - Compose 加 `extra_hosts: ["host.docker.internal:host-gateway"]`。
4. **同一 Docker 网络直连**：如果客户端和网关放在同一个 Docker 网络（或同一 Compose 项目），可以直接用服务名访问：`http://cherry-gateway:23333/v1`，都不用暴露宿主端口。
5. **网关 `CHERRY_GATEWAY_HOST` 保持 `0.0.0.0`**：容器内部进程必须监听 `0.0.0.0` 端口映射才能进来（默认就是 `0.0.0.0`）；对外是否只允许本机访问，通过宿主机端口映射 `-p 127.0.0.1:23333:23333` 控制，不要靠改容器内 `CHERRY_GATEWAY_HOST` 解决（改成容器内 `127.0.0.1` 会导致所有外部访问连不上）。