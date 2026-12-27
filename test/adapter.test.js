import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { install } from "../lib/adapter.js";
import { normalize } from "../lib/config.js";
import { Client } from "../lib/api.js";
import { State } from "../lib/state.js";
import { publicAddress, readMedia } from "../lib/media.js";
import { Daemon, json, peer, room, serverId, token, until } from "./daemon.js";

class Host extends EventEmitter {
  adapter = [];
  uin = [];
  stat = { online: 2 };
  records = [];
  logs = [];
  master = { wxid_a: [peer] };
  makeLog(...args) {
    this.logs.push(args);
  }
  makeForwardMsg(data) {
    return { type: "node", data };
  }
  async sendForwardMsg(send, nodes) {
    const results = [];
    for (const node of nodes) results.push(await send(node.message));
    return results;
  }
  prepareEvent(e) {
    const bot = (e.bot = this[e.self_id]);
    if (e.user_id) e.friend = bot.pickFriend(e.user_id);
    if (e.group_id) {
      e.group = bot.pickGroup(e.group_id);
      if (e.user_id) e.member = e.group.pickMember(e.user_id);
    }
  }
  em(name, e) {
    this.prepareEvent(e);
    if (e.message) {
      const contact = e.group || e.friend;
      e.isGroup = Boolean(e.group);
      e.isPrivate = !e.isGroup;
      e.isMaster = Boolean(this.master[e.self_id]?.includes(String(e.user_id)));
      e.msg = "";
      for (const item of e.message) {
        if (item.type === "text") e.msg += item.text.trim();
        if (item.type === "at") {
          if (item.qq === e.self_id) e.atBot = true;
          else e.at = item.qq;
        }
        if (item.type === "reply") e.getReply = () => contact.getMsg(item.id);
        if (item.type === "image") (e.img ??= []).push(item.url);
      }
      e.reply = (msg, quote) =>
        contact.sendMsg(
          quote ? [{ type: "reply", id: e.message_id }, msg] : msg,
        );
      e.recall = () => contact.recallMsg(e.message_id);
    }
    this.records.push({ name, e });
  }
}

async function setup(t, overrides = {}, names = ["a"]) {
  const daemon = await new Daemon().start();
  const accounts = names.map((id) => daemon.add(id));
  const dir = await mkdtemp(join(tmpdir(), "yz-agentwechat-"));
  const host = new Host();
  const opts = normalize({
    api: daemon.api,
    token,
    retryMinMs: 30,
    retryMaxMs: 90,
    accounts: names.map((accountId) => ({ accountId })),
    ...overrides,
  });
  const start = async () => {
    const adapter = await install(host, opts, dir);
    try {
      await until(() => host.uin.length === accounts.length);
    } catch {
      throw Error("等待账号启动失败，模拟 API 调用数 " + daemon.calls.length);
    }
    return adapter;
  };
  t.after(async () => {
    await host.adapter[0]?.stop();
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });
  const event = async (name, index = 0) => {
    const result = () => host.records.filter((v) => v.name === name)[index]?.e;
    await until(result);
    return result();
  };
  return {
    daemon,
    dir,
    a: accounts[0],
    b: accounts[1],
    host,
    opts,
    start,
    event,
  };
}

