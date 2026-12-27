const form = document.querySelector("#settings");
const editor = document.querySelector("#editor");
const accounts = document.querySelector("#accounts");
const empty = document.querySelector("#empty");
const save = document.querySelector("#save");
const footer = document.querySelector("footer");
const noticeNode = document.querySelector("#notice");
const dialog = document.querySelector("#login");
const qrFrame = dialog.querySelector(".qr-frame");
const image = dialog.querySelector("img");
const loginState = document.querySelector("#loginState");
const discoverBtn = document.querySelector("#discover");
const discoveredBox = document.querySelector("#discovered");
const discoverMeta = document.querySelector("#discoverMeta");
const discoveredList = document.querySelector("#discoveredList");
const addAllDiscovered = document.querySelector("#addAllDiscovered");
const closeDiscovered = document.querySelector("#closeDiscovered");
const advanced = new Map();
let dirty = false;
let session;
let discovered;

function normalizeApi(value) {
  const text = (value || "").trim();
  if (!text) return "";
  try {
    return (
      new URL(text).href.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1"
    );
  } catch {
    return text.replace(/\/+$/, "");
  }
}

function existingAccountKeys() {
  const defaultApi = normalizeApi(form.elements.api.value);
  const keys = new Set();
  for (const article of accounts.querySelectorAll("article")) {
    const id = article.querySelector('[name="accountId"]').value.trim();
    if (!id) continue;
    const rawApi = article.querySelector('[name="accountApi"]').value.trim();
    keys.add(JSON.stringify([normalizeApi(rawApi) || defaultApi, id]));
  }
  return keys;
}

function addFromDiscovery(item, targetApi) {
  const defaultApi = normalizeApi(form.elements.api.value);
  const customApi = targetApi && targetApi !== defaultApi ? targetApi : "";
  addAccount({ accountId: item.accountId, api: customApi, enabled: true });
}

function renderDiscovered() {
  if (!discovered) {
    discoveredBox.hidden = true;
    discoveredList.replaceChildren();
    addAllDiscovered.hidden = true;
    return;
  }
  discoveredBox.hidden = false;
  discoveredList.replaceChildren();
  const keys = existingAccountKeys();
  const items = discovered.accounts;
  discoverMeta.textContent = `来自 ${discovered.api} · 共 ${items.length} 个账号`;
  if (!items.length) {
    addAllDiscovered.hidden = true;
    const tip = document.createElement("p");
    tip.className = "discover-empty";
    tip.textContent =
      "该服务暂无可添加的账号，可先在 agent-wechat 中创建账号，或点击下方「＋ 手动添加账号」。";
    discoveredList.append(tip);
    return;
  }
  const unadded = [];
  for (const item of items) {
    const added = keys.has(JSON.stringify([discovered.api, item.accountId]));
    if (!added) unadded.push(item);
    const row = document.createElement("div");
    row.className = "discover-item";
    const info = document.createElement("div");
    info.className = "discover-info";
    const head = document.createElement("div");
    head.className = "discover-head";
    const name = document.createElement("strong");
    const primary = item.nickname || item.alias || item.accountId;
    name.textContent = primary;
    head.append(name);
    if (item.alias && item.nickname && item.alias !== item.nickname) {
      const alias = document.createElement("span");
      alias.className = "discover-alias";
      alias.textContent = item.alias;
      head.append(alias);
    }
    if (primary !== item.accountId) {
      const code = document.createElement("code");
      code.textContent = item.accountId;
      head.append(code);
    }
    info.append(head);
    const sub = document.createElement("div");
    sub.className = "discover-sub";
    const online =
      item.authenticated &&
      ["online", "connected"].includes(item.connection);
    const pill = document.createElement("span");
    pill.className =
      "state " + (online ? "online" : item.authenticated ? "pending" : "");
    pill.textContent = online
      ? "在线"
      : item.authenticated
        ? "已登录（未连接）"
        : "未登录（保存后可扫码）";
    sub.append(pill);
    if (item.selfId) {
      const wxid = document.createElement("span");
      wxid.className = "discover-wxid";
      wxid.textContent = item.selfId;
      sub.append(wxid);
    }
    info.append(sub);
    const action = document.createElement("button");
    action.type = "button";
    action.className = added ? "ghost" : "";
    action.disabled = added;
    action.textContent = added ? "已添加" : "＋ 添加";
    action.onclick = () => {
      addFromDiscovery(item, discovered.api);
      changed();
      notice("已添加到下方账号列表，请点击「保存并应用」生效", false, true);
    };
    row.append(info, action);
    discoveredList.append(row);
  }
  addAllDiscovered.hidden = unadded.length < 2;
  addAllDiscovered.onclick = () => {
    for (const item of unadded) addFromDiscovery(item, discovered.api);
    changed();
    notice(
      `已添加 ${unadded.length} 个账号，请点击「保存并应用」生效`,
      false,
      true,
    );
  };
}

