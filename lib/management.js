import { randomUUID } from "node:crypto";
import { scanLogin } from "../login.js";
import { Client, discoverAccounts, part } from "./api.js";
import { install } from "./adapter.js";
import {
  accountKey,
  apiAddress,
  ConfigError,
  ensureConfig,
  normalize,
  readUserConfig,
  saveUserConfig,
} from "./config.js";
import { mergeConfig, redactConfig } from "./user-config.js";
import { mountPanel, protectGuoba } from "./web-ui.js";

export function explain(error) {
  if (error instanceof ConfigError) return error.message;
  if (error?.status === 401) return "Token 无效或已过期，请重新填写";
  if (error?.status === 403)
    return "请检查 Token 的账号范围及权限，扫码和连接需要 login 权限";
  if (error?.status === 404) return "请检查 API 地址和账号 ID";
  const messages = {
    offline: "离线，请登录或连接",
    needs_login: "请先扫码登录",
    network_error: "无法连接 agent-wechat，请检查服务和 API 地址",
    incompatible_daemon: "请使用支持 API v1 的 agent-wechat 服务",
    heartbeat_timeout: "事件流心跳超时，正在重新连接",
    stream_closed: "事件流已断开，正在重新连接",
    invalid_state_file: "事件游标或 ID 映射文件损坏，请检查插件 data 目录",
    state_write_failed: "保存事件游标失败，请检查插件 data 目录的写入权限",
    timeout: "服务响应超时，请检查连接",
    identity_mismatch: "登录微信与配置的 wxid 不符",
    account_mismatch: "账号不匹配，请填写账号 ID",
    bot_id_in_use: "这个微信已由其他连接使用",
    expired: "二维码已过期，请重新登录",
    outcome_unknown: "操作结果待确认，请先查看微信账号状态",
    stopped: "操作已停止",
  };
  return Object.hasOwn(messages, error?.code)
    ? messages[error.code]
    : "操作失败，请检查账号配置和服务状态";
}

function describe(account, adapter, index) {
  const status = adapter?.status(account);
  let text = "正在连接";
  if (account.enabled === false) text = "已停用";
  else if (status?.state === "online") text = "在线";
  else if (status && status.state !== "connecting")
    text = explain({ code: status.state, status: status.http });
  return {
    index: index + 1,
    accountId: account.accountId,
    api: account.api,
    selfId: status?.selfId || account.selfId,
    online: status?.state === "online" && account.enabled !== false,
    text,
  };
}

function resolveAccount(config, adapter, selector, includeDisabled = false) {
  const rows = config.accounts.map((item, index) => ({
    ...item,
    index,
    api: apiAddress(item.api || config.api),
  }));
  if (!rows.length) throw new ConfigError("请先通过 #微信配置 添加账号");
  let matches;
  if (!selector) matches = rows.filter((item) => item.enabled !== false);
  else if (typeof selector === "object") {
    matches = rows.filter(
      (item) =>
        item.accountId === selector.accountId && item.api === selector.api,
    );
  } else {
    matches = rows.filter(
      (item) =>
        item.accountId === selector ||
        item.selfId === selector ||
        adapter.status(item)?.selfId === selector,
    );
    if (!matches.length)
      matches = rows.filter((item) => String(item.index + 1) === selector);
  }
  if (!matches.length)
    throw new ConfigError("未找到对应账号，请用 #微信账号 查看列表");
  if (matches.length !== 1)
    throw new ConfigError(
      "请用 #微信账号 查看列表，并指定唯一的账号 ID 或序号",
    );
  const row = matches[0];
  if (row.enabled === false && !includeDisabled)
    throw new ConfigError("账号已停用，请先启用");
  return row;
}

// 锅巴、网页、主人命令共用同一写入队列和适配器，防止重载后留下旧连接。
class Management {
  pending = Promise.resolve();
  jobs = new Map();

  serial(action) {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }

  async start(host) {
    return this.serial(async () => {
      if (this.host === host && this.adapter) return;
      let accounts = [];
      try {
        await ensureConfig();
        const config = await readUserConfig();
        accounts = normalize(config);
      } catch (error) {
        host.makeLog("error", explain(error), "AgentWeChat");
      }
      this.host = host;
      this.adapter = await install(host, accounts);
      this.removeProtection = protectGuoba(host);
      this.onOnline = () => this.syncPanel();
      if (host.stat.online === 2) await this.syncPanel();
      else host.once("online", this.onOnline);
      this.onExit = () => this.stop();
      host.once("exit", this.onExit);
    });
  }

