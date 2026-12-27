import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import defaults from "../config/default.json" with { type: "json" };

export const dataDir = fileURLToPath(
  new URL("../data/agent-wechat/", import.meta.url),
);
export const configFile = fileURLToPath(
  new URL("../config/config.json", import.meta.url),
);
export class ConfigError extends Error {}

export function validId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 1024 &&
    !/[\x00-\x1f\x7f]/.test(id) &&
    id !== "." &&
    id !== ".."
  );
}

export function apiAddress(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new ConfigError("请填写完整的 API 地址，包含 http:// 或 https://");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && local))
  )
    throw new ConfigError(
      "远程 API 请用 HTTPS，地址中请勿填写账号、密码或查询参数",
    );
  return url.href.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
}

export function accountKey(account) {
  return JSON.stringify([account.api, account.accountId]);
}

export function minimum(name) {
  return [
    "incomingPerMinute",
    "outgoingPerMinute",
    "inlineImageBytes",
  ].includes(name)
    ? 0
    : 1;
}

function validate(opt) {
  for (const [name, value] of Object.entries(defaults)) {
    if (name === "accounts") continue;
    const v = opt[name];
    if (typeof value === "number") {
      if (!Number.isSafeInteger(v) || v < minimum(name) || v > 2147483647)
        throw new ConfigError("请检查数字设置 " + name);
    } else if (Array.isArray(value)) {
      if (
        !Array.isArray(v) ||
        v.some((id) => typeof id !== "string" || !id.trim())
      )
        throw new ConfigError("请填写非空字符串列表 " + name);
    } else if (typeof value !== typeof v) {
      throw new ConfigError("请检查配置类型 " + name);
    }
  }
  if (opt.retryMaxMs < opt.retryMinMs)
    throw new ConfigError("最长重连间隔应大于或等于最短间隔");
  if (
    opt.token &&
    (!/^[\x21-\x7e]+$/.test(opt.token) || opt.token === "********")
  )
    throw new ConfigError("请粘贴完整的 Token，去掉 Bearer 前缀和空格");
}

export function normalize(config) {
  if (!Array.isArray(config?.accounts))
    throw new ConfigError("请配置 accounts 数组");
  const base = { ...defaults, ...config };
  delete base.accounts;
  validate(base);
  base.api = apiAddress(base.api);
  const seen = new Set();
  const accounts = [];
  for (const [i, item] of config.accounts.entries()) {
    const label = "第 " + (i + 1) + " 个账号";
    if (!validId(item?.accountId) || item.accountId.trim() !== item.accountId)
      throw new ConfigError(label + "需要填写 agent-wechat 账号 ID");
    if (item.enabled !== undefined && typeof item.enabled !== "boolean")
      throw new ConfigError(label + "的启用开关无效");
    if (
      item.selfId != null &&
      item.selfId !== "" &&
      (!validId(item.selfId) ||
        item.selfId.includes(":") ||
        item.selfId.trim() !== item.selfId)
    )
      throw new ConfigError(label + "的微信 wxid 无效");
    const opt = { ...base, ...item };
    opt.api = apiAddress(item.api || base.api);
    if (opt.api !== base.api && !item.token && item.enabled !== false)
      throw new ConfigError(label + "使用其他 API 地址，请单独填写 Token");
    opt.token =
      item.token === "" || item.token == null ? base.token : item.token;
    validate(opt);
    const key = accountKey(opt);
    if (seen.has(key))
      throw new ConfigError(label + "与同一服务上的已有账号重复");
    seen.add(key);
    if (item.enabled === false) continue;
    if (!opt.token)
      throw new ConfigError(label + "缺少 Token，请填写账号或默认 Token");
    delete opt.webUi;
    delete opt.enabled;
    if (!opt.selfId) delete opt.selfId;
    opt.mediaRoots = opt.mediaRoots.map((root) => resolve(root));
    Object.defineProperty(opt, "token", { enumerable: false });
    accounts.push(opt);
  }
  return accounts;
}

export async function readUserConfig(file = configFile) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return structuredClone(defaults);
    throw new ConfigError("读取配置失败，请检查 config/config.json 的权限");
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!Array.isArray(parsed?.accounts)) throw new Error();
    return { ...structuredClone(defaults), ...parsed };
  } catch {
    // JSON 解析异常可能包含令牌原文。
    throw new ConfigError(
      "请检查 config/config.json 的 JSON 格式和 accounts 数组",
    );
  }
}

export async function readConfig(file = configFile) {
  return normalize(await readUserConfig(file));
}

export async function ensureConfig() {
  try {
    await writeFile(configFile, JSON.stringify(defaults, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (err) {
    if (err.code !== "EEXIST")
      throw new ConfigError("请检查插件 config 目录的写入权限");
  }
}

export async function saveUserConfig(config, file = configFile) {
  const accounts = normalize(config);
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
  } catch {
    await unlink(temporary).catch(() => {});
    throw new ConfigError("保存失败，请检查插件 config 目录的写入权限");
  }
  return accounts;
}
