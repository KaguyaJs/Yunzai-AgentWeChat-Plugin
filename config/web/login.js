const form = document.querySelector("#auth-form");
const { setupCode, password, confirmation } = form.elements;
const title = document.querySelector("#title");
const setup = document.querySelector("#setup");
const codeTip = document.querySelector("#code-tip");
const resendCode = document.querySelector("#resend-code");
const passwordLabel = document.querySelector("#password-label");
const confirmLabel = document.querySelector("#confirm-label");
const loginActions = document.querySelector("#login-actions");
const startReset = document.querySelector("#start-reset");
const resetActions = document.querySelector("#reset-actions");
const cancelReset = document.querySelector("#cancel-reset");
const recovery = document.querySelector("#recovery");
const submit = document.querySelector("#submit");
const notice = document.querySelector("#notice");

let mode = "login";

function wireSecretToggles(root) {
  for (const button of root.querySelectorAll(".toggle-secret")) {
    const input = button.previousElementSibling;
    button.onclick = () => {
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
  }
}

async function request(path, data) {
  const response = await fetch("/agentwechat/api/auth/" + path, {
    method: data ? "POST" : "GET",
    headers: data ? { "Content-Type": "application/vnd.agentwechat+json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    redirect: "error",
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || "请刷新页面后重试");
  return result;
}

function showNotice(message, error = false) {
  notice.textContent = message;
  notice.classList.toggle("error", error);
}

function showError(message) {
  showNotice(message, true);
}

function applyMode(nextMode, message = "") {
  mode = nextMode;
  const needsCode = mode !== "login";
  setup.hidden = !needsCode;
  confirmLabel.hidden = !needsCode;
  setupCode.disabled = confirmation.disabled = !needsCode;
  setupCode.required = confirmation.required = needsCode;
  loginActions.hidden = mode !== "login";
  recovery.hidden = mode !== "login";
  resetActions.hidden = mode !== "reset";
  if (mode === "setup") {
    title.textContent = "设置网页密码";
    codeTip.textContent =
      "首次初始化的一次性设置码已输出到云崽控制台 / 运行日志，15 分钟内有效。";
    passwordLabel.textContent = "网页密码（至少 12 个字符）";
    password.autocomplete = "new-password";
    submit.textContent = "设置密码并登录";
  } else if (mode === "reset") {
    title.textContent = "重置网页密码";
    codeTip.textContent =
      "密码重置一次性设置码已输出到云崽控制台 / 运行日志，15 分钟内有效。";
    passwordLabel.textContent = "新网页密码（至少 12 个字符）";
    password.autocomplete = "new-password";
    submit.textContent = "重置密码并登录";
  } else {
    title.textContent = "登录微信配置页";
    passwordLabel.textContent = "网页密码";
    password.autocomplete = "current-password";
    submit.textContent = "登录";
  }
  setupCode.value = password.value = confirmation.value = "";
  resetSecretToggles(form);
  showNotice(message, false);
  (needsCode ? setupCode : password).focus();
}

async function initialize() {
  wireSecretToggles(form);
  const { configured, authenticated } = await request("status");
  if (authenticated) {
    location.replace("/agentwechat/");
    return;
  }
  applyMode(configured ? "login" : "setup");
  submit.disabled = false;

  startReset.onclick = async () => {
    if (startReset.disabled) return;
    startReset.disabled = submit.disabled = true;
    showNotice("正在向云崽日志输出重置设置码…");
    try {
      await request("reset/code", {});
      applyMode("reset", "重置设置码已输出到云崽运行日志，请查看并填写");
    } catch (error) {
      showError(error.message);
    } finally {
      startReset.disabled = submit.disabled = false;
    }
  };

  cancelReset.onclick = () => {
    applyMode("login");
  };

  resendCode.onclick = async () => {
    if (resendCode.disabled) return;
    resendCode.disabled = true;
    showNotice("正在重新输出设置码到云崽日志…");
    try {
      await request(mode === "reset" ? "reset/code" : "setup/code", {});
      showNotice("新的一次性设置码已输出到云崽运行日志，请查看");
      setupCode.focus();
    } catch (error) {
      showError(error.message);
    } finally {
      resendCode.disabled = false;
    }
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    if (mode !== "login" && password.value !== confirmation.value) {
      showError("两次输入的密码不一致");
      return;
    }
    const data = { password: password.value };
    if (mode !== "login") data.setupCode = setupCode.value.trim();
    submit.disabled = true;
    showNotice(mode === "reset" ? "正在重置密码…" : "正在登录…");
    try {
      await request(mode, data);
      form.reset();
      resetSecretToggles(form);
      location.replace("/agentwechat/");
    } catch (error) {
      showError(error.message);
      submit.disabled = false;
    }
  };
}

initialize().catch((error) => showError(error.message));
