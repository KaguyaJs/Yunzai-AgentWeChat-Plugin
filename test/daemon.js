import { createServer } from "node:http";
import { once } from "node:events";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const room = "1111111111111111111@chatroom";
export const peer = "wxid_friend";
export const serverId = "18446744073709551614";
export const token = "local-fixture";
const now = () => new Date().toISOString();

export async function copyPlugin(dir) {
  for (const file of [
    "lib",
    "index.js",
    "login.js",
    "guoba.support.js",
    "package.json",
    "config/default.json",
    "config/web",
  ])
    await cp(new URL("../" + file, import.meta.url), join(dir, file), {
      recursive: true,
    });
}

export function simulateLogin(daemon, account) {
  account.online = false;
  const challenge = { state: "awaiting_scan", generation: 1 };
  daemon.intercept = async ({ a, path, query, method }, res) => {
    if (a !== account) return;
    if (path === "/auth/login") {
      challenge.state = "awaiting_scan";
      challenge.generation = 1;
      challenge.job = daemon.task(a, {
        state: challenge.state,
        result: { qrAvailable: true, qrGeneration: challenge.generation },
      });
      return json(res, challenge.job, 202);
    }
    if (!challenge.job) return;
    const url = "/account-operations/" + challenge.job.id;
    if (path === url && method === "DELETE") {
      if (["awaiting_scan", "awaiting_approval"].includes(challenge.state))
        challenge.state = "cancelled";
      return json(res, { ...challenge.job, state: challenge.state });
    }
    if (path === url + "/qr") {
      if (query.generation !== String(challenge.generation))
        throw Error("二维码版本不匹配");
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      return true;
    }
    if (path === url) {
      if (challenge.state === "succeeded") a.online = true;
      return json(res, {
        ...challenge.job,
        state: challenge.state,
        result: {
          qrAvailable: challenge.state === "awaiting_scan",
          qrGeneration: challenge.generation,
        },
      });
    }
  };
  return challenge;
}

export async function until(check, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw Error("等待模拟服务状态超时");
    await delay(10);
  }
}

