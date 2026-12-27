import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { validId } from "./config.js";

export class ApiError extends Error {
  constructor(code, status = 0, details = {}) {
    const safe =
      typeof code === "string" && /^[a-z0-9_]{1,80}$/.test(code)
        ? code
        : "api_error";
    super("AgentWeChat " + safe + (status ? " HTTP " + status : ""));
    this.code = safe;
    this.status = status;
    Object.assign(this, details);
  }

  get transient() {
    return (
      this.status >= 500 ||
      [408, 429].includes(this.status) ||
      ["network_error", "timeout", "invalid_response"].includes(this.code)
    );
  }
}

export function part(value) {
  if (!validId(value)) throw new ApiError("invalid_id");
  return encodeURIComponent(value);
}

export async function bytes(stream, length, limit) {
  if (Number(length) > limit) throw new ApiError("size_limit");
  const chunks = [];
  let size = 0;
  if (stream)
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new ApiError("size_limit");
      chunks.push(chunk);
    }
  return Buffer.concat(chunks, size);
}

function parse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError("invalid_response");
  }
}

async function responseError(res, token) {
  const raw = await bytes(res.body, res.headers.get("content-length"), 65536);
  let code;
  try {
    code = parse(raw).error?.code;
  } catch {}
  throw new ApiError(
    typeof code === "string" && !code.includes(token) ? code : "http_error",
    res.status,
  );
}

// SSE 响应头返回后仍可能长时间阻塞在 read()，停用账号时主动取消读取。
async function* chunks(body, signal) {
  const reader = body.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      yield value;
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) await cancel();
    reader.releaseLock();
  }
}

// 支持跨块 UTF-8、多行 data、CRLF 和仅含注释的心跳。
async function* events(body, setIdle) {
  const decoder = new TextDecoder();
  let buffer = "";
  let data = "";
  let kind = "";
  for await (const chunk of body) {
    setIdle(false);
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line === "") {
        if (data) {
          const event = parse(data);
          if (kind === "error")
            throw new ApiError(event.error?.code || "stream_error");
          yield event;
        }
        data = kind = "";
      } else if (line.startsWith("data:")) {
        data += line.slice(5).replace(/^ /, "") + "\n";
      } else if (line.startsWith("event:")) kind = line.slice(6).trim();
      if (data.length > 1048576) throw new ApiError("event_too_large");
    }
    if (buffer.length > 1048576) throw new ApiError("event_too_large");
    setIdle(true);
  }
  throw new ApiError("stream_closed");
}

async function sendRequest(
  url,
  token,
  parentSignal,
  { method = "GET", body, key, query, binary, timeout = 15000 } = {},
) {
  const target = new URL(url);
  if (query)
    for (const [name, value] of Object.entries(query)) {
      if (value != null) target.searchParams.set(name, value);
    }
  const headers = { Authorization: "Bearer " + token };
  if (key) headers["Idempotency-Key"] = key;
  if (body !== undefined && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const control = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, control.signal])
    : control.signal;
  const timer = setTimeout(() => control.abort(), timeout);
  try {
    const res = await fetch(target, {
      method,
      body,
      headers,
      signal,
      redirect: "error",
    });
    if (!res.ok) await responseError(res, token);
    const raw = await bytes(
      res.body,
      res.headers.get("content-length"),
      binary ?? 16777216,
    );
    if (binary)
      return {
        buffer: raw,
        mime: res.headers.get("content-type")?.split(";")[0],
      };
    return raw.length ? parse(raw) : null;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (parentSignal?.aborted) throw new ApiError("stopped");
    throw new ApiError(signal.aborted ? "timeout" : "network_error");
  } finally {
    clearTimeout(timer);
    control.abort();
  }
}

export async function discoverAccounts(
  { api, token, timeoutMs = 15000 },
  signal,
) {
  const status = await sendRequest(api + "/status", token, signal, {
    timeout: timeoutMs,
  });
  if (!validId(status?.serverId) || status?.version?.apiVersion !== 1)
    throw new ApiError("incompatible_daemon");
  const data = await sendRequest(api + "/accounts", token, signal, {
    timeout: timeoutMs,
  });
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.accounts)
        ? data.accounts
        : null;
  if (!items) throw new ApiError("invalid_response");
  const accounts = [];
  const seen = new Set();
  for (const item of items) {
    const accountId =
      typeof item?.id === "string"
        ? item.id
        : typeof item?.accountId === "string"
          ? item.accountId
          : "";
    if (
      !validId(accountId) ||
      accountId.trim() !== accountId ||
      seen.has(accountId)
    )
      continue;
    seen.add(accountId);
    const selfId =
      typeof item.ownUsername === "string" && validId(item.ownUsername)
        ? item.ownUsername
        : "";
    const alias = typeof item.alias === "string" ? item.alias.trim() : "";
    const nickname =
      typeof item.nickname === "string"
        ? item.nickname.trim()
        : typeof item.profile?.nickname === "string"
          ? item.profile.nickname.trim()
          : "";
    const connection =
      typeof item.connection === "string"
        ? item.connection
        : typeof item.connection?.status === "string"
          ? item.connection.status
          : "";
    const authenticated = Boolean(
      item.authenticated ?? item.connection?.loggedIn,
    );
    accounts.push({
      accountId,
      alias,
      selfId,
      nickname,
      authenticated,
      connection,
    });
  }
  return {
    api,
    scopes: Array.isArray(status.auth?.scopes) ? status.auth.scopes : [],
    accounts,
  };
}

