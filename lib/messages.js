import { ApiError, part } from "./api.js";
import { validId } from "./config.js";
import { download, imageUri } from "./media.js";
import { Cache } from "./state.js";

export const isGroup = (thread) => thread.endsWith("@chatroom");

/**
 * 把消息段转成可读日志文本，参考 OneBotv11 的 makeLog：
 * 不输出 Buffer、base64、data URI 等大段内容。
 */
export function summary(msg) {
  const list = Array.isArray(msg) ? msg : [msg];
  let text = "";
  for (const raw of list) {
    if (raw == null) continue;
    if (typeof raw !== "object") {
      text += String(raw);
      continue;
    }
    const i =
      raw.data && typeof raw.data === "object" && raw.type !== "node"
        ? { ...raw.data, type: raw.type }
        : raw;
    const name = (prefix, value) =>
      `[${prefix}${value ? "：" + String(value).slice(0, 64) : ""}]`;
    switch (i.type) {
      case "text":
        text += String(i.text ?? "");
        break;
      case "at":
        text += name("提及", i.qq ?? i.user_id);
        break;
      case "reply":
        text += name("回复", i.id);
        break;
      case "image":
      case "wx.image":
        text += "[图片]";
        break;
      case "record":
        text += "[语音]";
        break;
      case "video":
        text += "[视频]";
        break;
      case "file":
        text += name("文件", i.name);
        break;
      case "wx.emoji":
        text += "[表情]";
        break;
      case "location":
        text += name("位置", i.name || i.address);
        break;
      case "wx.link":
      case "share":
        text += name("链接", i.title);
        break;
      case "wx.contact_card":
        text += name("名片", i.contactId);
        break;
      case "wx.pat":
        text += "[拍一拍]";
        break;
      case "wx.recalled":
        text += "[已撤回]";
        break;
      case "wx.history":
        text += "[聊天记录]";
        break;
      case "node":
        text += "[合并转发]";
        break;
      default:
        text += `[${i.type || "未知"}]`;
    }
  }
  return text;
}
const specialSpace = /[\u00a0\u2002-\u200b\u202f\u3000\ufeff]/u;
const leading = /^[\s\u200b\u2060]+/u;