  async syncPanel() {
    if (!this.panel && this.host.stat.online === 2) {
      this.panel = mountPanel(this.host, this, explain);
      if (this.panel)
        this.host.makeLog(
          "info",
          "本机微信配置页 " + this.panel.url,
          "AgentWeChat",
        );
    }
  }

  async stop() {
    const jobs = await this.serial(async () => {
      if (!this.host) return [];
      this.host.off("online", this.onOnline);
      this.host.off("exit", this.onExit);
      this.removeProtection?.();
      this.removeProtection = undefined;
      await this.panel?.close();
      this.panel = undefined;
      const pending = Array.from(this.jobs.values());
      this.jobs.clear();
      for (const job of pending) job.controller.abort();
      await this.adapter.stop();
      this.host = this.adapter = undefined;
      return pending;
    });
    await Promise.allSettled(jobs.map((job) => job.result));
  }

  async snapshot() {
    const config = await readUserConfig();
    const status = config.accounts.map((row, index) =>
      describe(
        {
          ...row,
          api: apiAddress(row.api || config.api),
        },
        this.adapter,
        index,
      ),
    );
    return { config: redactConfig(config), status };
  }

  async update(transform, onSaved) {
    return this.serial(async () => {
      const current = await readUserConfig();
      const config = transform ? transform(current) : current;
      const accounts = transform
        ? await saveUserConfig(config)
        : normalize(config);
      if (this.adapter) {
        for (const [key, job] of this.jobs) {
          const opt = accounts.find((item) => accountKey(item) === key);
          if (
            opt &&
            opt.token === job.opt.token &&
            opt.selfId === job.opt.selfId
          )
            continue;
          job.controller.abort();
          this.jobs.delete(key);
        }
        // 先通过仍在线的原账号回执，再断开被删除或停用的连接。
        try {
          await onSaved?.();
        } finally {
          await this.adapter.configure(accounts);
        }
      }
      return accounts.length;
    });
  }

  save(changes) {
    return this.update((current) => mergeConfig(current, changes));
  }

  async discover(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new ConfigError("请提供有效的连接参数");
    const current = await readUserConfig();
    const rawApi =
      typeof input.api === "string" && input.api.trim()
        ? input.api.trim()
        : current.api;
    const api = apiAddress(rawApi);
    const sameApi = api === apiAddress(current.api);
    let secret = "";
    if (
      typeof input.token === "string" &&
      input.token.trim() &&
      input.token.trim() !== "********"
    ) {
      secret = input.token.trim();
    } else if (sameApi && input.clearToken !== true && current.token) {
      secret = current.token;
    }
    if (!secret) {
      throw new ConfigError(
        sameApi
          ? "请先填写默认 Token，或使用已保存的默认 Token"
          : "API 地址已更改，请先填写该服务对应的 Token",
      );
    }
    if (!/^[\x21-\x7e]+$/.test(secret) || secret === "********")
      throw new ConfigError("请粘贴完整的 Token，去掉 Bearer 前缀和空格");
    const controller = new AbortController();
    try {
      return await discoverAccounts(
        { api, token: secret, timeoutMs: current.timeoutMs },
        controller.signal,
      );
    } catch (error) {
      if (error?.status === 403)
        throw new ConfigError(
          "当前 Token 无权读取账号列表（需具备 read 权限），请检查权限或手动填写账号 ID",
        );
      if (error?.status === 404)
        throw new ConfigError(
          "当前服务不支持读取账号列表，请检查 API 地址或手动填写账号 ID",
        );
      throw error;
    } finally {
      controller.abort();
    }
  }

  edit(action, selector, reply) {
    return this.update((config) => {
      if (action === "添加") {
        if (selector.startsWith("wxk_"))
          throw new ConfigError("请通过配置页填写 Token，聊天中只填写账号 ID");
        if (!config.token)
          throw new ConfigError(
            "请先在 #微信配置 中填写默认 Token，或直接在页面添加账号",
          );
        config.accounts.push({ accountId: selector });
      } else {
        const { index } = resolveAccount(config, this.adapter, selector, true);
        if (action === "删除") config.accounts.splice(index, 1);
        else config.accounts[index].enabled = action === "启用";
      }
      return config;
    }, reply);
  }

