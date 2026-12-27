import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  Daemon,
  copyPlugin,
  peer,
  room,
  token,
  until,
  simulateLogin,
} from "./daemon.js";

// 从指定源码创建隔离实例，只加载本插件和探针。端口、配置和计数均独立。
const source = resolve(process.argv[2]);
const modules = resolve(process.argv[3] || join(source, "node_modules"));
const cwd = process.cwd();
const root = await mkdtemp(join(tmpdir(), "agentwechat-trss-"));
const name = "Yunzai-AgentWeChat-Plugin";
const daemon = await new Daemon().start();
const a = daemon.add("a");
let linked = false;
let loader;

async function prepare() {
  for (const file of ["lib", "config/default_config", "package.json"])
    await cp(join(source, file), join(root, file), { recursive: true });
  await symlink(modules, join(root, "node_modules"), "junction");
  linked = true;
  const dir = join(root, "plugins", name);
  await copyPlugin(dir);
  await mkdir(join(root, "renderers"));
  await mkdir(join(root, "config/config"));
  const conf = (file, value) =>
    writeFile(join(root, "config/config", file + ".yaml"), value);
  await conf(
    "bot",
    "file_watch: false\nonline_msg_exp: 0\nlog_level: warn\nplugin_load_timeout: 3\n",
  );
  await conf(
    "other",
    `master: ["wxid_a:${peer}"]\nblackUser: ["wxid_black"]\n`,
  );
  await conf(
    "group",
    `"wxid_a:${room}":\n  groupCD: 0\n  singleCD: 0\n  onlyReplyAt: 1\n`,
  );
  await conf(
    "server",
    "auth:\n  X-Trss-Test: enabled\nredirect: /trss-auth-required\n",
  );
  await mkdir(join(root, "plugins", "probe"));
  await writeFile(
    join(root, "plugins", "probe", "index.js"),
    `
export class Probe extends plugin {
  constructor() {
    super({ name: "探针", rule: [{ reg: "^#(帮助|引用|私聊|黑名单|忽略)$", fnc: "acceptCommand" }] })
  }
  acceptCommand(e) {
    globalThis.commands.push(e)
    return true
  }
}
`,
  );
}

