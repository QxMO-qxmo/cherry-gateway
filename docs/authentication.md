# 登录与鉴权详解

[返回目录](README.md) · [运行原理与架构](architecture.md) · [常见问题排查](troubleshooting.md)

## 1. 两层「钥匙」不要混淆

用这个项目时会碰到两种 Key：

| 名称 | 格式 | 作用 | 放在哪里 |
|---|---|---|---|
| **网关 API Key** | `cs-sk-...`（自动生成时为 `cs-sk-<uuid>`） | 你的客户端访问**这台网关**的凭证；保护 `/v1/*` 和 `/admin/*` | 发给客户端配置用；也贴在 `/admin` 页面里做认证 |
| **Cherry 会话 Token** | 上游颁发，外部看不到 | 网关访问 **Cherry Cloud** 的身份凭证，存在 `/data/credentials.json` | 完全由网关保管，不需要你手动填写 |

对外提供推理接口时，客户端只认网关 API Key；上游的 Cherry 会话 Token 由网关自动携带、签名和刷新。

网关 API Key 支持两种传递方式（任选其一）：

- 请求头 `Authorization: Bearer cs-sk-...`（推荐，OpenAI SDK、大多数客户端默认就是这样）
- 请求头 `x-api-key: cs-sk-...`（部分 Anthropic 风格客户端使用）

## 2. 网关 API Key 的管理

- **自动生成**：不设 `CHERRY_GATEWAY_API_KEY` 时，第一次启动生成 `cs-sk-<UUID>` 并写入 `<DATA_DIR>/api-key.txt`（权限 `0600`），之后重启都读这个文件，不会变。
- **固定自定义**：设 `CHERRY_GATEWAY_API_KEY=你的Key` 时，进程直接使用它，不写也不读 `api-key.txt`（如果文件里以前存过旧 Key，以环境变量为准）。
- **查看当前生效的 Key**（最通用的一条命令，不受是否用环境变量影响）：

  ```bash
  # 普通 docker 或 docker compose 启动的容器都可以用：
  docker exec cherry-gateway node /app/src/index.js apikey

  # 如果确定是 docker compose 启动，也可以在 compose 目录执行：
  docker compose exec cherry-gateway node src/index.js apikey
  ```

- 启动日志里默认只打印**掩码后的 Key**（形如 `cs-sk-abc1…9f2e`），并提示用 `apikey` 子命令查看完整 Key。设置 `CHERRY_GATEWAY_PRINT_API_KEY=1` 才会在启动日志里打印完整 Key。

## 3. 方式一：Web 管理页 `/admin`（最推荐）

页面地址：`http://<NAS地址或域名>:23333/admin`。

页面本身是公开静态 HTML（不含任何内嵌密钥，带严格 CSP 响应头）；页面发出的所有数据请求都要求先在页面里填网关 API Key。

按钮与步骤对应关系：

1. 在 **1. 连接认证** 输入框粘贴网关 Key（`cs-sk-...`），点 **保存并连接**。
   - 浏览器会把 Key 存在当前浏览器的 `sessionStorage` / `localStorage` 里，仅用于向同源 `/admin/*` 发请求。
   - 点 **清除本机 Key** 可以清掉浏览器里保存的 Key。
2. 在 **浏览器授权登录 Cherry 账号** 区域点 **开始授权**。
   - 后端调用 `POST /admin/login/start`，生成授权会话并返回 `authorization_url` 和过期时间。
   - 按钮下方会出现 **复制授权链接** 和 **在新窗口打开授权页**。
3. 点 **在新窗口打开授权页**（也可以先复制链接到任意能上网的电脑/手机浏览器打开——浏览器和 NAS 不在同一个网络也能完成授权，因为最后一步是手动粘贴 URL）。
4. 在 Cherry 授权页登录账号并同意授权。
5. 浏览器最终尝试跳转到 `http://127.0.0.1:<某端口>/cloud-auth/callback?authorization_id=...&state=...&handoff_code=...`。
   - 如果浏览器所在电脑访问不到这个端口，页面显示「无法访问此网站 / 连接被拒绝」是**完全正常的**。因为回调参数就在地址栏 URL 里，网关并不要求浏览器真的把请求发到 NAS 的回调端口。
