# cherry-gateway 详细文档（Wiki）

这里集中放长篇说明，`README.md` 只留快速上手和作者自己的碎碎念。所有页面都直接托管在 GitHub 上，点链接即可阅读。

返回项目首页：[README.md](../README.md)

## 目录

1. [运行原理与代码架构](architecture.md)
   - 为什么没有部署完整的 Cherry Studio
   - 登录授权（PKCE）、设备签名、Token 刷新与模型权益计算流程
   - 并发与竞态防护（登录状态机、Token 单飞刷新、热加载防覆盖）
   - 源码模块职责对照表
2. [部署、升级与配置详解](deployment.md)
   - `docker run` / Compose / fnOS 图形界面三种免 clone 部署方式
   - 端口绑定 `127.0.0.1` 与 `0.0.0.0` 到底有什么区别
   - 数据卷、`/data` 目录里的文件、备份与迁移
   - 国内拉取 `ghcr.io` 慢或失败的解决办法（代理、加速、离线 `docker save` / `docker load`）
   - 镜像标签规则、升级、回滚与源码本地构建
   - 全部环境变量与 Compose 变量对照表
3. [登录与鉴权详解](authentication.md)
   - Web 管理页 `/admin` 登录全流程
   - CLI 登录（含 `--force`、`--open`、热加载、容器内外执行区别）
   - HTTP 管理 API 参数与返回结构
   - `LoginCoordinator` 并发保护、过期校验与防会话复活机制
   - `/cloud-auth/callback` 公开回调为什么默认关闭
4. [API 接口与客户端接入详解](api-reference.md)
   - 所有对外路由与鉴权要求
   - OpenAI 与 Anthropic 错误响应格式的区别
   - 模型前缀、`endpoint_type` 限制与状态码表
   - Hermes / OpenAI SDK / Anthropic SDK 接入示例与 Docker 网络注意事项
5. [常见问题排查](troubleshooting.md)
   - 按状态码和错误码查原因（含网关 Key 错误与未登录 Cherry 的区别）
   - 容器启动失败、端口冲突、升级后掉登录等部署问题
6. [安全注意事项](security.md)
   - `/data` 里的敏感文件与文件权限
   - 鉴权与日志脱敏细节
   - 局域网 / 公网暴露的边界与建议
7. [开发、测试与镜像发布](development.md)
   - 本地运行与调试、CLI 全命令说明
   - 测试覆盖内容
   - GitHub Actions 自动构建 GHCR 镜像的原理与发版步骤