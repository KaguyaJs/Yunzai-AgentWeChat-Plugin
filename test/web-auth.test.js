import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { cookieName, sessionLifetime, WebAuth } from "../lib/web-auth.js";
import { copyPlugin } from "./daemon.js";

const password = () => randomBytes(24).toString("base64url");
const withSession = (id) => ({
  headers: { cookie: "other=1; " + cookieName + "=" + id },
});
const stripAnsi = (line) => (line || "").replace(/\x1b\[[0-9;]*m/g, "");
const extractCode = (line) => /([a-f0-9]{32})$/.exec(stripAnsi(line))?.[1];

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "agentwechat-auth-"));
  const logs = [];
  const auth = new WebAuth(dir, (message) => logs.push(message));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.after(async () => {
    await auth.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const readCode = async () => {
    const code = extractCode(logs.at(-1));
    assert.ok(code, "应输出 32 位设置码到日志");
    return code;
  };
  assert.equal(await auth.configured(), false);
  return {
    auth,
    dir,
    logs,
    code: await readCode(),
    readCode,
    advance(ms) {
      now += ms;
    },
  };
}

test("首次设置验证日志一次性设置码，支持 logger.green 高亮、重新生成、过期刷新且并发只能成功一次", async (t) => {
  const previousLogger = globalThis.logger;
  globalThis.logger = { green: (value) => `\x1b[32m${value}\x1b[39m` };
  t.after(() => {
    if (previousLogger === undefined) delete globalThis.logger;
    else globalThis.logger = previousLogger;
  });
  const { auth, dir, logs, code, readCode, advance } = await fixture(t);
  const secret = password();
  assert.deepEqual(await readdir(dir), []);
  assert.match(logs[0], /初始化一次性设置码/);
  assert.ok(logs[0].endsWith(`\x1b[32m${code}\x1b[39m`));
  assert.ok(!logs[0].startsWith("\x1b[32m"));
  await assert.rejects(auth.setup(undefined, secret), { status: 403 });
  await assert.rejects(auth.setup("incorrect", secret), { status: 403 });
  await assert.rejects(auth.setup(code, "short"), /至少 12/);
  assert.equal(await auth.configured(), false);
  assert.equal(await readCode(), code);
  await auth.requestSetupCode();
  const refreshed = await readCode();
  assert.notEqual(refreshed, code);
  await assert.rejects(auth.setup(code, secret), { status: 403 });
  advance(15 * 60 * 1000);
  await assert.rejects(auth.setup(refreshed, secret), /已过期/);
  assert.equal(await auth.configured(), false);
  const current = await readCode();
  assert.notEqual(current, refreshed);
  await assert.rejects(auth.setup(refreshed, secret), { status: 403 });
  const attempts = await Promise.allSettled([
    auth.setup(current, secret),
    auth.setup(current, password()),
  ]);
  assert.deepEqual(
    attempts.map((row) => row.status),
    ["fulfilled", "rejected"],
  );
  assert.equal(attempts[1].reason.status, 403);
  assert.equal(await auth.configured(), true);
  assert.deepEqual(await readdir(dir), ["web-auth.json"]);
  const raw = await readFile(auth.file, "utf8");
  assert.ok(!raw.includes(secret) && !raw.includes(current));
  assert.match(JSON.parse(raw).hash, /^[a-f0-9]{128}$/);
  assert.ok(await auth.login(secret));
});

test("改密撤销其他会话，旧密码并发登录失效，支持退出、过期及重启登录", async (t) => {
  const { auth, dir, code, advance } = await fixture(t);
  const first = password();
  const next = password();
  const browser = withSession(await auth.setup(code, first));
  const other = withSession(await auth.login(first));
  await assert.rejects(auth.changePassword(browser, password(), next), {
    status: 403,
  });
  assert.ok(auth.session(browser));
  const changing = auth.changePassword(browser, first, next);
  const stale = assert.rejects(auth.login(first), { status: 401 });
  const current = withSession(await changing);
  await stale;
  assert.ok(!auth.session(browser) && !auth.session(other));
  await assert.rejects(auth.changePassword(browser, next, first), {
    status: 401,
  });
  assert.ok(auth.session(current));
  await auth.revoke(current);
  assert.ok(!auth.session(current));
  const expired = withSession(await auth.login(next));
  advance(sessionLifetime * 1000);
  assert.ok(!auth.session(expired));
  const active = withSession(await auth.login(next));
  await auth.close();
  assert.ok(!auth.session(active));
  const reloaded = new WebAuth(dir);
  assert.ok(!reloaded.session(active));
  assert.equal(await reloaded.configured(), true);
  assert.ok(await reloaded.login(next));
  await reloaded.close();
});

test("通过日志一次性设置码重置密码，撤销旧会话且设置码一次有效", async (t) => {
  const { auth, logs, code, readCode, advance } = await fixture(t);
  await assert.rejects(auth.requestResetCode(), { status: 403 });
  await assert.rejects(auth.reset(code, password()), { status: 403 });
  const first = password();
  const s1 = withSession(await auth.setup(code, first));
  const s2 = withSession(await auth.login(first));
  await auth.requestResetCode();
  assert.match(logs.at(-1), /密码重置一次性设置码/);
  const r1 = await readCode();
  await assert.rejects(auth.reset("0".repeat(32), password()), { status: 403 });
  advance(15 * 60 * 1000);
  await assert.rejects(auth.reset(r1, password()), /已过期/);
  await auth.requestResetCode();
  const r2 = await readCode();
  assert.notEqual(r2, r1);
  // 正常登录成功后，未使用的重置码立即作废。
  const s3 = withSession(await auth.login(first));
  await assert.rejects(auth.reset(r2, password()), { status: 403 });
  await auth.requestResetCode();
  const r3 = await readCode();
  const next = password();
  const concurrent = await Promise.allSettled([
    auth.reset(r3, next),
    auth.reset(r3, password()),
  ]);
  assert.deepEqual(
    concurrent.map((row) => row.status),
    ["fulfilled", "rejected"],
  );
  assert.equal(concurrent[1].reason.status, 403);
  const resetSession = withSession(concurrent[0].value);
  assert.ok(!auth.session(s1) && !auth.session(s2) && !auth.session(s3));
  assert.ok(auth.session(resetSession));
  await assert.rejects(auth.login(first), { status: 401 });
  assert.ok(await auth.login(next));
});

test("登录失败次数覆盖并行请求，超出窗口后可以重新登录", async (t) => {
  const { auth, code, advance } = await fixture(t);
  const secret = password();
  await auth.setup(code, secret);
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () => auth.login(password())),
  );
  assert.deepEqual(
    attempts.map((row) => row.reason?.status),
    [401, 401, 401, 401, 401, 429],
  );
  await assert.rejects(auth.login(secret), { status: 429, retryAfter: 900 });
  advance(900000);
  assert.ok(await auth.login(secret));
});