function textSegments(ctx, msg, group) {
  let text = (msg.body || "").replace(leading, "");
  if (!group) return [{ type: "text", text }];
  const { ids, self, profile, opt } = ctx;
  const members = new Set((msg.mentions?.userIds || []).filter(validId));
  if (msg.mentions?.self) members.add(self);
  const all = msg.mentions?.all === true;
  const names = [group?.myDisplayName, profile?.nickname, self, ...opt.aliases]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const named = () =>
    names.find(
      (name) =>
        text.startsWith("@" + name) &&
        (!text[name.length + 1] || leading.test(text.slice(name.length + 1))),
    );
  // 微信昵称可能含空格。优先按群名片和昵称精确匹配，再用微信的特殊分隔符。
  if (msg.mentions?.state === "unknown" && named()) members.add(self);
  const segments = [...members].map((raw) => ({
    type: "at",
    // loader 直接把 qq 与 self_id 比较，数字映射模式下 Bot 主键仍是 wxid。
    qq: raw === self ? self : ids.show(raw),
  }));
  if (all) segments.push({ type: "at", qq: "all" });
  for (
    let count = segments.length;
    count > 0 && text.startsWith("@");
    count--
  ) {
    const name = named();
    let end = name ? name.length + 1 : text.search(specialSpace);
    if (end < 0 || /[\r\n@#＃]/.test(text.slice(1, end)))
      end = text.search(/\s/u);
    if (end < 0) break;
    text = text.slice(end).replace(leading, "");
  }
  if (text) segments.push({ type: "text", text });
  return segments;
}

function mediaType(msg) {
  if (msg.type === 49 && msg.appMessageType === 6) return "file";
  if (msg.type === 49 && msg.appMessageType === 8) return "wx.emoji";
  return { 3: "image", 34: "record", 43: "video", 47: "wx.emoji", 62: "video" }[
    msg.type
  ];
}

async function content(ctx, msg, group, inline) {
  if (msg.recall) return [{ type: "wx.recalled", ...msg.recall }];
  if (msg.type === 1 || (msg.type === 49 && msg.appMessageType === 57))
    return textSegments(ctx, msg, group);
  const type = mediaType(msg);
  if (type) {
    const segment = {
      type,
      message_id: msg.id,
      download: async () =>
        (await download(ctx, msg.id, ctx.opt.maxMediaBytes, msg.type)).buffer,
    };
    if (
      inline &&
      ctx.opt.inlineImageBytes &&
      ["image", "wx.emoji"].includes(type)
    ) {
      try {
        const file = await download(
          ctx,
          msg.id,
          Math.min(ctx.opt.inlineImageBytes, ctx.opt.maxMediaBytes),
          msg.type,
        );
        segment.url = imageUri(file);
        segment.name = file.name;
      } catch (err) {
        segment.download_error =
          err instanceof ApiError ? err.code : "media_unavailable";
      }
    }
    if (type === "image" && !segment.url) segment.type = "wx.image";
    return [segment];
  }
  // 卡片标题、系统提示、转发内容均不作为可执行指令传给 loader。
  if (msg.location) return [{ type: "location", ...msg.location }];
  if (msg.link) return [{ type: "wx.link", ...msg.link }];
  if (msg.chatHistory)
    return [{ type: "wx.history", history: msg.chatHistory }];
  if (msg.summary) return [{ type: "wx." + msg.summary.kind, ...msg.summary }];
  return [
    {
      type: "wx.message",
      wx_type: msg.type,
      body: msg.body,
      miniProgram: msg.miniProgram,
    },
  ];
}

function serverRef(server) {
  if (typeof server !== "string" || !/^[1-9]\d*$/.test(server))
    throw new ApiError("invalid_server_id");
  return "wxserver:" + server;
}

export class Messages {
  constructor(ctx) {
    this.ctx = ctx;
    this.cache = new Cache(2048, ctx.opt.cacheTtlSeconds * 1000);
  }

  remember({ id, serverId, threadId, senderId, direction }) {
    if (!validId(id)) return;
    const meta = { id, serverId, threadId, senderId, direction };
    this.cache.set(id, meta);
    if (validId(serverId) && /^[1-9]\d*$/.test(serverId))
      this.cache.set(threadId + "\0" + serverRef(serverId), meta);
  }

  reference(thread, server) {
    const ref = serverRef(server);
    return this.cache.get(thread + "\0" + ref)?.id || ref;
  }

  sent(thread, taskId, local, server) {
    const message_id = validId(local)
      ? local
      : validId(server)
        ? serverRef(server)
        : undefined;
    if (validId(local))
      this.remember({
        id: local,
        serverId: server,
        threadId: thread,
        senderId: this.ctx.self,
        direction: "outgoing",
      });
    return {
      task_id: taskId,
      message_id,
      local_message_id: local ?? null,
      server_id: server ?? null,
      time: Math.floor(Date.now() / 1000),
    };
  }

  check(msg, thread) {
    if (
      msg?.accountId !== this.ctx.api.id ||
      (thread && msg.threadId !== thread) ||
      !validId(msg.threadId) ||
      !validId(msg.id)
    )
      throw new ApiError("message_mismatch");
    this.remember(msg);
    return msg;
  }

  async read(thread, id) {
    if (!validId(id)) throw new ApiError("invalid_message_id");
    if (id.startsWith("wxserver:")) {
      if (!thread) throw new ApiError("thread_required");
      const server = id.slice("wxserver:".length);
      const local = this.reference(thread, server);
      if (!local.startsWith("wxserver:")) {
        const msg = await this.read(thread, local);
        if (msg.serverId !== server) throw new ApiError("message_mismatch");
        return msg;
      }
      // 引用只带服务端 ID，限定在同一会话最近三页内查找原始消息。
      let count = 0;
      for await (const page of this.ctx.api.pages(
        "/threads/" + part(thread) + "/messages",
      )) {
        const match = page.items.find(
          (item) => !item.deleted && item.serverId === server,
        );
        if (match) return this.check(match, thread);
        if (++count >= 3) break;
      }
      throw new ApiError("original_not_found");
    }
    const msg = await this.ctx.api.request("/messages/" + part(id));
    if (msg?.id !== id) throw new ApiError("message_mismatch");
    return this.check(msg, thread);
  }

  async quote(thread, id) {
    if (!validId(id)) throw new ApiError("invalid_message_id");
    if (id.startsWith("wxserver:")) {
      const serverId = id.slice("wxserver:".length);
      serverRef(serverId);
      return { serverId };
    }
    const msg = this.cache.get(id) || (await this.read(thread, id));
    if (msg.threadId !== thread) throw new ApiError("message_mismatch");
    const quote = { messageId: id };
    if (validId(msg.serverId)) quote.serverId = msg.serverId;
    return quote;
  }

  async recall(thread, id) {
    if (Array.isArray(id)) {
      const results = [];
      for (const item of id) results.push(await this.recall(thread, item));
      return results;
    }
    const msg = await this.read(thread, id);
    if (
      msg.direction !== "outgoing" ||
      (msg.senderId && msg.senderId !== this.ctx.self)
    )
      throw new ApiError("recall_own_only");
    serverRef(msg.serverId);
    return this.ctx.api.operation("/messages/" + part(msg.id) + "/recall", {
      serverId: msg.serverId,
    });
  }

  async convert(msg, live = false, inline = live) {
    const { ids, directory, selfId, self, host } = this.ctx;
    const group = isGroup(msg.threadId);
    const user = msg.direction === "outgoing" ? self : msg.senderId;
    const group_id = group ? ids.show(msg.threadId) : undefined;
    const user_id = user ? ids.show(user) : undefined;
    const info = group ? directory.gl.get(group_id) || {} : null;
    const member = group
      ? directory.gml.get(group_id)?.get(user_id)
      : undefined;
    const contact = directory.fl.get(user_id);
    const sender = {
      user_id,
      nickname: member?.nickname || contact?.nickname || user,
      card: member?.card || contact?.remark,
      role: member?.role,
    };
    const message = await content(this.ctx, msg, info, inline);
    if (msg.quote?.serverId && !msg.recall) {
      message.unshift({
        type: "reply",
        id: this.reference(msg.threadId, msg.quote.serverId),
        user_id: msg.quote.senderId ? ids.show(msg.quote.senderId) : undefined,
        text: msg.quote.embeddedText,
        server_id: msg.quote.serverId,
      });
    }
    const data = {
      post_type: "message",
      message_type: group ? "group" : "private",
      sub_type: group ? "normal" : "friend",
      platform: "WeChat",
      self_id: selfId,
      user_id,
      sender,
      message_id: msg.id,
      server_id: msg.serverId,
      message,
      raw_message: msg.body || "",
      time: Math.floor(Date.parse(msg.createdAt) / 1000) || 0,
      wx: msg,
    };
    if (group)
      Object.assign(data, {
        group_id,
        group_name: info.group_name || msg.threadId,
      });
    if (!live) {
      data.msg = message
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("");
      data.isGroup = group;
      data.isPrivate = !group;
      host.prepareEvent?.(data);
    }
    return data;
  }

  async get(thread, id) {
    const msg = await this.read(thread, id);
    const result = await this.convert(msg, false, true);
    await this.ctx.ids.flushIds();
    return result;
  }

  async history(thread, before, count = 20) {
    if (!Number.isSafeInteger(count) || count < 1 || count > 200)
      throw new ApiError("invalid_count");
    const path = "/threads/" + part(thread) + "/messages";
    const messages = [];
    const anchor = before ? (await this.read(thread, before)).id : null;
    let collecting = !anchor;
    let pages = 0;
    for await (const page of this.ctx.api.pages(path, {
      limit: anchor ? 200 : count,
    })) {
      for (const msg of page.items) {
        if (msg.deleted) continue;
        if (!collecting) {
          if (msg.id === anchor) collecting = true;
          continue;
        }
        messages.push(await this.convert(this.check(msg, thread)));
        if (messages.length >= count) break;
      }
      if (messages.length >= count || ++pages >= 10) break;
    }
    if (!collecting) throw new ApiError("history_anchor_not_found");
    await this.ctx.ids.flushIds();
    return messages.reverse();
  }
}
