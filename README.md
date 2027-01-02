# cherry-gateway

把 Cherry 订阅（Cherry Plus / Cherry Cloud）额度以 **OpenAI 兼容** 与 **Anthropic 兼容** 接口暴露的本地无头网关。

> **非官方社区工具**，与 Cherry Studio / CherryAI 无隶属或背书关系。复用桌面端公开的客户端标识与签名协议，上游协议变更可能随时失效。请自行遵守 Cherry 服务条款，额度消耗与账号风控风险自负。

## 所以这到底是干啥的

- 上面那一大段都是ai写的，现在由本人细细道来

我一直用cherrystudio做开发，cherrystudio有个很牛逼的[订阅套餐](https://cloud.cherryai.com.cn/)，每月19.9元可以有60块deepseek v4.1 flash的额度使用，后来变成80块，现在是100块，在加上当时推出的限时优惠首月9.9——卧槽这谁不心动啊

deepseek这种模型虽然写程序~~一般般~~（也没有一般到拿去吧）但是拿来整理文件干点轻度任务还是足够的——或者像我这样，我有一台自己搭建的飞牛nas，上面部署了一个harness，用来帮我管理文件管理nas或者完成一些轻度任务什么的，完全足够了

但是cherrystudio这个套餐只能在他们自己的软件上面登录cherrystudio的账号使用，想要在其他agent上面使用这个东西只能用到他们的软件内的[统一网关](https://cherryai.com.cn/resources/articles/cherry-plus-gateway)功能，在自己的工作电脑上面使用其他agent还好说，直接装他们的软件就可以了，但如果在飞牛或者给某些设备来说，虽然cherrystudio确实有linux版，但是你说在服务器上面部署一个我用不到的东西是否有点多余了呢？虽然也可以用我的电脑内网共享，但是我要是带走我的电脑出去了呢

所以这个东西的想法就出来了，我能不能写个程序（反正cherrystudio是开源的），把用户登录和统一网关这两个东西扒拉出来，当成部署一个小的网关服务，这样就能给其他agent也能接入cherrystudio的订阅套餐了

## 软件形式

docker是最简单最熟悉的了，因为当前在飞牛上我又懒得写其他东西，同样因为是docker，所以理论上你可以在任何linux服务器上面部署，包括你的软路由，这样甚至可以给一个网络内的其他工具使用

甚至理论上它是全平台的毕竟docker这种东西也是可以全平台部署，如果以后用这玩意的人多了我再考虑做其他平台的把它做成一个软件比如飞牛 .fpk 应用包，mac或者win上面一个单独的软件

## 详细文档（Wiki）

原理、环境变量、踩坑排查、安全细节这些长篇内容单独放在 GitHub Wiki 里了，按需翻阅（也可以直接点仓库顶部的 **Wiki** 标签进来）：

- [Wiki 首页 / 目录](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Home)
- [运行原理与代码架构](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Architecture)：怎么把登录和统一网关从 Cherry Studio 里拆出来、签名与 Token 刷新、模块职责
- [部署、升级与配置详解](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Deployment)：fnOS 图形界面步骤、端口绑定选择、国内拉取加速与离线导入、备份回滚、全部环境变量
- [登录与鉴权详解](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Authentication)：三种登录方式细节、重登与并发安全机制、`/cloud-auth/callback` 说明
- [API 接口与客户端接入详解](https://github.com/QxMO-qxmo/cherry-gateway/wiki/API-Reference)：全部路由、OpenAI/Anthropic 错误格式差异、SDK 与 Docker 网络接入
- [常见问题排查](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Troubleshooting)：按状态码与错误码对照查原因和解决办法
- [安全注意事项](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Security)：`/data` 里的机密文件、端口暴露与公网 HTTPS 建议
- [开发、测试与镜像发布](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Development)：本地跑源码、CLI 参数、测试覆盖、GitHub Actions 自动发镜像

---

## 快速开始

预构建镜像 `ghcr.io/qxmo-qxmo/cherry-gateway`（`linux/amd64` + `linux/arm64`）。日常无需 clone 仓库。

```bash
docker pull ghcr.io/qxmo-qxmo/cherry-gateway:latest

docker run -d --name cherry-gateway --restart unless-stopped \
  -p 127.0.0.1:23333:23333 \
  -v cherry-gateway-data:/data \
  ghcr.io/qxmo-qxmo/cherry-gateway:latest
```

- 只允许本机调用用 `127.0.0.1`；局域网访问改成 `0.0.0.0`（此时浏览器直接访问 `/admin`）
- 固定 API Key：加 `-e CHERRY_GATEWAY_API_KEY=cs-sk-你的Key`，否则自动生成
- 查看 Key：用自动生成的 Key 时运行 `docker exec cherry-gateway cat /data/api-key.txt`（如果自己用 `CHERRY_GATEWAY_API_KEY` 手动指定了 Key，程序不会写这个文件，以你自己设置的为准；随时可以跑 `docker exec cherry-gateway node /app/src/index.js apikey` 打印当前生效的 Key）

**Docker Compose**（在任意空目录新建 `docker-compose.yml`）：

```yaml
services:
  cherry-gateway:
    image: ghcr.io/qxmo-qxmo/cherry-gateway:latest
    container_name: cherry-gateway
    restart: unless-stopped
    ports:
      - "127.0.0.1:23333:23333"    #我是给同一台机器上用才写的127，给其他机器用写四个0
    environment:
      CHERRY_GATEWAY_DATA_DIR: /data
      CHERRY_GATEWAY_HOST: 0.0.0.0
      CHERRY_GATEWAY_PORT: "23333"
      CHERRY_GATEWAY_API_KEY: ""          # 留空自动生成
      CHERRY_CLOUD_ORIGIN: https://cloud.cherryai.com.cn  # 国际版改成 https://cloud.cherryai.com
    volumes:
      - cherry-gateway-data:/data     #持久化卷（建议留着，不做的话升级重建容器会换新匿名卷导致掉登录）
volumes:
  cherry-gateway-data:
```

`docker compose up -d` 启动，`docker compose pull && docker compose up -d` 升级。fnOS 的 **Docker → Compose → 新建项目** 里直接粘贴即可。

> 升级不会丢登录状态（凭据存在 `/data` 卷里）。

**国内网络拉取慢**：在 fnOS **Docker → 设置** 配代理/镜像加速；或在一台能访问 ghcr.io 的机器 `docker save` 导出后上传 NAS `docker load`。

## 登录 Cherry 账号

**Web 管理页（推荐）**：

1. 打开 `http://<网关地址>:23333/admin`
2. 粘贴网关 API Key（`cs-sk-...`）→ **保存并连接**
3. 点 **开始授权** → **在新窗口打开授权页** 登录 Cherry
4. 浏览器最后会跳到 `http://127.0.0.1:xxxx/cloud-auth/callback?...`，**打不开是正常的**
5. 复制**地址栏完整 URL** 粘回管理页 → **完成登录**

凭据保存在 `/data/credentials.json`（`0600`），Token 过期自动刷新。

**CLI**（容器内执行，运行中的 `serve` 约 5 秒内自动热加载；下面加了 `--force`，首次登录或已登录后想重新登录都能直接跑，不想强制重登去掉即可）：

```bash
docker exec -it cherry-gateway node /app/src/index.js login --force
```

**HTTP 管理 API**（`/admin/*` 均需 `Authorization: Bearer <网关 Key>`）：

```bash
curl -X POST http://127.0.0.1:23333/admin/login/start \
  -H "Authorization: Bearer $GATEWAY_KEY" -H "Content-Type: application/json" -d "{}"

curl -X POST http://127.0.0.1:23333/admin/login/complete \
  -H "Authorization: Bearer $GATEWAY_KEY" -H "Content-Type: application/json" \
  -d '{"url":"http://127.0.0.1:xxxxx/cloud-auth/callback?...&handoff_code=..."}'
```

## 客户端接入

- **Base URL**：`http://<NAS地址>:23333/v1`
- **API Key**：网关的 `cs-sk-...`（不是 Cherry 账号密码，也不是上游 Token）
- **模型名**：默认带前缀 `cherryai-subscription:<model_id>`，以 `GET /v1/models` 为准；不带前缀的裸 ID 也识别

**Hermes 示例**（因为我的nas用这个所以用这个演示@v@）：

```yaml
providers:
  cherryai:
    base_url: http://127.0.0.1:23333/v1
    api_key: cs-sk-你的网关Key
    api_mode: chat_completions
model:
  provider: cherryai
  default: cherryai-subscription:deepseek-v4.1-flash-1214  # 以实际 /v1/models 为准
```

> 若客户端本身在 Docker 容器里，`127.0.0.1` 指它自己，请改成 NAS 的局域网 IP（或用 `http://host.docker.internal:23333/v1`，Linux 下若解析不了它见 [客户端接入详解](https://github.com/QxMO-qxmo/cherry-gateway/wiki/API-Reference#6-docker-网络注意事项)）。

**网关不做跨协议转换**。当前 Cherry 目录里的模型大多是 `openai-chat-completions`，对它们调 `/v1/messages` 会返回 `400`（响应体提示该模型不支持此接口类型；OpenAI 协议下对应的错误码是 `model_endpoint_mismatch`），请用 OpenAI 兼容客户端。


**常见问题**：

- `426 / CLIENT_VERSION_UNSUPPORTED` → 把 `CHERRY_CLIENT_VERSION` 改成官方最新版本号重启
- `401 session_required / session_expired` → 到 `/admin` 重新授权
- `429 QUOTA_EXHAUSTED` → 订阅额度耗尽，由 Cherry 服务端控制
- `503 not_signed_in` → 网关还没登录 Cherry 账号（注意不是网关 Key 错了，网关 Key 错是 `401 invalid_api_key`）

更多报错对照看 [常见问题排查](https://github.com/QxMO-qxmo/cherry-gateway/wiki/Troubleshooting)。

## 开发

想要拿去用就用吧，出了事不要把为师说出来就好

```bash
node src/index.js serve        # 默认命令
node src/index.js login [--force]
node src/index.js status       # 下面四条任选一条执行
node src/index.js models
node src/index.js logout
node src/index.js apikey
npm test                       # node:test，零依赖
```

本地源码构建：`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`。

## License

MIT。本项目为我个人开发使用，与 Cherry Studio / CherryAI 官方无关。