test("账号注册、私聊、群聊 @ 和超长服务端 ID、回复及撤回", async (t) => {
  const { host, daemon, a, start, event } = await setup(t);
  const adapter = await start();
  adapter.load();
  const bot = host.wxid_a;
  assert.equal(bot.adapter.id, "AgentWeChat");
  assert.equal(bot.platform, "WeChat");
  assert.equal(bot.isOnline, true);
  assert.equal(bot.wx.accountId, "a");
  assert.equal(bot.uin, "wxid_a");
  await until(() =>
    host.logs.some(([, message]) => message === "事件监听已启动（SSE）"),
  );
  await until(() => bot.fl.size && bot.gl.size);
  assert.equal(bot.gml.size, 0);
  daemon.message(a, "private");
  const p = await event("message.private.friend");
  assert.ok(p.isPrivate && p.isMaster && /^#帮助$/.test(p.msg));
  assert.ok(
    host.logs.some(
      ([, message]) =>
        message.startsWith("好友消息：") && message.endsWith("#帮助"),
    ),
  );
  const sent = await p.reply("回复", true);
  const initial = daemon.calls.find((c) => c.path === "/sends");
  assert.deepEqual(initial.body.quote, { messageId: "private", serverId });
  assert.equal(sent.message_id, "local-1");
  assert.equal(sent.task_id, "task-1");
  assert.equal(sent.server_id, "9900000000000000001");
  assert.equal((await p.friend.getMsg(sent.message_id)).msg, "回复");
  await p.friend.recallMsg(sent.message_id);
  const recall = daemon.calls.at(-1);
  assert.equal(recall.path, "/messages/local-1/recall");
  assert.deepEqual(recall.body, { serverId: sent.server_id });
  assert.ok(recall.key);
  await assert.rejects(p.recall(), { code: "recall_own_only" });
  daemon.message(a, "group", {
    threadId: room,
    body: "@群内 机器人\u2005\u200b #帮助",
    mentions: { self: true, userIds: ["wxid_a", "wxid_target"] },
  });
  const e = await event("message.group.normal");
  assert.equal(e.msg, "#帮助");
  assert.ok(
    host.logs.some(
      ([, message]) =>
        message.startsWith("群消息：[测试群, ") && message.endsWith("#帮助"),
    ),
  );
  assert.ok(e.isGroup && e.atBot && e.member.is_admin);
  assert.equal(e.at, "wxid_target");
  assert.equal(e.sender.card, "名片");
  assert.equal(e.group.group_name, "测试群");
  const reply = await e.group.sendMsg(["😀", { type: "at", qq: peer }, " hi"]);
  const body = daemon.calls.filter((c) => c.path === "/sends").at(-1).body;
  assert.deepEqual(body.mentions.userIds, [peer]);
  assert.deepEqual(body.mentions.positions, [{ start: 2, end: 10, index: 0 }]);
  assert.equal(body.text, "😀@member\u2005 hi");
  daemon.message(a, "quoted", {
    threadId: room,
    body: "@机器人 #引用",
    mentions: { self: true, userIds: [] },
    quote: { serverId: reply.server_id, senderId: "wxid_a" },
  });
  const q = await event("message.group.normal", 1);
  assert.equal(q.msg, "#引用");
  assert.equal((await q.getReply()).message_id, reply.message_id);
  assert.equal((await e.group.getChatHistory(null, 2)).length, 2);
  await assert.rejects(e.group.getMsg("private"), { code: "message_mismatch" });
});

test("首次忽略历史、catchup、自身、过期和重复，断线续传，重载清理", async (t) => {
  const { daemon, a, host, start, event, dir } = await setup(t);
  daemon.message(a, "old");
  const first = await start();
  daemon.message(a, "sync", {}, { origin: "catchup" });
  daemon.message(a, "self", { direction: "outgoing", senderId: a.ownUsername });
  daemon.message(a, "expired", { createdAt: "2020-01-01T00:00:00Z" });
  const fresh = daemon.message(a, "new");
  await event("message.private.friend");
  daemon.message(a, "new");
  const dropped = [...a.stream][0];
  dropped.end();
  await until(() => !a.stream.has(dropped));
  daemon.message(a, "offline");
  await event("message.private.friend", 1);
  const resume = daemon.calls.filter((c) => c.path === "/events/stream")[1];
  assert.ok(BigInt(resume.query.after) >= BigInt(fresh.cursor));
  const second = await start();
  assert.notEqual(first, second);
  assert.equal(host.adapter.length, 1);
  assert.equal(host.listenerCount("exit"), 1);
  await until(() => a.stream.size === 1);
  daemon.message(a, "new");
  daemon.message(a, "after");
  await event("message.private.friend", 2);
  assert.deepEqual(
    host.records.filter((v) => v.e.message).map((v) => v.e.message_id),
    ["new", "offline", "after"],
  );
  await second.stop();
  await until(() => !a.stream.size);
  assert.deepEqual(host.uin, []);
  assert.equal(host.wxid_a, undefined);
  assert.equal(host.adapter.length, 0);
  assert.equal(host.listenerCount("exit"), 0);
  const state = await readFile(join(dir, (await readdir(dir))[0]), "utf8");
  assert.equal(JSON.parse(state).after, String(a.cursor));
  assert.ok(
    !state.includes(token) && !JSON.stringify(host.logs).includes(token),
  );
});

test("扫描二维码登录按 generation 读取图像并等待操作完成", async (t) => {
  const { daemon, opts, a } = await setup(t);
  const api = new Client(opts[0], new AbortController().signal);
  let generation;
  daemon.intercept = async (request, res) => {
    if (request.path === "/auth/login") {
      const job = daemon.task(request.a, {
        state: "awaiting_scan",
        result: { qrAvailable: true, qrGeneration: 1 },
      });
      json(res, job, 202);
      return true;
    }
    if (request.path === "/account-operations/task-1") {
      json(res, { ...request.a.tasks.get("task-1"), state: "succeeded" });
      return true;
    }
    if (request.path === "/account-operations/task-1/qr") {
      generation = request.query.generation;
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from("89504e470d0a1a0a", "hex"));
      return true;
    }
  };
  const job = await api.submit("/auth/login", {
    strategy: "qr",
    forceQr: true,
  });
  assert.equal(job.state, "awaiting_scan");
  const qr = await api.request("/account-operations/task-1/qr", {
    query: { generation: 1 },
    binary: 1024,
  });
  assert.equal(qr.mime, "image/png");
  assert.equal(generation, "1");
  assert.equal(qr.buffer.toString("hex"), "89504e470d0a1a0a");
  assert.equal(
    (await api.wait(job, "/account-operations", "succeeded")).state,
    "succeeded",
  );
  assert.equal(a.tasks.has("task-1"), true);
});

