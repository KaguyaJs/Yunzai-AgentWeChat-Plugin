> [!CAUTION]
> 截止 2026年12月28日 本项目稳定封号  
> 本项目开发者（我）测试用微信号已被永久封禁  
> 如需使用建议等待 `AgentWeChat` 后续更新  
> 请酌情使用

# Yunzai-AgentWeChat-Plugin

基于 [agent-wechat](https://thisnick.github.io/agent-wechat/zh-cn/) 的 **TRSS-Yunzai** 微信适配器插件，让现有云崽插件运行在微信私聊与群聊中。

- **零依赖**：无需 `npm install`，重启云崽即可加载
- **可视化管理**：同时提供内置本机配置页与锅巴面板，也支持直接编辑配置文件
- **多账号接入**：支持挂载多个微信账号、扫码登录与断线自动重连
- **基础消息与过滤**：支持图文、语音、视频、文件、表情、引用回复、撤回、合并转发、群 `@`、拍一拍，以及黑白名单与频率限制

---

## 环境要求

- Node.js `>= 22.12.0`
- TRSS-Yunzai
- 已运行的 [agent-wechat](https://thisnick.github.io/agent-wechat/zh-cn/start/install/)（默认监听 `http://127.0.0.1:6174/v1`）

---

## 快速开始

### 1. 安装插件

在云崽根目录执行：

```sh
git clone https://github.com/KaguyaJs/Yunzai-AgentWeChat-Plugin.git plugins/Yunzai-AgentWeChat-Plugin
```

无需安装依赖，重启 TRSS-Yunzai 即可自动生成配置文件 `plugins/Yunzai-AgentWeChat-Plugin/config/config.json`。

### 2. 获取访问 Token

确保 `agent-wechat` 已正常运行（[连接账号文档](https://thisnick.github.io/agent-wechat/zh-cn/start/connect/)），然后创建插件专用密钥（[访问密钥说明](https://thisnick.github.io/agent-wechat/zh-cn/api/tokens/)）：

- **桌面端**：打开「设置 → 访问密钥」新建密钥，勾选要接入的微信账号及所需权限。
- **命令行**：在 `agent-wechat` 所在主机执行：

  ```sh
  wx accounts list
  wx tokens create yunzai --accounts <账号ID> --scopes read --scopes send --scopes media --scopes login
  ```

按需勾选权限：

| 权限 | 说明 |
| :--- | :--- |
| `read` | 读取账号状态、消息、通讯录、朋友圈与收藏 |
| `send` | 发送和撤回消息 |
| `media` | 收发图片、语音、视频、文件与头像 |
| `login` | 在云崽或配置页中扫码登录与恢复连接 |
| `admin` | 同意好友申请、修改备注及群管理操作（可选） |

### 3. 配置账号与登录

任选以下一种方式配置，修改均写入同一份配置文件并即时生效：

- **本机配置页（推荐）**
  1. 在云崽所在主机浏览器打开 `http://127.0.0.1:2536/agentwechat/`（若修改过 TRSS HTTP 端口，请按控制台日志或 `#微信配置` 提示的地址访问）。
  2. 首次访问按云崽日志中输出的一次性设置码设置网页密码并登录。
  3. 填入 API 地址与默认 Token，点击「获取可添加账号」勾选账号（或手动填入账号 ID）并保存。
  4. 点击账号卡片上的「登录 / 连接」扫码确认即可上线。

- **锅巴面板**
  1. 进入「插件配置 → AgentWeChat 微信适配器 → 微信账号」。
  2. 填写 API 地址、默认 Token，在账号列表中添加账号 ID 并保存。
  3. 主人私聊机器人发送 `#微信登录` 扫码（已登录账号可发 `#微信连接`）。

- **手动配置 / 命令行登录**
  - 直接编辑 `plugins/Yunzai-AgentWeChat-Plugin/config/config.json`（完整字段与多账号示例见 [配置说明](config/README.md)），保存后发送 `#微信重载` 或重启云崽。
  - 无界面环境可在插件目录运行 `npm run login -- <账号ID> qr` 完成扫码登录。

### 4. 配置主人与群聊

在 TRSS-Yunzai 的 `config/config/other.yaml` 中追加微信主人（格式为 `机器人wxid:主人wxid`）：

```yaml
master:
  - "wxid_bot:wxid_owner"
```

如需在 `config/config/group.yaml` 中为某个微信群单独配置规则，键名格式为 `"wxid_bot:123456789@chatroom"`。

接入后，私聊可直接发送指令，群聊需 `@机器人` 后触发指令。

---

## 管理指令

由**主人私聊**发送（`#微信帮助` 不限私聊）。

- 支持前缀 `#微信`、`#WeChat`、`#AgentWeChat`（不区分大小写；与其他微信插件冲突时建议使用 `#AgentWeChat`）。
- 指令中的序号对应 `#微信账号` 列表，也可直接替换为 `账号 ID` 或 `wxid`；仅启用一个账号时，登录与连接可省略序号。

| 指令 | 说明 |
| :--- | :--- |
| `#微信帮助` | 查看管理指令 |
| `#微信配置` / `#微信设置` | 查看配置页入口地址与引导 |
| `#微信账号` | 查看已配置账号及在线状态 |
| `#微信添加 <账号ID>` | 使用默认 Token 快速添加账号 |
| `#微信登录 [序号]` | 扫码登录或恢复连接 |
| `#微信连接 [序号]` | 使用已保存登录态恢复连接 |
| `#微信停用 <序号>` / `#微信启用 <序号>` | 停用或启用指定账号监听 |
| `#微信删除 <序号>` | 从插件中移除账号配置（不注销微信登录） |
| `#微信重载` | 重新加载 `config/config.json` |

---

## 常见问题与限制

- **本机配置页打不开或 403**：配置页仅允许从云崽本机通过 `127.0.0.1` / `localhost` 直接访问，不支持反向代理或外网访问；请确认访问端口与 TRSS HTTP 端口一致。
- **Docker 或跨机器部署**：容器内的 `127.0.0.1` 指向容器自身而非宿主机；跨机器访问 `agent-wechat` 需使用 HTTPS。
- **群内 `@机器人` 无响应**：检查账号的群聊开关、黑白名单以及 TRSS `group.yaml` 设置；若机器人在群内的昵称含特殊字符或空格，可将其加入配置中的「机器人群昵称（`aliases`）」。部分强依赖纯数字 QQ 号的插件可尝试开启 `numericIds`（开启后需重新核对主人与群配置）。
- **不支持的操作**：受微信与 `agent-wechat` 能力限制，不支持群禁言与全员禁言、修改他人群名片、设置群头衔、拒绝好友申请、发布朋友圈或写入收藏。更多细节见 [功能支持与兼容性说明](docs/compatibility.md)。

---

## 相关文档

- [配置说明与多账号示例](config/README.md)
- [功能支持与兼容性说明](docs/compatibility.md)

---

## 风险提示与协议

- `config/config.json` 以明文保存 `agent-wechat` Token，请妥善限制服务器文件权限，切勿在公开聊天中泄露密钥或一次性设置码。
- `agent-wechat` 属于非官方微信接入方式，存在触发安全验证、功能受限或封号的风险。本项目按「现状」提供，仅供学习与个人合规自动化交流使用，使用本项目产生的一切风险与责任由使用者自行承担。
- 开源协议：[GNU General Public License v3.0](LICENSE)
