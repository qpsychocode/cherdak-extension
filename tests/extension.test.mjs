// Проверки самого расширения: manifest, безопасность, что кладёт в буфер каждая кнопка.
// Запуск: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { SERVICES, packAllCookies, packChatGpt, packChatGptAccountId, packClaudeKey, packClaudeOrg, packGeminiSession, packGrok, serviceForHost } from "../extension/extractors.mjs";
import { isPlayOsidStale, readChatGptSessionInTab, readGoogleEmailInTab, readGoogleSession, readServiceCookies } from "../extension/readers.mjs";

const read = (path) => readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("manifest.json"));
const cookies = (obj) => new Map(Object.entries(obj).map(([name, value]) => [name, { name, value }]));
const ORG = "11111111-2222-3333-4444-555555555555";

test("manifest: MV3, все файлы на месте, пределы Chrome Web Store", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok([...manifest.name].length <= 75);
  assert.ok([...manifest.description].length <= 132);
  for (const file of [manifest.action.default_popup, ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon)]) {
    assert.ok(existsSync(new URL(`../extension/${file}`, import.meta.url)), `нет файла ${file}`);
  }
  if (manifest.default_locale) assert.ok(existsSync(new URL(`../extension/_locales/${manifest.default_locale}/messages.json`, import.meta.url)));
});

test("manifest: минимальные разрешения, без фона и <all_urls>", () => {
  assert.deepEqual([...manifest.permissions].sort(), ["activeTab", "cookies", "scripting"]);
  assert.deepEqual([...manifest.host_permissions].sort(), [
    "*://accounts.google.com/*",
    "*://gemini.google.com/*",
    "*://google.com/*",
    "*://one.google.com/*",
    "*://payments.google.com/*",
    "*://play.google.com/*",
    "https://chat.openai.com/*",
    "https://chatgpt.com/*",
    "https://claude.ai/*",
    "https://grok.com/*"
  ]);
  for (const pattern of manifest.host_permissions) {
    assert.ok(!pattern.includes("<all_urls>") && !pattern.includes("*.") , `слишком широкое разрешение: ${pattern}`);
  }
  assert.equal(manifest.background, undefined);
  assert.equal(manifest.content_scripts, undefined);
});