async function checkPanel(origin, authLogs) {
  const base = origin + "/agentwechat";
  const password = randomBytes(24).toString("hex");
  const newPassword = randomBytes(24).toString("hex");
  const resetPassword = randomBytes(24).toString("hex");
  const publicHeaders = { origin, "X-AgentWeChat": "panel" };
  let cookie;
  function request(path, method = "GET", body, extra = {}) {
    const headers = { ...publicHeaders, ...extra };
    if (cookie) headers.cookie = cookie;
    if (body) headers["Content-Type"] = "application/vnd.agentwechat+json";
    return fetch(base + path, {
      method,
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
    });
  }

  // TRSS 保护其他路由。即使提供了有效的云崽鉴权头，也不能访问面板数据。
  const adjacent = await fetch(base + "-other", { redirect: "manual" });
  assert.equal(adjacent.headers.get("location"), "/trss-auth-required");
  for (const path of ["", "/"]) {
    const response = await request(path);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/agentwechat/login");
  }
  const loginPage = await request("/login");
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /一次性设置码/);
  for (const path of ["/style.css", "/login.js"])
    assert.equal((await request(path)).status, 200);
  const status = await request("/api/auth/status");
  assert.deepEqual(await status.json(), {
    configured: false,
    authenticated: false,
  });
  const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");
  const latestCode = () => {
    const entry = [...authLogs]
      .reverse()
      .find(
        (item) =>
          item.level === "mark" && /[a-f0-9]{32}$/.test(stripAnsi(item.msg)),
      );
    assert.ok(entry, "应通过 Bot.makeLog 输出设置码");
    return /([a-f0-9]{32})$/.exec(stripAnsi(entry.msg))[1];
  };
  const setupCode = latestCode();
  const codeFile = join(
    root,
    "plugins",
    name,
    "data/agent-wechat/web-setup.txt",
  );
  await assert.rejects(readFile(codeFile), { code: "ENOENT" });
  const anonymousTask = "/api/login/00000000-0000-0000-0000-000000000000";
  for (const [path, method] of [
    ["/panel.js", "GET"],
    ["/api/config", "GET"],
    ["/api/config", "PUT"],
    ["/api/accounts/discover", "POST"],
    ["/api/login", "POST"],
    [anonymousTask, "GET"],
    [anonymousTask + "/cancel", "POST"],
    ["/api/auth/password", "POST"],
    ["/api/auth/logout", "POST"],
  ]) {
    const reply = await request(path, method, undefined, {
      "X-Trss-Test": "enabled",
    });
    assert.equal(reply.status, 401, path);
    assert.equal(reply.headers.get("cache-control"), "no-store");
  }
  const setup = (data, extra) =>
    request("/api/auth/setup", "POST", data, extra);
  assert.equal((await setup({ password })).status, 403);
  assert.equal(
    (await setup({ setupCode, password }, { origin: "https://example.org" }))
      .status,
    403,
  );
  const created = await setup({ setupCode, password });
  assert.equal(created.status, 200);
  const setCookie = created.headers.get("set-cookie");
  assert.ok(
    setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Strict"),
  );
  assert.ok(
    setCookie.includes("Path=/agentwechat;") &&
      setCookie.includes("Max-Age=28800"),
  );
  assert.deepEqual(await created.json(), { ok: true });
  cookie = setCookie.split(";")[0];
  await assert.rejects(readFile(codeFile), { code: "ENOENT" });
  assert.equal((await setup({ setupCode, password: newPassword })).status, 403);
  const resetCodeReq = await request("/api/auth/reset/code", "POST", {});
  assert.equal(resetCodeReq.status, 200);
  const resetCode = latestCode();
  assert.notEqual(resetCode, setupCode);
  const resetDone = await request("/api/auth/reset", "POST", {
    setupCode: resetCode,
    password: resetPassword,
  });
  assert.equal(resetDone.status, 200);
  assert.equal((await request("/panel.js")).status, 401);
  cookie = resetDone.headers.get("set-cookie").split(";")[0];
  assert.equal((await request("/panel.js")).status, 200);
  assert.equal(
    (await request("/api/auth/login", "POST", { password })).status,
    401,
  );
  const reLogin = await request("/api/auth/login", "POST", {
    password: resetPassword,
  });
  assert.equal(reLogin.status, 200);
  cookie = reLogin.headers.get("set-cookie").split(";")[0];
  const changeBack = await request("/api/auth/password", "POST", {
    currentPassword: resetPassword,
    newPassword: password,
  });
  assert.equal(changeBack.status, 200);
  cookie = changeBack.headers.get("set-cookie").split(";")[0];
  assert.match(await (await request("/")).text(), /微信账号管理/);
  const url = "/api/config";
  const put = (config, extra) => request(url, "PUT", config, extra);
  assert.equal((await put({}, { origin: "https://example.org" })).status, 403);
  assert.equal((await put({}, { "X-Forwarded-For": "127.0.0.1" })).status, 403);
  assert.equal((await put({}, { "X-AgentWeChat": "" })).status, 403);
  assert.deepEqual((await (await request(url)).json()).config.accounts, []);
  const discovered = await request("/api/accounts/discover", "POST", {
    api: daemon.api,
    token,
  });
  assert.equal(discovered.status, 200);
  assert.deepEqual(
    (await discovered.json()).accounts.map((row) => row.accountId),
    [a.id],
  );
  const challenge = simulateLogin(daemon, a);
  const first = await put({
    api: daemon.api,
    token,
    accounts: [{ accountId: a.id }],
  });
  assert.equal(first.status, 200);
  const body = await first.text();
  assert.ok(
    ![token, password, setupCode, cookie].some((secret) =>
      body.includes(secret),
    ),
  );
  assert.equal(JSON.parse(body).config.token, "********");
  const login = await request("/api/login", "POST", {
    accountId: a.id,
    api: daemon.api,
  });
  const { id } = await login.json();
  const task = "/api/login/" + id;
  await until(() => daemon.calls.some((call) => call.path.endsWith("/qr")));
  await delay(50);
  const qr = await (await request(task)).json();
  assert.ok(/^data:image\/png;base64,/.test(qr.image));
  assert.deepEqual(Object.keys(qr).sort(), ["done", "image", "message"]);
  const initial = cookie;
  cookie = undefined;
  assert.equal((await request(task)).status, 401);
  assert.equal((await request(task + "/cancel", "POST")).status, 401);
  cookie = initial;
  challenge.state = "succeeded";
  await until(() => Bot.uin.includes("wxid_a"));
  const result = await (await request(task)).json();
  assert.equal(result.done, true);
  assert.equal(result.image, undefined);
  const change = (currentPassword) =>
    request("/api/auth/password", "POST", { currentPassword, newPassword });
  assert.equal((await change("wrong")).status, 403);
  assert.equal((await request(url)).status, 200);
  const changed = await change(password);
  assert.equal(changed.status, 200);
  assert.equal((await request(url)).status, 401);
  cookie = changed.headers.get("set-cookie").split(";")[0];
  assert.equal((await request(url)).status, 200);
  const logout = await request("/api/auth/logout", "POST");
  assert.equal(logout.status, 200);
  assert.ok(logout.headers.get("set-cookie").includes("Max-Age=0"));
  assert.equal((await request(url)).status, 401);
  cookie = undefined;
  const signIn = (value) =>
    request("/api/auth/login", "POST", { password: value });
  assert.equal((await signIn(password)).status, 401);
  const signedIn = await signIn(newPassword);
  assert.equal(signedIn.status, 200);
  cookie = signedIn.headers.get("set-cookie").split(";")[0];
  const connected = Bot.wxid_a;
  assert.equal((await put({ api: "http://example.org" })).status, 400);
  const { supportGuoba } = await import(
    pathToFileURL(join(root, "plugins", name, "guoba.support.js")) + "?refresh"
  );
  const configInfo = supportGuoba().configInfo;
  const masked = await configInfo.getConfigData();
  const Result = { ok: () => true, error: () => false };
  assert.equal(
    await configInfo.setConfigData(
      { ...masked, incomingPerMinute: 40 },
      { Result },
    ),
    true,
  );
  assert.equal(Bot.wxid_a, connected);
  const afterGuoba = await request(url);
  assert.equal(afterGuoba.status, 200);
  assert.equal((await afterGuoba.json()).config.incomingPerMinute, 40);
  assert.equal(a.stream.size, 1);
  return cookie;
}

