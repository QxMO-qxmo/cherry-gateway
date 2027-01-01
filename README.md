# cherry-gateway

把 Cherry 订阅（Cherry Plus / Cherry Cloud）额度以 **OpenAI 兼容** 与 **Anthropic 兼容** 的本地 HTTP API 暴露出来的无头网关。

> *A tiny, zero-dependency headless gateway that reuses a Cherry Plus (Cherry Cloud) subscription session to serve OpenAI-compatible and Anthropic-compatible endpoints. Designed for NAS (including fnOS), Docker, and always-on servers.*

## 运行原理：它是 Cherry Studio 吗？

**不是部署了一个完整的 Cherry Studio，也不需要运行 Electron。** 这个项目做的是把 Cherry Studio 桌面端连接 Cherry Cloud 的能力抽成独立服务：

- **复用桌面端协议**：浏览器 PKCE 授权登录 Cherry 账号 → 获得会话 Token → 使用本地 Ed25519 设备密钥生成 `cherry-device-signature-v2` 请求签名 → 请求 `cloud.cherryai.com.cn`（或国际版 `cloud.cherryai.com`）。
- **本机起 HTTP 网关**：对外提供标准 `/v1/models`、`/v1/chat/completions`（OpenAI 协议）和 `/v1/messages`、`/v1/messages/count_tokens`（Anthropic 协议）接口，用本地生成的 `cs-sk-...` API Key 做鉴权。
- **模型与额度透传**：可用模型和调用额度完全由 Cherry Cloud 按你的账号权益计算。网关本身不做模型推理，也不做 OpenAI ↔ Anthropic 的协议格式转换，只做透传和必要的错误格式规范化。

```text
Hermes / OpenAI SDK / 其他客户端
        │  OpenAI (/v1/chat/completions) 或 Anthropic (/v1/messages)
        │  Authorization: Bearer cs-sk-... (本地网关 Key)
        ▼
┌─────────────────────────────────────────────┐
│ cherry-gateway (Node.js 原生 http/fetch)     │
│ • 本地 API Key 鉴权 + /admin 管理页          │
│ • 模型权限与 endpoint_type 校验              │
│ • Ed25519 设备签名 + Token 自动刷新/单飞     │
│ • SSE 流式透传 + 客户端断开自动取消上游      │
└─────────────────────────────────────────────┘
        │  签名请求 + Bearer (Cherry 会话 Token)
        ▼
   Cherry Cloud (cloud.cherryai.com.cn / .com)
```

### 特点

- **零运行时 npm 依赖**：只用 Node.js 内置模块（`node:http`、`fetch`、`node:crypto`），`npm install` 都不用跑。
- **轻量**：容器内存常驻通常几十 MB，非常适合 512MB 内存限制的 NAS 容器。
- **可靠**：Token 并发刷新单飞去重、401 重试保持同一个 `Idempotency-Key`、客户端断开立即取消上游推理（不白烧额度）、凭据原子写入（`0600`）。
- **自带 Web 管理页**：内置 `/admin` 页面（纯内嵌 HTML，无外部 CDN），浏览器里就能登录 Cherry、查看状态和复制模型名。

> **免责声明（必读）**
> - 本项目是**非官方社区工具**，与 Cherry Studio / CherryAI 官方没有任何隶属或背书关系。
> - 内部复用了 Cherry Studio 桌面客户端公开的客户端标识与签名协议；上游一旦调整协议、关闭接口或变更账号策略，本工具可能随时失效。
> - 请自行评估并遵守 Cherry 的服务条款，额度消耗、账号风控等风险由使用者自行承担。

---

## 快速开始

官方已发布预构建镜像 `ghcr.io/qxmo-qxmo/cherry-gateway`（支持 `linux/amd64` 和 `linux/arm64`）。**日常使用不需要 clone 仓库，也不需要本地编译。**

镜像标签说明：默认使用 `latest`；想锁定固定版本可用 `0.2.0` 或 `v0.2.0`（每次推送 `v*` 标签会自动发布对应版本镜像）。想改用 Docker Hub 或国内镜像仓库，可在 `.env` 里设置 `CHERRY_GATEWAY_IMAGE`。

### 方式一：直接 `docker pull` + `docker run`（命令行最快）

