import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initLanguage } from "../extension/language.mjs";

const html = readFileSync(new URL("../extension/popup.html", import.meta.url), "utf8");

function popup(storage = new Map(), serviceLead) {
  const elements = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, {}]));
  const inputs = [...html.matchAll(/<input type="radio" name="language" value="([^"]+)"/g)]
    .map(([, value]) => ({ value }));
  let onChange;
  Object.assign(elements.language, {
    querySelectorAll: () => inputs,
    setAttribute(name, value) { this[name] = value; },
    addEventListener(name, fn) { if (name === "change") onChange = fn; }
  });
  elements.demoLabel.textContent = "Пример";
  elements.title.textContent = "Example";
  elements.slipSite.textContent = "example.test";
  const doc = {
    documentElement: {},
    getElementById: (id) => elements[id],
    defaultView: {
      navigator: { language: "en-US" },
      localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) }
    }
  };
  initLanguage(doc, serviceLead);
  return {
    doc, elements,
    selected: () => inputs.filter((input) => input.checked).map((input) => input.value),
    select(value) {
      const target = inputs.find((input) => input.value === value);
      target.checked = true;
      onChange({ target });
    }
  };
}

test("русский по умолчанию даже в английском браузере и при неизвестном значении", () => {
  assert.match(html, /<html lang="ru">/);
  for (const storage of [new Map(), new Map([["cherdak.language", "unexpected"]])]) {
    const { doc, elements, selected } = popup(storage);
    assert.deepEqual(selected(), ["ru"]);
    assert.equal(doc.documentElement.lang, "ru");
    assert.equal(elements.title.textContent, "Открой сервис");
    assert.match(elements.privacy.textContent, /Не делись/);
  }
});

test("переключение обновляет подписи и сохраняет только выбранный язык", () => {
  const storage = new Map();
  const first = popup(storage);
  first.select("en");
  assert.deepEqual(first.selected(), ["en"]);
  assert.equal(first.doc.documentElement.lang, "en");
  assert.equal(first.elements.language["aria-label"], "Interface language");
  assert.equal(first.elements.title.textContent, "Supported services");
  assert.equal(first.elements.stamp.textContent, "Copied");
  assert.match(first.elements.privacy.textContent, /Never share/);
  assert.deepEqual([...storage], [["cherdak.language", "en"]]);
  const second = popup(storage);
  assert.equal(second.doc.title, "Cherdak");
  assert.deepEqual(second.selected(), ["en"]);
  second.select("ru");
  assert.equal(second.elements.demoLabel.textContent, "Пример");
  assert.equal(second.elements.stamp.textContent, "Скопировано");
  assert.deepEqual(popup(storage).selected(), ["ru"]);
});

test("смена языка сохраняет сервис, состояние окна и исходную русскую подсказку", () => {
  const { elements, select } = popup(new Map(), "Подсказка сервиса");
  elements.demo.open = true;
  elements.note.hidden = false;
  elements.note.textContent = "Сообщение";
  select("en");
  assert.equal(elements.title.textContent, "Example");
  assert.equal(elements.slipSite.textContent, "example.test");
  assert.match(elements.lead.textContent, /in Russian/);
  select("ru");
  assert.equal(elements.lead.textContent, "Подсказка сервиса");
  assert.equal(elements.demo.open, true);
  assert.deepEqual(elements.note, { hidden: false, textContent: "Сообщение" });
});

test("если хранилище недоступно, язык меняется до закрытия окна", () => {
  const blocked = () => { throw new Error("storage disabled"); };
  const { selected, select } = popup({ get: blocked, set: blocked });
  assert.deepEqual(selected(), ["ru"]);
  select("en");
  assert.deepEqual(selected(), ["en"]);
});
