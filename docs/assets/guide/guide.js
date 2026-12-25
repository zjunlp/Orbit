const $ = (selector, root = document) => root.querySelector(selector);
const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const byId = (id) => document.getElementById(id);
const articles = all("article");
const chapters = $("#chapters");
const menu = $("#menu");
const dialog = $("#search");
const query = $("input", dialog);
const matches = $("#matches");
const groups = {
  learn: ["开始使用", "Getting started"],
  evaluate: ["评测 Agent", "Evaluation"],
  inspect: ["分析与复现", "Analysis and replay"],
  help: ["帮助", "Help"],
};
const useEnglish = () => new URLSearchParams(location.search).get("lang") === "en";
let english = useEnglish();
const label = (zh, en) => (english ? en : zh);
const title = (article) => $("h1", article).textContent;
const navName = (article) =>
  english && article.dataset.short ? article.dataset.short : title(article);

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

function link(id, text) {
  const a = document.createElement("a");
  a.href = `#${id}`;
  a.textContent = text;
  return a;
}

function setMenu(open) {
  if (open === chapters.classList.contains("open")) return;
  menu.setAttribute("aria-expanded", String(open));
  chapters.classList.toggle("open", open);
  menu.replaceChildren(icon(open ? "close" : "menu"));
  if (open)
    ($('a[aria-current="location"]', chapters) ?? $('a[aria-current="page"]', chapters)).focus();
}

menu.addEventListener("click", () => setMenu(!chapters.classList.contains("open")));
for (const type of ["click", "focusin"]) {
  document.addEventListener(type, (e) => {
    if (!chapters.contains(e.target) && !e.composedPath().includes(menu)) setMenu(false);
  });
}
window.matchMedia("(max-width: 820px)").addEventListener("change", () => setMenu(false));

function buildNavigation() {
  chapters.replaceChildren();
  let last;
  for (const article of articles) {
    const group = article.dataset.group;
    if (group !== last) {
      const h = document.createElement("h2");
      h.textContent = label(...groups[group]);
      chapters.append(h);
      last = group;
    }
    const a = link(article.id, navName(article));
    a.prepend(icon(article.id));
    chapters.append(a);
  }
}

const toc = $("#toc");
const turn = $("#turn");
let headings = [];
function highlight() {
  const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
  const current = bottom
    ? (headings.find(
        (h) => h.id === location.hash.slice(1) && h.getBoundingClientRect().top > 70,
      ) ?? headings.at(-1))
    : (headings.findLast((h) => h.getBoundingClientRect().top <= 120) ?? headings[0]);
  if (!current) return;
  if ($("[aria-current]", toc)?.hash === `#${current.id}`) return;
  for (const links of [toc, $(".subnav", chapters)]) {
    $("[aria-current]", links)?.removeAttribute("aria-current");
    $(`a[href="#${current.id}"]`, links).setAttribute("aria-current", "location");
  }
}
window.addEventListener("scroll", highlight, { passive: true });
window.addEventListener("resize", highlight);

function showPage(focus = true) {
  setMenu(false);
  const target = byId(location.hash.slice(1));
  const page = target?.closest("article") ?? articles[0];
  for (const item of articles) item.hidden = item !== page;
  $("#skip").href = `#${page.id}`;
  document.title = title(page) + label(" · Orbit 使用手册", " · Orbit Docs");
  $(".crumb span").textContent = label(...groups[page.dataset.group]);
  $('[aria-current="page"]', chapters)?.removeAttribute("aria-current");
  const active = $(`a[href="#${page.id}"]`, chapters);
  active.setAttribute("aria-current", "page");

  headings = all("h2", page);
  toc.replaceChildren(...headings.map((h) => link(h.id, h.textContent)));
  turn.replaceChildren();
  const index = articles.indexOf(page);
  for (const step of [-1, 1]) {
    const other = articles[index + step];
    if (!other) continue;
    const next = step === 1;
    const a = link(other.id, title(other));
    a.className = next ? "next" : "prev";
    const caption = document.createElement("small");
    caption.textContent = next ? label("下一章", "Next") : label("上一章", "Previous");
    caption.prepend(icon("arrow"));
    a.prepend(caption);
    turn.append(a);
  }

  $(".subnav", chapters)?.remove();
  const subnav = document.createElement("div");
  subnav.className = "subnav";
  subnav.append(...headings.map((h) => link(h.id, h.textContent)));
  active.after(subnav);
  const section = target?.matches("article h2") ? target : $("#content");
  if (section === $("#content")) window.scrollTo(0, 0);
  else section.scrollIntoView();
  if (
    active.offsetTop < chapters.scrollTop ||
    active.offsetTop + active.offsetHeight > chapters.scrollTop + chapters.clientHeight
  ) {
    chapters.scrollTop = active.offsetTop - 72;
  }
  if (focus) section.focus({ preventScroll: true });
  highlight();
}