function wireSecretToggles(root) {
  for (const button of root.querySelectorAll(".toggle-secret")) {
    const input = button.previousElementSibling;
    button.onclick = () => {
      if (input.disabled) return;
      const visible = input.type === "text";
      input.type = visible ? "password" : "text";
      button.textContent = visible ? "显示" : "隐藏";
      button.setAttribute("aria-pressed", String(!visible));
      input.focus();
    };
  }
}

function resetSecretToggles(root) {
  for (const button of root.querySelectorAll(".toggle-secret")) {
    const input = button.previousElementSibling;
    input.type = "password";
    button.textContent = "显示";
    button.setAttribute("aria-pressed", "false");
    button.disabled = input.disabled;
  }
}

function notice(message, error = false, pending = false) {
  noticeNode.textContent = message;
  noticeNode.classList.toggle("error", error);
  noticeNode.classList.toggle("pending-save", pending && !error);
}

async function request(path, method = "GET", data, signal) {
  const headers = { "X-AgentWeChat": "panel" };
  if (data) headers["Content-Type"] = "application/vnd.agentwechat+json";
  const response = await fetch("/agentwechat/api/" + path, {
    headers,
    method,
    body: JSON.stringify(data),
    redirect: "error",
    signal,
  });
  if (response.status === 401) {
    dirty = false;
    location.replace("/agentwechat/login");
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(result.message || "配置页不可用，请检查云崽状态");
  return result;
}

function changed() {
  dirty = true;
  footer.classList.add("dirty");
  notice("有未保存的更改，请先保存后再登录", false, true);
  for (const button of accounts.querySelectorAll(".login")) {
    button.disabled = true;
    button.title = "请先保存更改后再登录";
  }
  if (discovered) renderDiscovered();
}

function setToken(input, clear, value) {
  input.value = "";
  input.dataset.hint ??= input.placeholder;
  input.placeholder = value ? "已保存，留空保留" : input.dataset.hint;
  clear.checked = false;
  clear.parentElement.hidden = !value;
  input.disabled = false;
  const toggle = input.nextElementSibling;
  if (toggle?.classList.contains("toggle-secret")) toggle.disabled = false;
  clear.onchange = () => {
    input.disabled = clear.checked;
    if (toggle?.classList.contains("toggle-secret")) {
      toggle.disabled = clear.checked;
      if (clear.checked) {
        input.type = "password";
        toggle.textContent = "显示";
        toggle.setAttribute("aria-pressed", "false");
      }
    }
  };
}

function setStatus(article, status, index) {
  const badge = article.querySelector(".account-index");
  badge.textContent = "#" + (index + 1);
  const indicator = article.querySelector(".state");
  const enabled = article.querySelector('[name="enabled"]').checked;
  indicator.textContent = status
    ? [status.text, status.selfId].filter(Boolean).join(" · ")
    : "待保存";
  indicator.classList.remove("online", "pending", "issue");
  if (status?.online) indicator.classList.add("online");
  else if (!enabled || status?.text === "已停用") {
    // 已停用保留默认中性样式。
  } else if (!status || status.text === "正在连接")
    indicator.classList.add("pending");
  else indicator.classList.add("issue");
  const login = article.querySelector(".login");
  login.hidden = !!status?.online;
  login.disabled = dirty || !status || !enabled;
  login.title = dirty ? "请先保存更改后再登录" : "";
  login.onclick = () => startLogin(status);
}

function reindex() {
  accounts.querySelectorAll("article").forEach((article, index) => {
    article.querySelector(".account-index").textContent = "#" + (index + 1);
  });
}

function addAccount(item = {}, status, index = accounts.querySelectorAll("article").length) {
  empty.hidden = true;
  const article = document
    .querySelector("#account")
    .content.firstElementChild.cloneNode(true);
  const field = (name) => article.querySelector('[name="' + name + '"]');
  field("accountId").value = item.accountId || "";
  field("selfId").value = item.selfId || "";
  field("accountApi").value = item.api || "";
  field("enabled").checked = item.enabled !== false;
  setToken(field("accountToken"), field("clearAccountToken"), item.token);
  wireSecretToggles(article);
  article.querySelector(".remove").onclick = () => {
    article.remove();
    empty.hidden = accounts.querySelector("article") !== null;
    reindex();
    changed();
    notice("保存后移除本地配置，微信登录状态由 agent-wechat 管理", false, true);
  };
  setStatus(article, status, index);
  accounts.append(article);
  return article;
}

function buildFields(groups) {
  for (const group of groups) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = group.label;
    const grid = document.createElement("div");
    grid.className = "grid";
    for (const schema of group.fields) {
      const label = document.createElement("label");
      const title = document.createElement("span");
      title.textContent = schema.label;
      const control = makeControl(schema);
      control.name = schema.field;
      if (control.type === "checkbox") {
        label.className = "toggle";
        label.append(control, title);
      } else label.append(title, control);
      const wrapper = document.createElement("div");
      wrapper.append(label);
      if (schema.bottomHelpMessage) {
        const help = document.createElement("small");
        help.textContent = schema.bottomHelpMessage;
        wrapper.append(help);
      }
      advanced.set(schema.field, control);
      grid.append(wrapper);
    }
    details.append(summary, grid);
    document.querySelector("#advanced").append(details);
  }
}

