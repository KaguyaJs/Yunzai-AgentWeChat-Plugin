import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import {
  basename,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { ApiError, bytes, part } from "./api.js";
import { configFile, dataDir } from "./config.js";

const blocked = new BlockList();
for (const entry of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [address, prefix] = entry.split("/");
  blocked.addSubnet(address, parseInt(prefix, 10));
}
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
blocked.addSubnet("3fff::", 20, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function publicAddress(ip) {
  if (isIP(ip) === 4) return !blocked.check(ip);
  return (
    isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6")
  );
}

// 让实际连接直接使用检查后的地址，避免二次 DNS 解析。保留原始 TLS 主机名。
function safeLookup(host, options, callback) {
  lookup(host, { all: true, family: options.family || 0 }, (err, addresses) => {
    if (
      err ||
      !addresses.length ||
      addresses.some((item) => !publicAddress(item.address))
    )
      return callback(new ApiError("media_host_denied"));
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
}

async function remote(input, limit, ctx) {
  if (!ctx.opt.allowRemoteMedia) throw new ApiError("remote_media_disabled");
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ApiError("invalid_media_url");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.username ||
    url.password ||
    url.port ||
    (isIP(hostname) && !publicAddress(hostname))
  )
    throw new ApiError("media_host_denied");
  const protocol = url.protocol === "https:" ? https : http;
  const signal = AbortSignal.any([
    ctx.signal,
    AbortSignal.timeout(ctx.opt.timeoutMs),
  ]);
  let res;
  try {
    res = await new Promise((accept, reject) => {
      const req = protocol.get(
        url,
        { agent: false, lookup: safeLookup, signal },
        accept,
      );
      req.on("error", reject);
    });
    if (res.statusCode !== 200 || res.headers["content-encoding"])
      throw new ApiError("media_http_error", res.statusCode);
    return {
      buffer: await bytes(res, res.headers["content-length"], limit),
      name: basename(url.pathname),
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      signal.aborted ? "media_timeout" : "media_download_failed",
    );
  } finally {
    res?.destroy();
  }
}

function inside(root, file) {
  const sub = relative(root, file);
  return sub && !isAbsolute(sub) && sub !== ".." && !sub.startsWith(".." + sep);
}

async function local(input, limit, ctx) {
  try {
    const filename = /^file:/i.test(input) ? fileURLToPath(input) : input;
    if (
      /^[\\/]{2}|[\0\r\n]/.test(filename) ||
      filename.replace(/^[a-z]:[\\/]/i, "").includes(":")
    )
      throw new ApiError("media_path_denied");
    const path = resolve(filename);
    const roots = ctx.opt.mediaRoots.filter((root) => inside(root, path));
    if (!roots.length) throw new ApiError("media_path_denied");
    const actual = await realpath(path);
    // 即使媒体白名单包含整个插件，也保护网页密码记录、状态文件和登录二维码。
    if (
      inside(dataDir, path) ||
      inside(dataDir, actual) ||
      relative(configFile, actual) === "" ||
      actual.startsWith(configFile + ".")
    )
      throw new ApiError("media_path_denied");
    let allowed = false;
    for (const root of roots) {
      if (inside(await realpath(root), actual)) allowed = true;
    }
    if (!allowed) throw new ApiError("media_path_denied");
    const info = await stat(actual);
    if (!info.isFile() || info.nlink !== 1)
      throw new ApiError("media_path_denied");
    if (info.size > limit) throw new ApiError("size_limit");
    const file = await open(
      actual,
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0),
    );
    try {
      const current = await file.stat();
      if (
        !current.isFile() ||
        current.ino !== info.ino ||
        current.dev !== info.dev ||
        current.nlink !== 1 ||
        (await realpath(path)) !== actual
      )
        throw new ApiError("media_path_denied");
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(ctx.opt.timeoutMs),
      ]);
      const stream = file.createReadStream({ autoClose: false, signal });
      return {
        name: basename(path),
        buffer: await bytes(stream, current.size, limit),
      };
    } finally {
      await file.close();
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("media_read_failed");
  }
}

function decode(value, limit) {
  if (value.length > Math.ceil(limit / 3) * 4 + 4)
    throw new ApiError("size_limit");
  if (value.length % 4 === 1 || !/^[a-z0-9+/]+={0,2}$/i.test(value))
    throw new ApiError("invalid_base64");
  return Buffer.from(value, "base64");
}

export async function readMedia(input, limit, ctx) {
  ctx.signal.throwIfAborted();
  let data;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array)
    data = { buffer: input };
  else if (typeof input?.base64 === "string")
    data = { buffer: decode(input.base64, limit) };
  else if (typeof input === "string") {
    const prefix = /^(?:base64:\/\/|data:[a-z0-9.+/-]*;base64,)/i.exec(input);
    if (prefix) data = { buffer: decode(input.slice(prefix[0].length), limit) };
    else if (/^https?:\/\//i.test(input))
      data = await remote(input, limit, ctx);
    else data = await local(input, limit, ctx);
  } else throw new ApiError("invalid_media");
  if (!data.buffer.length || data.buffer.length > limit)
    throw new ApiError("size_limit");
  return data;
}

const types = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".amr": "audio/amr",
  ".silk": "audio/silk",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
};