```bash
docker pull ghcr.io/qxmo-qxmo/cherry-gateway:latest

docker run -d --name cherry-gateway --restart unless-stopped \
  -p 23333:23333 \
  -v cherry-gateway-data:/data \
  ghcr.io/qxmo-qxmo/cherry-gateway:latest
```

- 只允许 NAS 本机应用（例如原生运行的 Hermes）调用、不想对局域网开放：把 `-p 23333:23333` 改成 `-p 127.0.0.1:23333:23333`（此时电脑浏览器直接访问不到 `/admin`，需要走 SSH 隧道）。
- 想固定网关 API Key：加 `-e CHERRY_GATEWAY_API_KEY=cs-sk-你想要的Key`；不加则自动生成。

启动后查看自动生成的 API Key：

```bash
docker exec cherry-gateway cat /data/api-key.txt
# 或：docker exec cherry-gateway node /app/src/index.js apikey
```

升级镜像（登录凭据在命名卷 `cherry-gateway-data` 里，删旧容器重建不会丢登录状态）：

```bash
docker pull ghcr.io/qxmo-qxmo/cherry-gateway:latest
docker rm -f cherry-gateway
# 再次执行上面的 docker run 命令即可
```

### 方式二：fnOS / NAS 图形界面拉镜像（纯鼠标操作）

1. 打开 fnOS **Docker → 镜像仓库 → 添加镜像**（或本地镜像页的下载入口），镜像名填：
   `ghcr.io/qxmo-qxmo/cherry-gateway:latest`
2. 拉取完成后进入 **本地镜像**，选中 `cherry-gateway` 点 **创建容器**：
   - **端口**：本地端口 `23333` 映射到容器端口 `23333`（只允许本机访问则本地端口填 `127.0.0.1:23333`）。
   - **存储 / 挂载**：选一个 NAS 上的空目录（如 `/vol1/docker/cherry-gateway`）映射到容器目录 `/data`，或添加一个卷（Volume）挂到 `/data`。**登录凭据和 API Key 都保存在 `/data`，务必持久化**。
   - 勾选 **自动重启**，环境变量默认即可（可选加 `CHERRY_GATEWAY_API_KEY` 固定 Key）。
3. 启动容器，浏览器打开 `http://<NAS地址>:23333/admin`，粘贴 API Key 后按下方「登录 Cherry 账号」完成授权。

### 方式三：Docker Compose（免 clone，一行更新）

在任意空目录新建 `docker-compose.yml`（也可以直接下载仓库根目录的同名文件），内容如下：

```yaml
services:
  cherry-gateway:
    image: ${CHERRY_GATEWAY_IMAGE:-ghcr.io/qxmo-qxmo/cherry-gateway:latest}
    container_name: cherry-gateway
    restart: unless-stopped
    ports:
      - "${CHERRY_BIND_HOST:-127.0.0.1}:${CHERRY_GATEWAY_PORT:-23333}:23333"
    environment:
      CHERRY_GATEWAY_DATA_DIR: /data
      CHERRY_GATEWAY_HOST: 0.0.0.0
      CHERRY_GATEWAY_PORT: "23333"
      CHERRY_GATEWAY_API_KEY: ${CHERRY_GATEWAY_API_KEY:-}
      CHERRY_CLOUD_ORIGIN: ${CHERRY_CLOUD_ORIGIN:-https://cloud.cherryai.com.cn}
      CHERRY_CLIENT_VERSION: ${CHERRY_CLIENT_VERSION:-2.2.9}
      CHERRY_GATEWAY_PUBLIC_CALLBACK: ${CHERRY_GATEWAY_PUBLIC_CALLBACK:-0}
    volumes:
      - cherry-gateway-data:/data

volumes:
  cherry-gateway-data:
```

也可以在 fnOS 的 **Docker → Compose → 新建项目** 里直接粘贴上面的 YAML。

```bash
# 启动
docker compose up -d

# 升级（拉新镜像并重建）
docker compose pull && docker compose up -d

# 查看自动生成的 API Key
docker compose exec cherry-gateway cat /data/api-key.txt
```

