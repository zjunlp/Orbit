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

function atBottom() {
  return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
}

function atFragment() {
  const fragment = byId(location.hash.slice(1));
  if (!fragment) return false;
  const margin = Number.parseFloat(getComputedStyle(fragment).scrollMarginTop);
  const top = fragment.getBoundingClientRect().top;
  return Math.abs(top - margin) < 2 || (atBottom() && top >= margin - 1);
}

// A slow script can arrive after the reader has reached another chapter of the static guide.
function staticReading() {
  if (!window.scrollY || atFragment()) return;
  const center = (innerHeight + $("header").offsetHeight) / 2;
  const block = all("article > *").find(
    (item) => item.offsetHeight && item.getBoundingClientRect().bottom >= center,
  );
  if (!block) return;
  const top = block.getBoundingClientRect().top;
  if (top >= innerHeight) return;
  const page = block.closest("article");
  const heading = all("h2", page).findLast((h) => h.getBoundingClientRect().top <= top);
  const hash = `#${(heading ?? page).id}`;
  history.replaceState(history.state, "", hash);
  const next = block.nextElementSibling;
  const target = english && block.lang === "zh-CN" && next?.lang === "en" ? next : block;
  return { target, top, hash };
}
const reading = staticReading();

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
new ResizeObserver(() => {
  if (!menu.offsetWidth) setMenu(false);
}).observe(menu);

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
  if (!headings.length) return;
  // Fragment scrolling can round the CSS scroll margin by up to a pixel.
  const anchorTop = Number.parseFloat(getComputedStyle(headings[0]).scrollMarginTop);
  const current = atBottom()
    ? (headings.find(
        (h) => h.id === location.hash.slice(1) && h.getBoundingClientRect().top >= anchorTop - 1,
      ) ?? headings.at(-1))
    : (headings.findLast((h) => h.getBoundingClientRect().top <= anchorTop + 1) ?? headings[0]);
  if ($("[aria-current]", toc)?.hash === `#${current.id}`) return;
  for (const links of [toc, $(".subnav", chapters)]) {
    $("[aria-current]", links)?.removeAttribute("aria-current");
    $(`a[href="#${current.id}"]`, links).setAttribute("aria-current", "location");
  }
}
window.addEventListener("scroll", highlight, { passive: true });
window.addEventListener("resize", highlight);

function showPage(focus = true) {
  clearCopy();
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
    const text = query.value.trim().toLowerCase().replace(/\s+/g, " ");
    const selected = choices.find((b) => text.includes(b.textContent));
    if (selected) chooseInstaller(selected);
    else if (/\b(?:venv|python3?)\b|virtual environment|虚拟环境/.test(text))
      chooseInstaller($('.choices [aria-controls="pip"]'));
    else if (/\bnode\b/.test(text)) chooseInstaller($('.choices [aria-controls="npm"]'));
    else {
      const field = /^\d/.test(text) ? "small" : "pre code";
      const matching = choices.filter((button) =>
        $(field, byId(button.getAttribute("aria-controls")))
          .textContent.toLowerCase()
          .includes(text),
      );
      // pip and uv share a package name. Keep the reader's choice when it already matches.
      if (
        matching.length &&
        !matching.some((button) => button.getAttribute("aria-pressed") === "true")
      )
        chooseInstaller(matching[0]);
    }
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
  clearCopy();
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

const notice = $("#notice");
let activeCopy;
function clearCopy() {
  if (!activeCopy) return;
  clearTimeout(activeCopy.timer);
  activeCopy.button.replaceChildren(icon("clipboard"));
  notice.textContent = "";
  activeCopy = null;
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
    clearCopy();
    const request = { button };
    const focus = document.activeElement;
    const selected = window.getSelection()?.toString();
    activeCopy = request;
    notice.classList.toggle("above", code.getBoundingClientRect().top > innerHeight / 2);
    try {
      await navigator.clipboard.writeText(code.textContent);
      if (activeCopy !== request) return;
      button.replaceChildren(icon("check"));
      notice.textContent = label("已复制", "Copied");
    } catch {
      if (activeCopy !== request) return;
      const selection = window.getSelection();
      // A permission prompt can outlive the reader's original selection.
      if (!selection || document.activeElement !== focus || selection.toString() !== selected)
        return clearCopy();
      const range = document.createRange();
      range.selectNodeContents(code);
      selection.removeAllRanges();
      selection.addRange(range);
      notice.textContent = label("已选中，请手动复制", "Text selected. Copy manually.");
    }
    request.timer = setTimeout(clearCopy, 2200);
  });
  pre.tabIndex = 0;
  row.append(pre, button);
}