test("код: запросы только к сессии ChatGPT и страницам Google по нажатию; без инлайн-скриптов", () => {
  assert.ok(!/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|importScripts/.test(read("extractors.mjs")));
  const scripts = read("popup.js") + read("readers.mjs");
  assert.ok(!/XMLHttpRequest|sendBeacon|WebSocket|EventSource|importScripts/.test(scripts));
  const urlsInReaders = [...read("readers.mjs").matchAll(/https:\/\/[^\s"'`]+/g)]
    .map((m) => m[0])
    .filter((u) => u !== "https://${domain}/")
    .map((u) => new URL(u.replace(/\$\{u\}/g, "0")).hostname);
  for (const host of urlsInReaders) {
    assert.ok(["chatgpt.com", "chat.openai.com", "one.google.com", "play.google.com", "payments.google.com"].includes(host), `неожиданный домен в readers.mjs: ${host}`);
  }
  assert.ok(!/\bfetch\(/.test(read("popup.js")), "fetch не должен вызываться напрямую из popup.js");
  assert.ok(!/https?:\/\//.test(read("popup.js").replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")), "внешние URL в popup.js");
  const html = read("popup.html");
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html));
  assert.ok(!/\son[a-z]+=/i.test(html));
  assert.ok(!/https?:\/\/(?!t\.me\/)/.test(html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")), "внешние ресурсы в popup.html");
});

test("кнопки: у каждого сервиса свои, у каждой — подпись и упаковка", () => {
  const labels = Object.fromEntries(Object.values(SERVICES).map((svc) => [svc.id, svc.actions.map((a) => a.label)]));
  assert.deepEqual(labels, {
    chatgpt: ["Скопировать сессию", "Скопировать ID аккаунта", "Скопировать все куки"],
    claude: ["Скопировать sessionKey", "Скопировать Organization ID", "Скопировать все куки"],
    gemini: ["Скопировать сессию", "Скопировать все куки"],
    grok: ["Скопировать токен входа", "Скопировать все куки"]
  });
  for (const svc of Object.values(SERVICES)) {
    if (svc.demo) assert.ok(existsSync(new URL(`../extension/${svc.demo}`, import.meta.url)), `нет демо ${svc.demo}`);
    for (const action of svc.actions) {
      assert.equal(typeof action.pack, "function");
      assert.ok(["cookies", "list", "session", "googleSession"].includes(action.needs));
    }
  }
});

test("ChatGPT: копируется исходный JSON целиком; отдельная кнопка берёт account.id", () => {
  const session = '{ "user": {"id":"user-1"},\r\n "accessToken": "fixture","unrecognized": {"num":1e3} }\n';
  const res = packChatGpt({ session });
  assert.equal(res.payload, session);
  assert.equal(res.preview.value, "JSON целиком");
  for (const invalid of ["{}", "<html>Access denied</html>", '{"user":{},"accessToken":"old","error":"RefreshAccessTokenError"}']) {
    assert.equal(packChatGpt({ session: invalid }).ok, false);
  }
  const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".toUpperCase();
  assert.equal(packChatGptAccountId({ session: JSON.stringify({ user: {}, account: { id } }) }).payload, id);
  assert.equal(packChatGptAccountId({ session: null }).reason, "notLoggedIn");
  assert.equal(packChatGptAccountId({ session: '{"user":{},"account":{"id":"user-abc"}}' }).reason, "noAccountId");
});

test("почта в подтверждении относится к текущему аккаунту и не меняет текст для буфера", () => {
  for (const email of ["first@example.test", "alias@privaterelay.appleid.com", undefined, " "]) {
    const session = JSON.stringify({ user: { email }, account: { id: ORG }, accessToken: "fixture" }, null, 2);
    for (const [pack, payload] of [[packChatGpt, session], [packChatGptAccountId, ORG]]) {
      const result = pack({ session });
      assert.equal(result.preview.accountEmail, email?.trim() || null);
      assert.equal(result.payload, payload);
    }
  }
  assert.equal("accountEmail" in packAllCookies({ list: [{ name: "fixture" }] }).preview, false);
});

test("чтение сессии запрашивает ответ без преобразования и только из вкладки ChatGPT", async (t) => {
  const text = '{"user":{},"accessToken":"fixture"}\n';
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/auth/session");
    assert.deepEqual(options, { credentials: "same-origin", cache: "no-store", redirect: "error" });
    return { ok: true, text: async () => text };
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => original ? Object.defineProperty(globalThis, "location", original) : delete globalThis.location);
  globalThis.location = { origin: "https://chatgpt.com" };
  assert.equal(await readChatGptSessionInTab(), text);
  globalThis.location.origin = "https://other.example";
  assert.equal(await readChatGptSessionInTab(), null);
  assert.equal(fetch.mock.callCount(), 1);
});

test("выгрузка куки использует все пути и разделы хранилища только активной вкладки", async () => {
  const list = [
    { name: "sso", domain: "grok.com", path: "/", value: "first" },
    { name: "sso", domain: "grok.com", path: "/", value: "second", partitionKey: { topLevelSite: "https://grok.com", hasCrossSiteAncestor: false } },
    { name: "sso", domain: "grok.com", path: "/account", value: "" }
  ];
  const calls = [];
  const api = {
    getAllCookieStores: async () => [{ id: "0", tabIds: [17] }, { id: "1", tabIds: [22] }],
    getAll: async (options) => { calls.push(options); return list; }
  };
  const exported = await readServiceCookies(api, 22, SERVICES.grok.cookieDomains, true);
  assert.deepEqual(calls, [{ domain: "grok.com", storeId: "1", partitionKey: {} }]);
  assert.deepEqual(JSON.parse(packAllCookies({ list: exported }).payload), list);
  await readServiceCookies(api, 22, SERVICES.grok.cookieDomains, false);
  assert.deepEqual(calls[1], { url: "https://grok.com/", storeId: "1" });
});

test("Claude: sessionKey, Organization ID и все куки", () => {
  const map = cookies({ sessionKey: "sk-ant-sid01-xyz", lastActiveOrg: ORG, other: "x" });
  assert.equal(packClaudeKey({ cookies: map }).payload, "sk-ant-sid01-xyz");
  assert.equal(packClaudeOrg({ cookies: map }).payload, ORG);
  assert.equal(packClaudeOrg({ cookies: cookies({ sessionKey: "sk" }) }).reason, "noOrg");
  assert.equal(packClaudeKey({ cookies: cookies({ lastActiveOrg: ORG }) }).ok, false);
  const list = [
    { name: "sessionKey", value: "sk-ant-sid01-xyz", domain: ".claude.ai", path: "/", httpOnly: true, secure: true, sameSite: "lax", session: false, expirationDate: 1, hostOnly: false, storeId: "0" },
    { name: "lastActiveOrg", value: ORG, domain: ".claude.ai", path: "/", httpOnly: false, secure: true, sameSite: "lax", session: false, expirationDate: 1, hostOnly: false, storeId: "0" }
  ];
  assert.deepEqual(JSON.parse(packAllCookies({ list }).payload), list);
  assert.deepEqual(JSON.parse(packAllCookies({ list: list.slice(1) }).payload), list.slice(1));
  assert.equal(packAllCookies({ list: [] }).ok, false);
});

test("Grok/X/Cursor: токен sso и все куки grok.com", () => {
  assert.equal(packGrok({ cookies: cookies({ sso: "a.b.c" }) }).payload, "a.b.c");
  assert.equal(packGrok({ cookies: cookies({}) }).ok, false);
  const all = JSON.parse(packAllCookies({ list: [{ name: "sso", value: "a.b.c", domain: ".grok.com" }, { name: "x", value: "1", domain: "grok.com" }] }).payload);
  assert.deepEqual(all.map((c) => c.name), ["sso", "x"]);
});

test("Gemini: выгрузка всех кук без дублей", async () => {
  const osid = { name: "__Secure-OSID", value: "osid-1", domain: "gemini.google.com", path: "/", hostOnly: true, secure: true, storeId: "1" };
  const psid = { name: "__Secure-1PSID", value: "psid-1", domain: ".google.com", path: "/", hostOnly: false, secure: true, storeId: "1" };
  const sid = { name: "SID", value: "sid-1", domain: ".google.com", path: "/", hostOnly: false, secure: false, storeId: "1" };
  const partitioned = { ...psid, value: "psid-part", partitionKey: { topLevelSite: "https://gemini.google.com", hasCrossSiteAncestor: false } };
  const calls = [];
  const api = {
    getAllCookieStores: async () => [{ id: "1", tabIds: [7] }],
    getAll: async (options) => {
      calls.push(options);
      if (options.domain === "gemini.google.com") return [osid];
      // В Chrome запрос domain: "google.com" также возвращает куки поддомена gemini.google.com.
      if (options.domain === "google.com") return [{ ...osid }, psid, sid, partitioned];
      return [];
    }
  };
  const exported = await readServiceCookies(api, 7, SERVICES.gemini.cookieDomains, true);
  assert.deepEqual(calls.map((c) => c.domain), SERVICES.gemini.cookieDomains);
  const packed = packAllCookies({ list: exported });
  assert.equal(packed.ok, true);
  assert.deepEqual(packed.preview, { label: "Все куки", value: "4 шт." });
  assert.deepEqual(JSON.parse(packed.payload), [osid, psid, sid, partitioned]);
  assert.equal(packAllCookies({ list: [] }).ok, false);
});

test("Gemini: упаковка сессии google-session/v1 (куки по хостам, почта, аудит, фильтр шума)", () => {
  const nowSec = 1797250000;
  const nowMs = nowSec * 1000;
  const sidExp = nowSec + 400 * 86400 - 180;
  const rawCookies = [
    { name: "__Secure-1PSID", value: "g.a000AAAA1111psid", domain: ".google.com", path: "/", secure: true, httpOnly: true, session: false, expirationDate: sidExp, sameSite: "unspecified", storeId: "0" },
    { name: "__Secure-1PSIDTS", value: "sidts-val", domain: ".google.com", path: "/", secure: true, httpOnly: true, session: false, expirationDate: sidExp, storeId: "0" },
    { name: "__Secure-1PSIDRTS", value: "reauth-val", domain: ".google.com", path: "/", secure: true, httpOnly: true, session: false, expirationDate: nowSec + 600, storeId: "0" },
    { name: "SID", value: "g.a000AAAA1111sid", domain: ".google.com", path: "/", secure: false, httpOnly: false, session: false, expirationDate: sidExp, storeId: "0" },
    { name: "_ga", value: "GA1.2.noise", domain: ".google.com", path: "/", secure: false, httpOnly: false, session: false, expirationDate: sidExp, storeId: "0" },
    { name: "OSID", value: "g.a000AAAA1111play", domain: "play.google.com", path: "/", secure: true, httpOnly: true, session: false, expirationDate: sidExp, storeId: "0" },
    { name: "PLAY_ACTIVE_ACCOUNT", value: "authuser-1", domain: "play.google.com", path: "/", secure: true, httpOnly: false, session: true, storeId: "0" },
    { name: "__Secure-OSID", value: "g.a000AAAA1111pay", domain: "payments.google.com", path: "/", secure: true, httpOnly: true, session: false, expirationDate: sidExp, storeId: "0" },
    { name: "ONE_SID", value: "one-val", domain: "one.google.com", path: "/", secure: true, httpOnly: true, session: true, storeId: "0" },
    { name: "LSID", value: "lsid-val", domain: "accounts.google.com", path: "/", secure: true, httpOnly: true, session: false, expirationDate: sidExp, storeId: "0" },
    { name: "IGNORED", value: "x", domain: "gemini.google.com", path: "/", secure: true, httpOnly: false, session: true, storeId: "0" }
  ];

  const res = packGeminiSession({
    googleSession: {
      cookies: rawCookies,
      email: "user@gmail.com",
      sessionEmail: "user@gmail.com",
      extensionVersion: "1.5.0",
      userAgent: "Mozilla/5.0 Test",
      capturedAt: "2026-12-14T12:00:00.000Z",
      nowMs
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.preview.accountEmail, "user@gmail.com");
  const data = JSON.parse(res.payload);
  assert.equal(data.provider, "google");
  assert.equal(data.format, "google-session/v1");
  assert.equal(data.extension_version, "1.5.0");
  assert.equal(data.email, "user@gmail.com");
  assert.equal(data.session_email, "user@gmail.com");
  assert.equal(data.account_mismatch, false);
  assert.equal(data.has_reauth_token, true);
  assert.equal(data.sid_age_seconds, 180);
  assert.equal(data.osid_stale, false);
  assert.equal(data.payments_osid_stale, false);
  assert.equal(data.authuser, 1);
  assert.equal(data.user_agent, "Mozilla/5.0 Test");
  assert.equal(data.captured_at, "2026-12-14T12:00:00.000Z");
  assert.match(data.cookie, /__Secure-1PSID=g\.a000AAAA1111psid/);
  assert.ok(!data.cookie.includes("_ga="));
  assert.match(data.by_host["play.google.com"], /OSID=g\.a000AAAA1111play/);
  assert.equal(data.by_host["payments.google.com"], "__Secure-OSID=g.a000AAAA1111pay");
  assert.equal(data.by_host["one.google.com"], "ONE_SID=one-val");
  assert.equal(data.by_host["accounts.google.com"], "LSID=lsid-val");
  assert.equal(data.cookies.length, 9);
  assert.ok(data.cookies.every((c) => !("storeId" in c) && typeof c.expires === "number" && ["global", "play", "payments", "one", "accounts"].includes(c.scope)));

  assert.equal(packGeminiSession({ googleSession: { cookies: [] } }).reason, "notLoggedIn");
  assert.equal(packGeminiSession({ googleSession: { cookies: rawCookies, googleOneUnavailable: true } }).reason, "googleOneUnavailable");
  assert.equal(packGeminiSession({ googleSession: { cookies: rawCookies, email: "a@gmail.com", sessionEmail: "b@gmail.com" } }).reason, "accountMismatch");
});

test("Gemini: readGoogleSession прогревает one/play/payments, учитывает /u/N и не делает popup fetch в инкогнито", async () => {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url.includes("one.google.com")) return { ok: true, url, text: async () => '{"oPEP7c":"u1@gmail.com"}' };
    if (url.includes("play.google.com")) return { ok: true, url, text: async () => '{"oPEP7c":"u1@gmail.com"}' };
    return { ok: true, url, text: async () => "" };
  };
  const api = {
    getAllCookieStores: async () => [{ id: "0", tabIds: [5] }, { id: "1", tabIds: [9] }],
    getAll: async ({ domain }) => domain === "google.com"
      ? [{ name: "__Secure-1PSID", value: "psid", domain: ".google.com", path: "/", secure: true, httpOnly: true, session: true, storeId: "0" }]
      : []
  };
  const executed = [];
  const executeScript = async (details) => {
    executed.push(details);
    return [{ result: details.func === readGoogleEmailInTab ? "u1@gmail.com" : true }];
  };

  const normal = await readGoogleSession(api, { id: 5, url: "https://gemini.google.com/u/1/app", incognito: false }, {
    fetchImpl, executeScript, extensionVersion: "1.5.0", userAgent: "UA", now: () => 1797250000000
  });
  assert.equal(normal.authuser, 1);
  assert.equal(normal.email, "u1@gmail.com");
  assert.equal(normal.sessionEmail, "u1@gmail.com");
  assert.equal(normal.googleOneUnavailable, false);
  assert.deepEqual(fetched, [
    "https://one.google.com/u/1/plans?hl=en",
    "https://play.google.com/store/account/subscriptions?hl=en&authuser=1",
    "https://payments.google.com/gp/w/u/1/home/settings"
  ]);

  fetched.length = 0;
  executed.length = 0;
  const incog = await readGoogleSession(api, { id: 9, url: "https://play.google.com/store/account/subscriptions", incognito: true }, {
    fetchImpl, executeScript, extensionVersion: "1.5.0", userAgent: "UA", now: () => 1797250000000
  });
  assert.equal(fetched.length, 0, "в инкогнито popup fetch не должен трогать обычный профиль");
  assert.equal(executed.length, 2);
  assert.equal(incog.email, "u1@gmail.com");
});

test("Gemini: устаревший OSID на play.google.com сбрасывается перед прогревом, свежий не трогается", async () => {
  const sidExp = 1893456000;
  const freshCookies = [
    { name: "SID", value: "g.a000AAAA1111sid", domain: ".google.com", path: "/", expirationDate: sidExp, storeId: "0" },
    { name: "OSID", value: "g.a000AAAA1111play", domain: "play.google.com", path: "/", expirationDate: sidExp, storeId: "0" }
  ];
  const staleByPrefix = [
    { name: "SID", value: "g.a000AAAA1111sid", domain: ".google.com", path: "/", expirationDate: sidExp, storeId: "0" },
    { name: "OSID", value: "g.a000BBBB2222play", domain: "play.google.com", path: "/", expirationDate: sidExp, storeId: "0" }
  ];
  const staleByExpiry = [
    { name: "SID", value: "g.a000AAAA1111sid", domain: ".google.com", path: "/", expirationDate: sidExp, storeId: "0" },
    { name: "OSID", value: "g.a000AAAA1111play", domain: "play.google.com", path: "/", expirationDate: sidExp - 120, storeId: "0" }
  ];
  assert.equal(isPlayOsidStale(freshCookies), false);
  assert.equal(isPlayOsidStale(staleByPrefix), true);
  assert.equal(isPlayOsidStale(staleByExpiry), true);

  const events = [];
  let current = staleByPrefix;
  const api = {
    getAllCookieStores: async () => [{ id: "7", tabIds: [12] }],
    getAll: async ({ domain }) => current.filter((c) => c.domain.replace(/^\./, "") === domain),
    remove: async (details) => { events.push(["remove", details.name, details.url, details.storeId]); return details; }
  };
  const fetchImpl = async (url) => {
    events.push(["fetch", new URL(url).hostname]);
    if (url.includes("play.google.com")) current = freshCookies;
    return { ok: true, url, text: async () => '{"oPEP7c":"u@gmail.com"}' };
  };

  await readGoogleSession(api, { id: 12, url: "https://play.google.com/store/account/subscriptions", incognito: false }, { fetchImpl });
  const firstFetchIdx = events.findIndex((e) => e[0] === "fetch");
  const removeEvents = events.filter((e) => e[0] === "remove");
  assert.ok(removeEvents.length > 0 && events.findIndex((e) => e[0] === "remove") < firstFetchIdx, "сброс OSID идёт до прогрева");
  assert.ok(removeEvents.every((e) => ["OSID", "__Secure-OSID"].includes(e[1]) && e[3] === "7"), "чистим только OSID на play.google.com в текущем storeId");

  events.length = 0;
  await readGoogleSession(api, { id: 12, url: "https://play.google.com/store/account/subscriptions", incognito: false }, { fetchImpl });
  assert.equal(events.filter((e) => e[0] === "remove").length, 0, "свежий OSID не удаляется");
});

test("сервис по адресу вкладки", () => {
  const id = (host) => serviceForHost(host)?.id ?? null;
  assert.equal(id("chatgpt.com"), "chatgpt");
  assert.equal(id("chat.openai.com"), "chatgpt");
  assert.equal(id("claude.ai"), "claude");
  for (const host of ["gemini.google.com", "www.gemini.google.com", "bard.google.com", "one.google.com", "play.google.com", "payments.google.com"]) assert.equal(id(host), "gemini");
  for (const host of ["grok.com", "x.com", "twitter.com", "www.cursor.com", "authenticator.cursor.sh"]) assert.equal(id(host), "grok");
  for (const host of ["example.com", "notclaude.ai", "evilchatgpt.com", "google.com", "www.google.com", "mail.google.com", "accounts.google.com", "drive.google.com", "aistudio.google.com", "notgemini.google.com", null]) assert.equal(id(host), null);
});
