const LANGUAGE_KEY = "cherdak.language";

const messages = {
  ru: {
    brand: "Чердак",
    language: "Язык интерфейса",
    services: "Сервисы",
    title: "Открой сервис",
    lead: "Выбери из списка сайт, с которым хочешь работать.",
    privacy: "Читаю данные по нажатию. Не делись токенами и cookies — они дают доступ к аккаунту.",
    copied: "Скопировано"
  },
  en: {
    brand: "Cherdak",
    language: "Interface language",
    services: "Services",
    title: "Supported services",
    lead: "Cherdak works with the sites listed below. Some instructions are in Russian.",
    serviceNotice: "Action buttons and instructions are in Russian. Keep your sign-in details private.",
    privacy: "Never share session tokens or cookies. They can give others access to your account.",
    demo: "Video example (in Russian)",
    copied: "Copied"
  }
};

// Меняем только подписи, сохраняя состояние уже открытого окна.
export function initLanguage(doc, serviceLead) {
  const element = (id) => doc.getElementById(id);
  const group = element("language");
  const inputs = group.querySelectorAll("input");
  const demo = element("demoLabel").textContent;

  function render(lang) {
    const text = messages[lang];
    doc.documentElement.lang = lang;
    doc.title = text.brand;
    group.setAttribute("aria-label", text.language);
    for (const input of inputs) input.checked = input.value === lang;
    element("brandName").textContent = text.brand;
    element("slipBrand").textContent = text.brand.toUpperCase();
    element("privacy").textContent = text.privacy;
    element("stamp").textContent = text.copied;
    element("demoLabel").textContent = text.demo ?? demo;
    if (serviceLead == null) {
      element("title").textContent = text.title;
      element("slipSite").textContent = text.services;
      element("lead").textContent = text.lead;
    } else {
      element("lead").textContent = text.serviceNotice ?? serviceLead;
    }
  }

  let saved;
  try {
    saved = doc.defaultView.localStorage.getItem(LANGUAGE_KEY);
  } catch {
    // В профиле может быть запрещено локальное хранилище.
  }
  render(saved === "en" ? "en" : "ru");
  group.addEventListener("change", ({ target }) => {
    if (!target.checked || !["ru", "en"].includes(target.value)) return;
    render(target.value);
    try {
      doc.defaultView.localStorage.setItem(LANGUAGE_KEY, target.value);
    } catch {
      // Выбор действует до закрытия окна.
    }
  });
}