test("SSE 游标 410 和流中 error，重设边界后正常接收", async (t) => {
  const { a, daemon, start, event } = await setup(t);
  let attempts = 0;
  daemon.intercept = ({ path }, res) => {
    if (path !== "/events/stream") return;
    attempts++;
    if (attempts === 1) {
      daemon.message(a, "history");
      json(res, { error: { code: "event_cursor_expired" } }, 410);
      return true;
    }
    if (attempts === 2) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        'event: error\ndata: {"error":{"code":"event_cursor_expired"}}\n\n',
      );
      return true;
    }
  };
  await start();
  await until(() => attempts >= 3 && a.stream.size === 1);
  daemon.message(a, "live");
  assert.equal((await event("message.private.friend")).message_id, "live");
});

test("双账号同一消息 ID 隔离、主人与黑白名单、切号及掉线通知", async (t) => {
  const { daemon, host, a, b, event, start } = await setup(
    t,
    { allowGroups: [room], denyUsers: ["wxid_block"] },
    ["a", "b"],
  );
  await start();
  for (const account of [a, b]) {
    daemon.message(account, "block", {
      threadId: room,
      senderId: "wxid_block",
    });
    daemon.message(account, "skip", { threadId: "other@chatroom" });
    daemon.message(account, "same");
  }
  await event("message.private.friend", 1);
  const list = host.records
    .filter((item) => item.e.message)
    .map((item) => item.e);
  assert.equal(list.length, 2);
  assert.equal(list.find((e) => e.self_id === "wxid_a").isMaster, true);
  assert.equal(list.find((e) => e.self_id === "wxid_b").isMaster, false);
  assert.notEqual(host.wxid_a.fl, host.wxid_b.fl);
  assert.notEqual(host.wxid_a.gml, host.wxid_b.gml);
  assert.equal(
    daemon.calls.filter((call) => call.path === "/events/stream").length,
    2,
  );
  assert.ok(!host.records.some((item) => item.name.startsWith("disconnect.")));
  a.ownUsername = "wxid_new";
  daemon.push(a, "account.updated", { accountId: "a" });
  await event("disconnect.wxid_a");
  await until(() => host.wxid_new);
  assert.equal(host.wxid_a, undefined);
  b.online = false;
  daemon.push(b, "account.connection", { state: "auth_required" });
  await event("disconnect.wxid_b");
  await until(() => host.uin.includes("wxid_new"));
  await until(() => !host.uin.includes("wxid_b"));
  assert.deepEqual(host.uin, ["wxid_new"]);
});

