import { management } from "./lib/management.js";
import { command, handleCommand } from "./lib/user-commands.js";

export class AgentWeChat extends plugin {
  constructor() {
    super({
      name: "AgentWeChat 微信适配器",
      dsc: "微信账号管理和扫码登录",
      event: "message",
      priority: 20,
      rule: [{ reg: command, fnc: "manage", permission: "master" }],
    });
  }

  async init() {
    const start = () => management.start(Bot);
    this.addCleanup(() => management.stop(), start);
    await start();
  }

  async manage(e) {
    return handleCommand(e, management);
  }
}
