# 功能支持和插件兼容性

验证基线为 TRSS-Yunzai 3.1.3 commit `238a5d05399ecf050ce52335a3726984dcb5eb47`、agent-wechat 4.18.0 commit `06ecc2f2def6cee634e3f5df248ac4eb4d7bfb31`、锅巴 1.4.2 commit `ded6dc6cc88ffbad3cb22bbfa7d41da66586bcca`。表中“模拟通过”指按实际 HTTP/OpenAPI 合约在本机 mock daemon 测试；不表示真实微信服务已连通。每项实际运行范围见[验证记录](RUN-REPORT.md)。

## 接入和生命周期

| 能力         | 实现                                                                                                                                                                       | 本机离线验证                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 平台和多账号 | 独立 `Bot.adapter`，`AgentWeChat`、`WeChat`。原始 wxid 为云崽机器人主键，按 API 地址和 daemon account ID 隔离游标、缓存和权限                                              | TRSS 实际 loader 首次加载、两个账号、重载和卸载                                                                           |
| 上游兼容     | 运行时检查 daemon API v1、状态及账号身份。恢复已有登录、连接断开账号、事件流 SSE、心跳超时、指数退避，`Last-Event-ID` 游标用字符串与 `BigInt` 比较并原子持久化             | mock HTTP/SSE 实测账号切换、限流、断流、保留读取取消、续传及游标过期                                                      |
| 配置         | 默认空账号，首次生成本机配置。锅巴 `GSubForm multiple`、密码掩码和清除。默认在 TRSS 同端口独立挂载 `/agentwechat/`，与锅巴互不影响、配置立即应用。主人可查看账号、增删启停、登录和重载 | 实际 TRSS 3.1.3、锅巴 1.4.2、Edge 桌面和窄屏浏览器操作；无锅巴 fallback、锅巴鉴权流程、添加两个账号、修改限流和保存均成功 |
| 账号登录     | 使用 `POST /auth/login` 的 QR operation、版本化 QR 和扫码确认状态。支持插件页二维码和主人私聊回复。已登录连接使用 `POST /connect`                                          | mock 二维码更新、重复触发保护、手机确认状态、成功重连、取消和卸载                                                         |
| 在线检测     | 建连读取 account info，随后用 SSE account updates 和定期 account 检查。服务状态和独立 ID 映射由上游提供                                                                    | mock 状态变更及掉线通知。真实微信状态未验证                                                                               |

## Yunzai 消息接口