> **端口绑定说明**：`docker-compose.yml` 默认绑在 `127.0.0.1`（安全默认，只允许 NAS 本机访问）。想在电脑浏览器打开 `/admin` 或让局域网其他设备调用，把 `.env`（或 Compose 项目环境变量）里的 `CHERRY_BIND_HOST` 改为 `0.0.0.0`，然后 `docker compose up -d` 生效。

### 方式四：从源码构建 / 本地运行（开发者）

只有想改代码或调试时才需要 clone 仓库：

```bash
git clone https://github.com/QxMO-qxmo/cherry-gateway.git
cd cherry-gateway
cp .env.example .env

# 本地源码构建并启动（通过覆盖文件把默认预构建镜像换成本地构建）
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

也可以不装任何依赖直接用 Node 运行（Node.js >= 20.6，推荐 Node 22）：

```bash
node src/index.js login   # 按提示在浏览器授权，若 127.0.0.1 回调打不开则复制地址栏完整 URL 回车粘贴
node src/index.js serve   # 启动网关，默认 http://0.0.0.0:23333/v1
```

### 国内网络拉取 `ghcr.io` 慢 / 失败怎么办

- **配置代理或镜像加速**：在 fnOS **Docker → 设置** 中配置代理 / 镜像加速地址，或用已经拉好镜像的机器导出镜像包离线导入。
- **离线导入镜像**（NAS 连不上镜像仓库时最稳）：找一台能访问 `ghcr.io` 且有 Docker 的电脑执行：
  ```bash
  docker pull --platform linux/amd64 ghcr.io/qxmo-qxmo/cherry-gateway:latest
  docker save ghcr.io/qxmo-qxmo/cherry-gateway:latest | gzip > cherry-gateway-amd64.tar.gz
  ```
  把 `cherry-gateway-amd64.tar.gz` 上传到 NAS，执行 `gunzip -c cherry-gateway-amd64.tar.gz | docker load`，然后在 fnOS **本地镜像**里就能看到这个镜像并直接创建容器。（ARM 处理器的 NAS 把 `linux/amd64` 换成 `linux/arm64`。）

---
## 登录 Cherry 账号（3 种方式，任选其一）

### 1. Web 管理页（最省心，无需重启容器）

1. 浏览器打开 `http://<网关地址>:23333/admin`。
2. 在“连接认证”里粘贴网关 API Key（`cs-sk-...`），点击 **保存并连接**。
3. 在“浏览器授权登录”里点击 **开始授权**，再点 **在新窗口打开授权页** 登录并确认 Cherry 账号。
4. 浏览器最后会跳转到 `http://127.0.0.1:xxxx/cloud-auth/callback?authorization_id=...&handoff_code=...`——**页面提示打不开、无法访问是正常的**。
5. 复制浏览器**地址栏里的完整 URL**，粘贴回管理页的文本框，点击 **完成登录**。

登录凭据保存在数据目录 `credentials.json`（权限 `0600`），容器重启后自动恢复，Access Token 快过期时会自动刷新。

### 2. HTTP 管理 API（适合脚本 / 远程调用）

所有 `/admin/*` 接口都要求 `Authorization: Bearer <网关 API Key>`：

```bash
# 1. 发起授权，拿到 authorization_url
curl -X POST http://127.0.0.1:23333/admin/login/start \
  -H "Authorization: Bearer $GATEWAY_KEY" -H "Content-Type: application/json" -d "{}"

# 2. 浏览器授权后，把回调完整 URL POST 回来
curl -X POST http://127.0.0.1:23333/admin/login/complete \
  -H "Authorization: Bearer $GATEWAY_KEY" -H "Content-Type: application/json" \
  -d '{"url":"http://127.0.0.1:xxxxx/cloud-auth/callback?...&handoff_code=..."}'
```

### 3. CLI 命令

```bash
node src/index.js login --force   # 如果已登录，--force 强制重新登录
```

Docker 里执行 `docker compose exec cherry-gateway node src/index.js login` 也可以：写入 `/data/credentials.json` 后，**正在运行的 `serve` 进程会在 5 秒内自动热加载新凭据**，不需要重启容器。

---

## 客户端接入

- **Base URL**：`http://<NAS 或服务器地址>:23333/v1`
- **API Key**：网关的 `cs-sk-...`（**不是你的 Cherry 账号密码，也不是上游 Token**）
- **模型名**：默认带前缀 `cherryai-subscription:<model_id>`（可通过 `CHERRY_GATEWAY_MODEL_PREFIX` 修改），以 `GET /v1/models` 或管理页列表为准。不带前缀的裸模型 ID 网关同样识别。