window.addEventListener("hashchange", () => showPage());
window.addEventListener("popstate", () => {
  if (location.protocol !== "file:") restoreInstaller();
  if (english === useEnglish()) return;
  english = useEnglish();
  localize();
});
document.addEventListener("click", (e) => {
  const a = e.target.closest('a[href^="#"]');
  if (!a || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (dialog.open) dialog.close();
  if (a.hash === "#start-install" && matches.contains(a)) {
    const selected = choices.find((b) => query.value.toLowerCase().includes(b.textContent));
    if (selected) chooseInstaller(selected);
  }
  if (a.hash === location.hash) {
    e.preventDefault();
    showPage();
  }
});

const choices = all(".choices button");
function updateHomeLinks() {
  const url = new URL(location.protocol === "file:" ? "../index.html" : "../", location.href);
  if (english) url.searchParams.set("lang", "en");
  const name = $('.choices [aria-pressed="true"]').getAttribute("aria-controls");
  if (name !== "npm") url.searchParams.set("installer", name);
  for (const a of all("[data-home]")) a.href = url.href;
}
function chooseInstaller(button, save = true) {
  for (const item of choices) {
    item.setAttribute("aria-pressed", String(item === button));
    byId(item.getAttribute("aria-controls")).hidden = item !== button;
  }
  if (save && location.protocol !== "file:") {
    const url = new URL(location.href);
    url.searchParams.set("installer", button.getAttribute("aria-controls"));
    history.replaceState(null, "", url);
  }
  updateHomeLinks();
}
function restoreInstaller() {
  const value = new URLSearchParams(location.search).get("installer");
  chooseInstaller(
    choices.find((b) => b.getAttribute("aria-controls") === value) ?? choices[0],
    false,
  );
}
for (const button of choices) button.addEventListener("click", () => chooseInstaller(button));
restoreInstaller();

function announce(text) {
  const notice = $("#notice");
  notice.textContent = text;
  clearTimeout(announce.timer);
  announce.timer = setTimeout(() => {
    notice.textContent = "";
  }, 2200);
}
for (const code of all("pre > code[class]")) {
  const pre = code.parentElement;
  const row = document.createElement("div");
  row.className = "code-block";
  pre.before(row);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy icon";
  button.append(icon("clipboard"));
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.replaceChildren(icon("check"));
      announce(label("已复制", "Copied"));
      setTimeout(() => button.replaceChildren(icon("clipboard")), 1600);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      announce(label("已选中，请手动复制", "Text selected. Copy manually."));
    }
  });
  pre.tabIndex = 0;
  row.append(pre, button);
}