| 调用或事件                                                              | 覆盖                                                                                                                                   | 测试边界                                                                                                 |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Bot.adapter`、`Bot.em`、`Bot.uin`、`Bot[self_id]`                      | 原生 adapter 注册。`adapter_id=AgentWeChat`，`platform=WeChat`，好友和群 ID 保持微信字符串                                             | TRSS 实际 loader 和模拟 SSE 消息                                                                         |
| `pickFriend`、`pickUser`、`pickGroup`、`pickMember`                     | 资料、备注、头像、发送、历史、成员列表及权限                                                                                           | mock HTTP API                                                                                            |
| `sendMsg`、`sendFile`、`recallMsg`、`getMsg`                            | 按本地消息 ID 与十进制服务端 ID 分离记录。发送收据保留 task ID、local message ID 和 server ID。引用支持同一会话可查到的服务端 ID       | 服务端 ID 超出 JavaScript 安全整数边界。先确认的离线集成覆盖基本 ID 逻辑，独立多服务和消息回执 mock 通过 |
| `getFriendList`、`getFriendMap`、`getGroupList`、`getGroupMap`          | 分页按需加载，使用有界 TTL 缓存。登录期间读取基础好友和群资料，不预读全部成员                                                          | 本机 fixture 只含有限联系人和群                                                                          |
| `getGroupMemberList`、`getGroupMemberMap`                               | 按群分页加载，最多缓存配置规定数量的群。支持成员资料、群名片和 owner/admin 标记                                                        | mock 完整快照。真实数据取决于服务端缓存和 Token 权限                                                     |
| `makeForwardMsg`、`sendForwardMsg`                                      | 可直接发送已有 Yunzai local message ID 的原生合并转发。没有现成 ID 的节点顺序发送并返回多条回执                                        | mock API 覆盖两种路径                                                                                    |
| `e.reply()`、`e.reply(msg,true)`                                        | 调用原生 Yunzai 构造的 reply、quote 和 sendMsg。传 `true` 时由 Yunzai 插入原消息引用                                                   | TRSS 真实 loader 和模拟 daemon                                                                           |
| `e.group.sendMsg()`、`e.friend.sendMsg()`、`e.getReply()`、`e.recall()` | 同一微信会话定位，quote 与服务器 ID 交叉映射。撤回只请求上游支持的自己发送消息                                                         | TRSS 和 mock 消息查询/撤回                                                                               |
| segment                                                                 | `text`、`at`、`image`、`record`、`video`、`file`、`reply`，接收 Buffer、Uint8Array、base64、data URI、本机白名单文件及已开启的公网 URL | mock 上传、下载、限长和路径检查                                                                          |
| 微信 @                                                                  | 群消息把 self、显式 mention ID、群昵称和机器人别名解析成 Yunzai at 段。去掉微信特殊空格后保留可匹配原有指令的 `e.msg`                  | TRSS 实际 loader 测了昵称空格及 `@机器人 #帮助`。数字映射模式也保留可比较的机器人 wxid                   |
| 消息回环                                                                | 只处理实时的新鲜入站微信消息。忽略 catch-up、旧消息、回执补写、机器人自身消息、已撤回消息并在交给插件前落盘游标与近期消息散列          | 断线、重复、历史、自身消息与多账号 fixture                                                               |
| 频率限制                                                                | 默认每账号每会话、每发送者每分钟 30 条入站；每账号每分钟 60 次发送。`0` 关闭对应限制                                                   | mock 测试                                                                                                |
| 登录主人                                                                | `config/config/other.yaml` 的微信 `wxid` 由 TRSS 自己按 `Bot.uin` 判断。数字映射只作用于用户和群 ID，不改变机器人 key                  | 实际 TRSS 私聊、master 规则及独立数字映射 mock                                                           |

## 消息类型和扩展

| 类型或扩展                 | AgentWeChat 接口                                                | 覆盖范围与现状                                                                         |
| -------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 文本                       | `POST /sends` kind=text                                         | 私聊和群聊收发，允许数组组合                                                           |
| 图片、语音、视频、文件     | `/uploads`、`/sends`、media jobs、`/messages/{id}/media`        | 发送经 multipart 暂存和异步任务。接收媒体按设置内联图片，其他媒体暴露 `download()`     |
| 微信表情                   | image upload、`/sticker-preparations`、sticker job              | 普通图片表情走贴纸准备流程。收到 emoji 作为微信扩展段                                  |
| 链接卡片、位置、联系人卡片 | share、location、contact_card 的 send kind                      | 可通过微信扩展 segment/方法调用，mock 收发转换通过                                     |
| 群成员 @ 和全体 @          | TextMentions、用户 ID 和 UTF-16 位置                            | 群名片由上游在发送时展开。消息转换依赖 daemon 给出的 mention manifest；私聊不接受 @    |
| 引用回复                   | 原生 text/media quote 与 serverId                               | 仅对 API 已提供 quotedTextSend 或实现对应媒体回复的种类可用。无对应 API 的消息明确报错 |
| 撤回                       | `POST /messages/{id}/recall`                                    | 上游会验证撤回时效和消息来源。不能假设对方消息或任意过期消息都可撤回                   |
| 单条和历史消息             | `GET /messages/{id}`、`/threads/{thread}/messages`              | 分页查询和有界历史读取，按实际可见数据返回                                             |
| 合并转发                   | `POST /forwards` `mode=combine`                                 | 转发本会话或已授权读取到的原生消息 ID。用户手写节点使用顺序发送降级                    |
| 拍一拍                     | `wx.pat`、`bot.wx.pat`                                          | 由实际上游消息类型和微信状态决定发送与接收                                             |
| 朋友圈与收藏               | `bot.wx.moments()`、`moment()`、`favorites()`、`favorite()`     | 只开放读取；调用前需 `allowSocial` 并有 `read`                                         |
| 额外微信卡片               | `bot.wx.share`、`contactCard`、`location`、`sticker`、`forward` | 在 `bot.wx.supports(name)` 检查能力，避免增加通用接口上的假功能                        |

