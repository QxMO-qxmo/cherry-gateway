# 开发、测试与镜像发布

[返回目录](README.md) · [运行原理与代码架构](architecture.md) · [部署详解](deployment.md)

## 1. 本地运行与开发环境

要求：

- Node.js **>= 20.6**（推荐 Node 22；开发与 CI 测试在 Node 24 也正常通过）。
- **零运行时 npm 依赖**：只用 Node 内置模块（`node:http`、`fetch`、`node:crypto`、`node:fs`、`node:test` 等），clone 下来不用跑 `npm install` 就能直接启动。

直接跑源码：

```bash
git clone https://github.com/QxMO-qxmo/cherry-gateway.git
cd cherry-gateway

# 启动网关（默认命令就是 serve，默认监听 0.0.0.0:23333）
node src/index.js serve

# 本机 CLI 登录（浏览器跳 127.0.0.1 回调时，若服务就在本机可直接接住回调）
node src/index.js login --open
```

本地直跑时默认数据目录是 `./data`（相对于你执行命令时的工作目录），可以用 `CHERRY_GATEWAY_DATA_DIR` 改到别处，避免把测试凭据写进仓库目录（即使写了 `.gitignore` 也会忽略 `/data/`）。

## 2. CLI 命令与参数

入口文件是 `src/index.js`，第一个参数是子命令（默认 `serve`）：

| 命令 | 作用与说明 |
|---|---|
| `node src/index.js serve` | 启动 HTTP 网关。监听 `SIGINT` / `SIGTERM` 优雅退出：停止接收新连接、关闭空闲连接，最多等 3 秒强制断开退出；重复收到信号立即退出（退出码 1） |
| `node src/index.js login` | 发起浏览器授权登录；若已登录会提示加 `--force` 并直接退出 |
| `node src/index.js login --force` | 已登录时强制清除当前会话并重新登录 |
| `node src/index.js login --open` | 尝试自动打开系统浏览器（也可设环境变量 `CHERRY_OPEN_BROWSER=1`）。在无 GUI 的容器/NAS 里手动复制链接即可 |
| `node src/index.js status` | 打印 Cherry 登录状态、账号 ID、API 地址、会话到期时间与可用订阅模型；未登录退出码为 `1` |
| `node src/index.js models` | 打印模型列表（TSV：完整模型 ID、展示名、上下文窗口、capabilities）；未登录退出码为 `1` |
| `node src/index.js logout` | 清除本地 Cherry 会话（保留设备密钥对），退出码 `0` |
| `node src/index.js apikey` | 打印当前生效的完整网关 API Key（如果设置了环境变量 `CHERRY_GATEWAY_API_KEY`，打印的就是它） |

在 Docker 容器里执行（容器 `WORKDIR` 是 `/app`）：

```bash
docker exec -it cherry-gateway node /app/src/index.js <子命令>
```

## 3. 测试

运行：

```bash
npm test
# 等价于：node --test
```

注意：如果手动指定目录参数，Windows 下请用 `node --test` 不带参数让它自动发现 `test/*.test.js`（Node 某些版本对带尾部斜杠的目录参数处理有差异）。

目前共 **23 个测试**，全部使用 `node:test` 内置测试框架，无第三方依赖，覆盖四个层面：

- `test/loginFlow.test.js`（7 个）：
  - `parseCallbackInput` 解析完整 URL、query、路径与纯 code；拒绝错误 `state`、`authorization_id`、`error` 参数和缺失 code。
  - `extractHandoffCode` 接受 `url` / `handoff_code` 字段并校验 pending 状态。
  - `LoginCoordinator`：同码并发兑换合并、异码并发返回 409、旧兑换不清除新 pending 授权、退出/取消防会话复活、过期与缺失 pending 拒绝。
- `test/cloud.test.js`（6 个）：
  - 未登录时 `authenticatedFetch` 抛 `SessionRequiredError` 而非伪造 `Response`。
  - `401 AUTH_REQUIRED` 触发单飞刷新并用同一个 `Idempotency-Key` 重试。
  - 刷新途中来了新会话时，旧刷新的失败不会误清新会话。
  - 非推理控制请求遵守 `controlTimeoutMs` 并合并调用方的取消信号。
  - 未知模型 ID 触发带防抖（5 秒间隔）的强制模型同步。
  - 外部 CLI 写入凭据文件后 `serve` 无需重启自动热加载。
- `test/gateway.test.js`（8 个）：
  - `/healthz` 纯本地不碰上游；`/admin` 静态公开带 CSP；`/admin/*` 接口与回调默认有保护。
  - 路由表校验 `endpoint_type` 并按 OpenAI / Anthropic 协议格式化 404/400。
  - 推理转发剥离模型前缀与客户端认证头，正确传递 Anthropic 头。
  - 会话与上游错误按客户端协议格式返回。
  - 客户端断开中止上游 signal（正常完成不误触发）。
  - 首字节超时返回 504 且格式匹配客户端协议。
  - 超大请求体返回干净 JSON `413`。
  - 管理端登录发起、URL 校验完成登录、登出全流程。