async function integration() {
  process.chdir(root);
  globalThis.commands = [];
  globalThis.redis = { multi: () => ({ incrBy() {}, async exec() {} }) };
  const load = async (path) =>
    (await import(pathToFileURL(join(root, path)))).default;
  const Yunzai = await load("lib/bot.js");
  globalThis.Bot = new Yunzai();
  const authLogs = [];
  const rawMakeLog = Bot.makeLog.bind(Bot);
  Bot.makeLog = (level, msg, id) => {
    if (id === "AgentWeChat") authLogs.push({ level, msg: String(msg) });
    return rawMakeLog(level, msg, id);
  };
  loader = await load("lib/plugins/loader.js");
  const listeners = await load("lib/listener/loader.js");
  Bot.stat.online = 1;
  Bot.server.listen(0, "127.0.0.1");
  await once(Bot.server, "listening");
  const origin = "http://127.0.0.1:" + Bot.server.address().port;
  const stack = Bot.express.router.stack;
  const originalLayers = stack.length;
  const originalSkip = [...Bot.express.skip_auth];
  const guobaPath = "/guoba/api/plugin/s/yunzai-agentwechat-plugin/config";
  // 在真实日志中间件的位置记录它能看到的请求体。
  const logger = stack.find((layer) => layer.name === "bound serverHandle");
  let observed;
  let panelLogCount = 0;
  const handle = logger.handle;
  logger.handle = (req, res, next) => {
    if (req.path.startsWith("/agentwechat")) panelLogCount++;
    if (req.path === guobaPath)
      observed = { body: req.body, login: req.headers["guoba-access-token"] };
    return handle(req, res, next);
  };
  Bot.express.put(guobaPath, (req, res) =>
    res.json({
      received:
        req.body?.token === token &&
        req.headers["guoba-access-token"] === "local-guoba",
    }),
  );
  await loader.load();
  await listeners.load();
  Bot.stat.online = 2;
  Bot.express.use((req, res) => res.redirect("/"));
  Bot.emit("online", Bot);
  assert.deepEqual(Bot.express.skip_auth, originalSkip);
  const priorSession = await checkPanel(origin, authLogs);
  assert.equal(panelLogCount, 0);
  const guobaResponse = await fetch(origin + guobaPath, {
    method: "PUT",
    redirect: "manual",
    headers: {
      "X-Trss-Test": "enabled",
      "Content-Type": "application/json",
      "guoba-access-token": "local-guoba",
    },
    body: JSON.stringify({ token }),
  });
  assert.equal((await guobaResponse.json()).received, true);
  assert.deepEqual(observed, { body: undefined, login: undefined });
  const activeLayers = stack.length;
  assert.equal(Bot.adapter.length, 1);
  assert.equal(Bot.wxid_a.adapter.id, "AgentWeChat");
  daemon.message(a, "blocked", {
    threadId: room,
    body: "@机器人 #黑名单",
    senderId: "wxid_black",
    mentions: { self: true, userIds: ["wxid_a"] },
  });
  daemon.message(a, "ignored", { threadId: room, body: "#忽略" });
  daemon.message(a, "m1", {
    threadId: room,
    body: "@机器人\u2005 #帮助",
    mentions: { self: true, userIds: ["wxid_a", "wxid_other"] },
  });
  await until(() => commands.length);
  const e = commands[0];
  assert.equal(e.msg, "#帮助");
  assert.equal(e.at, "wxid_other");
  assert.ok(e.isGroup && e.isMaster && e.atBot && e.member.is_admin);
  assert.equal(e.adapter_id, "AgentWeChat");
  assert.equal(Bot.pickGroup(room).group_id, room);
  assert.equal(Bot.pickUser(peer).user_id, peer);
  const sent = await e.reply(segment.text("测试回复"), true);
  assert.match(sent.message_id, /^local-\d+$/);
  assert.notEqual(sent.message_id, sent.task_id);
  assert.equal(
    daemon.calls.find((c) => c.path === "/sends").body.quote.messageId,
    "m1",
  );
  daemon.message(a, "m2", {
    threadId: room,
    body: "@群内 机器人 #引用",
    mentions: { self: true },
    quote: { serverId: sent.server_id, senderId: "wxid_a" },
  });
  await until(() => commands.length === 2);
  assert.equal((await commands[1].getReply()).msg, "测试回复");
  await e.group.recallMsg(sent.message_id);
  daemon.message(a, "dm", { body: "#私聊" });
  await until(() => commands.length === 3);
  assert.ok(commands[2].isPrivate && commands[2].isMaster);
  assert.equal(typeof commands[2].recall, "function");
  const attachments = await commands[2].friend.sendMsg([
    segment.image(Buffer.from("test")),
    segment.record("base64://dGVzdA=="),
    segment.video(Buffer.from("test")),
    segment.file(Buffer.from("test"), "file.txt"),
  ]);
  assert.equal(attachments.results.length, 4);
  const received = [];
  Bot.on("message", (data) => received.push(data));
  daemon.message(a, "image", { type: 3, body: null });
  await until(() => received.length);
  assert.match(received[0].img[0], /^data:image\/png/);
  const previous = Bot.wxid_a;
  await loader.load(true);
  try {
    await until(
      () =>
        Bot.uin.includes("wxid_a") &&
        Bot.wxid_a !== previous &&
        a.stream.size === 1,
    );
  } catch {
    throw Error(
      JSON.stringify({
        uin: Bot.uin,
        sameBot: Bot.wxid_a === previous,
        streams: a.stream.size,
        adapters: Bot.adapter.length,
        records: commands.map((item) => item.msg),
      }),
    );
  }
  assert.equal(Bot.adapter.length, 1);
  assert.equal(Bot.uin.length, 1);
  assert.equal(stack.length, activeLayers);
  const reloaded = await fetch(origin + "/agentwechat/", {
    redirect: "manual",
    headers: { cookie: priorSession },
  });
  assert.equal(reloaded.status, 302);
  assert.equal(reloaded.headers.get("location"), "/agentwechat/login");
  assert.equal(panelLogCount, 0);
  assert.deepEqual(Bot.express.skip_auth, originalSkip);
  daemon.message(a, "admin", { body: "#微信账号" });
  await until(() =>
    daemon.calls.some(
      (call) =>
        call.path === "/sends" && call.body.text?.includes("wxid_a（在线）"),
    ),
  );
  daemon.message(a, "again", { body: "#帮助" });
  try {
    await until(() => commands.length === 4);
  } catch {
    throw Error(
      JSON.stringify({
        commands: commands.map((item) => item.msg),
        streams: a.stream.size,
        events: a.events.map((item) => [
          item.kind,
          item.cursor,
          item.data.messageId,
        ]),
        bot: Bot.uin,
      }),
    );
  }
  await delay(100);
  assert.deepEqual(
    commands.map((i) => i.msg),
    ["#帮助", "#引用", "#私聊", "#帮助"],
  );
  await loader.unloadPlugin(name);
  await until(() => a.stream.size === 0);
  assert.equal(Bot.uin.length, 0);
  assert.equal(Bot.adapter.length, 0);
  assert.equal(stack.length, originalLayers + 2);
  assert.deepEqual(Bot.express.skip_auth, originalSkip);
  const unloaded = await fetch(origin + "/agentwechat/", {
    redirect: "manual",
  });
  assert.equal(unloaded.headers.get("location"), "/trss-auth-required");
  console.log(
    "通过 TRSS-Yunzai 同端口独立网页鉴权、配置、锅巴保存、主人指令、分发、权限、回复、媒体、重载和卸载集成测试",
  );
}

try {
  await prepare();
  await integration();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await loader?.unloadPlugin(name);
  for (const [key, watcher] of Object.entries(loader?.watcher || {})) {
    watcher.changeHandler?.cancel?.();
    watcher.unlinkHandler?.cancel?.();
    await watcher.close?.();
    delete loader.watcher[key];
  }
  if (globalThis.Bot?.server.listening) {
    Bot.server.closeAllConnections();
    await new Promise((done) => Bot.server.close(done));
  }
  await daemon.close();
  process.chdir(cwd);
  if (linked) await unlink(join(root, "node_modules"));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
