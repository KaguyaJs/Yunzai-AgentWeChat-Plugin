import { readFile } from "node:fs/promises";
import { bytes } from "./api.js";
import { ConfigError } from "./config.js";
import { groups } from "./fields.js";
import { AuthError, WebAuth, cookieName, sessionLifetime } from "./web-auth.js";

const root = "/agentwechat";
const pluginName = "yunzai-agentwechat-plugin";
const files = new Map([
  ["/login", ["login.html", "text/html"]],
  ["/login.js", ["login.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/", ["index.html", "text/html"]],
  ["/panel.js", ["panel.js", "text/javascript"]],
]);

function setSessionCookie(res, req, session = "") {
  const secure = req.socket.encrypted ? "; Secure" : "";
  const age = session ? sessionLifetime : 0;
  res.setHeader(
    "Set-Cookie",
    `${cookieName}=${session}; Path=${root}; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`,
  );
}

// 只移动本插件注册的层，保留其他路径的鉴权和路由顺序。
function insert(app, index, ...args) {
  const stack = app.router.stack;
  app.use(...args);
  const layer = stack.pop();
  stack.splice(index, 0, layer);
  return () => {
    const position = stack.indexOf(layer);
    if (position !== -1) stack.splice(position, 1);
  };
}

// 锅巴共用 TRSS 端口时，避免把配置表单和登录凭据写进 debug 日志。
// 只在记录本插件配置请求的那一层隐藏请求体，锅巴仍收到完整的原对象。
export function protectGuoba(host) {
  const app = host.express;
  const index = app?.router?.stack.findIndex(
    (layer) => layer.name === "bound serverHandle",
  );
  if (!(index >= 0)) return;
  const path = new RegExp(
    "^/(?:.*?/)?api/plugin/s/" + pluginName + "/config/?$",
    "i",
  );
  const requests = new WeakMap();
  const before = insert(app, index, path, (req, res, next) => {
    requests.set(req, { headers: req.headers, body: req.body });
    req.headers = { host: req.headers.host };
    req.body = undefined;
    next();
  });
  const after = insert(app, index + 2, path, (req, res, next) => {
    Object.assign(req, requests.get(req));
    requests.delete(req);
    next();
  });
  return () => {
    before();
    after();
  };
}

function localRequest(req) {
  if (
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
  )
    return false;
  const { host, origin } = req.headers;
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host))
    return false;
  if (
    Object.keys(req.headers).some((name) =>
      /^(forwarded|x-forwarded-|x-real-ip)/.test(name),
    )
  )
    return false;
  const scheme = req.socket.encrypted ? "https" : "http";
  if (origin && origin !== scheme + "://" + host) return false;
  if (req.method !== "GET" && !origin) return false;
  return (
    !req.headers["sec-fetch-site"] ||
    ["same-origin", "none"].includes(req.headers["sec-fetch-site"])
  );
}