function defaultName(buffer, kind) {
  if (kind === "file") return "file.bin";
  const header = buffer.subarray(0, 12).toString("latin1");
  if (header.startsWith("\x89PNG")) return "image.png";
  if (header.startsWith("GIF8")) return "image.gif";
  if (header.endsWith("WEBP")) return "image.webp";
  if (header.startsWith("RIFF")) return "voice.wav";
  if (header.startsWith("OggS")) return "voice.ogg";
  if (header.includes("#!SILK")) return "voice.silk";
  if (header.startsWith("#!AMR")) return "voice.amr";
  return {
    image: "image.jpg",
    video: "video.mp4",
    voice: "voice.mp3",
    sticker: "sticker.jpg",
  }[kind];
}

export async function upload(ctx, segment, kind) {
  const { api, opt, capabilities } = ctx;
  const limit = Math.min(
    opt.maxMediaBytes,
    capabilities.mediaUploadMaxBytes ?? Infinity,
    capabilities.mediaSendMaxBytes?.[kind] ?? Infinity,
  );
  const file = await readMedia(segment.file ?? segment.url, limit, ctx);
  const buffer = Buffer.isBuffer(file.buffer)
    ? file.buffer
    : Buffer.from(file.buffer);
  const original = segment.name || file.name || defaultName(buffer, kind);
  const name = String(original)
    .split(/[\\/]/)
    .pop()
    .replace(/[\x00-\x1f\x7f:"<>|?*]/g, "_");
  if (!name || name === "." || name === ".." || Buffer.byteLength(name) > 240)
    throw new ApiError("invalid_filename");
  const form = new FormData();
  form.set(
    "file",
    new Blob([buffer], {
      type: types[extname(name).toLowerCase()] || "application/octet-stream",
    }),
    name,
  );
  const source = await api.request("/uploads", { method: "POST", body: form });
  part(source?.id);
  return source.id;
}

export function imageUri({ buffer, mime }) {
  const type = /^image\/(png|jpeg|gif|webp|bmp|avif)$/i.test(mime)
    ? mime
    : undefined;
  if (!type) throw new ApiError("invalid_image");
  return "data:" + type + ";base64," + buffer.toString("base64");
}

export async function download(
  ctx,
  messageId,
  limit = ctx.opt.maxMediaBytes,
  messageType = undefined,
) {
  const { api } = ctx;
  const base = "/messages/" + part(messageId);
  const assets = await api.request(base + "/media");
  const candidates = assets.items.filter(
    (asset) =>
      asset.accountId === api.id &&
      asset.messageId === messageId &&
      !["expired", "unsupported", "cancelled"].includes(asset.state) &&
      (asset.byteLength ?? asset.advertisedByteLength ?? 0) <= limit,
  );
  if (!candidates.length) throw new ApiError("media_unavailable_or_too_large");
  const wanted =
    messageType === 34
      ? ["normal"]
      : messageType === 43
        ? ["normal", "original"]
        : ["original", "standard", "thumbnail", "encoded"];
  const rank = (asset) => {
    const index = wanted.indexOf(asset.actualVariant || asset.variant);
    return index < 0 ? wanted.length : index;
  };
  candidates.sort((a, b) => rank(a) - rank(b));
  const asset = candidates[0];
  let assetId = asset.id;
  if (asset.state !== "available") {
    const task = await api.request(base + "/media-transfers", {
      method: "POST",
      body: { messageId, assetId },
    });
    const ready = await api.wait(task, "/media-jobs", "available");
    if (ready.assetId) assetId = ready.assetId;
  }
  // contentUrl 可能包含主机信息，始终从固定的账号路由读取。
  const file = await api.request("/media/" + part(assetId) + "/content", {
    binary: limit,
  });
  return {
    ...file,
    name: asset.filename,
    mime: asset.contentType || file.mime,
  };
}