### 接入 Hermes 示例

如果 Hermes 以**原生应用**方式运行在同一台 NAS 上，且网关映射了 `127.0.0.1:23333`：

```yaml
providers:
  cherryai:
    base_url: http://127.0.0.1:23333/v1
    api_key: cs-sk-你的网关Key
    api_mode: chat_completions
model:
  provider: cherryai
  default: cherryai-subscription:deepseek-v4.1-flash-1214 # 以你账号 /v1/models 实际返回为准
```

> 如果客户端（如 Hermes）本身也运行在 **Docker 容器**里，容器内的 `127.0.0.1` 指的是它自己的容器，请改成 `http://host.docker.internal:23333/v1` 或 NAS 的局域网 IP。

### OpenAI vs Anthropic 接口说明

| 接口 | 协议 | 说明 |
|---|---|---|
| `GET /v1/models` | OpenAI | 返回当前账号有权益调用的模型列表（默认缓存 60s，单飞去重） |
| `POST /v1/chat/completions` | OpenAI | 支持流式 SSE 与非流式透传，仅允许 `endpoint_type = openai-chat-completions` 的模型 |
| `POST /v1/messages` | Anthropic | 透传到上游 Anthropic Messages 接口，仅允许 `endpoint_type = anthropic-messages` 的模型 |
| `POST /v1/messages/count_tokens` | Anthropic | 同上，透传 token 计数接口 |

**注意**：网关**不做跨协议转换**。当前 Cherry 订阅目录里的模型大多是 `openai-chat-completions` 类型，因此对它们调用 `/v1/messages` 会返回清晰的 `400 model_endpoint_mismatch` 错误，请使用 OpenAI 兼容客户端连接。

---

## 管理接口一览

除标注公开的接口外，`/admin/*` 均需携带网关 API Key。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/healthz` | 公开 | 纯本地存活探针（不请求上游，适合 Docker healthcheck） |
| GET | `/admin` | 页面公开（接口需 Key） | Web 管理页（HTML 本身不含任何凭据） |
| GET | `/admin/status` | API Key | 登录状态、账号、会话到期时间、可用模型 |
| POST | `/admin/login/start` | API Key | 创建授权，返回 `authorization_url` 和 `expires_at` |
| POST | `/admin/login/complete` | API Key | 提交 `{"url": "<回调链接>"}` 或 `{"handoff_code": "..."}` 完成登录 |
| POST | `/admin/logout` | API Key | 清除当前会话 Token（保留设备密钥，避免重复注册设备） |
| GET | `/v1/models` | API Key | 模型列表 |
| POST | `/v1/chat/completions` | API Key | OpenAI 聊天补全 |
| POST | `/v1/messages` | API Key | Anthropic 消息 |

`/cloud-auth/callback`（无鉴权 GET 回调端点）**默认关闭**（返回 404）。只有当你明确让浏览器直接跳转到网关端口时才需要设置 `CHERRY_GATEWAY_PUBLIC_CALLBACK=1` 开启。日常使用 `/admin` 粘贴链接即可，更安全。

---

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CHERRY_GATEWAY_IMAGE` | `ghcr.io/qxmo-qxmo/cherry-gateway:latest` | 仅用于 `docker-compose.yml`：指定要拉取的镜像（可改为 Docker Hub 或国内镜像仓库地址） |
| `CHERRY_GATEWAY_HOST` | `0.0.0.0` | 进程监听地址（容器内保持 `0.0.0.0`，通过端口映射控制暴露范围） |
| `CHERRY_GATEWAY_PORT` | `23333` | 进程监听端口 |
| `CHERRY_GATEWAY_DATA_DIR` | `./data`（容器内 `/data`） | 凭据、`api-key.txt`、`machine-id` 存放目录 |
| `CHERRY_GATEWAY_API_KEY` | 自动生成 | 本地网关 API Key；不设置时自动生成 `cs-sk-...` 写入数据目录 |
| `CHERRY_CLOUD_ORIGIN` | `https://cloud.cherryai.com.cn` | 国内版 Cherry Cloud 地址；国际版用 `https://cloud.cherryai.com` |
| `CHERRY_GATEWAY_MODEL_PREFIX` | `cherryai-subscription:` | 对外模型名前缀 |
| `CHERRY_CLIENT_VERSION` | `2.2.9` | 登录/请求携带的 Cherry Studio 客户端版本号 |
| `CHERRY_GATEWAY_MAX_BODY_BYTES` | `67108864`（64MB） | 最大请求体字节数，超限返回 `413` |
| `CHERRY_CLOUD_CONTROL_TIMEOUT_MS` | `30000` | 登录、刷新 Token、拉取账号/模型列表的控制面超时（毫秒） |
| `CHERRY_GATEWAY_MODEL_CACHE_TTL_MS` | `60000` | 模型权益列表缓存时间（毫秒） |
| `CHERRY_GATEWAY_INFERENCE_FIRST_BYTE_TIMEOUT_MS` | `120000` | 推理请求等待上游响应头的首字节超时（毫秒），流开始后会取消此计时器 |
| `CHERRY_GATEWAY_PUBLIC_CALLBACK` | `false` | 是否开启无鉴权的 `GET /cloud-auth/callback` 路由 |
| `CHERRY_GATEWAY_ACCESS_LOG` | `true` | 是否打印请求访问日志（只记录路径，不记录 query，避免泄露回调 code） |
| `CHERRY_GATEWAY_PRINT_API_KEY` | `false` | 启动日志是否明文打印完整 API Key（默认只打印掩码） |
| `CHERRY_MACHINE_ID` | 自动获取 | 覆盖机器 ID（需为 32 位 hex），用于派生设备机器码 |
| `CHERRY_GATEWAY_LOG` | `info` | 日志级别：`debug` / `info` / `warn` / `error` |

