import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validId } from "./config.js";
import { ApiError } from "./api.js";

function digest(value) {
  return createHash("sha256").update(value).digest();
}

async function read(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw new ApiError("invalid_state_file");
  }
}

async function atomic(path, data) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } catch {
    await unlink(tmp).catch(() => {});
    throw new ApiError("state_write_failed");
  }
}

export function cursor(value) {
  if (typeof value !== "string" || !/^\d{1,30}$/.test(value))
    throw new ApiError("invalid_cursor");
  return BigInt(value);
}

export class State {
  recent = new Map();
  reverse = new Map();
  saving = Promise.resolve();
  dirty = false;
  pending = 0;

  constructor(dir, opt, serverId, self) {
    this.dir = dir;
    this.numeric = opt.numericIds;
    this.ttl = opt.maxAgeSeconds * 1000;
    this.prefix = digest(
      JSON.stringify([opt.api, serverId, opt.accountId, self]),
    ).toString("hex");
    this.path = join(dir, this.prefix + ".json");
    this.mapping = join(dir, this.prefix + ".ids.json");
  }

  async open(api) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.loadIds();
    const saved = await read(this.path);
    if (saved) {
      this.after = saved.after;
      this.recent = new Map(saved.recent);
    }
    const newest = await this.latest(api);
    if (!saved || cursor(this.after) > cursor(newest))
      await this.commit(newest);
  }

  async loadIds() {
    if (!this.numeric) return;
    const saved = await read(this.mapping);
    if (saved)
      for (const [id, raw] of saved) {
        if (id !== this.show(raw)) throw new ApiError("invalid_id_map");
      }
    this.dirty = false;
  }

  async latest(api) {
    const page = await api.request("/events", {
      query: { newest: true, limit: 1 },
    });
    cursor(page.nextCursor);
    return page.nextCursor;
  }

  // 仅对主体 ID 编号，取 48 位散列并移入安全整数高段。碰撞时拒绝绑定。
  show(raw) {
    if (!validId(raw)) throw new ApiError("invalid_id");
    if (!this.numeric) return raw;
    const id = 8000000000000000 + digest(this.prefix + raw).readUIntBE(0, 6);
    const previous = this.reverse.get(id);
    if (previous && previous !== raw) throw new ApiError("id_collision");
    if (!previous) {
      this.reverse.set(id, raw);
      this.dirty = true;
    }
    return id;
  }

  raw(id) {
    if (this.numeric && (typeof id === "number" || /^\d{16}$/.test(id))) {
      const mapped = this.reverse.get(
        typeof id === "string" ? parseInt(id, 10) : id,
      );
      if (!mapped) throw new ApiError("unknown_mapped_id");
      return mapped;
    }
    if (!validId(id)) throw new ApiError("invalid_id");
    return id;
  }

  async flushIds() {
    if (!this.dirty) return this.saving;
    this.dirty = false;
    this.saving = this.saving
      .catch(() => {})
      .then(() => atomic(this.mapping, [...this.reverse]));
    try {
      await this.saving;
    } catch (err) {
      this.dirty = true;
      throw err;
    }
  }

  key(value) {
    return digest(value).toString("hex").slice(0, 32);
  }

  seen(value) {
    return this.recent.get(this.key(value)) > Date.now() - this.ttl;
  }

  // 在把指令交给同步的 Bot.em 之前落盘。崩溃重启优先避免重复执行。
  async commit(after, value, force = true) {
    if (value) {
      const key = this.key(value);
      this.recent.delete(key);
      this.recent.set(key, Date.now());
    }
    this.after = after;
    this.pending++;
    if (!force && this.pending < 64) return;
    if (this.numeric) await this.flushIds();
    for (const [key, time] of this.recent) {
      if (this.recent.size <= 1024 && time >= Date.now() - this.ttl) break;
      this.recent.delete(key);
    }
    await atomic(this.path, { after, recent: [...this.recent] });
    this.pending = 0;
  }

  async close() {
    if (this.pending) await this.commit(this.after);
    else await this.flushIds();
  }
}

// Yunzai 直接迭代 fl、gl、gml，定期清理并在命中时检查有效期。
export class Cache extends Map {
  expires = new Map();
  constructor(max, ttl) {
    super();
    this.max = max;
    this.ttl = ttl;
  }
  set(key, data) {
    this.delete(key);
    if (this.size >= this.max) this.delete(this.keys().next().value);
    this.expires.set(key, Date.now() + this.ttl);
    return super.set(key, data);
  }
  has(key) {
    if (this.expires.get(key) <= Date.now()) this.delete(key);
    return super.has(key);
  }
  get(key) {
    if (this.has(key)) return super.get(key);
  }
  delete(key) {
    this.expires.delete(key);
    return super.delete(key);
  }
  clear() {
    this.expires.clear();
    super.clear();
  }
  prune() {
    for (const [key, time] of this.expires) {
      if (time > Date.now()) break;
      this.delete(key);
    }
  }
}

export class Rate {
  buckets = new Cache(4096, 60000);
  take(key, limit) {
    if (!limit) return true;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { count: 0 };
      this.buckets.set(key, bucket);
    }
    return ++bucket.count <= limit;
  }
}