test("可选数字映射跨重载持久化，微信 ID 和消息 ID 原样传回", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "yz-agentwechat-map-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opt = normalize({
    api: "http://127.0.0.1:6174/v1",
    token,
    numericIds: true,
    accounts: [{ accountId: "a" }],
  })[0];
  const first = new State(dir, opt, "local-daemon", "wxid_a");
  await first.loadIds();
  const groupId = first.show(room);
  const userId = first.show(peer);
  assert.ok(Number.isSafeInteger(groupId) && Number.isSafeInteger(userId));
  assert.notEqual(groupId, userId);
  await first.flushIds();
  const selfId = "wxid_a";
  const master = selfId + ":" + userId;
  assert.equal(master, "wxid_a:" + userId);
  await first.close();
  const opts = [opt];
  const reopened = new State(dir, opts[0], "local-daemon", "wxid_a");
  await reopened.loadIds();
  assert.equal(reopened.raw(groupId), room);
  assert.equal(reopened.raw(userId), peer);
  await reopened.close();
});

test("数字映射模式的群 @ 保持 Bot 身份、映射成员并命中独立主人列表", async (t) => {
  const { daemon, a, host, event, start } = await setup(t, {
    numericIds: true,
  });
  await start();
  const wx = host.wxid_a.wx;
  host.master.wxid_a = [String(await wx.id(peer))];
  daemon.message(a, "mapped", {
    threadId: room,
    body: "@机器人\u2005#帮助",
    mentions: { self: true, userIds: [a.ownUsername, "wxid_other"] },
  });
  const e = await event("message.group.normal");
  assert.equal(e.msg, "#帮助");
  assert.ok(e.atBot && e.isMaster);
  assert.equal(e.self_id, a.ownUsername);
  assert.equal(wx.rawId(e.at), "wxid_other");
  assert.equal(wx.rawId(e.group_id), room);
});

test(
  "停用时主动取消已收到响应头但无后续数据的 SSE 读取",
  { timeout: 2000 },
  async (t) => {
    const controller = new AbortController();
    let released = false;
    // 模拟 fetch 返回响应头后底层连接仍然保持打开的情况。
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              released = true;
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    const opt = normalize({ token, accounts: [{ accountId: "a" }] })[0];
    const client = new Client(opt, controller.signal);
    const stream = client.stream("0", 1000, () =>
      setImmediate(() => controller.abort()),
    );
    await assert.rejects(stream.next(), { code: "stopped" });
    assert.equal(released, true);
  },
);

test("图片、语音、视频、文件及表情上传，下载和上传完成通知", async (t) => {
  const { daemon, a, host, start, event, dir } = await setup(t);
  const file = join(dir, "example.pdf");
  await writeFile(file, "pdf");
  const testOptions = normalize({
    api: daemon.api,
    token,
    accounts: [{ accountId: "a", mediaRoots: [dir] }],
  });
  await start();
  await install(host, testOptions, dir);
  await until(() => host.wxid_a);
  const friend = host.wxid_a.pickFriend(peer);
  const receipt = await friend.sendMsg([
    { type: "image", file: Buffer.from("png") },
    { type: "record", file: "base64://bXAz" },
    { type: "video", data: { file: "data:video/mp4;base64,bXA0" } },
    { type: "file", file, name: "附件.pdf" },
    { type: "wx.emoji", file: Buffer.from("GIF89a") },
  ]);
  assert.equal(receipt.message_id.length, 5);
  const uploads = daemon.calls.filter((c) => c.path === "/uploads");
  assert.equal(uploads.length, 5);
  assert.match(uploads[3].body.toString(), /附件.pdf/);
  assert.match(uploads[3].body.toString(), /pdf/);
  assert.deepEqual(
    daemon.calls.filter((c) => c.path === "/sends").map((c) => c.body.kind),
    ["image", "voice", "video", "file", "sticker"],
  );
  await friend.recallMsg(receipt.message_id[0]);
  for (const type of [3, 34, 43, 47])
    daemon.message(a, "in" + type, { type, body: null });
  daemon.message(a, "infile", {
    type: 49,
    appMessageType: 6,
    body: "附件.pdf",
  });
  await event("message.private.friend", 3);
  await until(() => daemon.calls.some((c) => c.path === "/messages/infile"));
  daemon.push(a, "message.updated", {
    origin: "live",
    direction: "incoming",
    messageId: "infile",
    threadId: peer,
    change: "file_upload_completed",
  });
  await event("message.private.friend", 4);
  const incoming = host.records
    .filter((item) => item.e.message)
    .map((item) => item.e);
  assert.match(incoming[0].img[0], /^data:image\/png;base64,/);
  assert.deepEqual(
    incoming.map((e) => e.message[0].type),
    ["image", "record", "video", "wx.emoji", "file"],
  );
  for (const e of incoming)
    assert.equal((await e.message[0].download()).length, 8);
});

