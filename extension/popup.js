// Поповер. Сервис — по домену активной вкладки (activeTab). Каждая кнопка по нажатию читает
// своё и кладёт готовый текст в буфер обмена:
//   куки сайта сервиса — через chrome.cookies (они httpOnly, страница их не видит);
//   сессия и ID аккаунта ChatGPT — страница chatgpt.com/api/auth/session в открытой вкладке ChatGPT;
//   сессия Gemini — куки Google (google.com, play/payments/one.google.com) и сверка почты аккаунта.
// Больше никаких запросов: на свои или чужие серверы расширение ничего не отправляет.
import { SERVICES, serviceForHost } from "./extractors.mjs";
import { readChatGptSessionInTab, readGoogleSession, readServiceCookies } from "./readers.mjs";

const $ = (id) => document.getElementById(id);
let service = null;
let activeTab = null;

function node(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "data") Object.assign(n.dataset, v);
    else n[k] = v;
  }
  n.append(...children);
  return n;
}
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "i");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
const hostOf = (tab) => { try { return tab?.url ? new URL(tab.url).hostname : null; } catch { return null; } };

// ── чтение ────────────────────────────────────────────────
// Chromium уже вернул куки, подходящие URL, в порядке приоритета.
function cookieMap(list) {
  const map = new Map();
  for (const c of list) {
    if (!map.has(c.name) && c.value) map.set(c.name, c);
  }
  return map;
}

async function readChatGptSession() {
  if (!activeTab?.id || serviceForHost(hostOf(activeTab))?.id !== "chatgpt") return null;
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, func: readChatGptSessionInTab });
    return result?.result ?? null;
  } catch {
    return null;
  }
}

