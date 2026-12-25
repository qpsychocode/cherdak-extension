// Чистая упаковка данных входа: без chrome.* и DOM, её же гоняют тесты — и тест магазина,
// который подаёт каждый результат прямо в парсеры его бэкенда.
//
// У каждого сервиса — свои кнопки (actions). Кнопка получает то, что прочитал попап:
//   cookies       — куки, которые браузер отправляет при открытии главной страницы сервиса,
//   list          — все куки разрешённых доменов сервиса,
//   session       — исходный текст страницы сессии ChatGPT (/api/auth/session),
//   googleSession — куки и метаданные Google-сессии для оформления подписки Gemini.
// и возвращает { ok, payload, preview } или { ok: false, reason }: payload — ровно тот текст,
// что ляжет в буфер обмена, preview — что показать вместо него (значение замаскировано).

export const BOT_URL = "https://t.me/cherdax_bot";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function maskValue(value) {
  const v = String(value || "");
  if (v.length <= 12) return "•".repeat(Math.max(4, v.length));
  return `${v.slice(0, 6)}…${v.slice(-4)}`;
}

function get(map, name) {
  if (!map) return undefined;
  if (typeof map.get === "function") return map.get(name);
  return map[name];
}

const done = (payload, label, shown = maskValue(payload)) => ({ ok: true, payload, preview: { label, value: shown } });
const missing = (reason = "notLoggedIn") => ({ ok: false, reason });

function readSessionJson(session) {
  if (!session) return null;
  try {
    return JSON.parse(session);
  } catch {
    return null;
  }
}

function withAccountPreview(result, user) {
  const email = typeof user.email === "string" ? user.email.trim() : "";
  result.preview.accountEmail = /^[^\s@\p{C}]+@[^\s@\p{C}]+$/u.test(email) ? email : null;
  return result;
}

export function packChatGpt({ session } = {}) {
  const data = readSessionJson(session);
  if (!data?.user || data.error || ![data.accessToken, data.sessionToken].some((value) => typeof value === "string" && value.trim())) {
    return missing();
  }
  return withAccountPreview(done(session, "Сессия", "JSON целиком"), data.user);
}

// ChatGPT, ID аккаунта: "account":{"id":…} со страницы сессии, 36 символов. Не user-… —
// тот не подойдёт (packages/shared/src/activation-methods.mjs parseChatGptAccountId).
export function packChatGptAccountId({ session } = {}) {
  const data = readSessionJson(session);
  if (!data?.user || data.error) return missing();
  const id = data.account?.id;
  if (typeof id !== "string" || !UUID.test(id)) return missing("noAccountId");
  return withAccountPreview(done(id, "ID аккаунта"), data.user);
}

// Claude, sessionKey: голый ключ sk-ant-sid… (apps/api/src/claude.mjs parseClaudeCookies).
export function packClaudeKey({ cookies } = {}) {
  const key = get(cookies, "sessionKey");
  return key?.value ? done(key.value, "sessionKey") : missing();
}

// Claude, Organization ID: выбранная сейчас организация (куки lastActiveOrg) — заказ «по
// Organization ID» принимает только сам ID (parseClaudeOrganizationId).
export function packClaudeOrg({ cookies } = {}) {
  const org = get(cookies, "lastActiveOrg") || get(cookies, "activeOrg");
  if (!get(cookies, "sessionKey")) return missing();
  return org?.value && UUID.test(org.value) ? done(org.value, "Organization ID") : missing("noOrg");
}

// Grok · X · Cursor, токен входа: голый токен sso с grok.com (apps/api/src/grok.mjs parseGrokCookies).
export function packGrok({ cookies } = {}) {
  const sso = get(cookies, "sso");
  return sso?.value ? done(sso.value, "Токен входа") : missing();
}

const GOOGLE_NOISE_RE = /^(__utm|_ga$|_ga_|_gid$|_gcl_|_gat$|_gat_)/;
const GOOGLE_NOISE_NAMES = new Set(["django_language", "cookies_accepted"]);
const GOOGLE_REAUTH_COOKIES = new Set(["__Secure-1PSIDRTS", "__Secure-3PSIDRTS"]);
const FOUR_HUNDRED_DAYS_SEC = 400 * 86400;

function googleScopeOf(domain) {
  const host = String(domain || "").replace(/^\./, "").toLowerCase();
  if (host === "google.com") return "global";
  if (host === "play.google.com") return "play";
  if (host === "payments.google.com") return "payments";
  if (host === "one.google.com") return "one";
  if (host === "accounts.google.com") return "accounts";
  return "other";
}

function isGoogleNoise(cookie) {
  return GOOGLE_NOISE_RE.test(cookie.name) || GOOGLE_NOISE_NAMES.has(cookie.name);
}

function normalizeGoogleCookie(cookie) {
  const session = cookie.session === true || cookie.expirationDate === undefined;
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || "/",
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    session,
    expires: session ? -1 : Math.round(cookie.expirationDate),
    sameSite: cookie.sameSite || "unspecified",
    scope: googleScopeOf(cookie.domain)
  };
}