6. 复制地址栏里的**完整 URL**，粘贴回 `/admin` 页面底部文本框，点 **完成登录**。
7. 成功后点 **刷新状态** 或看状态区即可看到 Cherry 账号登录态与可用模型；点 **复制 Base URL** 可直接复制 `http://.../v1` 地址给客户端填。页面还列出了模型清单和一键复制按钮。

如果模型列表暂时拉不下来但会话已保存，网关会保留登录会话，稍后在管理页点 **刷新模型列表** 即可。

## 4. 方式二：CLI 登录（终端里跑）

```bash
# 对运行中的容器执行（普通 docker 和 compose 建的容器都适用）：
docker exec -it cherry-gateway node /app/src/index.js login

# 如果容器里已经登录过 Cherry、想换账号或强制重登：
docker exec -it cherry-gateway node /app/src/index.js login --force
```

参数与细节：

- `-it` 不能省：登录过程需要交互式终端让你粘贴回调 URL。
- `--force`：如果检测到已有会话，不加 `--force` 会直接提示 `Already signed in ... Run with --force to sign in again.` 并退出；加了 `--force` 会先清掉旧会话再发起新授权。
- `--open` 或环境变量 `CHERRY_OPEN_BROWSER=1`：尝试调用操作系统的默认浏览器自动打开授权链接（适合在本机桌面系统直接跑 `node src/index.js login`）。在 NAS 容器里通常没有浏览器，靠打印出来的链接手动复制到电脑浏览器打开即可。
- CLI 会在容器/主机的 `127.0.0.1` 随机端口起一个临时回调监听：如果就在本机桌面跑、回调端口能直达，`login` 进程可以直接接住浏览器回调自动完成；否则按提示把浏览器地址栏完整回调 URL 粘贴回终端回车即可。
- **5 秒热加载**：CLI 登录成功写入 `/data/credentials.json` 后，正在运行的 `serve` 进程会按约 5 秒的间隔检查文件修改时间；在网关当前未登录且检测到外部写入新凭据时会自动加载，**不用重启容器**。

> 提示：如果在 `/admin` 网页发起的授权没做完，又跑去 CLI 执行 `login`，两边是不同的 pending 授权上下文；以最后成功完成兑换写入凭据的会话为准。管理页自己的并发与过期保护见下一节。

## 5. 方式三：HTTP 管理 API（脚本 / 自动化）

所有 `/admin/*` 接口都要求携带网关 API Key（`Authorization: Bearer` 或 `x-api-key`）。

| 方法与路径 | 请求体 | 成功返回 | 说明 |
|---|---|---|---|
| `GET /admin/status` | 无 | 200 JSON | 返回当前登录状态、账号与待授权信息 |
| `POST /admin/login/start` | `{}`（空对象）或 `{"callback_port": 12345}` | 200 `{ authorization_url, expires_at, callback_port, public_callback, hint }` | 发起一次新授权；`callback_port` 可选，1–65535 整数 |
| `POST /admin/login/complete` | `{"url": "<回调完整URL>"}` 或 `{"handoff_code": "<码>"}` | 200 `{ ok: true, ...状态字段 }` | 完成当前 pending 授权的兑换 |
| `POST /admin/logout` | 无 | 200 `{ ok: true, ...状态字段 }` | 取消进行中的授权并清除 Cherry 登录会话（保留设备密钥） |

curl 示例（在能访问网关地址的机器上执行）：

```bash
export GATEWAY_KEY="cs-sk-你的网关Key"
export BASE="http://127.0.0.1:23333"

# 1. 开始授权（存下返回的 authorization_url）
curl -s -X POST "$BASE/admin/login/start" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{}'

# 2. 浏览器授权后，把地址栏完整 URL 提交回来完成登录
curl -s -X POST "$BASE/admin/login/complete" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"url":"http://127.0.0.1:54321/cloud-auth/callback?authorization_id=...&state=...&handoff_code=..."}'

# 3. 退出 Cherry 账号登录（不影响网关 API Key）
curl -s -X POST "$BASE/admin/logout" \
  -H "Authorization: Bearer $GATEWAY_KEY"
```

