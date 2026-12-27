import defaults from "../config/default.json" with { type: "json" };
import { ConfigError, accountKey, apiAddress } from "./config.js";

const mask = "********";
const accountFields = ["accountId", "selfId", "api", "token", "enabled"];

function visible(source, fields) {
  const result = {};
  for (const field of fields) {
    if (field === "accounts" || source[field] === undefined) continue;
    result[field] = field === "token" && source.token ? mask : source[field];
  }
  return result;
}

// 只下发可编辑的字段，默认令牌和独立令牌都只显示占位符。
export function redactConfig(config) {
  return {
    ...visible(config, Object.keys(defaults)),
    accounts: config.accounts.map((item) => ({
      enabled: true,
      ...visible(item, accountFields),
    })),
  };
}

function tokenInput(input, previous, clear) {
  if (clear === true) return "";
  if (input == null || input === mask) return previous || "";
  if (typeof input !== "string") throw new ConfigError("Token 格式无效");
  return input.trim() || previous || "";
}

function optional(value) {
  if (value == null) return "";
  if (typeof value !== "string")
    throw new ConfigError("请使用文本填写地址和账号 ID");
  return value.trim();
}

function keyFor(item, api) {
  return accountKey({
    api: apiAddress(item.api || api),
    accountId: item.accountId,
  });
}

export function mergeConfig(current, changes) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    throw new ConfigError("请选择要保存的配置");
  const config = { ...current };
  delete config.webUi;
  for (const key of Object.keys(defaults)) {
    if (key !== "accounts" && changes[key] !== undefined)
      config[key] = changes[key];
  }
  config.api = apiAddress(optional(config.api));
  const sameApi = config.api === apiAddress(current.api);
  config.token = tokenInput(
    changes.token,
    sameApi && current.token,
    changes.clearToken,
  );
  if (!sameApi && current.token && !config.token && changes.clearToken !== true)
    throw new ConfigError("默认 API 地址已更改，请为新地址重新填写默认 Token");

  const rows =
    changes.accounts === undefined
      ? redactConfig(current).accounts
      : changes.accounts;
  if (!Array.isArray(rows)) throw new ConfigError("请检查微信账号列表");
  const previous = new Map(
    current.accounts.map((item) => [keyFor(item, current.api), item]),
  );
  config.accounts = rows.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row))
      throw new ConfigError("请检查微信账号信息");
    const accountId = optional(row.accountId);
    const api = optional(row.api);
    const key = keyFor({ api, accountId }, config.api);
    // 按服务地址和账号 ID 匹配，排序、删行或换服务都不会串用旧令牌。
    const old = previous.get(key);
    const inherited =
      !sameApi && !api && previous.get(keyFor({ accountId }, current.api));
    const source = old || (inherited && !inherited.api ? inherited : undefined);
    const item = {
      ...source,
      accountId,
      enabled: row.enabled ?? source?.enabled ?? true,
    };
    if (api) item.api = apiAddress(api);
    else delete item.api;
    if (row.selfId !== undefined) item.selfId = optional(row.selfId);
    if (!item.selfId) delete item.selfId;
    item.token = tokenInput(row.token, old?.token, row.clearToken);
    if (!item.token && row.token === mask && !old && !row.clearToken)
      throw new ConfigError(
        "账号或 API 地址已改变，请重新填写独立 Token 或选择清除",
      );
    if (!item.token) delete item.token;
    delete item.clearToken;
    return item;
  });
  return config;
}