function googleHostHeader(list, scope) {
  const map = new Map();
  for (const cookie of list) {
    if (cookie.scope !== scope || isGoogleNoise(cookie)) continue;
    const prev = map.get(cookie.name);
    if (!prev || (cookie.path === "/" && prev.path !== "/")) map.set(cookie.name, cookie);
  }
  return [...map.values()].map((c) => `${c.name}=${c.value}`).join("; ");
}

function parseGoogleAuthuser(rawAuthuser, list) {
  if (Number.isInteger(rawAuthuser) && rawAuthuser >= 0) return rawAuthuser;
  for (const c of list) {
    if (c.name === "PLAY_ACTIVE_ACCOUNT") {
      const m = String(c.value || "").match(/authuser-(\d+)/);
      if (m) return Number(m[1]);
    }
  }
  return 0;
}

// Gemini: структурированный google-session/v1 JSON (куки google.com, play/payments/one.google.com,
// заголовки по хостам, почта аккаунта, индекс authuser и флаги свежести сессии).
export function packGeminiSession({ googleSession } = {}) {
  if (!googleSession) return missing();
  if (googleSession.googleOneUnavailable) return missing("googleOneUnavailable");

  const rawList = Array.isArray(googleSession.cookies) ? googleSession.cookies : [];
  const byKey = new Map();
  for (const c of rawList) {
    const scope = googleScopeOf(c.domain);
    if (scope === "other" || isGoogleNoise(c)) continue;
    const norm = normalizeGoogleCookie(c);
    byKey.set(`${norm.domain}\n${norm.path}\n${norm.name}`, norm);
  }
  const list = [...byKey.values()].sort((a, b) =>
    `${a.domain}\n${a.path}\n${a.name}`.localeCompare(`${b.domain}\n${b.path}\n${b.name}`)
  );

  const hasPsid = list.some((c) => c.scope === "global" && (c.name === "__Secure-1PSID" || c.name === "__Secure-3PSID") && c.value);
  if (!hasPsid) return missing("notLoggedIn");

  const nowMs = Number.isFinite(googleSession.nowMs) ? googleSession.nowMs : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const reauthCutoffMs = nowMs + 2 * 60 * 1000;

  const globalSid = list.find((c) => c.scope === "global" && c.name === "SID")
    || list.find((c) => c.scope === "global" && c.name === "__Secure-1PSID")
    || null;
  const globalSidVal = globalSid?.value || "";

  const playOsid = list.find((c) => c.scope === "play" && c.name === "OSID") || null;
  const playOsidVal = playOsid?.value || "";
  const playOlder = Boolean(
    playOsid && globalSid && Number.isFinite(playOsid.expires) && Number.isFinite(globalSid.expires)
    && playOsid.expires > 0 && globalSid.expires > 0 && playOsid.expires < globalSid.expires - 60
  );
  const osidStale = Boolean(
    playOlder || (globalSidVal.startsWith("g.a000") && playOsidVal.startsWith("g.a000") && globalSidVal.slice(0, 10) !== playOsidVal.slice(0, 10))
  );

  const paymentsOsidVal = list.find((c) => c.scope === "payments" && c.name === "__Secure-OSID")?.value
    || list.find((c) => c.scope === "payments" && c.name === "OSID")?.value || "";
  const paymentsOsidStale = Boolean(
    globalSidVal.startsWith("g.a000") && paymentsOsidVal.startsWith("g.a000") && globalSidVal.slice(0, 10) !== paymentsOsidVal.slice(0, 10)
  );

  let sidAgeSeconds = null;
  if (globalSid && Number.isFinite(globalSid.expires) && globalSid.expires > 0) {
    const age = nowSec - (globalSid.expires - FOUR_HUNDRED_DAYS_SEC);
    if (age >= -300 && age <= FOUR_HUNDRED_DAYS_SEC) sidAgeSeconds = Math.max(0, age);
  }

  const hasReauthToken = list.some((c) =>
    GOOGLE_REAUTH_COOKIES.has(c.name) && (c.session || c.expires < 0 || c.expires * 1000 > reauthCutoffMs)
  );

  const email = String(googleSession.email || googleSession.sessionEmail || "").trim();
  const sessionEmail = String(googleSession.sessionEmail || "").trim();
  const accountMismatch = Boolean(email && sessionEmail && email.toLowerCase() !== sessionEmail.toLowerCase());
  if (accountMismatch) return missing("accountMismatch");

  const authuser = parseGoogleAuthuser(googleSession.authuser, list);
  const globalHeader = googleHostHeader(list, "global");
  const byHost = {};
  const playHeader = googleHostHeader(list, "play");
  const paymentsHeader = googleHostHeader(list, "payments");
  const oneHeader = googleHostHeader(list, "one");
  const accountsHeader = googleHostHeader(list, "accounts");
  if (playHeader) byHost["play.google.com"] = playHeader;
  if (paymentsHeader) byHost["payments.google.com"] = paymentsHeader;
  if (oneHeader) byHost["one.google.com"] = oneHeader;
  if (accountsHeader) byHost["accounts.google.com"] = accountsHeader;

  const payload = {
    provider: "google",
    format: "google-session/v1",
    extension_version: String(googleSession.extensionVersion || ""),
    email,
    session_email: sessionEmail,
    account_mismatch: false,
    has_reauth_token: hasReauthToken,
    sid_age_seconds: sidAgeSeconds,
    osid_stale: osidStale,
    payments_osid_stale: paymentsOsidStale,
    authuser,
    cookie: globalHeader,
    by_host: byHost,
    cookies: list,
    user_agent: String(googleSession.userAgent || ""),
    captured_at: String(googleSession.capturedAt || new Date(nowMs).toISOString())
  };

  return withAccountPreview(done(JSON.stringify(payload, null, 2), "Сессия Gemini", `${list.length} кук`), { email });
}