### `/admin/login/complete` 支持的输入格式

内部 `parseCallbackInput` 除了完整 URL 外，还接受：

- 浏览器地址栏复制的完整 URL（`http://.../cloud-auth/callback?...`）
- 纯查询字符串（如 `authorization_id=...&state=...&handoff_code=...`，前导 `?` 也可以）
- 带 query 的路径片段（`/cloud-auth/callback?...`）
- 纯 `handoff_code` 字符串本身（需满足字符与长度规则：`20` 位以上的字母、数字、`_`、`-`）

安全校验：

- 拒绝包含 `error` 参数的回调（如 `error=access_denied`）。
- 如果回调带 `state` 或 `authorization_id`，必须与当前 pending 授权一致，不一致返回 `400`，防止把别的授权结果错灌进来。

## 6. 并发、竞态与退出保护（`LoginCoordinator`）

网页 `/admin` 和 HTTP 管理 API 共用同一个 `LoginCoordinator` 实例：

- **同一个码并发提交幂等**：多个请求同时提交同一个 `handoff_code`，共享同一次上游兑换 Promise，结果一起返回，不会因为授权码只能用一次而互相打架。
- **不同码冲突**：上一次兑换还没结束时来了另一个不同的 `handoff_code`，返回 `409`（code `LOGIN_EXCHANGE_IN_PROGRESS`）。
- **代次隔离与登出防复活**：每次 `start` 新授权、`cancel`（退出登录时触发）或新授权覆盖旧授权都会递增内部代次（generation）。如果之前某次兑换上游响应很慢、此刻用户已经点了退出登录，等慢响应回来时它会发现代次已过期，返回 `409`（code `LOGIN_SUPERSEDED`）而**不会把刚清掉的登录会话写回去**。
- **过期检查**：`pending.expiresAt` 已过期的授权提交兑换会直接返回 `400`，提示重新发起授权；没有先 `start` 就提交 `complete` 也会返回 `400` 提示。

## 7. 关于 `/cloud-auth/callback` 公开路由（默认关闭）

代码里除了 `/admin/login/complete` 管理接口外，还有一个 `GET /cloud-auth/callback?...` 路由。它的用途是：**浏览器授权完成后不做手动复制粘贴，直接让浏览器把请求打到网关来**。

它默认是关闭的（访问返回 `404`），原因：

- 它不带网关 API Key（因为浏览器跳转无法预先带你的网关 Key）。如果直接暴露到公网，任何人扫到端口都能往你的 pending 登录里提交回调（虽然有 `state` 校验保护，但暴露面更小总是更好）。
- 对 NAS 用户来说，`/admin` 手动粘贴回调 URL 只需要多按一次 Ctrl+C / Ctrl+V，完全够用，而且不挑端口映射。

如果你确实在本地/内网想让浏览器直接跳转完成：

1. 设置环境变量 `CHERRY_GATEWAY_PUBLIC_CALLBACK=1`（或在 Compose 里设 `CHERRY_GATEWAY_PUBLIC_CALLBACK: 1`）并重启容器。
2. 发起 `/admin/login/start` 时把 `callback_port` 指定为网关对外可访问的端口（默认就是网关服务监听端口），或在 CLI `login` 时使用可达的本地回调监听端口。
3. 即便开启，该端点依然会严格校验 `state`、`authorization_id`、是否过期，校验不过返回 `400` 文本错误。

## 8. Token 到期、重新登录与多设备说明

- 短期 `access_token` 到期：网关自动用 `refresh_token` 静默刷新，平时无感（详见[运行原理](architecture.md#4-token-自动刷新与重试策略)）。
- 长期会话到期（`session_expires_at`）或被上游吊销：调用接口会返回 `401`（code `session_required` 或 `session_expired`），到 `/admin` 重新走一次授权即可，网关 API Key 不变。
- 退出登录（`/admin` 的 **退出 Cherry 登录** 按钮、`/admin/logout`、CLI `logout`）只清除 Cherry 会话，**不会**重置网关 API Key，也**不会**更换设备公私钥——这样下次重新登录还是同一台「设备」，不会在 Cherry 账号设备列表里反复新增陌生设备。