export class Client {
  #token;
  constructor(opt, signal) {
    this.#token = opt.token;
    this.signal = signal;
    this.id = opt.accountId;
    this.root = opt.api;
    this.base = opt.api + "/accounts/" + part(this.id);
    this.timeout = opt.timeoutMs;
    this.taskTimeout = opt.taskTimeoutMs;
  }

  request(path, options = {}) {
    return sendRequest(
      path === "/status" ? this.root + path : this.base + path,
      this.#token,
      this.signal,
      { timeout: this.timeout, ...options },
    );
  }

  async *stream(after, heartbeat, opened) {
    const control = new AbortController();
    const signal = AbortSignal.any([this.signal, control.signal]);
    let timer = setTimeout(() => control.abort(), this.timeout);
    const setIdle = (active) => {
      clearTimeout(timer);
      if (active) timer = setTimeout(() => control.abort(), heartbeat);
    };
    try {
      const res = await fetch(
        this.base + "/events/stream?after=" + part(after),
        {
          headers: {
            Authorization: "Bearer " + this.#token,
            Accept: "text/event-stream",
          },
          redirect: "error",
          signal,
        },
      );
      if (!res.ok) await responseError(res, this.#token);
      if (!res.headers.get("content-type")?.startsWith("text/event-stream"))
        throw new ApiError("invalid_stream");
      setIdle(true);
      opened();
      yield* events(chunks(res.body, signal), setIdle);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (this.signal.aborted) throw new ApiError("stopped");
      throw new ApiError(
        signal.aborted ? "heartbeat_timeout" : "network_error",
      );
    } finally {
      clearTimeout(timer);
      control.abort();
    }
  }

  async *pages(path, query = {}) {
    let cursor;
    const seen = new Set();
    do {
      const page = await this.request(path, {
        query: { limit: 200, ...query, cursor },
      });
      if (!Array.isArray(page?.items)) throw new ApiError("invalid_page");
      yield page;
      cursor = page.nextCursor;
      if (seen.has(cursor) || seen.size >= 1000)
        throw new ApiError("invalid_page_cursor");
      seen.add(cursor);
    } while (cursor);
  }

  async wait(job, resource, success, timeout = this.taskTimeout, onState) {
    const deadline = Date.now() + timeout;
    const taskId = job?.id;
    if (!validId(taskId)) throw new ApiError("invalid_task");
    let interval = onState ? 1500 : 100;
    for (;;) {
      if (job?.id !== taskId || job.accountId !== this.id)
        throw new ApiError("task_mismatch");
      if (job.state === success) return job;
      const state = job.state;
      if (
        ![
          "queued",
          "running",
          "preparing",
          "uploading",
          "starting",
          "submitting",
          "resuming",
          "authenticating",
          "awaiting_scan",
          "awaiting_approval",
        ].includes(state)
      ) {
        const code = [
          "failed",
          "rejected",
          "cancelled",
          "unsupported",
          "expired",
          "partial",
          "needs_login",
        ].includes(state)
          ? state
          : "needs_review";
        const serviceCode = job.serviceCode ?? job.result?.serviceCode;
        throw new ApiError(code, 0, {
          taskId,
          serviceCode: Number.isInteger(serviceCode) ? serviceCode : undefined,
        });
      }
      if (onState) await onState(job);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ApiError("outcome_unknown", 0, { taskId });
      await delay(Math.min(remaining, interval), undefined, {
        signal: this.signal,
      });
      if (Date.now() >= deadline)
        throw new ApiError("outcome_unknown", 0, { taskId });
      try {
        job = await this.request(resource + "/" + part(taskId), {
          timeout: Math.min(this.timeout, deadline - Date.now()),
        });
      } catch (err) {
        if (!err.transient)
          throw new ApiError("outcome_unknown", err.status, { taskId });
      }
      interval = Math.min(interval * 1.6, onState ? 2500 : 250);
    }
  }

  // 请求丢失时先按原键查收据。重试必须沿用同一键和已暂存的 sourceId。
  async submit(
    path,
    body,
    { method = "POST", keyed = true, key = randomUUID() } = {},
  ) {
    const options = { method, body, key: keyed ? key : undefined };
    try {
      return await this.request(path, options);
    } catch (err) {
      if (!err.transient) throw err;
      if (!keyed) throw new ApiError("outcome_unknown", err.status);
      const lookup = { "/sends": "/sends", "/forwards": "/forwards" }[path];
      if (lookup) {
        try {
          return await this.request(lookup + "/by-idempotency-key", {
            query: { key },
          });
        } catch {}
      }
      try {
        return await this.request(path, options);
      } catch (retry) {
        throw new ApiError("outcome_unknown", retry.status, {
          idempotencyKey: key,
        });
      }
    }
  }

  async operation(path, body, options) {
    const job = await this.submit(path, body, options);
    return this.wait(job, "/account-operations", "succeeded");
  }
}