function makeControl(schema) {
  if (schema.component === "Select") {
    const select = document.createElement("select");
    for (const option of schema.componentProps.options)
      select.add(new Option(option.label, option.value));
    return select;
  }
  if (schema.component === "GTags") {
    const area = document.createElement("textarea");
    area.rows = 3;
    area.placeholder = "每行填写一项";
    return area;
  }
  const input = document.createElement("input");
  if (schema.component === "Switch") input.type = "checkbox";
  else {
    input.type = "number";
    input.required = true;
    input.min = schema.componentProps.min;
    input.max = schema.componentProps.max;
  }
  return input;
}

function render({ config, status }) {
  dirty = false;
  footer.classList.remove("dirty");
  form.elements.api.value = config.api;
  setToken(form.elements.token, form.elements.clearToken, config.token);
  resetSecretToggles(form);
  accounts.querySelectorAll("article").forEach((article) => article.remove());
  empty.hidden = config.accounts.length !== 0;
  config.accounts.forEach((item, i) => addAccount(item, status[i], i));
  for (const [key, control] of advanced) {
    const value = config[key];
    if (control.type === "checkbox") control.checked = value;
    else control.value = Array.isArray(value) ? value.join("\n") : value;
  }
  editor.disabled = save.disabled = false;
  if (discovered) renderDiscovered();
}

function collect() {
  const config = {
    api: form.elements.api.value,
    token: form.elements.token.value,
    clearToken: form.elements.clearToken.checked,
    accounts: Array.from(accounts.querySelectorAll("article"), (article) => {
      const field = (name) => article.querySelector('[name="' + name + '"]');
      return {
        accountId: field("accountId").value,
        selfId: field("selfId").value,
        api: field("accountApi").value,
        token: field("accountToken").value,
        clearToken: field("clearAccountToken").checked,
        enabled: field("enabled").checked,
      };
    }),
  };
  for (const [key, control] of advanced) {
    if (control.type === "checkbox") config[key] = control.checked;
    else if (control.type === "number") config[key] = control.valueAsNumber;
    else if (control.type === "textarea")
      config[key] = control.value
        .split("\n")
        .map((v) => v.trim())
        .filter(Boolean);
    else config[key] = control.value;
  }
  return config;
}

async function refresh(manual = false) {
  if (editor.disabled) return;
  if (dirty) {
    if (manual) notice("有未保存的更改，请先保存后再刷新状态", false, true);
    return;
  }
  try {
    const result = await request("config");
    if (dirty || editor.disabled) return;
    render(result);
    if (manual) notice("已刷新账号状态");
  } catch (error) {
    notice(error.message, true);
  }
}

async function startLogin({ accountId, api }) {
  session = { controller: new AbortController(), done: false };
  const active = session;
  const { signal } = active.controller;
  const button = dialog.querySelector("button");
  button.disabled = true;
  button.textContent = "等待连接";
  qrFrame.hidden = true;
  dialog.showModal();
  loginState.textContent = "正在检查微信登录状态…";
  try {
    const { id } = await request("login", "POST", { accountId, api }, signal);
    active.id = id;
    button.disabled = false;
    button.textContent = "取消登录";
    while (!signal.aborted) {
      const result = await request("login/" + id, "GET", undefined, signal);
      loginState.textContent = result.message;
      qrFrame.hidden = !result.image;
      if (result.image && result.image !== image.src) image.src = result.image;
      if (result.done) {
        active.done = true;
        button.textContent = "关闭";
        await refresh();
        if (document.querySelector(".state:not(.online)"))
          setTimeout(() => refresh(), 1500);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  } catch (error) {
    if (!signal.aborted) {
      active.done = true;
      button.disabled = false;
      button.textContent = "关闭";
      qrFrame.hidden = true;
      loginState.textContent = error.message;
    }
  }
}

dialog.querySelector("button").onclick = async () => {
  const active = session;
  const button = dialog.querySelector("button");
  if (active?.id && !active.done) {
    button.disabled = true;
    loginState.textContent = "正在取消登录…";
    try {
      await request("login/" + active.id + "/cancel", "POST");
      active.done = true;
    } catch (error) {
      loginState.textContent = error.message;
      button.disabled = false;
      return;
    }
  }
  dialog.close();
};
dialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  dialog.querySelector("button").click();
});
dialog.onclose = () => {
  session?.controller.abort();
  qrFrame.hidden = true;
  image.removeAttribute("src");
};
form.oninput = changed;
form.addEventListener(
  "invalid",
  (event) => {
    const details = event.target.closest("details");
    if (details) details.open = true;
  },
  true,
);
form.onsubmit = async (event) => {
  event.preventDefault();
  const config = collect();
  editor.disabled = save.disabled = true;
  footer.classList.remove("dirty");
  notice("正在应用配置…");
  try {
    const result = await request("config", "PUT", config);
    render(result);
    notice("已应用。离线账号可点击「登录 / 连接」");
    if (result.status.some((row) => !row.online))
      setTimeout(() => refresh(), 1600);
  } catch (error) {
    editor.disabled = save.disabled = false;
    if (dirty) footer.classList.add("dirty");
    notice(error.message, true);
  }
};
const logout = document.querySelector("#logout");
const passwordDialog = document.querySelector("#passwordDialog");
const passwordForm = document.querySelector("#passwordForm");
const passwordNotice = document.querySelector("#passwordNotice");