async function readFor(action) {
  if (action.needs === "session") return { session: await readChatGptSession() };
  if (action.needs === "googleSession") {
    const googleSession = await readGoogleSession(chrome.cookies, activeTab, {
      executeScript: (details) => chrome.scripting.executeScript(details),
      extensionVersion: chrome.runtime?.getManifest?.()?.version || "",
      userAgent: navigator.userAgent || ""
    });
    return { googleSession };
  }
  const all = action.needs === "list";
  const list = await readServiceCookies(chrome.cookies, activeTab?.id, service.cookieDomains, all);
  return all ? { list } : { cookies: cookieMap(list) };
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = node("textarea", { value: text });
    ta.setAttribute("readonly", "");
    ta.className = "sprite";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

function openSite(url) {
  try { chrome.tabs.create({ url }); } catch { window.open(url, "_blank", "noopener"); }
  window.close();
}

// ── экран ─────────────────────────────────────────────────
const PROBLEMS = {
  notLoggedIn: (svc) => ["Вход не найден", svc.loginHint],
  noAccountId: () => ["ID аккаунта не нашёлся", "Обнови страницу ChatGPT и нажми ещё раз. Если не выйдет — пришли сессию."],
  noOrg: () => ["Organization ID не нашёлся", "Выбери нужную организацию в меню аккаунта Claude, обнови страницу и нажми ещё раз."],
  googleOneUnavailable: () => ["Google One недоступен", "На этом Google-аккаунте нельзя оформить Google One и Gemini (например, учебный или рабочий аккаунт). Выбери другой аккаунт."],
  accountMismatch: () => ["Не совпали Google-аккаунты", "В браузере открыто несколько Google-аккаунтов и активная сессия отличается от вкладки. Открой нужный аккаунт в отдельном профиле Chrome и нажми ещё раз."],
  noClipboard: () => ["Буфер обмена недоступен", "Нажми кнопку ещё раз — браузер мог не дать доступ с первого раза."],
  error: () => ["Не получилось прочитать", "Обнови страницу сервиса и нажми ещё раз."]
};

function setNote(problem) {
  const note = $("note");
  // Пока копировать нечего, шаги «вставь в заказ» ни к чему: их показывает только удачное копирование.
  if (problem) { $("next").hidden = true; $("fine").hidden = false; if ($("demo") && service?.demo) $("demo").hidden = false; }
  if (!problem) { note.hidden = true; return; }
  const [title, text] = (PROBLEMS[problem] ?? PROBLEMS.error)(service);
  const parts = [node("b", {}, title), text];
  // На x.com и cursor.com (или когда вкладка не на сайте сервиса) — открыть нужный сайт.
  if (problem === "notLoggedIn" && !hostOf(activeTab)?.replace(/^www\./, "").endsWith(service.site)) {
    parts.push(node("button", { class: "btn btn-ghost btn-block note-open", type: "button", data: { open: service.url } }, `Открыть ${service.site}`));
  }
  note.replaceChildren(...parts);
  note.hidden = false;
}

function renderActions() {
  $("actions").replaceChildren(...service.actions.map((action, index) => node("button", {
    class: `btn btn-block ${index === 0 ? "btn-primary" : "btn-ghost"}`, type: "button", data: { action: action.id }
  }, icon("copy"), action.label)));
}

function setDemo(src, label) {
  const demo = $("demo");
  if (!demo) return;
  demo.open = false;
  if (!src) {
    demo.hidden = true;
    return;
  }
  demo.hidden = false;
  $("demoLabel").textContent = label;
  if ($("demoImg").getAttribute("src") !== src) $("demoImg").setAttribute("src", src);
}

function showPicker() {
  document.body.dataset.service = "none";
  $("title").textContent = "Открой сервис";
  $("lead").textContent = "Работаю на этих сайтах. Открой нужный, войди в свой аккаунт и нажми на значок Чердака ещё раз.";
  $("slipSite").textContent = "сервисы";
  $("actions").replaceChildren(...Object.values(SERVICES).map((svc) => node("button", {
    class: "btn btn-ghost btn-block btn-site", type: "button", data: { open: svc.url }
  }, node("span", {}, svc.name), node("small", {}, svc.site))));
  $("next").hidden = true;
  setDemo(SERVICES.chatgpt.demo, "Пример: как скопировать в ChatGPT");
}

function showService() {
  document.body.dataset.service = service.id;
  $("title").textContent = service.name;
  $("lead").textContent = service.lead;
  $("slipSite").textContent = service.site;
  renderActions();
  // До копирования — обещание «читаю только по нажатию»; после — что делать со скопированным.
  $("next").hidden = true;
  $("fine").hidden = false;
  setDemo(service.demo, `Пример: как скопировать в ${service.name}`);
}

function reprint() {
  const paper = $("paper");
  paper.classList.remove("is-reprint");
  void paper.offsetWidth;
  paper.classList.add("is-reprint");
}

async function run(actionId, button) {
  const action = service.actions.find((item) => item.id === actionId);
  if (!action) return;
  const buttons = [...$("actions").querySelectorAll("button")];
  buttons.forEach((b) => { b.disabled = true; });
  setNote(null);
  $("stamp").hidden = true;
  $("copied").hidden = true;
  const accountCheck = $("accountCheck");
  accountCheck.hidden = true;
  accountCheck.replaceChildren();

  let res;
  try {
    res = action.pack(await readFor(action));
  } catch {
    res = { ok: false, reason: "error" };
  }
  if (res.ok && !(await writeClipboard(res.payload))) res = { ok: false, reason: "noClipboard" };

  renderActions();
  reprint();
  if (!res.ok) {
    $("copied").hidden = true;
    setNote(res.reason);
    return;
  }
  const doneButton = $("actions").querySelector(`[data-action="${actionId}"]`) ?? button;
  doneButton.classList.add("is-done");
  doneButton.replaceChildren(icon("check"), "Скопировано");
  $("copied").replaceChildren(node("span", {}, res.preview.label), node("b", {}, res.preview.value));
  $("copied").hidden = false;
  if ("accountEmail" in res.preview) {
    if (res.preview.accountEmail) {
      accountCheck.replaceChildren(node("span", {}, "Сверь почту"), node("b", { dir: "auto" }, res.preview.accountEmail));
    } else {
      accountCheck.textContent = `Почта не указана. Сверь аккаунт в профиле ${service.name}.`;
    }
    accountCheck.hidden = false;
  }
  $("stamp").hidden = false;
  $("next").hidden = false;
  $("fine").hidden = true;
  if ($("demo")) $("demo").hidden = true;
}

document.addEventListener("click", (event) => {
  const open = event.target.closest("[data-open]");
  if (open) return openSite(open.dataset.open);
  const button = event.target.closest("[data-action]");
  if (button && service) run(button.dataset.action, button);
});

async function init() {
  try {
    [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    activeTab = null;
  }
  service = serviceForHost(hostOf(activeTab));
  if (service) showService();
  else showPicker();
}

init();
