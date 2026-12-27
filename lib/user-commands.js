import { explain } from "./management.js";

export const command =
  /^#(?:微信|WeChat|AgentWeChat)(帮助$|账号$|配置$|重载$|设置|添加|删除|启用|停用|登录|连接)\s*([\w.-]*)$/i;

const help = [
  "微信适配器 · 主人私聊指令",
  "#微信配置  查看锅巴与本机配置页入口",
  "#微信账号  查看账号和在线状态",
  "#微信登录 1  扫码登录第一个账号",
  "#微信连接 1  恢复已登录账号的连接",
  "#微信添加 账号ID  使用默认 Token 添加",
  "#微信停用 1 / #微信启用 1",
  "#微信删除 1  移除本地配置",
  "#微信重载  重新读取配置文件",
  "序号可以换成账号 ID，只有一个启用的账号时登录和连接可省略序号。",
].join("\n");

function guide(manager) {
  const tips = [];
  if (globalThis.Guoba?.app)
    tips.push(
      "锅巴面板：私聊发送 #锅巴登录，打开插件配置 → AgentWeChat 微信适配器。",
    );
  if (manager.panel)
    tips.push(
      "本机配置页：在云崽主机打开 " + manager.panel.url,
      "首次设置或重置密码时，请查看云崽运行日志中绿色高亮的一次性设置码，之后用独立网页密码登录。",
    );
  if (!tips.length)
    tips.push("请打开插件目录下的 config/config.json，编辑后发送 #微信重载。");
  tips.push(
    "填写 API 地址和 Token 后，可直接在网页点击「获取可添加账号」选择，或用 wx accounts list 查看账号 ID 填写并保存，再发 #微信账号 查看状态。",
  );
  return tips.join("\n");
}

export async function handleCommand(e, manager) {
  const match = command.exec(e.msg);
  if (!match || !e.isMaster) return false;
  let [, action, selector] = match;
  if (action === "帮助") return e.reply(help);
  if (!e.isPrivate || e.isGroup) return e.reply("微信账号管理请由主人私聊操作");
  try {
    if (action === "配置" || (action === "设置" && !selector))
      return e.reply(guide(manager));
    if (action === "账号") {
      const { status } = await manager.snapshot();
      if (!status.length) return e.reply("还没有微信账号。\n" + guide(manager));
      const lines = status.map((item) => {
        const identity = item.selfId ? " / " + item.selfId : "";
        return (
          item.index +
          ". " +
          item.accountId +
          identity +
          "（" +
          item.text +
          "）"
        );
      });
      return e.reply(
        ["微信账号 " + status.length + " 个", ...lines].join("\n"),
      );
    }
    if (action === "重载") {
      await manager.update(null, () => e.reply("已读取配置，正在应用更改"));
      return true;
    }
    if (action === "连接" || action === "登录") {
      const job = await manager.beginLogin(
        selector,
        action === "登录",
        async (buffer) => {
          const sent = await e.reply([
            "请用手机微信扫码并确认登录",
            segment.image(buffer),
          ]);
          if (sent === false || sent?.error) throw Error("QR delivery failed");
        },
      );
      await job.result;
      if (!job.controller.signal.aborted) await e.reply(job.message);
      return true;
    }
    if (action === "设置") action = "添加";
    if (!selector)
      return e.reply(
        "请在指令后填写账号 ID" + (action === "添加" ? "" : " 或序号"),
      );
    const reply =
      action === "删除"
        ? "已从本插件移除账号，微信登录状态由 agent-wechat 管理"
        : "账号已" + action + "，可用 #微信账号 查看状态";
    await manager.edit(action, selector, () => e.reply(reply));
    return true;
  } catch (err) {
    return e.reply(explain(err));
  }
}