function setPasswordNotice(message, error = false) {
  passwordNotice.textContent = message;
  passwordNotice.classList.toggle("error", error);
}

window.addEventListener("beforeunload", (event) => {
  if (dirty) event.preventDefault();
});

window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});

logout.onclick = async () => {
  logout.disabled = true;
  try {
    await request("auth/logout", "POST", {});
    dirty = false;
    location.replace("/agentwechat/login");
  } catch (error) {
    notice(error.message, true);
    logout.disabled = false;
  }
};
document.querySelector("#changePassword").onclick = () => {
  setPasswordNotice("");
  resetSecretToggles(passwordForm);
  passwordDialog.showModal();
  passwordForm.elements.currentPassword.focus();
};
passwordDialog.onclose = () => {
  passwordForm.reset();
  resetSecretToggles(passwordForm);
  setPasswordNotice("");
};
const cancelPassword = document.querySelector("#cancelPassword");
cancelPassword.onclick = () => passwordDialog.close();
passwordDialog.oncancel = (event) => {
  if (cancelPassword.disabled) event.preventDefault();
};
passwordForm.onsubmit = async (event) => {
  event.preventDefault();
  if (cancelPassword.disabled) return;
  const currentPassword = passwordForm.elements.currentPassword.value;
  const newPassword = passwordForm.elements.newPassword.value;
  const confirmation = passwordForm.elements.confirmation.value;
  if (newPassword !== confirmation) {
    setPasswordNotice("两次输入的新密码不一致", true);
    return;
  }
  const button = passwordForm.querySelector('[type="submit"]');
  button.disabled = cancelPassword.disabled = true;
  setPasswordNotice("正在保存新密码…");
  try {
    await request("auth/password", "POST", { currentPassword, newPassword });
    passwordDialog.close();
    notice("网页密码已更改，其他浏览器需重新登录");
  } catch (error) {
    setPasswordNotice(error.message, true);
  } finally {
    button.disabled = cancelPassword.disabled = false;
  }
};
discoverBtn.onclick = async () => {
  if (discoverBtn.disabled) return;
  discoverBtn.disabled = true;
  const previousLabel = discoverBtn.textContent;
  discoverBtn.textContent = "正在获取…";
  notice("正在从 agent-wechat 获取账号列表…");
  try {
    discovered = await request("accounts/discover", "POST", {
      api: form.elements.api.value,
      token: form.elements.token.value,
      clearToken: form.elements.clearToken.checked,
    });
    renderDiscovered();
    notice(
      discovered.accounts.length
        ? `已获取 ${discovered.accounts.length} 个账号，可点选添加或继续手动填写`
        : "未发现可添加账号，可先在 agent-wechat 创建或手动填写",
    );
  } catch (error) {
    notice(error.message, true);
  } finally {
    discoverBtn.textContent = previousLabel;
    discoverBtn.disabled = editor.disabled;
  }
};
closeDiscovered.onclick = () => {
  discovered = null;
  renderDiscovered();
};
document.querySelector("#add").onclick = () => {
  changed();
  addAccount().querySelector("input[name=accountId]").focus();
};
document.querySelector("#refresh").onclick = () => refresh(true);
wireSecretToggles(form);
wireSecretToggles(passwordForm);
try {
  const data = await request("config");
  buildFields(data.groups);
  render(data);
  notice(data.status.length ? "" : "填好连接信息并保存，再登录微信");
} catch (error) {
  notice(error.message, true);
}