const find = $("#find");
const errorPrefixes = all("code[data-error]").map((code) => code.textContent.toLowerCase());
let searchSections = [];
function indexSection(heading) {
  const chapter = $("h1", heading.closest("article"));
  const names = `${heading.dataset.zh} ${heading.dataset.en}`.toLowerCase();
  let text = `${chapter.dataset.zh} ${chapter.dataset.en} ${names}`;
  const commands = [];
  for (let p = heading.nextElementSibling; p && p.tagName !== "H2"; p = p.nextElementSibling) {
    if (p.lang && p.lang !== document.documentElement.lang) continue;
    text += ` ${p.textContent}`;
    for (const code of all("code.language-bash", p)) {
      commands.push(...code.textContent.toLowerCase().split("\n"));
    }
  }
  return {
    heading,
    chapter: chapter.textContent,
    commands,
    names,
    body: text.toLowerCase().replace(/\s+/g, " "),
  };
}

function renderSearch() {
  const text = query.value.trim().toLowerCase().replace(/\s+/g, " ");
  // Pasted CLI errors can include a local path or a benchmark name after the message.
  const message = text.replace(/^orbit: /, "");
  const phrase = errorPrefixes.find((prefix) => message.startsWith(prefix)) ?? text;
  const terms = phrase.split(" ").filter(Boolean);
  const command = phrase.match(/^orbit [\w-]+(?: [a-z][\w-]*)?/)?.[0];
  const results = [];
  if (terms.length === 0) {
    for (const article of articles) {
      const a = link(article.id, title(article));
      a.prepend(icon(article.id));
      results.push({ a, score: 0 });
    }
  } else {
    const known = command && searchSections.some(({ body }) => body.includes(command));
    const installer = choices.some((button) => button.textContent === phrase);
    for (const { heading, chapter, commands, names, body } of searchSections) {
      if (known && !body.includes(command)) continue;
      if (!terms.every((term) => body.includes(term))) continue;
      const examples = known
        ? commands.filter((line) => line.startsWith(command)).length
        : Number(installer && heading.id === "start-install");
      const a = link(heading.id, heading.textContent);
      const prefix = document.createElement("small");
      prefix.textContent = chapter;
      a.prepend(prefix);
      const headingText = heading.textContent.toLowerCase();
      // Match "install SDK" in either title without promoting a single word like "environment".
      const headingScore =
        names.includes(phrase) || terms.filter((term) => names.includes(term)).length > 1
          ? 2
          : Number(terms.some((term) => headingText.startsWith(term)));
      results.push({
        a,
        score:
          examples * 4 +
          headingScore +
          Number(body.includes(phrase) || body.includes(terms.join("-"))),
      });
    }
  }
  $("#count").textContent = !terms.length
    ? label("所有章节", "All chapters")
    : results.length
      ? label(
          `匹配 ${results.length} 节`,
          `${results.length} result${results.length === 1 ? "" : "s"}`,
        )
      : label(
          "未找到匹配内容，试试其他命令或关键词。",
          "No results. Try a different command or keyword.",
        );
  results.sort((left, right) => right.score - left.score);
  matches.replaceChildren(...results.map((result) => result.a));
  matches.scrollTop = 0;
}
function openSearch() {
  clearCopy();
  setMenu(false);
  query.value = "";
  searchSections = all("article h2").map(indexSection);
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
  if (e.key === "Escape") {
    e.preventDefault();
    dialog.close();
    return;
  }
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
    const key = el instanceof HTMLMetaElement ? "content" : "textContent";
    el.dataset.zh ??= el[key];
    el[key] = label(el.dataset.zh, el.dataset.en);
  }
  $('link[rel="canonical"]').href = $(`link[hreflang="${document.documentElement.lang}"]`).href;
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
  $("#language").lang = label("en", "zh-CN");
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
  const current = $("[aria-current]", toc)?.hash;
  if (current && window.scrollY > 180) url.hash = current;
  if (location.protocol === "file:") {
    url.searchParams.set(
      "installer",
      $('.choices [aria-pressed="true"]').getAttribute("aria-controls"),
    );
    location.href = url.href;
    return;
  }
  const command =
    window.scrollY && !atFragment()
      ? document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest("article .code-block")
      : null;
  const top = command?.getBoundingClientRect().top;
  history.replaceState(null, "", url);
  localize();
  if (command) {
    window.scrollBy({ top: command.getBoundingClientRect().top - top, behavior: "instant" });
    highlight();
  }
});
document.documentElement.classList.add("enhanced");
restoreInstaller();
localize();
if (reading) {
  // The browser applies a pending fragment after deferred scripts, before the next paint.
  requestAnimationFrame(() => {
    if (location.hash !== reading.hash) return;
    window.scrollBy({
      top: reading.target.getBoundingClientRect().top - reading.top,
      behavior: "instant",
    });
  });
}
