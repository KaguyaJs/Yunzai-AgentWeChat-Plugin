import { randomBytes, scrypt as derive, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ConfigError, dataDir } from "./config.js";

const scrypt = promisify(derive);
const options = { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 };
const quarterHour = 15 * 60 * 1000;
export const sessionLifetime = 8 * 60 * 60;
export const cookieName = "agentwechat_session";

export class AuthError extends ConfigError {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function writePrivate(path, content) {
  const temporary = path + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, content + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } catch {
    await unlink(temporary).catch(() => {});
    throw new ConfigError("无法保存网页凭据，请检查插件 data 目录的写入权限");
  }
}

export class WebAuth {
  sessions = new Map();
  failures = [];
  pending = Promise.resolve();
  closed = false;
  #challenge;
  #resetChallenge;

  constructor(
    dir = dataDir,
    log = (message) => console.log("[AgentWeChat]", message),
  ) {
    this.dir = dir;
    this.file = join(dir, "web-auth.json");
    this.log = log;
  }

  // 首次设置、登录、重置和改密串行执行，防止旧密码在修改完成后签发会话。
  serial(action) {
    const result = this.pending.then(() => {
      if (this.closed) throw new AuthError(401, "配置页已关闭");
      return action();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  async record() {
    try {
      const record = JSON.parse(await readFile(this.file, "utf8"));
      if (
        record?.version !== 1 ||
        typeof record.salt !== "string" ||
        typeof record.hash !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.salt) ||
        !/^[a-f0-9]{128}$/.test(record.hash)
      )
        throw new Error();
      return record;
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw new ConfigError(
        "无法读取网页密码，请检查 data/agent-wechat/web-auth.json",
      );
    }
  }

  createChallenge(purpose) {
    const code = randomBytes(16).toString("hex");
    const highlighted =
      typeof globalThis.logger?.green === "function"
        ? globalThis.logger.green(code)
        : code;
    // 只输出到运行日志，确保只有能查看云崽主机日志的管理员可以初始化或重置密码。
    this.log(
      `本机微信配置页${purpose}一次性设置码（15 分钟内有效）：${highlighted}`,
    );
    return { code, expiresAt: Date.now() + quarterHour };
  }

  verifyChallenge(challenge, code) {
    this.checkLimit();
    if (!challenge || challenge.expiresAt <= Date.now())
      throw new AuthError(
        403,
        "设置码已过期或尚未生成，请重新获取并在云崽日志中查看",
      );
    if (
      typeof code !== "string" ||
      !/^[a-f0-9]{32}$/.test(code) ||
      !timingSafeEqual(Buffer.from(code), Buffer.from(challenge.code))
    ) {
      this.failures.push(Date.now() + quarterHour);
      throw new AuthError(403, "设置码错误，请查看云崽运行日志");
    }
  }

  configured() {
    return this.serial(async () => {
      if (await this.record()) return true;
      if (!this.#challenge || this.#challenge.expiresAt <= Date.now()) {
        this.#challenge = this.createChallenge("初始化");
      }
      return false;
    });
  }

  requestSetupCode() {
    return this.serial(async () => {
      if (await this.record())
        throw new AuthError(403, "已设置网页密码，请刷新后登录");
      this.checkLimit();
      this.#challenge = this.createChallenge("初始化");
    });
  }

  requestResetCode() {
    return this.serial(async () => {
      if (!(await this.record()))
        throw new AuthError(403, "尚未设置网页密码，请先完成首次设置");
      this.checkLimit();
      this.#resetChallenge = this.createChallenge("密码重置");
    });
  }

  async save(password) {
    if (
      typeof password !== "string" ||
      Buffer.byteLength(password) > 1024 ||
      [...password.trim()].length < 12
    )
      throw new ConfigError("网页密码至少 12 个字符，最多 1024 字节");
    const salt = randomBytes(32);
    const hash = await scrypt(password, salt, 64, options);
    const record = {
      version: 1,
      salt: salt.toString("hex"),
      hash: hash.toString("hex"),
    };
    if (this.closed) throw new AuthError(401, "配置页已关闭");
    await writePrivate(this.file, JSON.stringify(record));
    this.sessions.clear();
  }

  // 本机回环地址共用一个窗口，切换 IPv4 / IPv6 也计入同一密码的失败次数。
  checkLimit() {
    const now = Date.now();
    this.failures = this.failures.filter((until) => until > now);
    if (this.failures.length >= 5) {
      const seconds = Math.ceil((this.failures[0] - now) / 1000);
      throw new AuthError(
        429,
        "尝试次数过多，请在 " + Math.ceil(seconds / 60) + " 分钟后重试",
        seconds,
      );
    }
  }

  setup(code, password) {
    return this.serial(async () => {
      if (await this.record())
        throw new AuthError(403, "已设置网页密码，请刷新后登录");
      this.verifyChallenge(this.#challenge, code);
      await this.save(password);
      this.#challenge = undefined;
      return this.issue();
    });
  }

  reset(code, password) {
    return this.serial(async () => {
      if (!(await this.record()))
        throw new AuthError(403, "尚未设置网页密码，请先完成首次设置");
      this.verifyChallenge(this.#resetChallenge, code);
      await this.save(password);
      this.#resetChallenge = undefined;
      return this.issue();
    });
  }

  async verify(password, changing) {
    this.checkLimit();
    const record = await this.record();
    if (
      record &&
      typeof password === "string" &&
      Buffer.byteLength(password) <= 1024
    ) {
      const hash = await scrypt(
        password,
        Buffer.from(record.salt, "hex"),
        64,
        options,
      );
      if (timingSafeEqual(hash, Buffer.from(record.hash, "hex"))) return;
    }
    this.failures.push(Date.now() + quarterHour);
    if (changing) throw new AuthError(403, "当前网页密码错误");
    throw new AuthError(401, "网页密码错误");
  }

  login(password) {
    return this.serial(async () => {
      await this.verify(password, false);
      this.#resetChallenge = undefined;
      return this.issue();
    });
  }

  changePassword(req, current, next) {
    return this.serial(async () => {
      this.requireSession(req);
      await this.verify(current, true);
      this.requireSession(req);
      await this.save(next);
      this.#resetChallenge = undefined;
      return this.issue();
    });
  }

  issue() {
    if (this.closed) throw new AuthError(401, "配置页已关闭");
    this.failures = [];
    const now = Date.now();
    for (const [id, expiresAt] of this.sessions)
      if (expiresAt <= now) this.sessions.delete(id);
    while (this.sessions.size >= 32)
      this.sessions.delete(this.sessions.keys().next().value);
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, now + sessionLifetime * 1000);
    return id;
  }

  session(req) {
    const prefix = cookieName + "=";
    const id = (req.headers.cookie || "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix))
      ?.slice(prefix.length);
    const expiresAt = this.sessions.get(id);
    if (!expiresAt || expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return;
    }
    return id;
  }

  requireSession(req) {
    const session = this.session(req);
    if (!session) throw new AuthError(401, "请先登录微信配置页");
    return session;
  }

  revoke(req) {
    return this.serial(() => this.sessions.delete(this.requireSession(req)));
  }

  async close() {
    this.closed = true;
    this.sessions.clear();
    await this.pending;
    this.#challenge = undefined;
    this.#resetChallenge = undefined;
  }
}