test("幂等键找回、同键重试、拒绝、未知结果及超时", async (t) => {
  const { daemon, host, start, opts } = await setup(t, { taskTimeoutMs: 90 });
  await start();
  const friend = host.wxid_a.pickFriend(peer);
  let firstKey;
  daemon.intercept = ({ path, body, key, a, query }, res) => {
    if (path === "/contacts/hang") return true;
    if (path === "/sends/by-idempotency-key" && query.key === firstKey) {
      json(res, { error: { code: "not_found" } }, 404);
      return true;
    }
    if (path !== "/sends") return;
    if (body.text === "lost") {
      daemon.sent(a, body, key);
      res.destroy();
    } else if (body.text === "retry") {
      if (!firstKey) {
        firstKey = key;
        res.destroy();
      } else json(res, daemon.sent(a, body, key));
    } else json(res, daemon.task(a, { state: body.text, destination: peer }));
    return true;
  };
  assert.equal((await friend.sendMsg("lost")).message_id, "local-1");
  await friend.sendMsg("retry");
  const keys = daemon.calls
    .filter((c) => c.path === "/sends")
    .map((c) => c.key);
  assert.deepEqual(keys.slice(1), [firstKey, firstKey]);
  await assert.rejects(friend.sendMsg("needs_review"), {
    code: "needs_review",
  });
  await assert.rejects(friend.sendMsg("failed"), { code: "failed" });
  await assert.rejects(friend.sendMsg("queued"), { code: "outcome_unknown" });
  const client = new Client(opts[0], new AbortController().signal);
  await assert.rejects(client.request("/contacts/hang", { timeout: 50 }), {
    code: "timeout",
  });
  assert.equal(daemon.calls.filter((c) => c.path === "/sends").length, 6);
});

test("好友申请版本、群变动、拍一拍、撤回通知和管理权限", async (t) => {
  const { daemon, host, start, a, event } = await setup(t, {
    watchMembers: true,
  });
  await start();
  daemon.message(a, "g", { threadId: room });
  const { group, bot } = await event("message.group.normal");
  assert.ok(group.is_owner);
  assert.deepEqual(await group.getMemberList(), [peer, "wxid_a"]);
  a.members = ["wxid_a", "wxid_join"];
  daemon.push(a, "group.updated", {
    groupId: room,
    origin: "live",
    profileProjection: "complete",
    membersRefreshed: true,
  });
  assert.equal((await event("notice.group.increase")).user_id, "wxid_join");
  assert.equal((await event("notice.group.decrease")).user_id, peer);
  daemon.push(a, "friend_request.updated", {
    requestId: "r",
    source: "remote_sync",
  });
  const request = await event("request.friend.add");
  await request.approve();
  assert.deepEqual(daemon.calls.at(-1).body, { expectedVersion: "v2" });
  await assert.rejects(request.approve(false), {
    code: "unsupported_friend_rejection",
  });
  daemon.message(a, "pat", {
    threadId: room,
    type: 49,
    summary: { kind: "pat", fromId: peer, pattedId: "wxid_a" },
  });
  assert.equal((await event("notice.group.poke")).target_id, "wxid_a");
  daemon.push(a, "message.recalled", {
    origin: "live",
    messageId: "g",
    threadId: room,
    serverId,
  });
  assert.equal((await event("notice.group.recall")).message_id, "g");
  await group.setName("新群");
  await group.announce("新公告");
  await group.kickMember(peer);
  assert.deepEqual(daemon.calls.at(-1).body, { members: [peer] });
  await group.setAdmin(peer);
  assert.equal(daemon.calls.at(-1).method, "PUT");
  await bot.pickUser(peer).setRemark("朋友");
  assert.deepEqual(daemon.calls.at(-1).body, {
    expectedVersion: "rev",
    remark: "朋友",
  });
  assert.ok((await group.getAvatarUrl()).startsWith("data:image/"));
  assert.throws(() => group.muteAll(), { code: "unsupported_on_wechat" });
});

