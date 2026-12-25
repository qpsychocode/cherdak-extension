export async function readChatGptSessionInTab() {
  // Chrome serializes this function into the tab. Check its current origin there,
  // since the tab may have navigated after the popup first read its URL.
  if (!["https://chatgpt.com", "https://chat.openai.com"].includes(location.origin)) return null;
  const response = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store", redirect: "error" });
  return response.ok ? response.text() : null;
}

export function readGoogleEmailInTab() {
  const host = location.hostname.toLowerCase().replace(/^www\./, "");
  const allowed = ["gemini.google.com", "bard.google.com", "one.google.com", "play.google.com", "payments.google.com"];
  if (!allowed.some((d) => host === d || host.endsWith(`.${d}`))) return null;
  const wiz = globalThis.WIZ_global_data;
  const email = wiz && (wiz.oPEP7c || wiz.S06Grb);
  return typeof email === "string" && email.includes("@") ? email.trim() : null;
}

export async function warmGoogleUrlsInTab(urls) {
  const host = location.hostname.toLowerCase().replace(/^www\./, "");
  const allowed = ["gemini.google.com", "bard.google.com", "one.google.com", "play.google.com", "payments.google.com"];
  if (!allowed.some((d) => host === d || host.endsWith(`.${d}`))) return false;
  await Promise.allSettled(urls.map((url) => fetch(url, { credentials: "include", mode: "no-cors", cache: "no-store" })));
  return true;
}

const GOOGLE_SESSION_DOMAINS = ["google.com", "play.google.com", "payments.google.com", "one.google.com", "accounts.google.com"];
const GOOGLE_ONE_UNAVAILABLE_TEXT = [
  "google one is not available for your google account",
  "google one 暂不支持您的 google 账号",
  "google one 尚未对您的 google 账号开放",
  "g1_landing_page=60"
];
const GOOGLE_ONE_UNAVAILABLE_URLS = [
  "drive.google.com/settings/storage",
  "drive.google.com%2fsettings%2fstorage"
];

