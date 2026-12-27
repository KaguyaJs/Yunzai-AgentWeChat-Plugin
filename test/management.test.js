import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Daemon,
  copyPlugin,
  json,
  simulateLogin,
  token,
  until,
} from "./daemon.js";

const Result = {
  ok: (data, message) => ({ ok: true, message }),
  error: (message) => ({ ok: false, message }),
};

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "agentwechat-config-"));
  await copyPlugin(dir);
  const load = (name) => import(pathToFileURL(join(dir, name)));
  const { management } = await load("lib/management.js");
  const { handleCommand } = await load("lib/user-commands.js");
  const { supportGuoba } = await load("guoba.support.js");
  const { configInfo } = supportGuoba();
  const { configFile, readUserConfig } = await load("lib/config.js");
  const daemon = await new Daemon().start();
  const account = daemon.add("a");
  const logs = [];
  const replies = [];
  const host = Object.assign(new EventEmitter(), {
    adapter: [],
    uin: [],
    stat: { online: 2 },
    em() {},
    makeLog: (...args) => logs.push(args),
  });
  globalThis.Guoba = { app: {} };
  globalThis.segment = { image: (file) => ({ type: "image", file }) };
  t.after(async () => {
    await management.stop();
    await daemon.close();
    delete globalThis.Guoba;
    delete globalThis.segment;
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    assert.ok(!JSON.stringify(logs).includes(token));
    assert.ok(!JSON.stringify(replies).includes(token));
  });
  await management.start(host);
  const command = (msg, permissions = {}) =>
    handleCommand(
      {
        msg,
        isPrivate: true,
        isMaster: true,
        reply: (value) => replies.push(value),
        ...permissions,
      },
      management,
    );
  const save = (data) => configInfo.setConfigData(data, { Result });
  const data = {
    api: daemon.api,
    token,
    accounts: [{ accountId: account.id, selfId: "" }],
  };
  return {
    host,
    daemon,
    account,
    management,
    configFile,
    readUserConfig,
    configInfo,
    command,
    replies,
    save,
    data,
  };
}

test("锅巴首次配置、字段覆盖、双层令牌遮罩、停用和无关账号连接保留", async (t) => {
  const {
    host,
    daemon,
    account,
    management,
    configFile,
    configInfo,
    readUserConfig,
    save,
    data,
  } = await setup(t);
  const defaults = await configInfo.getConfigData();
  assert.deepEqual(defaults.accounts, []);
  assert.equal(defaults.webUi, undefined);
  assert.equal(defaults.allowRemoteMedia, true);
  assert.equal(defaults.allowAdmin, true);
  assert.equal(defaults.allowSocial, true);
  assert.equal(host.adapter.length, 1);
  const fields = new Set(configInfo.schemas.map((schema) => schema.field));
  for (const key of Object.keys(defaults)) assert.ok(fields.has(key), key);
  const other = daemon.add("b");
  data.accounts.push({ accountId: "b", token, enabled: true });
  assert.ok((await save(data)).ok);
  await until(() => host.uin.length === 2);
  const first = host.wxid_a;
  const masked = await configInfo.getConfigData();
  assert.ok(!JSON.stringify(masked).includes(token));
  assert.equal(masked.token, "********");
  assert.equal(masked.accounts[1].token, "********");
  assert.equal((await management.snapshot()).status[0].text, "在线");
  const current = await readUserConfig();
  current.accounts[1].allowUsers = ["wxid_private"];
  await writeFile(configFile, JSON.stringify(current));
  masked.accounts.reverse();
  masked.accounts[0].token = "";
  masked.accounts[0].enabled = false;
  masked.token = "";
  assert.ok((await save(masked)).ok);
  await until(() => other.stream.size === 0);
  assert.deepEqual(host.uin, ["wxid_a"]);
  assert.equal(host.wxid_a, first);
  assert.equal(account.stream.size, 1);
  const disk = await readUserConfig();
  assert.equal(disk.accounts[0].token, token);
  assert.equal(disk.token, token);
  assert.deepEqual(disk.accounts[0].allowUsers, ["wxid_private"]);
  assert.ok(
    (
      await save({
        accounts: [
          { ...masked.accounts[0], clearToken: true },
          masked.accounts[1],
        ],
      })
    ).ok,
  );
  assert.equal((await readUserConfig()).accounts[0].token, undefined);
});

test("无效配置、旧凭据跨服务复用和错误 JSON 保持原连接，出错时隐藏敏感内容", async (t) => {
  const { host, save, data, configFile, command, replies } = await setup(t);
  assert.ok((await save(data)).ok);
  await until(() => host.wxid_a);
  const active = host.wxid_a;
  const initial = await readFile(configFile, "utf8");
  for (const bad of [
    { api: "https://example.org/v1", token: "********" },
    { accounts: [{ accountId: "a", api: "https://example.org" }] },
    { accounts: [{ accountId: "a" }, { accountId: "a" }] },
    { accounts: [{ accountId: 123 }] },
    { token: "Bearer " + token },
    { clearToken: true },
    { statusMs: 0 },
  ]) {
    const result = await save(bad);
    assert.equal(result.ok, false);
    assert.ok(!result.message.includes(token));
    assert.equal(await readFile(configFile, "utf8"), initial);
  }
  await writeFile(configFile, '{"token":"' + token);
  await command("#微信重载");
  assert.match(replies.at(-1), /JSON/);
  assert.equal(host.wxid_a, active);
});