## 好友群目录与管理

| 能力                 | 来源和操作                                               | 限制                                                                    |
| -------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------- |
| 好友、备注、群和头像 | `/contacts`、`/groups` 分页和资料端点，头像媒体端点      | 由上游已索引目录及读写 scope 决定完整度和新鲜度                         |
| 好友申请             | `friend_request.updated`、`/contact-requests`、`/accept` | 支持同意。该版本上游没有拒绝好友请求端点，明确返回不支持                |
| 群成员变化           | `group.updated`、`membersRefreshed` 和完整前后快照       | 缺少完整快照不推断成员增减。开启 `watchMembers` 会按需读取成员          |
| 群名称和公告         | `setName`、`announce`、`getNotice`                       | 需插件 `allowAdmin`、令牌 `admin` 和微信实际写权限                      |
| 移除成员与群管理员   | `kickMember`、`setAdmin`                                 | 按上游管理员端点返回操作状态                                            |
| 修改群名片           | 仅对本人调用受支持的 `setCard` 路径                      | 改他人名片、禁言、禁言全体、修改头衔拒绝操作                            |
| 管理通知和撤回       | 好友请求、群资料快照、`message.recalled`                 | 仅透传上游当前已发送的通知信息。仅有 `group.updated` 不保证有真实操作者 |

## ID、凭据和网络

- ID 按字符串处理。事件 cursor 比较用 `BigInt`，从不转成 JavaScript `Number`。响应返回的 `task_id`、`message_id`、`local_message_id`、`server_id` 保留各自语义。发送超时用同一 `Idempotency-Key` 查回执并谨慎报告未知结果。
- `numericIds` 默认关闭。可选持久化映射会绑定 API、serverId、账号和机器人身份，以安全整数识别群和成员。Yunzai bot key、消息 ID、SSE cursor 不编号。跨机器人身份切换后须重核群和主人配置。
- 私聊命令管理只允许 `e.isMaster` 且要求私聊。插件名单和群 ID 使用实际微信 wxid、原群 ID。不会把同一个数字 QQ 身份错误共享给其他平台。
- 远程 agent-wechat 需 HTTPS。本机页仅接受回环直连，校验 Host、Origin 和转发头。插件在 TRSS 共享端口独立处理 `/agentwechat` 路由，通过输出到云崽日志的一次性设置码初始化或重置网页密码，独立签发和校验会话。TRSS 凭据不能授权访问面板。配置读写、微信扫码、二维码轮询、取消、改密、重置和退出均校验相应限制与插件会话。
- Token 不进日志、API URL、错误细节和机器人指令。面板不回传已存值，保存时在 TRSS 通用请求日志层隐藏专用配置请求的 Header 和 body。密钥本身保存在本机 `config/config.json`。
- 本地媒体必须落在 `mediaRoots` 内，插件配置文件及私有数据目录受额外保护。公网媒体默认开启（可在配置中关闭）。仅下载默认 HTTP/HTTPS 端口，不跟随重定向，校验 DNS 的全部解析结果，拒绝私网、链路本地及回环地址。

## 明确未模拟的能力

agent-wechat 上游不存在的 QQ 群禁言和全员禁言、改他人群名片、群头衔操作、拒绝好友请求端点、不能确认的好友在线状态和历史成员变动不会返回假成功。朋友圈目前只开放上游列表、单条信息及收藏读取，本适配器不提供朋友圈发帖、发表评论或收藏写入。所有群管理员、好友资料和撤回结果仍由微信服务器、当前账号、客户端和令牌权限决定。