test("微信卡片、朋友圈和收藏读取、原生合并转发及节点降级", async (t) => {
  const { daemon, host, start } = await setup(t, { allowAdmin: false });
  await start();
  const bot = host.wxid_a;
  assert.equal(bot.wx.supports("mute"), false);
  assert.equal(bot.wx.supports("admin"), false);
  await assert.rejects(bot.pickGroup(room).setName("群名"), {
    code: "admin_disabled",
  });
  const group = bot.pickGroup(room);
  await bot.wx.moments({ limit: 5 });
  await bot.wx.favorites({ search: "资料" });
  await bot.wx.pat(room, peer);
  await bot.wx.share(room, { title: "主页", url: "https://example.com" });
  await bot.wx.contactCard(room, peer);
  await bot.wx.location(room, { latitude: 30, longitude: 120, name: "地点" });
  const msg = await group.sendMsg({ type: "at", qq: "all" });
  assert.equal(
    daemon.calls.filter((c) => c.path === "/sends").at(-1).body.mentions.all,
    true,
  );
  const combined = await group.sendForwardMsg([{ message_id: msg.message_id }]);
  assert.equal(combined.message_id, "combined");
  const fallback = await group.sendMsg(
    group.makeForwardMsg([{ message: "A" }, { message: "B" }]),
  );
  assert.equal(fallback.results.length, 2);
  assert.deepEqual(
    daemon.calls
      .filter((c) => c.path === "/sends")
      .slice(0, 4)
      .map((c) => c.body.kind),
    ["pat", "share", "contact_card", "location"],
  );
});

test("路径、媒体大小、私网和配置安全", async () => {
  const ctx = {
    signal: new AbortController().signal,
    opt: { mediaRoots: [], allowRemoteMedia: true },
  };
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "0.0.0.0",
    "169.254.169.254",
    "192.168.0.1",
    "::1",
    "fc00::1",
    "::ffff:7f00:1",
    "2002:7f00:1::",
    "2001:db8::1",
  ])
    assert.equal(publicAddress(ip), false);
  assert.ok(publicAddress("8.8.8.8"));
  for (const input of [
    "http://127.1/path",
    "http://[::1]",
    "https://user:pass@example.org/",
    "http://2130706433",
  ])
    await assert.rejects(readMedia(input, 32, ctx), {
      code: "media_host_denied",
    });
  await assert.rejects(readMedia("../config/config.json", 32, ctx), {
    code: "media_path_denied",
  });
  await assert.rejects(readMedia(Buffer.alloc(33), 32, ctx), {
    code: "size_limit",
  });
  assert.throws(() => normalize({ token, accounts: [{ accountId: 123 }] }));
  assert.throws(() =>
    normalize({ token, api: "http://remote", accounts: [{ accountId: "a" }] }),
  );
});

test("SSE 注释保持连接、静默超时自动重连、限流", async (t) => {
  const { a, daemon, start, host, event } = await setup(t, {
    heartbeatMs: 300,
    incomingPerMinute: 1,
    outgoingPerMinute: 1,
  });
  await start();
  const first = [...a.stream][0];
  for (let i = 0; i < 4; i++) {
    await delay(100);
    first.write(": ping\n\n");
  }
  assert.ok(a.stream.has(first));
  await until(() => !a.stream.has(first) && a.stream.size === 1);
  daemon.message(a, "one");
  daemon.message(a, "two");
  const e = await event("message.private.friend");
  await until(() => daemon.calls.some((c) => c.path === "/messages/two"));
  assert.equal(host.records.filter((r) => r.e.message).length, 1);
  daemon.intercept = ({ path, a, body, key }, res) => {
    if (path !== "/sends") return;
    json(res, daemon.sent(a, body, key));
    return true;
  };
  await e.reply("ok");
  await assert.rejects(e.reply("blocked"), { code: "send_rate_limit" });
});