  beginLogin(selector, scan, sendImage) {
    return this.serial(async () => {
      if (!this.adapter) throw new ConfigError("插件已停止");
      const config = await readUserConfig();
      const selected = resolveAccount(config, this.adapter, selector);
      const key = accountKey(selected);
      const opt = normalize(config).find((item) => accountKey(item) === key);
      if (!opt) throw new ConfigError("请检查账号配置和启用状态");
      const previous = this.jobs.get(key);
      if (previous && !previous.done) {
        if (!sendImage && previous.web) return previous;
        throw new ConfigError("该账号正在登录，请完成已有操作");
      }
      let resolveOperation;
      const job = {
        opt,
        controller: new AbortController(),
        id: randomUUID(),
        web: !sendImage,
        message: "正在检查账号",
        operationReady: new Promise((resolve) => {
          resolveOperation = resolve;
        }),
        resolveOperation: (id) => resolveOperation(id),
      };
      this.jobs.set(key, job);
      job.result = this.connect(job, scan, sendImage)
        .catch((err) => {
          job.message = explain(
            job.controller.signal.aborted ? { code: "stopped" } : err,
          );
        })
        .finally(() => {
          job.image = undefined;
          job.done = true;
          if (sendImage && this.jobs.get(key) === job) this.jobs.delete(key);
        });
      return job;
    });
  }

  loginStatus(id) {
    for (const [key, job] of this.jobs) {
      if (job.id === id) {
        const status = {
          done: !!job.done,
          message: job.message,
          image: job.image,
        };
        if (job.done) this.jobs.delete(key);
        return status;
      }
    }
    throw new ConfigError("登录任务已结束，请刷新账号状态");
  }

  async cancelLogin(id) {
    const job = [...this.jobs.values()].find((item) => item.id === id);
    if (!job) throw new ConfigError("登录任务已结束，请刷新账号状态");
    const operationId =
      job.operationId ||
      (await Promise.race([
        job.operationReady,
        job.result.then(() => undefined),
      ]));
    if (operationId) {
      const operation = await this.cancelOperation(job);
      if (operation.state === "cancelled") job.controller.abort();
    }
    await job.result;
    return this.loginStatus(id);
  }

  cancelOperation(job) {
    if (!job.cancelPromise) {
      const request = job.api.request(
        "/account-operations/" + part(job.operationId),
        { method: "DELETE" },
      );
      job.cancelPromise = request.catch((error) => {
        job.cancelPromise = undefined;
        throw error;
      });
    }
    return job.cancelPromise;
  }

  async connect(job, scan, sendImage) {
    const { opt, controller } = job;
    const api = new Client(opt, controller.signal);
    job.api = api;
    const info = await api.request("");
    if (info?.id !== opt.accountId)
      throw new ConfigError("请检查 agent-wechat 账号 ID");
    if (
      info.authenticated &&
      opt.selfId &&
      info.ownUsername &&
      info.ownUsername !== opt.selfId
    )
      throw new ConfigError("登录微信与配置的 wxid 不符");
    if (scan && !info.authenticated) {
      await scanLogin(
        api,
        "qr",
        async (buffer) => {
          job.message = "请用手机微信扫码";
          if (sendImage) await sendImage(buffer);
          else job.image = "data:image/png;base64," + buffer.toString("base64");
        },
        (state) => {
          if (state === "awaiting_approval") {
            job.image = undefined;
            job.message = "已扫码，请在手机上确认";
          }
        },
        async (id) => {
          job.operationId = id;
          job.resolveOperation(id);
        },
      );
    } else if (!info.authenticated || info.connection !== "online") {
      job.message = "正在恢复连接";
      await api.operation("/connect", undefined, { keyed: false });
    }
    if (!info.authenticated || info.connection !== "online") {
      const confirmed = await api.request("");
      if (confirmed?.id !== opt.accountId || !confirmed.authenticated)
        throw new ConfigError("尚未确认登录，请稍后用 #微信账号 查看状态");
      if (opt.selfId && confirmed.ownUsername !== opt.selfId)
        throw new ConfigError("登录微信与配置的 wxid 不符");
    }
    await this.serial(async () => {
      controller.signal.throwIfAborted();
      const key = accountKey(opt);
      if (this.jobs.get(key) !== job) return;
      if (this.adapter.status(opt)?.state === "online") {
        job.message = "微信账号已在线";
        return;
      }
      const accounts = normalize(await readUserConfig());
      await this.adapter.configure(accounts, key);
      job.message = "登录状态已确认，正在连接云崽";
    });
  }
}

export const management = new Management();