test("主人私聊配置指引、添加、查询、启停、重载、并发编辑和删除", async (t) => {
  const {
    host,
    account,
    daemon,
    command,
    replies,
    save,
    data,
    readUserConfig,
  } = await setup(t);
  assert.equal(await command("#微信账号", { isMaster: false }), false);
  assert.equal(replies.length, 0);
  await command("#微信设置", { isGroup: true });
  assert.match(replies.at(-1), /主人私聊/);
  await command("#微信配置");
  assert.match(replies.at(-1), /锅巴登录/);
  await command("#微信添加 a");
  assert.match(replies.at(-1), /默认 Token/);
  assert.ok((await save({ ...data, accounts: [] })).ok);
  daemon.add("b");
  await Promise.all([command("#微信设置a"), command("#微信添加 b")]);
  await until(() => host.uin.length === 2);
  await command("#AgentWeChat账号");
  assert.match(replies.at(-1), /wxid_a（在线）/);
  await command("#微信登录");
  assert.match(replies.at(-1), /唯一/);
  await command("#微信停用 1");
  await until(() => !account.stream.size);
  await command("#微信账号");
  assert.match(replies.at(-1), /a（已停用）/);
  await command("#微信启用 a");
  await until(() => account.stream.size === 1);
  await command("#微信重载");
  await command("#WeChat删除wxid_a");
  assert.deepEqual(
    (await readUserConfig()).accounts.map((row) => row.accountId),
    ["b"],
  );
  assert.deepEqual(host.uin, ["wxid_b"]);
});

test("相同账号 ID 的两个独立服务按地址选择，未指定服务时拒绝歧义", async (t) => {
  const { host, management, command, replies, save, data } = await setup(t);
  const second = await new Daemon().start();
  t.after(() => second.close());
  second.add("a", "wxid_other");
  data.accounts.push({ accountId: "a", token, api: second.api });
  assert.ok((await save(data)).ok);
  await until(() => host.uin.length === 2);
  await command("#微信删除 a");
  assert.match(replies.at(-1), /唯一/);
  const { status } = await management.snapshot();
  assert.equal(status[1].selfId, "wxid_other");
  const job = await management.beginLogin(status[1], true);
  await job.result;
  assert.equal(job.opt.api, second.api);
  assert.equal(management.jobs.size, 1);
  assert.equal(management.loginStatus(job.id).message, "微信账号已在线");
  assert.equal(management.jobs.size, 0);
  await command("#微信停用 2");
  assert.deepEqual(host.uin, ["wxid_a"]);
});

test("主人扫码登录按 generation 回传图片，重复操作互斥，成功后恢复监听", async (t) => {
  const { daemon, account, save, data, command, replies, host, management } =
    await setup(t);
  const challenge = simulateLogin(daemon, account);
  assert.ok((await save(data)).ok);
  const done = command("#微信登录");
  await until(() => replies.some(Array.isArray));
  assert.equal(replies[0][1].type, "image");
  assert.ok(Buffer.isBuffer(replies[0][1].file));
  await command("#微信登录1");
  assert.match(replies.at(-1), /正在登录/);
  challenge.generation = 2;
  await until(() => replies.filter(Array.isArray).length === 2);
  challenge.state = "succeeded";
  await done;
  await until(() => host.wxid_a);
  assert.equal(management.jobs.size, 0);
  const login = daemon.calls.filter((c) => c.path === "/auth/login");
  assert.equal(login.length, 1);
  assert.ok(login[0].key);
  assert.deepEqual(login[0].body, { strategy: "qr", forceQr: true });
  assert.equal(account.stream.size, 1);
});

test("连接已有登录、等待确认时卸载、取消轮询和资源回收", async (t) => {
  const { daemon, host, account, save, data, management, command } =
    await setup(t);
  account.online = false;
  daemon.intercept = (call, res) => {
    if (call.path === "" && !account.online)
      return json(res, {
        id: "a",
        authenticated: false,
        connection: "disconnected",
        ownUsername: account.ownUsername,
      });
    if (call.path === "/connect") {
      account.online = true;
      return json(res, daemon.task(account, { state: "succeeded" }));
    }
  };
  assert.ok((await save(data)).ok);
  await command("#微信连接");
  await until(() => host.wxid_a);
  assert.equal(daemon.calls.find((c) => c.path === "/connect").key, undefined);
  const challenge = simulateLogin(daemon, account);
  const job = await management.beginLogin("a", true);
  await until(() => job.image);
  assert.equal((await management.beginLogin("a", true)).id, job.id);
  challenge.state = "awaiting_approval";
  await until(() => !job.image);
  assert.match(management.loginStatus(job.id).message, /手机上确认/);
  await management.stop();
  assert.ok(job.controller.signal.aborted && job.done);
  assert.equal(host.adapter.length, 0);
  assert.equal(host.listenerCount("exit"), 0);
  assert.equal(host.listenerCount("online"), 0);
  assert.equal(management.jobs.size, 0);
  assert.throws(() => management.loginStatus(job.id));
});