test("关闭时清理未使用的设置码，凭据损坏时拒绝登录、重置和重新初始化", async (t) => {
  const { auth, dir, code } = await fixture(t);
  await auth.close();
  assert.deepEqual(await readdir(dir), []);
  const broken = new WebAuth(dir, () => {});
  await writeFile(broken.file, "{");
  await assert.rejects(broken.configured(), /无法读取网页密码/);
  await assert.rejects(broken.setup(code, password()), /无法读取网页密码/);
  await assert.rejects(broken.requestResetCode(), /无法读取网页密码/);
  await assert.rejects(broken.reset(code, password()), /无法读取网页密码/);
  await assert.rejects(broken.login(password()), /无法读取网页密码/);
  assert.deepEqual(await readdir(dir), ["web-auth.json"]);
  await broken.close();
});

test("独立路由在空中间件栈中拒绝匿名访问，支持设置与重置密码，网页凭据禁止作为媒体读取", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agentwechat-panel-"));
  await copyPlugin(dir);
  const load = (file) => import(pathToFileURL(join(dir, "lib", file)));
  const { mountPanel } = await load("web-ui.js");
  const { readMedia } = await load("media.js");
  const stack = [];
  const logs = [];
  const host = {
    server: { address: () => ({ port: 2536 }) },
    makeLog(level, message, id) {
      logs.push({ level, message, id });
    },
    express: {
      router: { stack },
      use(path, handler) {
        assert.equal(path, "/agentwechat");
        stack.push(handler);
      },
    },
  };
  const manager = {
    snapshot: async () => ({ status: [] }),
    discover: async (input) => ({
      api: input.api || "http://127.0.0.1:6174/v1",
      scopes: ["read", "send"],
      accounts: [{ accountId: "acc-1", alias: "demo", selfId: "wxid_1" }],
    }),
  };
  const panel = mountPanel(host, manager, () => "请求失败");
  t.after(async () => {
    await panel.close();
    assert.equal(stack.length, 0);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const headers = {
    host: "127.0.0.1:2536",
    origin: "https://127.0.0.1:2536",
    "x-agentwechat": "panel",
    "content-type": "application/vnd.agentwechat+json",
  };
  async function request(path, body, extra) {
    const req = Object.assign(
      Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),
      {
        method: body ? "POST" : "GET",
        path: "/api/" + path,
        headers: { ...headers, ...extra },
        socket: { remoteAddress: "127.0.0.1", encrypted: true },
      },
    );
    const res = {
      statusCode: 200,
      set(values) {
        Object.assign(this, values);
      },
      setHeader(key, value) {
        this[key] = value;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      sendStatus(code) {
        this.statusCode = code;
      },
      json(data) {
        this.data = data;
      },
    };
    await stack[0](req, res);
    return res;
  }
  assert.equal((await request("config")).statusCode, 401);
  assert.equal((await request("accounts/discover", {})).statusCode, 401);
  assert.equal(
    (await request("login", {}, { origin: undefined })).statusCode,
    403,
  );
  assert.equal(
    (await request("config", null, { host: "example.org" })).statusCode,
    403,
  );
  const status = await request("auth/status");
  assert.deepEqual(status.data, { configured: false, authenticated: false });
  assert.equal(logs.at(-1).level, "mark");
  assert.equal(logs.at(-1).id, "AgentWeChat");
  const firstCode = extractCode(logs.at(-1).message);
  assert.ok(firstCode);
  assert.equal((await request("auth/setup/code", {})).statusCode, 200);
  const secondCode = extractCode(logs.at(-1).message);
  assert.notEqual(secondCode, firstCode);
  assert.equal(
    (await request("auth/setup", { setupCode: firstCode, password: password() }))
      .statusCode,
    403,
  );
  const record = join(dir, "data/agent-wechat/web-auth.json");
  const ctx = {
    signal: new AbortController().signal,
    opt: { mediaRoots: [dir], timeoutMs: 1000 },
  };
  const initialPassword = password();
  const signedIn = await request("auth/setup", {
    setupCode: secondCode,
    password: initialPassword,
  });
  assert.equal(signedIn.statusCode, 200);
  assert.ok(signedIn["Set-Cookie"].includes("; Secure"));
  await assert.rejects(readMedia(record, 4096, ctx), {
    code: "media_path_denied",
  });
  const cookie = signedIn["Set-Cookie"].split(";")[0];
  assert.equal((await request("config", null, { cookie })).statusCode, 200);
  const discovered = await request(
    "accounts/discover",
    { api: "http://127.0.0.1:6174/v1", token: "fixture" },
    { cookie },
  );
  assert.equal(discovered.statusCode, 200);
  assert.equal(discovered.data.accounts[0].accountId, "acc-1");
  assert.equal(
    (await request("config", null, { cookie: cookie + "x" })).statusCode,
    401,
  );
  assert.equal((await request("auth/reset/code", {})).statusCode, 200);
  const resetCode = extractCode(logs.at(-1).message);
  assert.ok(resetCode);
  const resetPassword = password();
  const resetRes = await request("auth/reset", {
    setupCode: resetCode,
    password: resetPassword,
  });
  assert.equal(resetRes.statusCode, 200);
  assert.equal((await request("config", null, { cookie })).statusCode, 401);
  const resetCookie = resetRes["Set-Cookie"].split(";")[0];
  assert.equal(
    (await request("config", null, { cookie: resetCookie })).statusCode,
    200,
  );
  assert.equal(
    (await request("auth/login", { password: initialPassword })).statusCode,
    401,
  );
  assert.equal(
    (await request("auth/login", { password: resetPassword })).statusCode,
    200,
  );
  for (let i = 0; i < 5; i++)
    assert.equal((await request("auth/login", {})).statusCode, 401);
  const limited = await request("auth/login", {});
  assert.equal(limited.statusCode, 429);
  assert.ok(limited["Retry-After"] > 0);
});