export function json(res, data, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function page(items) {
  return { items, nextCursor: null, coverage: { partial: false } };
}

function frame(event) {
  return `id: ${event.cursor}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`;
}

export class Daemon {
  calls = [];
  accounts = new Map();
  unexpected = [];
  sockets = new Set();

  add(id, ownUsername = "wxid_" + id) {
    const account = {
      id,
      ownUsername,
      online: true,
      stream: new Set(),
      events: [],
      messages: new Map(),
      tasks: new Map(),
      keys: new Map(),
      members: [peer, ownUsername],
      cursor: 9007199254740999n,
      group: {
        id: room,
        roomId: room,
        name: "测试群",
        ownerId: ownUsername,
        administratorIds: [peer],
        myDisplayName: "群内 机器人",
        isInGroup: true,
      },
    };
    this.accounts.set(id, account);
    return account;
  }

  async start() {
    this.server = createServer((req, res) =>
      this.handle(req, res).catch((err) => {
        this.unexpected.push(err);
        if (!res.headersSent)
          json(res, { error: { code: "fixture_error" } }, 500);
        else res.destroy();
      }),
    );
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.api = `http://127.0.0.1:${this.server.address().port}/v1`;
    return this;
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((done) => this.server.close(done));
    if (this.unexpected.length) throw this.unexpected[0];
  }

  push(a, kind, data, createdAt = now()) {
    const event = { cursor: String(++a.cursor), kind, data, createdAt };
    a.events.push(event);
    for (const res of a.stream) {
      const raw = Buffer.from(frame(event));
      res.write(raw.subarray(0, 12));
      res.write(raw.subarray(12));
    }
    return event;
  }

  message(a, id, overrides = {}, meta = {}) {
    const row = {
      id,
      accountId: a.id,
      threadId: peer,
      senderId: peer,
      direction: "incoming",
      type: 1,
      appMessageType: null,
      body: "#帮助",
      createdAt: now(),
      serverId,
      media: [],
      mentions: { state: "known", userIds: [], self: false, all: false },
      version: "v",
      link: null,
      quote: null,
      ...overrides,
    };
    a.messages.set(id, row);
    return this.push(a, "message.committed", {
      messageId: id,
      direction: row.direction,
      threadId: row.threadId,
      origin: "live",
      ...meta,
    });
  }

  open(a, query, res) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": connected\n\n");
    a.stream.add(res);
    res.once("close", () => a.stream.delete(res));
    const after = BigInt(query.after);
    for (const event of a.events)
      if (BigInt(event.cursor) > after) res.write(frame(event));
  }

  task(a, data) {
    const row = { id: "task-" + (a.tasks.size + 1), accountId: a.id, ...data };
    a.tasks.set(row.id, row);
    return row;
  }

  sent(a, body, key) {
    if (a.keys.has(key)) return a.keys.get(key);
    const index = a.tasks.size + 1;
    const local = "local-" + index;
    const server = String(9900000000000000000n + BigInt(index));
    const media = body.sourceId || body.kind === "sticker";
    const job = this.task(
      a,
      media
        ? {
            kind: body.kind === "sticker" ? "sticker_send" : "send",
            state: body.kind === "sticker" ? "available" : "accepted",
            threadId: body.threadId,
            serverMessageId: server,
            result:
              body.kind === "sticker"
                ? { messageId: local, serverMessageId: server }
                : { messageIds: [local] },
          }
        : {
            state: "accepted",
            serverId: server,
            localMessageId: local,
            destination: body.threadId,
          },
    );
    a.keys.set(key, job);
    a.messages.set(local, {
      id: local,
      accountId: a.id,
      serverId: server,
      threadId: body.threadId,
      senderId: a.ownUsername,
      direction: "outgoing",
      body: body.text,
      createdAt: now(),
      type: 1,
    });
    return job;
  }

  async handle(req, res) {
    const url = new URL(req.url, this.api);
    if (req.headers.authorization !== "Bearer " + token)
      return json(res, { error: { code: "unauthorized" } }, 401);
    if (url.pathname === "/v1/status")
      return json(res, {
        serverId: "local-daemon",
        version: { apiVersion: 1, version: "4.18.0" },
        auth: { scopes: ["read", "media", "send", "admin"] },
      });
    if (url.pathname === "/v1/accounts" && req.method === "GET") {
      if (this.intercept) {
        const handled = await this.intercept(
          { path: "/v1/accounts", method: req.method },
          res,
        );
        if (handled || res.writableEnded) return;
      }
      return json(res, {
        items: Array.from(this.accounts.values(), (row) => ({
          id: row.id,
          alias: row.alias,
          ownUsername: row.online ? row.ownUsername : undefined,
          nickname: row.nickname || "机器人",
          authenticated: row.online,
          connection: row.online ? "online" : "disconnected",
        })),
      });
    }
    const [, v, collection, account, ...rest] = url.pathname
      .split("/")
      .map(decodeURIComponent);
    const a = this.accounts.get(account);
    const path = rest.length ? "/" + rest.join("/") : "";
    const query = Object.fromEntries(url.searchParams);
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const raw = Buffer.concat(chunks);
    const body =
      req.headers["content-type"] === "application/json"
        ? JSON.parse(raw)
        : raw;
    const method = req.method;
    const key = req.headers["idempotency-key"];
    const call = { a, path, method, query, body, key };
    this.calls.push(call);
    if (!a || v !== "v1" || collection !== "accounts")
      throw Error("账号地址错误");
    if (this.intercept) {
      const handled = await this.intercept(call, res);
      if (handled) return;
      if (res.writableEnded) return;
    }
    if (path === "")
      return json(res, {
        id: a.id,
        ownUsername: a.ownUsername,
        authenticated: a.online,
        connection: a.online ? "online" : "disconnected",
      });
    if (path === "/profile")
      return json(res, {
        accountId: a.id,
        username: a.ownUsername,
        nickname: "机器人",
      });
    if (path === "/capabilities")
      return json(res, {
        textMentions: true,
        quotedTextSend: true,
        messageForward: true,
        stickers: true,
        locationSend: true,
        contactCardSend: true,
      });
    if (path === "/events")
      return json(res, {
        items: a.events.slice(-1),
        nextCursor: String(a.cursor),
      });
    if (path === "/events/stream") return this.open(a, query, res);
    const person = (username) => ({
      id: username,
      username,
      nickname: "好友",
      roomDisplayName: "名片",
    });
    const contact = {
      ...person(peer),
      relation: "friend",
      privacyVersion: "rev",
    };
    if (path === "/contacts") return json(res, page([contact]));
    if (path === "/groups") return json(res, page([a.group]));
    if (path === "/contacts/" + peer && method === "GET")
      return json(res, contact);
    if (path === "/groups/" + room && method === "GET")
      return json(res, a.group);
    if (path === `/groups/${room}/members` && method === "GET")
      return json(res, page(a.members.map(person)));
    if (rest[0] === "groups" && rest[2] === "members" && rest[3])
      return json(res, {
        groupId: room,
        state: "present",
        member: person(rest[3]),
        username: rest[3],
      });
    if (rest[0] === "groups" && rest[2] === "administrators")
      return json(res, { administratorIds: method === "PUT" ? [rest[3]] : [] });
    if (path === "/sends") {
      if (!key) throw Error("缺少发送幂等键");
      return json(res, { ...this.sent(a, body, key), state: "queued" }, 202);
    }
    if (path === "/sends/by-idempotency-key" && a.keys.has(query.key))
      return json(res, a.keys.get(query.key));
    if (
      ["sends", "account-operations", "media-jobs"].includes(rest[0]) &&
      a.tasks.has(rest[1])
    )
      return json(res, a.tasks.get(rest[1]));
    if (rest[0] === "messages" && rest.length === 2) {
      if (a.messages.has(rest[1])) return json(res, a.messages.get(rest[1]));
      return json(res, { error: { code: "message_not_found" } }, 404);
    }
    if (rest[0] === "threads" && rest[2] === "messages")
      return json(
        res,
        page(
          [...a.messages.values()]
            .filter((row) => row.threadId === rest[1])
            .reverse(),
        ),
      );
    if (path === "/uploads")
      return json(res, { id: "source-" + this.calls.length }, 201);
    if (rest[0] === "uploads" && method === "DELETE")
      return json(res, { released: true });
    if (path === "/sticker-preparations")
      return json(
        res,
        this.task(a, { state: "available", kind: "sticker_prepare" }),
      );
    if (rest[0] === "messages" && rest[2] === "media")
      return json(res, {
        items: [
          {
            id: "asset",
            accountId: account,
            messageId: rest[1],
            variant: "standard",
            state: "pending",
            byteLength: 8,
            filename: "picture.png",
            contentType: "image/png",
          },
        ],
      });
    if (rest[0] === "messages" && rest[2] === "media-transfers")
      return json(
        res,
        this.task(a, { state: "available", assetId: body.assetId }),
      );
    if (
      path === "/media/asset/content" ||
      rest[0] === "avatars" ||
      path === "/profile/avatar"
    ) {
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(Buffer.from("89504e470d0a1a0a", "hex"));
    }
    if (rest[0] === "contact-requests" && method === "GET")
      return json(res, {
        id: rest[1],
        version: "v2",
        peerId: peer,
        actionable: true,
        direction: "incoming",
        updatedAt: Math.floor(Date.now() / 1000),
        message: "加好友",
        displayName: "测试",
      });
    if (path === "/forwards")
      return json(
        res,
        this.task(a, {
          state: "succeeded",
          kind: "message_forward",
          result: {
            destination: body.destination,
            items: [
              { state: "accepted", localMessageId: "combined", serverId },
            ],
          },
        }),
      );
    if (
      method !== "GET" &&
      (rest[2] === "recall" ||
        ["contacts", "contact-requests", "groups"].includes(rest[0]))
    )
      return json(res, this.task(a, { state: "succeeded" }), 202);
    if (path === "/moments" || path === "/favorites")
      return json(res, { items: [] });
    throw Error("意外请求 " + method + " " + path);
  }
}
