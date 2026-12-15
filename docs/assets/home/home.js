const menu = document.querySelector("#menu");
const nav = document.querySelector("#nav");
const language = document.querySelector("#language");
const notice = document.querySelector('[role="status"]');

function toggleMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("open", open);
}

menu.addEventListener("click", () => {
  const open = !nav.classList.contains("open");
  toggleMenu(open);
  if (open) nav.querySelector("a").focus({ preventScroll: true });
});
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) toggleMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && nav.classList.contains("open")) {
    toggleMenu(false);
    menu.focus();
  }
});

const sections = document.querySelectorAll("main section[id]");
function markSection() {
  let current = "#overview";
  const top = menu.closest("header").offsetHeight;
  const atEnd = window.scrollY + window.innerHeight >= document.body.scrollHeight - 2;
  for (const section of sections) {
    if (section.getBoundingClientRect().top <= top + 40 || atEnd) current = `#${section.id}`;
  }
  const active = nav.querySelector("[aria-current]");
  if (active.getAttribute("href") === current) return;
  active.removeAttribute("aria-current");
  nav.querySelector(`a[href="${current}"]`).setAttribute("aria-current", "location");
}
window.addEventListener("scroll", markSection, { passive: true });
window.addEventListener("resize", markSection);

function setLanguage(english) {
  document.documentElement.lang = english ? "en" : "zh-CN";
  document.title = english
    ? "Orbit · Agent evaluation and scheduling"
    : "Orbit · Agent 评测与资源调度";
  for (const element of document.querySelectorAll("[data-en]")) {
    element.dataset.zh ??= element.textContent;
    element.textContent = english ? element.dataset.en : element.dataset.zh;
  }
  menu.ariaLabel = english ? "Menu" : "菜单";
  language.ariaLabel = english ? "切换到中文" : "Switch to English";
  for (const button of document.querySelectorAll(".copy")) {
    const label = english ? "Copy install command" : "复制安装命令";
    button.ariaLabel = button.classList.contains("install")
      ? `${label} ${button.querySelector("code").textContent}`
      : label;
    button.title = label;
  }
  markSection();
}
setLanguage(new URLSearchParams(location.search).get("lang") === "en");
language.addEventListener("click", () => {
  const english = document.documentElement.lang !== "en";
  setLanguage(english);
  const url = new URL(location.href);
  url.searchParams.set("lang", english ? "en" : "zh");
  if (location.protocol !== "file:") history.replaceState(null, "", url);
});

for (const selector of ["[data-stage]", "[data-group]", "[data-tool]"]) {
  const buttons = document.querySelectorAll(selector);
  for (const button of buttons) {
    button.addEventListener("click", () => {
      for (const item of buttons) {
        item.setAttribute("aria-pressed", String(item === button));
        document.getElementById(item.getAttribute("aria-controls")).hidden = item !== button;
      }
      markSection();
    });
  }
}

let timeout;
for (const button of document.querySelectorAll(".copy")) {
  button.addEventListener("click", async () => {
    const code =
      button.querySelector("code") ?? document.querySelector(".installer > div:not([hidden]) code");
    const english = document.documentElement.lang === "en";
    try {
      await navigator.clipboard.writeText(code.textContent);
      notice.textContent = english ? "Command copied" : "命令已复制";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      notice.textContent = english ? "Command selected. Copy manually." : "已选中命令，请手动复制";
    }
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      notice.textContent = "";
    }, 2200);
  });
}
