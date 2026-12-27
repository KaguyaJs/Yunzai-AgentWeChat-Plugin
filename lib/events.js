import { ApiError, part } from "./api.js";
import { validId } from "./config.js";
import { isGroup } from "./messages.js";

function fresh(value, opt) {
  const age = Date.now() - Date.parse(value);
  return age >= -60000 && age <= opt.maxAgeSeconds * 1000;
}

function notice(ctx, thread, user, sub_type, fields) {
  const group = isGroup(thread);
  const notice_type = group ? "group" : "friend";
  const data = {
    post_type: "notice",
    notice_type,
    sub_type,
    platform: "WeChat",
    self_id: ctx.selfId,
    time: Math.floor(Date.now() / 1000),
    ...fields,
  };
  if (user) data.user_id = ctx.ids.show(user);
  if (group) data.group_id = ctx.ids.show(thread);
  return [`notice.${notice_type}.${sub_type}`, data];
}

async function message(ctx, event) {
  const { ids, api, opt, messages, directory } = ctx;
  const { direction, messageId, threadId, origin } = event.data;
  if (
    origin !== "live" ||
    direction !== "incoming" ||
    !fresh(event.createdAt, opt)
  )
    return;
  const key = "message:" + messageId;
  if (
    !validId(threadId) ||
    !validId(messageId) ||
    ids.seen(key) ||
    !ctx.allowed(threadId)
  )
    return;
  const msg = await messages.read(threadId, messageId);
  if (
    msg.recall ||
    msg.accountId !== api.id ||
    msg.direction === "outgoing" ||
    msg.senderId === ctx.self ||
    (msg.createdAt && !fresh(msg.createdAt, opt))
  )
    return;
  if (msg.summary?.kind === "file_upload") return;
  const group = isGroup(threadId);
  if (msg.summary?.kind === "pat") {
    const { fromId, pattedId } = msg.summary;
    if (
      !validId(fromId) ||
      !validId(pattedId) ||
      fromId === ctx.self ||
      !ctx.allowed(threadId, fromId)
    )
      return;
    const entry = notice(ctx, threadId, fromId, "poke", {
      operator_id: ids.show(fromId),
      target_id: ids.show(pattedId),
      message_id: msg.id,
      wx: msg,
    });
    return { key, events: [entry] };
  }
  if (msg.type === 10000) {
    if (!ctx.allowed(threadId, msg.senderId)) return;
    return {
      key,
      events: [
        notice(ctx, threadId, msg.senderId, "system", {
          wx: msg,
          message_id: msg.id,
        }),
      ],
    };
  }
  if (
    msg.direction !== "incoming" ||
    !validId(msg.senderId) ||
    (!group && msg.senderId !== threadId) ||
    !ctx.allowed(threadId, msg.senderId)
  ) {
    return { key };
  }
  if (
    !ctx.rate.take(
      JSON.stringify([threadId, msg.senderId]),
      opt.incomingPerMinute,
    )
  )
    return;
  try {
    await directory.prepare(group ? threadId : null, msg.senderId);
  } catch {
    // 本地通讯录可能尚未同步，缺失资料时仍可分发，不授予管理权限。
  }
  const data = await messages.convert(msg, true);
  return {
    key,
    events: [[`message.${data.message_type}.${data.sub_type}`, data]],
  };
}

async function recalled(ctx, data) {
  const { messages, ids } = ctx;
  const { threadId, serverId, origin } = data;
  if (!["live", "local_recall"].includes(origin) || !ctx.allowed(threadId))
    return;
  const key = "recall:" + threadId + ":" + serverId;
  if (ids.seen(key)) return;
  const message_id = data.messageId || messages.reference(threadId, serverId);
  let meta = messages.cache.get(message_id);
  if (meta && meta.threadId !== threadId)
    throw new ApiError("message_mismatch");
  if (!meta && data.messageId && !data.removed)
    meta = await messages.read(threadId, message_id).catch(() => null);
  const user = isGroup(threadId) ? meta?.senderId : threadId;
  if (!ctx.allowed(threadId, user)) return;
  const entry = notice(ctx, threadId, user, "recall", {
    message_id,
    server_id: serverId,
    wx: data,
  });
  return { key, events: [entry] };
}

async function requested(ctx, event) {
  const { requestId } = event.data;
  if (!requestId || !ctx.opt.private || !fresh(event.createdAt, ctx.opt))
    return;
  const key = "request-event:" + requestId;
  if (ctx.ids.seen(key)) return;
  const request = await ctx.api.request("/contact-requests/" + part(requestId));
  if (
    request.id !== requestId ||
    !request.actionable ||
    request.direction !== "incoming" ||
    !validId(request.peerId) ||
    !ctx.allowed(request.peerId) ||
    !request.version
  )
    return { key };
  if (request.updatedAt * 1000 < Date.now() - ctx.opt.maxAgeSeconds * 1000)
    return { key };
  const idempotency = "request:" + requestId + ":" + request.version;
  if (ctx.ids.seen(idempotency)) return;
  const user_id = ctx.ids.show(request.peerId);
  const data = {
    post_type: "request",
    request_type: "friend",
    sub_type: "add",
    platform: "WeChat",
    self_id: ctx.selfId,
    user_id,
    time: request.updatedAt,
    sender: { user_id, nickname: request.displayName },
    comment: request.message,
    flag: requestId,
    approve: (approve = true) =>
      ctx.directory.accept(requestId, approve, request.version),
    wx: request,
  };
  return { key: idempotency, events: [["request.friend.add", data]] };
}

async function groupChanged(ctx, event) {
  const { groupId, profileProjection, origin } = event.data;
  if (!groupId || !ctx.allowed(groupId)) return;
  const { directory, ids } = ctx;
  const gid = ids.show(groupId);
  directory.gl.delete(gid);
  if (event.data.membersRefreshed !== true) return;
  const previous = directory.gml.get(gid);
  directory.gml.delete(gid);
  const group = await directory.group(groupId, true);
  if (!directory.snapshots.has(previous)) return;
  const next = await directory.members(groupId, true);
  if (
    profileProjection !== "complete" ||
    !directory.snapshots.has(next) ||
    ["contact_sync", "catchup"].includes(origin) ||
    !fresh(event.createdAt, ctx.opt)
  )
    return;
  // 上游只告知群资料变化。对两次完整本地快照求差，不猜测操作者。
  const events = [];
  for (const [from, to, kind] of [
    [previous, next, "decrease"],
    [next, previous, "increase"],
  ]) {
    for (const [id, member] of from) {
      if (to.has(id) || !ctx.allowed(groupId, member.id)) continue;
      events.push(
        notice(ctx, groupId, member.id, kind, {
          group_name: group.group_name,
          sender: member,
          wx: event.data,
        }),
      );
    }
  }
  if (events.length) return { events };
}

export async function handleEvent(ctx, event) {
  const data = event.data;
  switch (event.kind) {
    case "message.committed":
      return message(ctx, event);
    case "message.updated":
      if (data.change === "file_upload_completed") return message(ctx, event);
      break;
    case "message.recalled":
      return recalled(ctx, data);
    case "friend_request.updated":
      return requested(ctx, event);
    case "group.updated":
      return groupChanged(ctx, event);
    case "contact.updated":
      if (data.contactId) {
        ctx.directory.fl.delete(ctx.ids.show(data.contactId));
        if (data.relationship !== "removed")
          await ctx.directory.friend(data.contactId, true);
      }
      break;
  }
}
