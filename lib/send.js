import { randomUUID } from "node:crypto";
import { ApiError, part } from "./api.js";
import { isGroup } from "./messages.js";
import { upload } from "./media.js";
import { validId } from "./config.js";

const mediaKinds = {
  image: "image",
  record: "voice",
  video: "video",
  file: "file",
  "wx.emoji": "sticker",
};

function normalize(item) {
  if (typeof item === "string" || typeof item === "number")
    return { type: "text", text: String(item) };
  if (!item || typeof item.type !== "string")
    throw new ApiError("invalid_segment");
  if (item.type === "node") return item;
  return item.data && typeof item.data === "object"
    ? { ...item.data, type: item.type }
    : item;
}

function textBody(ctx, thread, items) {
  let text = "";
  const userIds = [];
  const positions = [];
  let all = false;
  for (const item of items) {
    if (item.type === "text") {
      text += String(item.text ?? "");
      continue;
    }
    if (!isGroup(thread)) throw new ApiError("mentions_require_group");
    const target = item.qq ?? item.user_id;
    if (target === "all") all = true;
    else {
      const raw = ctx.ids.raw(target);
      if (!userIds.includes(raw)) userIds.push(raw);
    }
    const index = all ? 0 : userIds.indexOf(ctx.ids.raw(target));
    if (all && userIds.length) throw new ApiError("mixed_mentions");
    // 位置采用 UTF-16 偏移，daemon 会用群内实际昵称替换标签。
    const start = text.length;
    text += all ? "@all\u2005" : "@member\u2005";
    positions.push({ start, end: text.length, index });
  }
  if (!text) throw new ApiError("empty_message");
  const body = { threadId: thread, text };
  if (positions.length) {
    if (ctx.capabilities.textMentions === false)
      throw new ApiError("unsupported_mentions");
    body.mentions = all ? { all: true, positions } : { userIds, positions };
  }
  return body;
}

function card(threadId, item) {
  switch (item.type) {
    case "wx.link":
    case "share":
      return {
        kind: "share",
        threadId,
        title: item.title,
        url: item.url,
        description: item.description ?? item.content,
        thumbnailUrl: item.thumbnailUrl ?? item.image,
      };
    case "location":
      return {
        kind: "location",
        threadId,
        latitude: item.latitude ?? item.lat,
        longitude: item.longitude ?? item.lng,
        name: item.name ?? item.title,
        address: item.address,
        coordinateSystem: item.coordinateSystem,
      };
    case "wx.contact_card":
      return { kind: "contact_card", threadId, contactId: item.contactId };
    case "wx.pat":
      return {
        kind: "pat",
        threadId,
        userId: item.userId,
        referenceMessageId: item.referenceMessageId,
      };
    default:
      throw new ApiError("unsupported_segment");
  }
}

function parts(ctx, thread, input) {
  const items = (Array.isArray(input) ? input : [input]).map(normalize);
  const result = [];
  let text = [];
  let reply;
  const flush = () => {
    if (text.length) result.push({ body: textBody(ctx, thread, text) });
    text = [];
  };
  for (const item of items) {
    switch (item.type) {
      case "reply":
        if (reply || !validId(item.id)) throw new ApiError("invalid_reply");
        reply = item.id;
        break;
      case "at":
      case "text":
        text.push(item);
        break;
      case "node":
        flush();
        result.push({ nodes: item.data });
        break;
      default: {
        flush();
        const kind =
          Object.hasOwn(mediaKinds, item.type) && mediaKinds[item.type];
        if (kind) result.push({ body: { kind, threadId: thread }, item });
        else result.push({ body: card(thread, item) });
      }
    }
  }
  flush();
  if (!result.length) throw new ApiError("empty_message");
  if (reply) {
    const target = result.find(
      (piece) =>
        piece.body &&
        (!piece.body.kind ||
          ["image", "video", "voice", "sticker"].includes(piece.body.kind)),
    );
    if (!target) throw new ApiError("unsupported_quote_send_kind");
    target.reply = reply;
  }
  return result;
}

async function mediaBody(ctx, item, body) {
  const { api } = ctx;
  if (body.kind === "sticker") {
    if (ctx.capabilities.stickers === false)
      throw new ApiError("unsupported_sticker");
    if (item.source) {
      body.source = item.source;
      return;
    }
    const sourceId = await upload(ctx, item, "sticker");
    const task = await api.submit("/sticker-preparations", {
      sourceId,
      fit: true,
    });
    const ready = await api.wait(task, "/media-jobs", "available");
    body.source = { kind: "prepared", preparationId: ready.id };
    return;
  }
  body.sourceId = await upload(ctx, item, body.kind);
  if (body.kind === "image" && item.imageQuality)
    body.imageQuality = item.imageQuality;
  if (body.kind === "video" && item.videoQuality)
    body.videoQuality = item.videoQuality;
}