### 常见问题

- **登录或请求报 `426` / `CLIENT_VERSION_UNSUPPORTED`**：Cherry Cloud 要求升级客户端版本。把环境变量 `CHERRY_CLIENT_VERSION` 改成当前官方 Cherry Studio 最新版本号，重启网关。
- **调用返回 `401 session_required` / `session_expired`**：Cherry 登录会话已失效或被吊销，到 `/admin` 重新授权登录即可（Token 刷新失败但非会话失效时网关会返回 `502 refresh_failed` 供客户端重试）。
- **返回 `429` 且 `cherry-error-code: QUOTA_EXHAUSTED`**：账号订阅额度耗尽，额度由 Cherry 服务端控制，网关会自动失效本地模型缓存并透传 `429` 和 `retry-after`。

---

## CLI 命令

```bash
node src/index.js serve              # 启动网关服务（默认命令）
node src/index.js login [--force]    # 终端登录（--open 尝试自动打开浏览器）
node src/index.js status             # 查看登录状态与模型
node src/index.js models             # 打印模型列表
node src/index.js logout             # 清除登录会话（保留设备密钥）
node src/index.js apikey             # 打印完整网关 API Key
```

---

## 安全建议

1. **API Key 与 `data/` 目录是最高机密**：`credentials.json` 里有你的 Cherry 会话 Token 和设备私钥，**切勿提交到 Git 或分享**（仓库 `.gitignore` 和 `.dockerignore` 已默认排除 `data`）。
2. **最小化端口暴露**：仅本机使用就用 `CHERRY_BIND_HOST=127.0.0.1`；局域网使用设 `0.0.0.0` 并确保强 API Key。
3. **不要直接把裸 HTTP 暴露到公网**：跨公网访问请用 **Tailscale / WireGuard**，或在前面套一层 **HTTPS 反向代理**（Nginx、Caddy、fnOS 反向代理等），否则 `Authorization` 头会明文传输。
4. **网关本身没有多用户隔离**：拿到网关 API Key 的人可以调用模型，也可以操作 `/admin/login/*` 和 `/admin/logout`。不要把它当成公开多租户服务分发。

## 开发与测试

项目零依赖，测试使用 Node.js 内置的 `node:test`：

```bash
npm test
```

## License

[MIT](LICENSE)

本项目与 Cherry Studio / CherryAI 官方无关。“Cherry”、“Cherry Studio” 及相关名称归其权利人所有。