async function readForm(req, limit = 256 * 1024) {
  // 使用专用 JSON 类型，页面关闭后遗留的请求也不会被 TRSS 的通用解析器写入日志。
  if (req.headers["content-type"] !== "application/vnd.agentwechat+json")
    throw new ConfigError("请刷新页面后重试");
  try {
    const raw = await bytes(req, req.headers["content-length"], limit);
    const data = JSON.parse(raw.toString("utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error();
    return data;
  } catch {
    throw new ConfigError("请检查提交的内容格式和大小");
  }
}

export function mountPanel(host, manager, explain) {
  const app = host.express;
  const port = host.server?.address()?.port;
  if (!app?.router?.stack || !port) return;
  const auth = new WebAuth(undefined, (message) => {
    if (typeof host.makeLog === "function")
      host.makeLog("mark", message, "AgentWeChat");
    else console.log("[AgentWeChat]", message);
  });
  // 仅接管 /agentwechat，所有请求在这里结束，避免通用访问日志记录凭据。
  const closeRoute = insert(app, 0, root, async (req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self'; img-src 'self' data:; style-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    if (!localRequest(req)) return res.sendStatus(403);
    try {
      const file = files.get(req.path);
      if (req.method === "GET" && file) {
        if (req.path === "/" && !auth.session(req))
          return res.redirect(root + "/login");
        if (req.path === "/panel.js") auth.requireSession(req);
        const data = await readFile(
          new URL("../config/web/" + file[0], import.meta.url),
        );
        return res.type(file[1]).send(data);
      }

      if (req.method === "GET" && req.path === "/api/auth/status")
        return res.json({
          configured: await auth.configured(),
          authenticated: !!auth.session(req),
        });
      if (req.method === "POST" && req.path === "/api/auth/setup/code") {
        await readForm(req, 256);
        await auth.requestSetupCode();
        return res.json({ ok: true });
      }
      if (req.method === "POST" && req.path === "/api/auth/reset/code") {
        await readForm(req, 256);
        await auth.requestResetCode();
        return res.json({ ok: true });
      }
      if (
        req.method === "POST" &&
        ["/api/auth/setup", "/api/auth/reset", "/api/auth/login"].includes(
          req.path,
        )
      ) {
        const { setupCode, password } = await readForm(req, 8192);
        const session =
          req.path === "/api/auth/setup"
            ? await auth.setup(setupCode, password)
            : req.path === "/api/auth/reset"
              ? await auth.reset(setupCode, password)
              : await auth.login(password);
        setSessionCookie(res, req, session);
        return res.json({ ok: true });
      }

      // 其余 API 统一先检查会话，包括二维码、轮询和取消登录。
      auth.requireSession(req);
      if (req.headers["x-agentwechat"] !== "panel") return res.sendStatus(403);
      if (req.method === "POST" && req.path === "/api/auth/logout") {
        await auth.revoke(req);
        setSessionCookie(res, req);
        return res.json({ ok: true });
      }
      if (req.method === "POST" && req.path === "/api/auth/password") {
        const { currentPassword, newPassword } = await readForm(req, 8192);
        const session = await auth.changePassword(
          req,
          currentPassword,
          newPassword,
        );
        setSessionCookie(res, req, session);
        return res.json({ ok: true });
      }
      if (req.method === "GET" && req.path === "/api/config")
        return res.json({ ...(await manager.snapshot()), groups });
      if (req.method === "PUT" && req.path === "/api/config") {
        const changes = await readForm(req);
        auth.requireSession(req);
        await manager.save(changes);
        return res.json(await manager.snapshot());
      }
      if (req.method === "POST" && req.path === "/api/accounts/discover") {
        const input = await readForm(req, 8192);
        auth.requireSession(req);
        return res.json(await manager.discover(input));
      }
      if (req.method === "POST" && req.path === "/api/login") {
        const selector = await readForm(req);
        auth.requireSession(req);
        if (!selector.accountId || !selector.api)
          throw new ConfigError("请先保存账号");
        const job = await manager.beginLogin(selector, true);
        return res.json({ id: job.id });
      }
      const match = /^\/api\/login\/([0-9a-f-]{36})$/.exec(req.path);
      if (req.method === "GET" && match)
        return res.json(manager.loginStatus(match[1]));
      const cancel = /^\/api\/login\/([0-9a-f-]{36})\/cancel$/.exec(req.path);
      if (req.method === "POST" && cancel)
        return res.json(await manager.cancelLogin(cancel[1]));
      res.sendStatus(404);
    } catch (error) {
      if (error instanceof AuthError) {
        if (error.retryAfter) res.setHeader("Retry-After", error.retryAfter);
        return res.status(error.status).json({ message: error.message });
      }
      res.status(400).json({ message: explain(error) });
    }
  });
  return {
    url: "http://127.0.0.1:" + port + root + "/",
    close() {
      closeRoute();
      return auth.close();
    },
  };
}