const find = $("#find");
function renderSearch() {
  const terms = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = [];
  for (const article of articles) {
    const chapter = title(article);
    if (terms.length === 0) {
      const a = link(article.id, chapter);
      a.prepend(icon(article.id));
      results.push(a);
      continue;
    }
    for (const h of all("h2", article)) {
      let text = `${chapter} ${h.textContent}`;
      for (let p = h.nextElementSibling; p && p.tagName !== "H2"; p = p.nextElementSibling) {
        if (p.lang && p.lang !== document.documentElement.lang) continue;
        text += ` ${p.textContent}`;
      }
      if (!terms.every((term) => text.toLowerCase().includes(term))) continue;
      const a = link(h.id, h.textContent);
      const prefix = document.createElement("small");
      prefix.textContent = chapter;
      a.prepend(prefix);
      results.push(a);
    }
  }
  $("#count").textContent = !terms.length
    ? label("所有章节", "All chapters")
    : results.length
      ? label(`匹配 ${results.length} 节`, `${results.length} results`)
      : label(
          "未找到匹配内容，试试其他命令或关键词。",
          "No results. Try a different command or keyword.",
        );
  matches.replaceChildren(...results);
  matches.scrollTop = 0;
}
function openSearch() {
  setMenu(false);
  query.value = "";
  renderSearch();
  dialog.showModal();
  query.focus();
}
find.addEventListener("click", openSearch);
query.addEventListener("input", renderSearch);
$("button", dialog).addEventListener("click", () => dialog.close());
dialog.addEventListener("click", (e) => {
  if (e.target === dialog) dialog.close();
});
document.addEventListener("keydown", (e) => {
  if (!dialog.open) {
    if (e.key === "Escape" && chapters.classList.contains("open")) {
      setMenu(false);
      menu.focus();
    }
    if ((e.key === "/" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) && !e.altKey) {
      e.preventDefault();
      openSearch();
    }
    return;
  }
  if (e.isComposing) return;
  const current = document.activeElement;
  if (e.key === "Enter" && current === query) $("a", matches)?.click();
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const items = [query, ...all("a", matches)];
    const i = items.indexOf(current);
    items[(i + items.length + (e.key === "ArrowDown" ? 1 : -1)) % items.length].focus();
  }
});

function localize() {
  document.documentElement.lang = label("zh-CN", "en");
  for (const el of all("[data-en]")) {
    el.dataset.zh ??= el.textContent;
    el.textContent = label(el.dataset.zh, el.dataset.en);
  }
  updateHomeLinks();
  for (const heading of all("article h2")) {
    heading.tabIndex = -1;
    const a = link(heading.id, "");
    a.className = "anchor";
    a.append(icon("link"));
    a.ariaLabel = label("链接到", "Link to ") + heading.textContent;
    heading.append(a);
  }
  for (const b of all(".copy")) {
    b.title = label("复制代码", "Copy code");
    b.ariaLabel = `${b.title} ${$("code", b.parentElement).textContent.split("\n")[0]}`;
  }
  for (const el of [find, dialog, query]) el.ariaLabel = label("搜索文档", "Search docs");
  query.placeholder = label("搜索章节、命令或参数…", "Search topics, commands or flags…");
  $("button", dialog).ariaLabel = label("关闭", "Close");
  $("#language").ariaLabel = label("Switch to English", "切换到中文");
  $(".choices").ariaLabel = label("安装方式", "Installer");
  menu.ariaLabel = label("章节目录", "Chapters");
  toc.ariaLabel = label("本页目录", "On this page");
  chapters.ariaLabel = label("使用手册", "User guide");
  turn.ariaLabel = label("相邻章节", "Adjacent chapters");
  buildNavigation();
  showPage(false);
}

if (navigator.platform.includes("Mac")) $("kbd").textContent = "⌘ K";

$("#language").addEventListener("click", () => {
  english = !english;
  const url = new URL(location.href);
  if (english) url.searchParams.set("lang", "en");
  else url.searchParams.delete("lang");
  if (location.protocol === "file:") {
    url.searchParams.set(
      "installer",
      $('.choices [aria-pressed="true"]').getAttribute("aria-controls"),
    );
    location.href = url.href;
    return;
  }
  const current = $("[aria-current]", toc)?.hash;
  if (current && window.scrollY > 180) url.hash = current;
  history.replaceState(null, "", url);
  localize();
});
localize();