test("网页登录通过上游取消扫码，已结束任务及时清理", async (t) => {
  const { daemon, account, save, data, management } = await setup(t);
  const challenge = simulateLogin(daemon, account);
  assert.ok((await save(data)).ok);
  const job = await management.beginLogin("a", true);
  await until(() => job.image);
  const stopped = await management.cancelLogin(job.id);
  assert.deepEqual(stopped, {
    done: true,
    message: "操作已停止",
    image: undefined,
  });
  assert.equal(challenge.state, "cancelled");
  assert.ok(
    daemon.calls.some(
      (call) => call.method === "DELETE" && call.path === "/account-operations/task-1",
    ),
  );
  assert.equal(management.jobs.size, 0);
  assert.throws(() => management.loginStatus(job.id));
});

test("扫码操作 ID 返回前点击取消也会取消 daemon operation", async (t) => {
  const { daemon, account, save, data, management } = await setup(t);
  const challenge = simulateLogin(daemon, account);
  assert.ok((await save(data)).ok);
  const job = await management.beginLogin("a", true);
  assert.equal(job.operationId, undefined);
  const stopped = await management.cancelLogin(job.id);
  assert.equal(stopped.done, true);
  assert.equal(challenge.state, "cancelled");
  assert.ok(
    daemon.calls.some(
      (call) => call.method === "DELETE" && call.path === "/account-operations/task-1",
    ),
  );
  assert.equal(management.jobs.size, 0);
});

test("启用锅巴时默认同时挂载本机配置页，两种入口互相独立均可使用", async (t) => {
  const {
    host,
    management,
    command,
    replies,
    save,
    configFile,
    readUserConfig,
  } = await setup(t);
  await management.stop();
  const stack = [];
  host.server = { address: () => ({ port: 2536 }) };
  host.express = {
    router: { stack },
    use(path, handler) {
      stack.push(handler);
    },
  };
  await writeFile(
    configFile,
    JSON.stringify({ ...(await readUserConfig()), webUi: "off" }),
  );
  await management.start(host);
  assert.ok(management.panel);
  assert.equal(stack.length, 1);
  assert.equal(management.panel.url, "http://127.0.0.1:2536/agentwechat/");
  await command("#微信配置");
  assert.match(replies.at(-1), /锅巴登录/);
  assert.match(replies.at(-1), /http:\/\/127\.0\.0\.1:2536\/agentwechat\//);
  assert.ok((await save({ incomingPerMinute: 45 })).ok);
  assert.ok(management.panel);
  assert.equal(stack.length, 1);
  assert.equal((await readUserConfig()).webUi, undefined);
});

test("按 API 和 Token 获取可添加账号列表，隔离跨服务默认令牌并处理权限错误", async (t) => {
  const { daemon, account, management, save, data } = await setup(t);
  account.alias = "main";
  account.nickname = "主号";
  const second = daemon.add("b");
  second.alias = "backup";
  second.online = false;

  // 尚未保存配置时，直接用界面输入的 API 与 Token 拉取可添加账号。
  const preview = await management.discover({ api: daemon.api, token });
  assert.equal(preview.api, daemon.api);
  assert.deepEqual(preview.accounts, [
    {
      accountId: "a",
      alias: "main",
      selfId: "wxid_a",
      nickname: "主号",
      authenticated: true,
      connection: "online",
    },
    {
      accountId: "b",
      alias: "backup",
      selfId: "",
      nickname: "机器人",
      authenticated: false,
      connection: "disconnected",
    },
  ]);

  await assert.rejects(
    management.discover({ api: daemon.api, token: "Bearer " + token }),
    /Bearer/,
  );

  // 保存默认 API 和 Token 后，留空 Token 可复用已保存默认 Token，但更换 API 禁止复用旧 Token。
  assert.ok((await save({ ...data, accounts: [] })).ok);
  const reused = await management.discover({ api: daemon.api, token: "" });
  assert.equal(reused.accounts.length, 2);
  await assert.rejects(
    management.discover({ api: "https://example.org/v1", token: "" }),
    /API 地址已更改/,
  );
  await assert.rejects(
    management.discover({ api: daemon.api, token: "", clearToken: true }),
    /请先填写默认 Token/,
  );

  // 上游返回 403 / 404 时返回清晰指引，不阻断手动填写。
  daemon.intercept = (call, res) => {
    if (call.path === "/v1/accounts")
      return json(res, { error: { code: "forbidden" } }, 403);
  };
  await assert.rejects(management.discover({ api: daemon.api }), /手动填写/);
  daemon.intercept = (call, res) => {
    if (call.path === "/v1/accounts")
      return json(res, { error: { code: "not_found" } }, 404);
  };
  await assert.rejects(management.discover({ api: daemon.api }), /手动填写/);
});