// Показываем количество, а в буфер идут все записи именно в том виде, в котором их выдал Chrome.
export function packAllCookies({ list } = {}) {
  if (!list?.length) return missing();
  return done(JSON.stringify(list, null, 2), "Все куки", `${list.length} шт.`);
}

// Тексты на «ты», как на сайте и в боте. needs — что кнопке прочитать заранее.
export const SERVICES = {
  chatgpt: {
    id: "chatgpt",
    name: "ChatGPT",
    site: "chatgpt.com",
    url: "https://chatgpt.com/",
    cookieDomains: ["chatgpt.com", "chat.openai.com"],
    demo: "demos/chatgpt.gif",
    lead: "Скопирую сессию целиком, ID аккаунта или все куки.",
    loginHint: "Войди на chatgpt.com в аккаунт, на который оформляешь подписку, и нажми ещё раз.",
    actions: [
      { id: "session", label: "Скопировать сессию", needs: "session", pack: packChatGpt },
      { id: "account", label: "Скопировать ID аккаунта", needs: "session", pack: packChatGptAccountId },
      { id: "all", label: "Скопировать все куки", needs: "list", pack: packAllCookies }
    ]
  },
  claude: {
    id: "claude",
    name: "Claude",
    site: "claude.ai",
    url: "https://claude.ai/",
    cookieDomains: ["claude.ai"],
    demo: "demos/claude.gif",
    lead: "Скопирую то, что просит заказ.",
    loginHint: "Войди на claude.ai в аккаунт, на который оформляешь подписку, и нажми ещё раз.",
    actions: [
      { id: "key", label: "Скопировать sessionKey", needs: "cookies", pack: packClaudeKey },
      { id: "org", label: "Скопировать Organization ID", needs: "cookies", pack: packClaudeOrg },
      { id: "all", label: "Скопировать все куки", needs: "list", pack: packAllCookies }
    ]
  },
  gemini: {
    id: "gemini",
    name: "Gemini",
    site: "gemini.google.com",
    url: "https://gemini.google.com/",
    cookieDomains: ["gemini.google.com", "google.com", "play.google.com", "payments.google.com", "one.google.com", "accounts.google.com"],
    demo: "demos/gemini.gif",
    lead: "Скопирую сессию Gemini для заказа или все куки.",
    loginHint: "Войди в Google-аккаунт на gemini.google.com (или play.google.com) и нажми ещё раз.",
    actions: [
      { id: "session", label: "Скопировать сессию", needs: "googleSession", pack: packGeminiSession },
      { id: "all", label: "Скопировать все куки", needs: "list", pack: packAllCookies }
    ]
  },
  grok: {
    id: "grok",
    name: "Grok · X · Cursor",
    site: "grok.com",
    url: "https://grok.com/",
    cookieDomains: ["grok.com"],
    demo: "demos/grok.gif",
    lead: "Подписка X, Grok и Cursor включается на grok.com — данные беру оттуда.",
    loginHint: "Войди на grok.com тем же аккаунтом, что в X и Cursor, и нажми ещё раз.",
    actions: [
      { id: "sso", label: "Скопировать токен входа", needs: "cookies", pack: packGrok },
      { id: "all", label: "Скопировать все куки", needs: "list", pack: packAllCookies }
    ]
  }
};

// Домен активной вкладки → сервис. На x.com и cursor.com данные берутся с grok.com;
// на gemini/one/play/payments.google.com — сессия и куки Google для Gemini.
export function serviceForHost(host) {
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  const is = (d) => h === d || h.endsWith(`.${d}`);
  if (is("chatgpt.com") || is("chat.openai.com")) return SERVICES.chatgpt;
  if (is("claude.ai")) return SERVICES.claude;
  if (is("gemini.google.com") || is("bard.google.com") || is("one.google.com") || is("play.google.com") || is("payments.google.com")) {
    return SERVICES.gemini;
  }
  if (is("grok.com") || is("x.com") || is("twitter.com") || is("cursor.com") || is("cursor.sh")) return SERVICES.grok;
  return null;
}
