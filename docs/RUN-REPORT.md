# 实际验证记录

## 2026-12-28 变更与回归说明

- **仓库发布地址**：项目发布目标已确定为 [KaguyaJs/Yunzai-AgentWeChat-Plugin](https://github.com/KaguyaJs/Yunzai-AgentWeChat-Plugin)，并在 `package.json`、`guoba.support.js` 及文档中补充对应仓库链接。
- **网页鉴权与管理更新**：本机配置页一次性设置码（初始化及新增的密码重置流程）已由 `web-setup.txt` 文件改为通过 Yunzai 日志输出，并对一次性码部分使用 `logger.green` 高亮；移除 `webUi` 开关选项，本机配置页默认与锅巴同时可用、互相独立；本机配置页新增按 API 与 Token 拉取可添加账号列表（同时保留手动填写入口）；默认开启 `allowRemoteMedia`、`allowAdmin` 和 `allowSocial`。
- **离线单测回归**：变更后在插件目录执行 `npm test`（覆盖 `test/adapter.test.js`、`test/management.test.js`、`test/web-auth.test.js`），30/30 项测试全部通过。`test/trss.js` 已同步更新日志设置码、密码重置、锅巴与本机页共存及账号发现断言，本次未在外部 TRSS-Yunzai 目录与 Edge 浏览器环境重新执行该外部集成脚本。

## 2026-12-27 初版交付记录

以下为初版交付时（改用日志输出设置码及补充在线重置方案之前）在本机参考环境执行的原始记录；当时工作区尚未配置 GitHub 远程地址，附带了离线 Git bundle。

安装包验收使用 `git bundle verify` 和 `git clone --branch main`，并在新克隆的目录中执行下方离线测试。

## 阅读和版本基线

- TRSS-Yunzai 参考源码基线 `main` / `238a5d05399ecf050ce52335a3726984dcb5eb47`，`trss-yunzai@3.1.3`。
- agent-wechat 参考源码基线 `main` / `06ecc2f2def6cee634e3f5df248ac4eb4d7bfb31`，`@agent-wechat/cli 4.18.0`。
- 锅巴 `1.4.2`，`ded6dc6cc88ffbad3cb22bbfa7d41da66586bcca`。
- 用户交互参考插件对照了 `Yunzai-ICQQ-Plugin` / `27e1e43`、`Yunzai-QQBot-Plugin` / `8aafca2` 和 `Yunzai-WeChat-Plugin` / `24fd215`，分别核对了普通用户指令、账号管理及扫码流程。
- 上述 TRSS 和 agent-wechat 源码仅用于离线参考与集成测试，并非插件安装时的运行依赖。独立集成测试使用 TRSS 已安装的 `node_modules`。

对照官方 adapter、plugin loader 和 Bot HTTP express 确认注册、消息权限、热重载清理、中间件顺序和兜底 redirect。对照 agent-wechat OpenAPI、SSE catalog、CLI 连接和 Token 文档、当前 daemon routes 与 handler 实现核实 account status、login operation/QR generation、connect、消息、媒体、联系人、成员、好友请求、撤回和社交读操作。锅巴通过真实启动、配置发现、GSubForm multiple、Token 登录、PluginController 写接口和 TRSS 共享端口运行。

## 自动化测试

在本机 Node v24.6.0 执行 `npm test`，27/27 项测试通过。

- 网页鉴权测试直接运行插件代码，使用临时目录和随机密码。覆盖本机设置码、过期刷新、并发首次设置、加盐哈希、密码轮换、旧密码并发登录、限速、会话过期、退出、重启和凭据损坏。另用空的中间件栈验证匿名访问被拒绝、HTTPS 标记和媒体读取限制。HTTPS 标记通过模拟加密连接检查。

- 离线单测直接运行在真实插件模块，HTTP/SSE 及微信账号由本机 loopback mock server 提供。覆盖原生注册、多账号与字符串 ID、主人/名单、数字映射及机器人 @、消息与媒体、引用、撤回、消息历史、转发、卡片、好友请求与群管理、游标续传、重复和历史消息过滤、幂等回执、超时错误和配置持久化/掩码。测试不会连接任何真实微信服务。
- 专项 SSE 测试确保响应头已返回但连接静默时，停用账号会中止 Web ReadableStream reader。避免卸载和重配被未完成的 read() 阻塞。
- QR 登录使用模拟 HTTP operation，验证 generation 更新、手机确认状态、私聊图片、网页调用上游 operation DELETE 取消扫码、operation ID 返回前的并发取消和重载释放。取消后可重新发起扫码，已完成任务从状态表清除。不模拟微信帐号验证结果。
- 实际 TRSS v3.1.3 Bot、plugin loader 和 listener loader 在临时隔离目录启动，关闭 TRSS 文件 watcher，使用与 TRSS 共用的真实依赖。Mock daemon 提供两个账号、相同账号 ID 不同服务、消息、登录 QR 和事件 SSE。覆盖首次启动、锅巴模拟保存、管理指令、真实 loader 对主人规则的处理、消息与媒体、重载、账号停用和卸载。
- 实际 TRSS HTTP 服务器监听本机随机端口，配置自定义鉴权头。验证相邻路径受 TRSS 保护，本插件登录页可直接打开。只带正确 TRSS 凭据时，配置读写、扫码、查询二维码、取消扫码、改密和退出均返回 401。使用本机设置码完成初始化后，可以仅凭插件会话进行配置和扫码。验证跨站 Origin、转发头拦截、改密与退出撤销旧会话、关闭后重新开启及热重载。检查了 TRSS 鉴权例外列表和通用日志中间件的调用次数。
- npm test 不调用真实微信、不创建账号或云崽服务端口。集成 fixture 在测试退出后关闭实际本机 server socket、模拟 SSE reader 和 watcher。

## 浏览器及锅巴流程

另用本机 Microsoft Edge headless 浏览器和真实 Express listener 对照普通用户界面及服务端 route 操作。所有操作在临时复制的 TRSS、锅巴和插件目录运行。

- **自建网页独立登录已实测**　使用 TRSS 默认 HTTP 设置，通过 Edge 打开登录页，验证未登录时读取配置返回 401、本机设置码初始化、两次密码不一致提示、当前密码输错后的提示、改密、退出、旧密码失效及新密码重新登录。浏览器验证了 Cookie 作用路径、HttpOnly 和 SameSite 属性，桌面和 375px 宽度均可操作。
- **微信账号流程使用模拟服务**　登录面板后填写 Token 和账号 ID，经同端口 PUT 保存并检查遮罩。验证模拟二维码、请求上游取消后重新扫码、状态刷新、修改机器人群昵称和停用账号。
- **锅巴配置页已完成端到端模拟验证**：通过真实 #锅巴登录 支持的验证码登录流程进入锅巴、打开插件配置、按官方 GSubForm 加入账号并保存、回读掩码、添加第二账号、修改每分钟限额并保存。第二账号和更新限额即时应用到 TRSS adapter。模拟服务只提供读取接口响应。
- 在测试日志探针中确认同一 TRSS serverHandle 收到锅巴插件配置写请求时，查看不到 guoba-access-token 或 Token body。锅巴自身设置处理层仍收到原 Authorization/Access Header 和完整请求体，数据随即正常写入本地文件。完整协议字段只记录在内存测试观察变量中，不输出到命令结果。

网页的 QR 是本地 PNG fixture，登录成功状态由本地 HTTP mock 返回。测试没有手机微信、真实二维码、真实 daemon Token、真实朋友圈或真实接收和发送账号。

## 协议未覆盖与未验证事项

| 状态             | 内容                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 仅 mock 验证     | HTTP API v1 和 SSE 消息；账号及好友群目录；真实微信媒体上传下载；发送、回执、撤回、好友申请同意、群管理、朋友圈和收藏；扫码操作状态。                                           |
| 上游没有相应接口 | 拒绝好友申请、禁言个人或全体群成员、修改其他成员群名片和头衔操作。本插件明确报错，不以结果字段伪装成功。                                                                        |
| 插件主动开放范围 | 朋友圈和收藏为 read-only，需 allowSocial。朋友圈发布或互动没有开放到通用插件 API 中。                                                                                           |
| 上游数据条件     | 好友和群资料取决于 API Token 的 scope 与上游当前资料索引。群成员增减事件只有在完整前后快照都可用时才发出。撤回真实成功取决于微信时间窗与消息归属。                              |
| 尚未验证         | Windows/macOS/Linux 真实客户端扫码，不同微信版本和账号的连接稳定性，家用网络及反向代理部署，微信端实际收发和撤回，真实文件 CDN 行为、真实群管理员写操作及三代以上 Yunzai fork。 |
| 账号行为         | 没有测试任何联系人或真实群聊。没确认过真实好友申请、照片、语音和媒体下载。                                                                                                      |

远端 HTTP API 的 Token 使用 HTTPS。自建配置页只接受本机直连，使用插件独立网页密码和服务端会话。Token 在本地 JSON 配置文件保存，请限制云崽主机、备份与维护工具的读取权限。agent-wechat 使用非官方微信客户端接入，存在账号验证、功能限制和封号风险。

## 修复记录

在实际 TRSS 加载器运行中发现两项问题并当场增加回归覆盖。一是静默 Web SSE reader 阻塞账号停用与插件卸载，现通过 AbortSignal 主动取消 reader。二是 numericIds 场景下 TRSS loader 用机器人 wxid 字符串检测 e.atBot，现在机器人本人 mention 明确保留 wxid，其余群成员仍按配置映射。另发现复杂 #微信设置词 前缀误匹配聊天命令，限定只接受分隔符或完整操作指令。

规范化非登录中的 /connect 返回值，只等待正常任务完成；然后重读账号信息，确认登录授权和微信身份后才启动云崽账号 listener。取消或登录超时不会显示“已登录”或静默伪报成功。

## 重新运行

在插件目录：

    npm test

实际 TRSS 集成测试可在拥有本地 TRSS-Yunzai 源码与依赖目录的机器上执行：

    node test/trss.js "<TRSS-Yunzai 源码目录>" "<TRSS-Yunzai node_modules 目录>"

上述记录仅代表本地测试结果，不代表 CI、其他机器、其他版本或微信线上环境。
