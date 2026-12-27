import { mkdir, writeFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Client, ApiError, part } from "./lib/api.js";
import { readConfig, dataDir } from "./lib/config.js";

// 聊天和配置页直接接收图片字节，只有命令行模式需要临时文件。
export async function scanLogin(api, strategy, onQr, onProgress, onOperation) {
  const job = await api.submit("/auth/login", {
    strategy,
    forceQr: strategy === "qr",
  });
  await onOperation?.(job.id);
  let generation, last;
  return api.wait(
    job,
    "/account-operations",
    "succeeded",
    315000,
    async (task) => {
      if (task.state !== last) {
        last = task.state;
        onProgress?.(last);
      }
      const qr = task.result;
      if (
        task.state === "awaiting_approval" ||
        !qr?.qrAvailable ||
        qr.qrGeneration === generation
      )
        return;
      let image;
      try {
        image = await api.request(
          "/account-operations/" + part(task.id) + "/qr",
          {
            query: { generation: qr.qrGeneration },
            binary: 1048576,
          },
        );
      } catch (err) {
        if (err.code === "login_challenge_superseded") return;
        throw err;
      }
      if (image.mime !== "image/png" || !image.buffer.length)
        throw new ApiError("invalid_qr");
      api.signal.throwIfAborted();
      await onQr(image.buffer, task);
      generation = qr.qrGeneration;
    },
  );
}

export async function login(
  opt,
  directory = dataDir,
  strategy = "qr",
  parentSignal,
) {
  const controller = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, controller.signal])
    : controller.signal;
  const api = new Client(opt, signal);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, randomUUID() + ".qr.png");
  let written = false;
  try {
    return await scanLogin(
      api,
      strategy,
      async (buffer) => {
        if (written) await unlink(path);
        await writeFile(path, buffer, { flag: "wx", mode: 0o600 });
        written = true;
        console.log("使用微信扫码并在手机确认", path);
      },
      (state) => console.log("登录进度", state),
    );
  } finally {
    if (written) await unlink(path).catch(() => {});
    controller.abort();
  }
}

async function main() {
  const [account, action = "status"] = process.argv.slice(2);
  if (!account || account === "--help") {
    console.log(
      "用法：npm run login -- 账号ID [status|qr|auto|saved-device|connect]",
    );
    return;
  }
  const options = (await readConfig()).filter(
    (opt) => opt.accountId === account,
  );
  if (
    options.length !== 1 ||
    !["status", "qr", "auto", "saved-device", "connect"].includes(action)
  )
    throw new ApiError("check_account_or_action");
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const api = new Client(options[0], controller.signal);
    if (action === "connect")
      await api.operation("/connect", undefined, { keyed: false });
    else if (action !== "status")
      await login(options[0], dataDir, action, controller.signal);
    const { id, ownUsername, authenticated, connection } =
      await api.request("");
    console.log({ id, ownUsername, authenticated, connection });
  } finally {
    controller.abort();
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    console.error(
      err instanceof ApiError ? err.message : "登录中止，请检查账号和配置",
    );
    process.exitCode = 1;
  });
}