function extractGoogleEmail(html) {
  const text = String(html || "");
  const match = text.match(/"oPEP7c":"([^"@]+@[^"@]+)"/) || text.match(/oPEP7c"?\s*:\s*"([^"\\]+@[^"\\]+)"/);
  return match ? match[1].trim() : "";
}

function isGoogleOneUnavailable(finalUrl, html) {
  const lowerUrl = String(finalUrl || "").toLowerCase();
  if (GOOGLE_ONE_UNAVAILABLE_URLS.some((m) => lowerUrl.includes(m))) return true;
  const lowerHtml = String(html || "").toLowerCase();
  return GOOGLE_ONE_UNAVAILABLE_TEXT.some((m) => lowerUrl.includes(m) || lowerHtml.includes(m));
}

function googleUrlsFor(authuser) {
  const u = Number.isInteger(authuser) && authuser > 0 ? authuser : 0;
  return {
    one: u > 0 ? `https://one.google.com/u/${u}/plans?hl=en` : "https://one.google.com/plans?hl=en",
    play: u > 0 ? `https://play.google.com/store/account/subscriptions?hl=en&authuser=${u}` : "https://play.google.com/store/account/subscriptions?hl=en",
    payments: `https://payments.google.com/gp/w/u/${u}/home/settings`
  };
}

async function fetchGooglePage(fetchImpl, url, timeoutMs = 4000) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, {
      credentials: "include",
      cache: "no-store",
      redirect: "follow",
      ...(controller ? { signal: controller.signal } : {})
    });
    const finalUrl = String(response.url || url);
    const body = response.ok ? await response.text() : "";
    return { ok: response.ok, url: finalUrl, body };
  } catch {
    return { ok: false, url: "", body: "" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function deduplicateCookies(cookies) {
  const seen = new Set();
  const result = [];
  for (const cookie of cookies) {
    const key = JSON.stringify([
      cookie.storeId ?? "",
      cookie.domain ?? "",
      cookie.path ?? "",
      cookie.name ?? "",
      Boolean(cookie.hostOnly),
      Boolean(cookie.secure),
      cookie.partitionKey?.topLevelSite ?? "",
      Boolean(cookie.partitionKey?.hasCrossSiteAncestor)
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cookie);
  }
  return result;
}

export async function readServiceCookies(api, tabId, domains, all) {
  const stores = await api.getAllCookieStores();
  const storeId = stores.find((store) => store.tabIds.includes(tabId))?.id;
  if (storeId === undefined) throw new Error("Cookie store unavailable");
  const lists = await Promise.all(domains.map(async (domain) => {
    if (!all) return api.getAll({ url: `https://${domain}/`, storeId });
    try {
      // An empty partition selector includes both partitioned and ordinary cookies
      // in current Chromium. Domain, unlike URL, includes every path.
      return await api.getAll({ domain, storeId, partitionKey: {} });
    } catch (error) {
      if (!/Unexpected property: '?partitionKey'?/i.test(String(error?.message))) throw error;
      return api.getAll({ domain, storeId });
    }
  }));
  return deduplicateCookies(lists.flat());
}

function cookieExpiresSec(cookie) {
  if (!cookie || cookie.session === true) return -1;
  const raw = cookie.expirationDate ?? cookie.expires;
  return Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : -1;
}

export function isPlayOsidStale(cookies) {
  const hostOf = (domain) => String(domain || "").replace(/^\./, "").toLowerCase();
  const list = Array.isArray(cookies) ? cookies : [];
  const globalSid = list.find((c) => hostOf(c.domain) === "google.com" && c.name === "SID")
    || list.find((c) => hostOf(c.domain) === "google.com" && c.name === "__Secure-1PSID")
    || null;
  const playOsid = list.find((c) => hostOf(c.domain) === "play.google.com" && c.name === "OSID") || null;
  if (!globalSid || !playOsid) return false;
  const sidExp = cookieExpiresSec(globalSid);
  const osidExp = cookieExpiresSec(playOsid);
  if (sidExp > 0 && osidExp > 0 && osidExp < sidExp - 60) return true;
  const sidVal = String(globalSid.value || "");
  const osidVal = String(playOsid.value || "");
  return sidVal.startsWith("g.a000") && osidVal.startsWith("g.a000") && sidVal.slice(0, 10) !== osidVal.slice(0, 10);
}

async function clearStalePlayOsid(cookiesApi, tabId) {
  if (typeof cookiesApi?.remove !== "function") return [];
  const stores = await cookiesApi.getAllCookieStores();
  const storeId = stores.find((store) => store.tabIds.includes(tabId))?.id;
  if (storeId === undefined) return [];
  const removed = [];
  for (const name of ["OSID", "__Secure-OSID"]) {
    for (const url of ["https://play.google.com/", "http://play.google.com/"]) {
      try {
        const res = await cookiesApi.remove({ url, name, storeId });
        if (res) removed.push(`${name}@${url}`);
      } catch {
        // Best-effort cleanup; warming still runs below.
      }
    }
  }
  return removed;
}

export async function readGoogleSession(cookiesApi, tab, {
  fetchImpl = globalThis.fetch,
  executeScript = null,
  extensionVersion = "",
  userAgent = "",
  now = Date.now
} = {}) {
  const tabId = tab?.id;
  const initialCookies = await readServiceCookies(cookiesApi, tabId, GOOGLE_SESSION_DOMAINS, true);

  let authuser = 0;
  const urlMatch = String(tab?.url || "").match(/\/u\/(\d+)(?:\/|\?|$)/);
  if (urlMatch) {
    authuser = Number(urlMatch[1]);
  } else {
    const activeCookie = initialCookies.find((c) => c.name === "PLAY_ACTIVE_ACCOUNT");
    const cookieMatch = String(activeCookie?.value || "").match(/authuser-(\d+)/);
    if (cookieMatch) authuser = Number(cookieMatch[1]);
  }

  // If play.google.com carries a stale OSID from a previous Google account/session,
  // drop it in this cookie store right before warming Play so a fresh OSID is minted.
  if (isPlayOsidStale(initialCookies)) {
    await clearStalePlayOsid(cookiesApi, tabId);
  }

  const urls = googleUrlsFor(authuser);
  let tabEmail = "";
  if (executeScript && Number.isInteger(tabId)) {
    try {
      const [res] = await executeScript({ target: { tabId }, world: "MAIN", func: readGoogleEmailInTab });
      tabEmail = typeof res?.result === "string" ? res.result.trim() : "";
    } catch {
      tabEmail = "";
    }
  }

  let oneEmail = "";
  let playEmail = "";
  let googleOneUnavailable = false;

  if (tab?.incognito) {
    // In incognito mode, popup fetch uses the regular cookie store; warm inside the incognito tab instead.
    if (executeScript && Number.isInteger(tabId)) {
      try {
        await executeScript({
          target: { tabId },
          world: "MAIN",
          func: warmGoogleUrlsInTab,
          args: [[urls.one, urls.play, urls.payments]]
        });
      } catch {
        // Best-effort warming; cookies read below will still reflect the incognito store.
      }
    }
  } else {
    const [oneRes, playRes] = await Promise.all([
      fetchGooglePage(fetchImpl, urls.one),
      fetchGooglePage(fetchImpl, urls.play),
      fetchGooglePage(fetchImpl, urls.payments)
    ]);
    googleOneUnavailable = isGoogleOneUnavailable(oneRes.url, oneRes.body);
    if (!oneRes.url.includes("accounts.google.com")) oneEmail = extractGoogleEmail(oneRes.body);
    if (!playRes.url.includes("accounts.google.com")) playEmail = extractGoogleEmail(playRes.body);
  }

  const cookies = await readServiceCookies(cookiesApi, tabId, GOOGLE_SESSION_DOMAINS, true);
  const nowMs = now();
  return {
    cookies,
    email: tabEmail || playEmail || oneEmail || "",
    sessionEmail: oneEmail || playEmail || tabEmail || "",
    authuser,
    googleOneUnavailable,
    extensionVersion,
    userAgent,
    capturedAt: new Date(nowMs).toISOString(),
    nowMs
  };
}