- `test/cli.test.js`（2 个）：
  - 真实拉起子进程跑 `apikey` / `status` / `models` / `logout`，确保不出现运行时导入/引用错误（如漏 import 导致的 `ReferenceError`）。
  - 真实拉起 `serve`（`CHERRY_GATEWAY_PORT=0` 用系统分配的随机端口）：校验启动日志打印掩码 Key 且绝不包含完整 Key、请求 `/healthz` 与带 CSP 的 `/admin` 成功、未授权 `/v1/models` 返回 401、发送退出信号能正常结束进程。

## 4. Dockerfile 说明

镜像基于 `node:22-alpine`：

- 工作目录 `/app`，只复制 `package.json` 和 `src/`（`test`、`.git`、`.env`、`data` 被 `.dockerignore` 或复制规则排除）。
- 默认环境变量：`NODE_ENV=production`、`CHERRY_GATEWAY_DATA_DIR=/data`、`CHERRY_GATEWAY_HOST=0.0.0.0`、`CHERRY_GATEWAY_PORT=23333`。
- 声明 `VOLUME ["/data"]` 和 `EXPOSE 23333`。
- 内置 `HEALTHCHECK`（每 30 秒用 busybox 自带的 `wget` 请求 `http://127.0.0.1:23333/healthz`，启动宽限 10 秒），所以 `docker ps` 里能看到健康状态。
- 启动命令：`node src/index.js serve`。

本地构建并验证（需要本机装了 Docker）：

```bash
docker build -t cherry-gateway:local .
docker run -d --name cg-local -p 127.0.0.1:23333:23333 -v cg-local-data:/data cherry-gateway:local
curl http://127.0.0.1:23333/healthz
docker exec cg-local node /app/src/index.js apikey
```

或者用仓库自带的 Compose 覆盖文件：

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

## 5. GitHub Actions 自动发布镜像到 GHCR

工作流文件：`.github/workflows/docker.yml`。

### 触发条件与权限

- `push` 到 `main` 分支 → 构建并推送 `latest`、`main`、`sha-<短sha>`。
- `push` 形如 `v*` 的 Git 标签（例如 `v0.2.0`）→ 构建并推送版本号标签（`0.2.0`、`v0.2.0`），同时更新 `latest`。
- 向 `main` 提 Pull Request → 只执行多架构 `build`（`push: false`），用来提前验证 Dockerfile 没坏，不往镜像仓库推东西。
- 也可以在 GitHub 网页 **Actions → docker → Run workflow** 手动触发（`workflow_dispatch`）。

安全与实现细节：

- 使用 GitHub 自动注入的 `secrets.GITHUB_TOKEN`（工作流权限声明为 `permissions: contents: read` + `packages: write`），**不需要**额外在仓库里配置 Personal Access Token。
- GHCR 路径要求全小写，工作流里用 Bash `${GITHUB_REPOSITORY,,}` 把 `ghcr.io/<owner>/<repo>` 统一转成小写，避免像 `QxMO-qxmo` 这种带大写字母的账号名导致推送失败。
- 通过 QEMU + Buildx 同时构建 `linux/amd64` 和 `linux/arm64` 两个平台，并合并成一个 multi-arch manifest（支持 gha 缓存加速）。
- 关闭了额外的 provenance / sbom attestation 清单，保持镜像索引干净，兼容性更好。
- 镜像带有 OCI label `org.opencontainers.image.source` 指向源码仓库，所以会自动出现在仓库主页右侧的 Packages 列表里。
- 公开仓库下通过 `GITHUB_TOKEN` 首次推送并关联仓库的包会公开可拉；如果你 fork 后改成推自己的命名空间，发现拉取提示 `unauthorized`，去你账号的 **Packages → 对应包 → Package settings → Change visibility** 确认设为 Public 即可。

### 发布一个新版本的推荐步骤（维护者）

```bash
# 1. 改 package.json 的 version 字段与 CHANGELOG（如果有）后提交代码
#    确保本地测试通过
npm test
git add package.json
git commit -m "feat: ..."
git push origin main

# 2. 打版本标签并推送（标签名以 v 开头，CI 会自动生成不带 v 和带 v 两种镜像 tag）
git tag v0.2.1
git push origin v0.2.1
```

推送后可以在仓库的 **Actions** 页面查看 `docker` 工作流进度；跑完后即可 `docker pull ghcr.io/qxmo-qxmo/cherry-gateway:0.2.1`。