function receipts(ctx, job, thread, media) {
  const { messages } = ctx;
  if ((media ? job.threadId : job.destination) !== thread)
    throw new ApiError("send_mismatch");
  if (!media)
    return [messages.sent(thread, job.id, job.localMessageId, job.serverId)];
  const result = job.result || {};
  if (job.kind === "sticker_send")
    return [
      messages.sent(thread, job.id, result.messageId, result.serverMessageId),
    ];
  const ids = Array.isArray(result.messageIds) ? result.messageIds : [];
  const chunks = Array.isArray(result.chunks) ? result.chunks : [];
  if (chunks.some((chunk) => chunk.state !== "accepted"))
    throw new ApiError("partial", 0, { taskId: job.id });
  const count = Math.max(1, ids.length, chunks.length);
  return Array.from({ length: count }, (_, index) =>
    messages.sent(
      thread,
      job.id,
      ids[index],
      chunks[index]?.serverMessageId ??
        (count === 1 ? job.serverMessageId : null),
    ),
  );
}

function reserve(ctx, thread) {
  const { opt } = ctx;
  ctx.signal.throwIfAborted();
  if (!ctx.allowed(thread)) throw new ApiError("destination_denied");
  if (!ctx.rate.take("out", opt.outgoingPerMinute))
    throw new ApiError("send_rate_limit");
}

async function sendPart(ctx, thread, piece) {
  const { body, item, reply } = piece;
  reserve(ctx, thread);
  if (reply) body.quote = await ctx.messages.quote(thread, reply);
  if (item) await mediaBody(ctx, item, body);
  const key = randomUUID();
  try {
    const initial = await ctx.api.submit("/sends", body, { key });
    const job = await ctx.api.wait(
      initial,
      item ? "/media-jobs" : "/sends",
      body.kind === "sticker" ? "available" : "accepted",
    );
    return receipts(ctx, job, thread, Boolean(item));
  } catch (err) {
    if (err instanceof ApiError) err.idempotencyKey = key;
    throw err;
  } finally {
    // daemon 仅允许释放尚未被任务引用的暂存源。
    if (body.sourceId && !ctx.signal.aborted) {
      await ctx.api
        .request("/uploads/" + part(body.sourceId), { method: "DELETE" })
        .catch(() => {});
    }
  }
}

function combine(results) {
  if (results.length === 1) return results[0];
  return {
    message_id: results.map((item) => item.message_id).filter(Boolean),
    time: results.at(-1)?.time,
    results,
  };
}

export async function nativeForward(ctx, thread, ids, source, title) {
  if (ctx.capabilities.messageForward === false)
    throw new ApiError("unsupported_forward");
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 100 ||
    ids.some((id) => !validId(id))
  )
    throw new ApiError("invalid_forward");
  reserve(ctx, thread);
  const done = await ctx.api.operation("/forwards", {
    mode: "combine",
    destination: thread,
    sourceThreadId: source,
    title,
    messageIds: ids,
  });
  if (done.result?.destination !== thread || !done.result.items?.length)
    throw new ApiError("invalid_forward_result");
  const results = done.result.items.map((item) => {
    if (item.state !== "accepted")
      throw new ApiError("partial", 0, { taskId: done.id });
    return ctx.messages.sent(
      thread,
      done.id,
      item.localMessageId,
      item.serverId,
    );
  });
  return combine(results);
}

async function forward(ctx, thread, data, depth) {
  const nodes = Array.isArray(data) ? data : [data];
  if (!nodes.length || nodes.length > 100 || nodes.some((node) => !node))
    throw new ApiError("invalid_forward");
  if (nodes.every((node) => validId(node.message_id) && node.message == null))
    return nativeForward(
      ctx,
      thread,
      nodes.map((node) => node.message_id),
    );
  if (nodes.some((node) => node.message == null))
    throw new ApiError("invalid_forward");
  // 人工构建的节点没有微信本地 ID，沿用 Yunzai 顺序发送的降级语义。
  const sent = await ctx.host.sendForwardMsg(
    (msg) => send(ctx, thread, msg, depth + 1),
    nodes,
  );
  return combine(sent.flatMap((item) => item.results || [item]));
}

export async function send(ctx, thread, input, depth = 0) {
  if (depth > 4) throw new ApiError("forward_depth");
  const pieces = parts(ctx, thread, input);
  const results = [];
  for (const piece of pieces) {
    try {
      if (piece.nodes) {
        const result = await forward(ctx, thread, piece.nodes, depth);
        results.push(...(result.results || [result]));
      } else results.push(...(await sendPart(ctx, thread, piece)));
    } catch (err) {
      if (results.length) err.completed = results;
      throw err;
    }
  }
  return combine(results);
}
