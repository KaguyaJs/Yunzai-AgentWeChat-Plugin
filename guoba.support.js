import { readUserConfig } from "./lib/config.js";
import { groups } from "./lib/fields.js";
import { management, explain } from "./lib/management.js";
import { redactConfig } from "./lib/user-config.js";

function password(label, help) {
  return {
    field: "token",
    label,
    component: "InputPassword",
    bottomHelpMessage: help,
    componentProps: {
      autocomplete: "new-password",
      placeholder: "已保存的 Token 留空保留",
    },
  };
}

export function supportGuoba() {
  return {
    pluginInfo: {
      name: "yunzai-agentwechat-plugin",
      title: "AgentWeChat 微信适配器",
      description: "连接 agent-wechat，管理微信账号和消息权限",
      link: "https://github.com/KaguyaJs/Yunzai-AgentWeChat-Plugin",
      isV3: true,
      isV2: false,
      showInMenu: true,
      icon: "mdi:wechat",
      iconColor: "#16845a",
    },
    configInfo: {
      schemas: [
        { label: "微信账号", component: "SOFT_GROUP_BEGIN" },
        {
          field: "api",
          label: "API 地址",
          component: "Input",
          required: true,
          bottomHelpMessage: "同机保留默认地址，远程请使用 HTTPS。",
        },
        password(
          "默认 Token",
          "填写令牌本身。使用独立令牌的账号可在下方单独填写。",
        ),
        {
          field: "clearToken",
          label: "清除默认 Token",
          component: "Switch",
          defaultValue: false,
        },
        {
          field: "accounts",
          label: "账号列表",
          component: "GSubForm",
          bottomHelpMessage:
            "添加账号后保存整个配置。主人私聊发送 #微信账号 查看状态，发送 #微信登录 扫码。",
          componentProps: {
            multiple: true,
            modalProps: { title: "微信账号" },
            listModalProps: { title: "管理微信账号" },
            schemas: [
              {
                field: "accountId",
                label: "账号 ID",
                component: "Input",
                required: true,
                bottomHelpMessage: "填写 wx accounts list 显示的 ID。",
              },
              {
                field: "enabled",
                label: "启用账号",
                component: "Switch",
                defaultValue: true,
              },
              password("独立 Token", "首次留空使用默认 Token。"),
              {
                field: "clearToken",
                label: "清除独立 Token",
                component: "Switch",
                defaultValue: false,
              },
              {
                field: "selfId",
                label: "绑定 wxid",
                component: "Input",
                bottomHelpMessage: "可选，仅允许指定的微信身份上线。",
              },
              {
                field: "api",
                label: "独立 API 地址",
                component: "Input",
                bottomHelpMessage: "可选，接入另一台服务时同时填写独立 Token。",
              },
            ],
          },
        },
        ...groups.flatMap(({ label, fields }) => [
          { label, component: "SOFT_GROUP_BEGIN" },
          ...fields,
        ]),
      ],
      async getConfigData() {
        return redactConfig(await readUserConfig());
      },
      async setConfigData(data, { Result }) {
        try {
          const count = await management.save(data);
          const message = management.adapter
            ? "已应用，启用账号 " + count + " 个"
            : "已保存，将在插件加载时生效";
          return Result.ok({}, message);
        } catch (err) {
          return Result.error(explain(err));
        }
      },
    },
  };
}
