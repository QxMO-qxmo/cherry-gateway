# 部署、升级与配置详解

[返回目录](README.md) · [README 快速开始](../README.md#快速开始) · [安全注意事项](security.md)

## 1. 镜像与标签

官方预构建镜像托管在 GitHub Container Registry（GHCR），公开仓库关联，匿名即可拉取：

```text
ghcr.io/qxmo-qxmo/cherry-gateway
```

支持架构：`linux/amd64`（Intel / AMD CPU 的 NAS、PC、服务器）和 `linux/arm64`（ARM NAS、树莓派等）。`docker pull` 会自动匹配宿主机 CPU 架构。

| 标签 | 更新时机 | 适用场景 |
|---|---|---|
| `latest` | 每次推送 `main` 或推送 `v*` 版本标签时更新 | 想省心跟随最新版（README 默认） |
| `main` | 每次推送 `main` 分支时更新 | 和 `latest` 同步跟踪主干 |
| `0.2.0`、`v0.2.0` | 每次推送形如 `v0.2.0` 的 Git 标签时生成 | 锁定固定版本，生产环境求稳推荐 |
| `sha-<短哈希>` | 每次 CI 构建时按提交生成 | 精确回滚到某次提交对应的镜像 |

## 2. 三种免 clone 部署方式

### 2.1 直接 `docker pull` + `docker run`

最精简的局域网可用启动命令：

```bash
docker pull ghcr.io/qxmo-qxmo/cherry-gateway:latest

docker run -d --name cherry-gateway --restart unless-stopped \
  -p 23333:23333 \
  -v cherry-gateway-data:/data \
  ghcr.io/qxmo-qxmo/cherry-gateway:latest
```

常用可选追加参数：

- `-e CHERRY_GATEWAY_API_KEY=cs-sk-你自己的Key`：固定网关 Key。不设置时自动生成随机 UUID Key 并写入 `/data/api-key.txt`。
  - 注意：一旦通过环境变量指定了 Key，程序直接使用该环境变量值，**不会**写 `/data/api-key.txt`；如果改了环境变量 Key，也会以新环境变量为准。
- `-e CHERRY_CLOUD_ORIGIN=https://cloud.cherryai.com`：如果你用的是国际版 Cherry Cloud 账号（默认是国内版 `https://cloud.cherryai.com.cn`）。
- 固定版本镜像：把 `:latest` 换成 `:0.2.0`。

升级（手动 `docker run` 方式）：

```bash
docker pull ghcr.io/qxmo-qxmo/cherry-gateway:latest
docker rm -f cherry-gateway
# 再执行一遍最初的 docker run 命令（卷名保持一致即可）
```

### 2.2 Docker Compose（推荐用于多参数管理）

不需要 clone 仓库。在任意空目录新建 `docker-compose.yml`（或把仓库根目录的 `docker-compose.yml` 下载下来），然后：

```bash
docker compose up -d                # 首次启动
docker compose pull && docker compose up -d  # 升级镜像并重建容器
docker compose down                 # 停止并移除容器（不加 -v 就不会删命名卷，数据不丢）
```

也可以从 `.env.example` 复制一份 `.env` 放在同目录修改配置：

```bash
# 如果下载了仓库文件（例如 clone 或下载 zip），可以直接：
cp .env.example .env
```

### 2.3 fnOS 图形界面（纯鼠标，不用 SSH）

1. **拉镜像**：打开 fnOS 桌面「Docker」应用 → **镜像仓库** → **添加镜像**（或搜索栏输入完整镜像名），填 `ghcr.io/qxmo-qxmo/cherry-gateway:latest`，等待下载完成。
2. **建容器**：切到 **本地镜像**，找到 `cherry-gateway`，点击 **创建容器**。
3. **基本设置**：容器名称随意（如 `cherry-gateway`），勾选 **自动重启**。
4. **端口映射**：添加一条规则，容器端口 `23333`，本地端口按需填写（见下一节的端口绑定说明）。
5. **存储空间 / 挂载**：添加挂载：
   - 类型选「卷 / Volume」→ 新建卷（或直接挂一个 NAS 本地空文件夹到 `/data`）。
   - **容器内路径必须填 `/data`**。网关的登录会话（`credentials.json`）、自动生成的 API Key（`api-key.txt`）、机器码（`machine-id`）都存在这里。
6. 启动容器后，在浏览器打开 `http://<NAS地址>:23333/admin`。

## 3. 端口绑定怎么选：`127.0.0.1` vs `0.0.0.0`

端口映射左边那串 IP 是**宿主机监听在哪个网卡地址上**，和容器里进程监听的 `0.0.0.0` 是两回事：

| 宿主机端口写法（`docker run -p` 或 Compose `ports`） | NAS 本机原生应用（如 Hermes） | 同一局域网的电脑/手机访问 | 公网直接访问 |
|---|---|---|---|
| `127.0.0.1:23333:23333` | ✅ 可用（`http://127.0.0.1:23333/v1`） | ❌ 连不上（包括电脑浏览器打不开 `/admin`） | ❌ 不可达 |
| `0.0.0.0:23333:23333` 或省略 IP（`23333:23333`） | ✅ 可用 | ✅ 可用（`http://<NAS局域网IP>:23333/...`） | 取决于路由器端口转发/防火墙（**不建议直接暴露公网裸 HTTP**） |

补充技巧：

- 如果绑了 `127.0.0.1`，人在外地的电脑临时想用浏览器开 NAS 上的 `/admin`，用 SSH 本地端口转发即可，不用放开公网：
  ```bash
  ssh -L 23333:127.0.0.1:23333 你的用户名@NAS地址
  # 然后本地浏览器打开 http://127.0.0.1:23333/admin
  ```
- 如果你已经有域名 + HTTPS 反向代理（Nginx、Caddy、fnOS 自带反向代理），宿主机端口保持只绑 `127.0.0.1`，让反代通过 `https://gateway.example.com` 转发到 `http://127.0.0.1:23333` 是更安全的做法。
- 容器的健康检查端口固定探测容器内部的 `23333`（镜像里 `CHERRY_GATEWAY_PORT=23333`）。如果你用 `docker run -e CHERRY_GATEWAY_PORT=...` 改了容器内监听端口，记得同步改 `-p 宿主端口:容器端口` 里的容器端口（Compose 文件默认已固定容器内端口为 `23333`，改 `CHERRY_GATEWAY_PORT` 环境变量只改宿主机侧端口，不会出现这个问题）。

## 4. 数据卷与文件说明

挂载到 `/data` 的目录里会维护三类文件：

| 文件 | 内容 | 权限/注意事项 |
|---|---|---|
| `credentials.json` | 设备公私钥（Ed25519）与 Cherry 会话 Token | 写入权限 `0600`，**绝不外发、不提交 Git** |
| `api-key.txt` | 自动生成的网关 API Key（`cs-sk-<uuid>`） | 权限 `0600`；仅在未设置 `CHERRY_GATEWAY_API_KEY` 时创建/读取 |
| `machine-id` | 当系统无 `/etc/machine-id` 时自动生成的稳定机器标识 | 正常保留即可，删除后下次启动会生成新标识 |

数据卷说明：

- 命名卷（如 `cherry-gateway-data`）或指定宿主路径绑定挂载（bind mount，如 `/vol1/docker/cherry-gateway/data`）都可以。
- **不推荐省略 `/data` 挂载**。虽然 `Dockerfile` 声明了 `VOLUME ["/data"]`（不挂也会建匿名卷），但匿名卷在 `docker compose pull && docker compose up -d` 重建容器时会换成新的空卷，导致看起来像“升级后掉登录、API Key 变了”。
- 把 `/data` 映射到 NAS 文件夹的好处是方便在 fnOS 文件管理器里直接看到文件、做快照或备份；`0600` 权限在非 root 容器用户或部分 Windows 挂载盘上行为取决于文件系统，Linux NAS 上为 `0600`。

### 备份与迁移 `/data`

最简单的备份（利用镜像或任意带 `tar` 的镜像）：

```bash
docker run --rm -v cherry-gateway-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/cherry-gateway-data-backup.tar.gz -C /data .
```

恢复到新机器（先启动一次让卷创建好并停掉，或手动建同名卷再导入）：

```bash
docker volume create cherry-gateway-data
docker run --rm -v cherry-gateway-data:/data -v "$PWD":/backup alpine \
  sh -c "cd /data && tar xzf /backup/cherry-gateway-data-backup.tar.gz"
# 然后启动容器
```

注意：`credentials.json` 同时绑定了设备密钥和机器码相关派生值。整机迁移（连数据卷目录一起搬）是最稳的迁移方式。

## 5. 国内网络拉取 `ghcr.io` 慢或失败的解决办法

`ghcr.io` 在国内部分宽带/机房直连可能很慢或超时。

### 办法 A：给 Docker 配代理或镜像加速

- fnOS：在「Docker → 设置」里配置网络代理或镜像加速地址，保存后重试拉取。
- 普通 Linux Docker：配置 `/etc/docker/daemon.json` 的代理或 `registry-mirrors` 后 `sudo systemctl restart docker`（修改代理 `systemd` drop-in 更可靠，具体以所用系统为准）。

### 办法 B：中转搬运（NAS 完全拉不动，但另一台电脑能拉）

在能正常访问 `ghcr.io` 的电脑上下载并导出对应架构的镜像包：

```bash
# Intel/AMD 的 NAS：
docker pull --platform linux/amd64 ghcr.io/qxmo-qxmo/cherry-gateway:latest
docker save ghcr.io/qxmo-qxmo/cherry-gateway:latest | gzip > cherry-gateway-amd64.tar.gz

# ARM 的 NAS（树莓派、ARM 架构 NAS）：
# docker pull --platform linux/arm64 ghcr.io/qxmo-qxmo/cherry-gateway:latest
# docker save ghcr.io/qxmo-qxmo/cherry-gateway:latest | gzip > cherry-gateway-arm64.tar.gz
```

把压缩包传到 NAS，在 NAS 上导入：

```bash
gunzip -c cherry-gateway-amd64.tar.gz | docker load
docker image ls | grep cherry-gateway
# 检查输出的 REPOSITORY 是 ghcr.io/qxmo-qxmo/cherry-gateway，之后正常 docker run / compose up -d 即可
# 如果之前 compose 配了拉取策略，离线导入后直接用 docker compose up -d（不要带 --pull always）即可
```

### 办法 C：换镜像名指向自己的镜像仓库

如果你有国内云厂商的镜像仓库（例如阿里云容器镜像服务 ACR 个人版），可以在能拉 GHCR 的机器上重新打 tag 并推上去，然后：

- Compose 方式：在 `.env` 中设置 `CHERRY_GATEWAY_IMAGE=registry.cn-hangzhou.aliyuncs.com/你的命名空间/cherry-gateway:latest`。
- 纯 `docker run` 方式：直接 pull 和 run 你自己的镜像地址（镜像内的启动命令和环境变量完全一样）。

## 6. 回滚版本

如果新版本不兼容，Compose 用户改 `.env`（或 YAML）指定旧版本 tag 后重建即可：

```bash
# .env 里写 CHERRY_GATEWAY_IMAGE=ghcr.io/qxmo-qxmo/cherry-gateway:0.2.0
docker compose up -d
```

## 7. 源码本地构建（开发者）

只有需要改代码、跑没发布的提交时才用：

```bash
git clone https://github.com/QxMO-qxmo/cherry-gateway.git
cd cherry-gateway
cp .env.example .env

# 同时指定默认 compose 和 build 覆盖文件，使用本地 Dockerfile 构建镜像 cherry-gateway:local
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

仓库根目录的 `docker-compose.yml` 不包含 `build:`，因此单独拷走这个文件也能直接用预构建镜像启动。

## 8. 环境变量全表

### 进程环境变量（容器内 / Node 进程）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CHERRY_GATEWAY_HOST` | `0.0.0.0` | 进程监听地址。容器内保持 `0.0.0.0`，靠宿主机端口映射控制暴露范围；本机直跑想只限本机可设 `127.0.0.1` |
| `CHERRY_GATEWAY_PORT` | `23333` | 进程监听端口（支持 `0` 让系统自动分配空闲端口，仅推荐测试场景） |
| `CHERRY_GATEWAY_DATA_DIR` | `./data`（镜像内 `/data`） | 凭据、`api-key.txt`、`machine-id` 的存放目录 |
| `CHERRY_GATEWAY_API_KEY` | 自动生成 | 固定网关 API Key。非空时优先生效且不写 `api-key.txt` |
| `CHERRY_CLOUD_ORIGIN` | `https://cloud.cherryai.com.cn` | Cherry Cloud 地址；国际版填 `https://cloud.cherryai.com` |
| `CHERRY_GATEWAY_MODEL_PREFIX` | `cherryai-subscription:` | `/v1/models` 返回模型 ID 的前缀；请求裸 ID 同样兼容 |
| `CHERRY_CLIENT_VERSION` | `2.2.9` | 登录与请求携带的 Cherry Studio 客户端版本号；上游强升返回 `426` 时改这里 |
| `CHERRY_GATEWAY_MAX_BODY_BYTES` | `67108864`（64MB） | 允许的最大请求体字节数，超限返回 `413` |
| `CHERRY_CLOUD_CONTROL_TIMEOUT_MS` | `30000` | 登录、刷新 Token、拉取模型/账号等非推理请求的超时（毫秒） |
| `CHERRY_GATEWAY_MODEL_CACHE_TTL_MS` | `60000` | 可用模型列表缓存时间（毫秒） |
| `CHERRY_GATEWAY_INFERENCE_FIRST_BYTE_TIMEOUT_MS` | `120000` | 推理请求等待上游响应头的超时（毫秒）；响应头到达后即取消该计时，不影响后续长流 |
| `CHERRY_GATEWAY_PUBLIC_CALLBACK` | `false` | 是否开启无 API Key 的 `GET /cloud-auth/callback` 路由（详见登录详解） |
| `CHERRY_GATEWAY_ACCESS_LOG` | `true` | 是否输出请求访问日志（只记录不含 query 的路径） |
| `CHERRY_GATEWAY_PRINT_API_KEY` | `false` | 启动时是否明文打印完整 API Key（默认打印掩码） |
| `CHERRY_MACHINE_ID` | 自动检测 | 覆盖机器 ID（32 位 hex），用于派生 `machine_code` |
| `CHERRY_OPEN_BROWSER` | 未设置 | 设为 `1` 时 `login` 命令等同于加了 `--open`，尝试自动打开系统浏览器 |
| `CHERRY_GATEWAY_LOG` | `info` | 日志级别：`debug` / `info` / `warn` / `error` |

### Compose 专用变量（只在 `docker compose` 解析 YAML 时使用，不进容器）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CHERRY_BIND_HOST` | `127.0.0.1` | 宿主机端口绑定的 IP。改为 `0.0.0.0` 开放局域网访问 |
| `CHERRY_GATEWAY_IMAGE` | `ghcr.io/qxmo-qxmo/cherry-gateway:latest` | 指定拉取的镜像名（可换成固定版本 tag 或自建镜像仓库地址） |
| `CHERRY_GATEWAY_PORT` | `23333` | Compose 下映射的**宿主机端口**（仓库 `docker-compose.yml` 里容器内固定监听 `23333`） |