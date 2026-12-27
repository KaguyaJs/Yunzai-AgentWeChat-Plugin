import defaults from "../config/default.json" with { type: "json" };
import { minimum } from "./config.js";

// 两个配置入口使用同一组字段、单位和默认值。
export const groups = [
  {
    label: "消息与名单",
    fields: [
      ["private", "接收私聊"],
      ["group", "接收群聊"],
      ["aliases", "机器人群昵称", "辅助识别 @机器人 后的指令。"],
      ["allowUsers", "用户白名单", "填写原始 wxid，留空允许所有用户。"],
      ["denyUsers", "用户黑名单", "黑名单优先。"],
      ["allowGroups", "群白名单", "填写带 @chatroom 的群 ID，留空允许所有群。"],
      ["denyGroups", "群黑名单"],
      [
        "incomingPerMinute",
        "每分钟接收上限",
        "每账号、每会话按发送者分别计数，0 关闭限制。",
      ],
      ["outgoingPerMinute", "每分钟发送上限", "每个账号独立计数，0 关闭限制。"],
    ],
  },
  {
    label: "媒体与权限",
    fields: [
      [
        "allowRemoteMedia",
        "下载公网媒体",
        "允许发送来自公网 HTTP 或 HTTPS 地址的媒体。",
      ],
      [
        "mediaRoots",
        "本地媒体目录",
        "仅填写允许插件读取的目录，建议使用绝对路径。",
      ],
      ["maxMediaBytes", "媒体上限（字节）"],
      [
        "inlineImageBytes",
        "图片内联（字节）",
        "超过此大小时按需下载，0 关闭自动内联。",
      ],
      ["allowAdmin", "好友和群管理", "还需 Token 具备相应的管理权限。"],
      ["allowSocial", "朋友圈和收藏", "允许其他云崽插件读取。"],
      [
        "numericIds",
        "数字 ID 映射",
        "为依赖数字 ID 的插件启用。切换后需更新云崽主人和群配置。",
      ],
      [
        "watchMembers",
        "跟踪群成员变动",
        "首次接收该群消息时获取完整成员列表，后续对比快照。",
      ],
    ],
  },
  {
    label: "连接与缓存",
    fields: [
      ["timeoutMs", "请求超时（毫秒）"],
      ["taskTimeoutMs", "任务超时（毫秒）"],
      ["heartbeatMs", "心跳超时（毫秒）"],
      ["statusMs", "状态检查（毫秒）"],
      ["retryMinMs", "最短重连（毫秒）"],
      ["retryMaxMs", "最长重连（毫秒）"],
      ["maxAgeSeconds", "消息有效期（秒）"],
      ["cacheTtlSeconds", "缓存有效期（秒）"],
      ["maxContacts", "通讯录缓存上限"],
      ["maxMemberGroups", "成员缓存群数"],
    ],
  },
].map(({ label, fields }) => ({
  label,
  fields: fields.map(([field, label, bottomHelpMessage]) => {
    const value = defaults[field];
    const schema = { field, label, bottomHelpMessage, defaultValue: value };
    if (Array.isArray(value)) return { ...schema, component: "GTags" };
    if (typeof value === "boolean") return { ...schema, component: "Switch" };
    return {
      ...schema,
      component: "InputNumber",
      required: true,
      componentProps: { min: minimum(field), max: 2147483647, precision: 0 },
    };
  }),
}));
