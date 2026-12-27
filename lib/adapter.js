import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Client, ApiError } from "./api.js";
import { accountKey, dataDir, validId } from "./config.js";
import { State, cursor } from "./state.js";
import { createBot } from "./bot.js";
import { handleEvent } from "./events.js";
import { summary } from "./messages.js";

function code(err) {
  return err instanceof ApiError ? err.code : "internal_error";
}

function accountId(info, opt) {
  if (info?.id !== opt.accountId) throw new ApiError("account_mismatch");
  if (!info.authenticated || info.connection !== "online")
    throw new ApiError("offline");
  const self = info.ownUsername;
  if (
    !validId(self) ||
    self.includes(":") ||
    (opt.selfId && self !== opt.selfId)
  )
    throw new ApiError("identity_mismatch");
  return self;
}

function attach(ctx) {
  const { host, bot, signal, selfId } = ctx;
  signal.throwIfAborted();
  if (selfId in host || host[selfId] !== undefined || host.uin.includes(selfId))
    throw new ApiError("bot_id_in_use");
  host[selfId] = bot;
  host.uin.push(selfId);
  bot.stat.online = 1;
  ctx.log("mark", "已连接");
  host.em("connect." + selfId, { self_id: selfId });
}

function detach(ctx, reason) {
  const { host, bot, selfId } = ctx;
  if (!bot || host[selfId] !== bot) return;
  bot.stat.online = 0;
  try {
    if (reason !== "stopped")
      host.em("disconnect." + selfId, { self_id: selfId, reason });
  } finally {
    delete host[selfId];
    const index = host.uin.indexOf(selfId);
    if (index >= 0) host.uin.splice(index, 1);
    if (host.uin.now === selfId) delete host.uin.now;
    bot.fl.clear();
    bot.gl.clear();
    bot.gml.clear();
  }
}

function logEvent(ctx, name, data) {
  if (name.startsWith("message.")) {
    const sender = data.sender?.card || data.sender?.nickname || data.user_id;
    const message = summary(data.message);
    if (data.message_type === "group") {
      ctx.log(
        "info",
        `群消息：[${data.group_name || data.group_id}, ${sender}] ${message}`,
      );
    } else {
      ctx.log("info", `好友消息：[${sender}] ${message}`);
    }
    return;
  }
  ctx.log("info", `收到事件：${name}`);
}

async function monitor(ctx) {
  while (!ctx.signal.aborted) {
    await delay(ctx.opt.statusMs, undefined, { signal: ctx.signal });
    await ctx.check();
    ctx.directory.prune();
  }
}

async function consume(ctx, opened) {
  const { api, ids, opt, signal } = ctx;
  for await (const event of api.stream(ids.after, opt.heartbeatMs, opened)) {
    signal.throwIfAborted();
    if (cursor(event.cursor) <= cursor(ids.after)) continue;
    if (event.data?.accountId && event.data.accountId !== api.id)
      throw new ApiError("account_mismatch");
    if (["account.updated", "account.connection"].includes(event.kind))
      await ctx.check();
    let result;
    try {
      result = await handleEvent(ctx, event);
    } catch (err) {
      if (signal.aborted || err.transient || [401, 403].includes(err.status))
        throw err;
      ctx.log("warn", "跳过无效事件 " + code(err));
    }
    signal.throwIfAborted();
    await ids.commit(event.cursor, result?.key, Boolean(result));
    if (result?.events && !signal.aborted) {
      for (const [name, data] of result.events) {
        try {
          logEvent(ctx, name, data);
        } catch {
          ctx.log("warn", "事件日志输出异常");
        }
        try {
          ctx.host.em(name, data);
        } catch {
          ctx.log("error", "Yunzai 事件分发异常");
        }
      }
    }
  }
}

async function session(adapter, host, opt, dir, parent, opened, log) {
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const api = new Client(opt, signal);
  const ctx = { adapter, host, opt, api, signal, log };
  let reason = "stopped";
  let health, warmup, healthError;
  try {
    const daemon = await api.request("/status");
    if (!validId(daemon.serverId) || daemon.version?.apiVersion !== 1)
      throw new ApiError("incompatible_daemon");
    ctx.daemon = daemon;
    ctx.self = accountId(await api.request(""), opt);
    ctx.check = async () => {
      const info = await api.request("");
      if (accountId(info, opt) !== ctx.self)
        throw new ApiError("identity_changed");
      return info;
    };
    const ids = new State(dir, opt, daemon.serverId, ctx.self);
    await ids.open(api);
    ctx.ids = ids;
    // 保留微信账号作为 Yunzai Bot key，保证 cfg.master 按原 wxid 生效。
    ctx.selfId = ctx.self;
    ctx.capabilities = await api.request("/capabilities");
    ctx.profile = await api.request("/profile").catch(() => null);
    if (
      ctx.profile &&
      (ctx.profile.accountId !== api.id || ctx.profile.username !== ctx.self)
    )
      throw new ApiError("profile_mismatch");
    ctx.bot = createBot(ctx);
    await ids.flushIds();
    await consume(ctx, () => {
      attach(ctx);
      log("mark", "事件监听已启动（SSE）");
      opened(ctx.selfId);
      health = monitor(ctx).catch((err) => {
        if (!signal.aborted) {
          healthError = err;
          controller.abort();
        }
      });
      warmup = ctx.directory.warmup();
    });
  } catch (err) {
    const failure = healthError || err;
    if (!parent.aborted) reason = code(failure);
    if (reason === "event_cursor_expired" && ctx.ids) {
      await ctx.ids.commit(await ctx.ids.latest(api));
      log("warn", "过期游标已移至事件日志末尾");
    }
    throw failure;
  } finally {
    controller.abort();
    detach(ctx, reason);
    await Promise.allSettled([health, warmup]);
    await ctx.ids?.close();
  }
}

async function run(adapter, host, entry, dir) {
  const {
    opt,
    controller: { signal },
  } = entry;
  const log = (level, message) =>
    host.makeLog(level, message, "AgentWeChat#" + (entry.index + 1));
  let backoff = opt.retryMinMs;
  let previous;
  while (!signal.aborted) {
    let started;
    try {
      await session(
        adapter,
        host,
        opt,
        dir,
        signal,
        (selfId) => {
          entry.status = { state: "online", selfId };
          started = Date.now();
          previous = null;
        },
        log,
      );
    } catch (err) {
      if (signal.aborted) break;
      if (started && Date.now() - started >= opt.heartbeatMs)
        backoff = opt.retryMinMs;
      const reason = code(err);
      entry.status = { state: reason, http: err.status };
      if (previous !== reason) log("warn", "连接中断，等待重试 " + reason);
      previous = reason;
    }
    const ms = Math.min(opt.retryMaxMs, backoff * (1 + Math.random() * 0.2));
    await delay(ms, undefined, { signal }).catch(() => {});
    backoff = Math.min(backoff * 2, opt.retryMaxMs);
  }
}

// 插件重新导入时仍使用同一个锁，旧监听结束后再启动新实例。
const registry = Symbol.for("yunzai.agentwechat.lifecycle");
export async function install(host, accounts, dir = dataDir) {
  const list = host.adapter;
  const slot = (list[registry] ??= { ready: Promise.resolve() });
  const installOne = async () => {
    await slot.current?.stop();
    let loaded = false,
      closing;
    const entries = new Map();
    function launch() {
      if (!loaded || closing) return;
      for (const [index, opt] of accounts.entries()) {
        const key = accountKey(opt);
        const existing = entries.get(key);
        if (existing) {
          existing.index = index;
          continue;
        }
        const entry = {
          opt,
          index,
          controller: new AbortController(),
          status: { state: "connecting" },
        };
        entries.set(key, entry);
        entry.task = run(adapter, host, entry, dir);
      }
      if (!entries.size)
        host.makeLog("info", "请在锅巴或本机配置页添加微信账号", adapter.name);
    }
    const text = (value) => ({ type: "text", text: String(value) });
    const adapter = {
      id: "AgentWeChat",
      name: "AgentWeChat",
      path: "AgentWeChat",
      platform: "WeChat",
      load() {
        if (loaded || closing) return;
        loaded = true;
        launch();
      },
      status(opt) {
        return entries.get(accountKey(opt))?.status;
      },
      // 配置保存时仅停止发生变化的账号，等旧游标落盘后再启动新连接。
      async configure(next, restartKey) {
        if (closing) throw new ApiError("stopped");
        const wanted = new Map(next.map((opt) => [accountKey(opt), opt]));
        const pending = [];
        for (const [key, entry] of entries) {
          const opt = wanted.get(key);
          // Token 不可枚举，需要单独比较。
          if (
            key !== restartKey &&
            opt?.token === entry.opt.token &&
            isDeepStrictEqual(opt, entry.opt)
          )
            continue;
          entry.controller.abort();
          pending.push(entry.task);
          entries.delete(key);
        }
        accounts = next;
        await Promise.allSettled(pending);
        launch();
      },
      stop() {
        closing ??= (async () => {
          host.off("exit", adapter.stop);
          for (const entry of entries.values()) entry.controller.abort();
          await Promise.allSettled(
            Array.from(entries.values(), (entry) => entry.task),
          );
          entries.clear();
          const index = list.indexOf(adapter);
          if (index >= 0) list.splice(index, 1);
          if (globalThis.segment?.text === text) delete globalThis.segment.text;
          if (slot.current === adapter) slot.current = undefined;
        })();
        return closing;
      },
    };
    if (list.some((item) => item.path === adapter.path))
      throw new ApiError("adapter_in_use");
    if (globalThis.segment && !globalThis.segment.text)
      globalThis.segment.text = text;
    slot.current = adapter;
    list.push(adapter);
    host.once("exit", adapter.stop);
    if (host.stat?.online === 2) adapter.load();
    return adapter;
  };
  const result = slot.ready.then(installOne);
  slot.ready = result.then(
    () => {},
    () => {},
  );
  return result;
}
