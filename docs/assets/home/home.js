const menu = document.querySelector("#menu");
const nav = document.querySelector("#nav");
const language = document.querySelector("#language");
const notice = document.querySelector("#notice");
const english = () => document.documentElement.lang === "en";
const label = (zh, en) => (english() ? en : zh);

function toggleMenu(open) {
  if (open === nav.classList.contains("open")) return;
  menu.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("open", open);
  if (open) {
    nav.scrollTop = 0;
    nav.querySelector("a").focus({ preventScroll: true });
  }
}

menu.addEventListener("click", () => toggleMenu(!nav.classList.contains("open")));
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) toggleMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && nav.classList.contains("open")) {
    toggleMenu(false);
    menu.focus();
  }
});
document.addEventListener("focusin", (event) => {
  if (!nav.contains(event.target) && !menu.contains(event.target)) toggleMenu(false);
});

const sections = document.querySelectorAll("main section[id]");
const bar = document.querySelector("header");
function readingPosition() {
  // A fragment can be stale after scrolling to a specific step in the tutorial.
  const fragment = document.getElementById(location.hash.slice(1));
  const aligned =
    fragment && Math.abs(fragment.getBoundingClientRect().top - bar.offsetHeight) < 16;
  const target = aligned
    ? fragment
    : document
        .elementFromPoint(innerWidth / 2, innerHeight / 2)
        ?.closest("#start :is(h2, h3, p, small, .command, .guide, .setup)");
  if (!target) return;
  const top = target.getBoundingClientRect().top;
  const hash = location.hash;
  return () => {
    if (location.hash !== hash) return;
    const visible = target.getClientRects().length
      ? target
      : target.closest(".setup")?.querySelector("div[id]:not([hidden]) .command");
    if (!visible) return;
    if (aligned) visible.scrollIntoView({ behavior: "instant" });
    else window.scrollBy({ top: visible.getBoundingClientRect().top - top, behavior: "instant" });
    markSection();
  };
}
const reading = window.scrollY ? readingPosition() : null;

function markSection() {
  const top = bar.offsetHeight + 55;
  const bottom = window.scrollY + window.innerHeight >= document.body.scrollHeight - 2;
  let current = "#overview";
  for (const section of sections) {
    if (bottom || section.getBoundingClientRect().top <= top) current = `#${section.id}`;
  }
  const active = nav.querySelector("[aria-current]");
  if (active?.getAttribute("href") === current) return;
  active?.removeAttribute("aria-current");
  nav.querySelector(`a[href="${current}"]`).setAttribute("aria-current", "location");
}
window.addEventListener("scroll", markSection, { passive: true });
window.addEventListener("resize", markSection);
new ResizeObserver(() => {
  if (!menu.offsetWidth) toggleMenu(false);
}).observe(menu);

const search = document.querySelector("#query");
const families = [...document.querySelectorAll("[data-family]")];
const more = document.querySelector("#more");
const categories = document.querySelectorAll("[data-category]");
const normal = (text) =>
  text
    .toLowerCase()
    .replaceAll("τ", "tau")
    .replaceAll("²", "2")
    .replace(/[^\p{L}\p{N}+]/gu, "");
const limit = 12;
const reset = document.querySelector("#clear");
for (const item of families) {
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(icon.namespaceURI, "use");
  use.setAttribute("href", `#topic-${item.dataset.topic}`);
  icon.setAttribute("aria-hidden", "true");
  icon.append(use);
  item.prepend(icon);
}
let expanded = false;

function filterCatalog() {
  const query = normal(search.value);
  const category = document.querySelector("[data-category][aria-pressed=true]").dataset.category;
  let count = 0;
  for (const item of families) {
    const match =
      (category === "all" || item.dataset.topic === category) &&
      (normal(item.textContent).includes(query) || normal(item.dataset.family).includes(query));
    if (match) count++;
    item.hidden = !match || (!expanded && count > limit);
  }
  reset.hidden = !search.value && category === "all";
  more.hidden = count <= limit;
  more.setAttribute("aria-expanded", String(expanded));
  more.querySelector("span").textContent = expanded
    ? label("收起", "Show fewer")
    : label(`查看全部 ${count} 项`, `Show all ${count}`);
  document.querySelector("#count").textContent =
    !expanded && count > limit
      ? label(`显示 ${limit} / ${count} 项`, `Showing ${limit} of ${count}`)
      : label(`${count} 个基准家族`, `${count} benchmark ${count === 1 ? "family" : "families"}`);
  document.querySelector("#no-match").hidden = count !== 0;
}

function selectCategory(button) {
  for (const item of categories) item.setAttribute("aria-pressed", String(item === button));
  expanded = false;
  filterCatalog();
}
for (const button of categories) button.addEventListener("click", () => selectCategory(button));
search.addEventListener("input", () => {
  expanded = false;
  filterCatalog();
});
reset.addEventListener("click", () => {
  search.value = "";
  selectCategory(categories[0]);
  search.focus();
});
more.addEventListener("click", () => {
  expanded = !expanded;
  filterCatalog();
  if (expanded) {
    families.filter((item) => !item.hidden)[limit]?.focus();
  } else {
    document.querySelector('[data-category][aria-pressed="true"]').focus({ preventScroll: true });
    document.querySelector(".tools").scrollIntoView({ block: "start" });
  }
});

function updateStageHint() {
  document.querySelector(".stage-hint").textContent = document.querySelector(
    "[data-stage][aria-pressed=true] strong + span",
  ).textContent;
}

const installer = document.querySelector("#installer");
const tools = [...document.querySelectorAll("[data-tool]")];
const readers = [...document.querySelectorAll("[data-reader]")];
const methods = [...document.querySelectorAll("[data-method]")].map((row) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = row.className;
  button.dataset.method = row.dataset.method;
  button.append(...row.children);
  row.replaceWith(button);
  return button;
});
const evidence = document.querySelector("#evidence-cmd");
const defaultMethod = methods.find((button) => button.dataset.method === "oracle");
const guideLinks = document.querySelectorAll('a[href^="guide/"]');

function syncGuideLinks() {
  const url = new URL(location.protocol === "file:" ? "guide/index.html" : "guide/", location.href);
  if (english()) url.searchParams.set("lang", "en");
  if (installer.value !== "npm") url.searchParams.set("installer", installer.value);
  for (const link of guideLinks) {
    url.hash = link.hash;
    link.href = url.href;
  }
}

function switchPanel(button) {
  clearCopy();
  for (const item of button.parentElement.querySelectorAll("button")) {
    item.setAttribute("aria-pressed", String(item === button));
    document.getElementById(item.getAttribute("aria-controls")).hidden = item !== button;
  }
  if (button.dataset.stage) updateStageHint();
  if (button.dataset.tool) {
    installer.value = button.dataset.tool;
    document.querySelector("#requirements").textContent = `Linux · ${button.dataset.runtime}`;
    document.querySelector("#install-command").textContent = document.getElementById(
      `cmd-${button.dataset.tool}`,
    ).textContent;
    document.querySelector('[data-copy="install-command"]').ariaLabel =
      label("复制 ", "Copy ") + document.querySelector("#install-command").textContent;
    syncGuideLinks();
  }
  markSection();
}

const panels = document.querySelectorAll("[data-stage],[data-group]");
function showPanel(hash) {
  const target =
    hash === "#integrations" ? "benchmarks" : hash === "#workflow" ? "report" : hash.slice(1);
  for (const button of panels) {
    if ((button.dataset.group || button.dataset.stage) === target) switchPanel(button);
  }
}
function saveSelection(hash, params = {}) {
  if (location.protocol === "file:") return;
  const url = new URL(location.href);
  if (hash) url.hash = hash;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  history.replaceState(null, "", url);
}
function selectPanel(button) {
  switchPanel(button);
  const { group, stage, tool, reader } = button.dataset;
  if (tool) saveSelection(null, { installer: tool });
  else if (reader) saveSelection("read-results", { reader });
  else saveSelection(group || stage);
}
function restoreSelections() {
  const params = new URLSearchParams(location.search);
  switchPanel(tools.find((b) => b.dataset.tool === params.get("installer")) ?? tools[0]);
  switchPanel(readers.find((b) => b.dataset.reader === params.get("reader")) ?? readers[0]);
  showMethod(methods.find((b) => b.dataset.method === params.get("method")) ?? defaultMethod);
}

for (const button of document.querySelectorAll(
  "[data-stage],[data-group],[data-tool],[data-reader]",
)) {
  button.addEventListener("click", () => selectPanel(button));
}
installer.addEventListener("change", () => {
  selectPanel(document.querySelector(`[data-tool="${installer.value}"]`));
});
for (const link of document.querySelectorAll('a[href^="#"]')) {
  link.addEventListener("click", (event) => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) showPanel(link.hash);
  });
}
window.addEventListener("popstate", () => {
  showPanel(location.hash);
  if (location.protocol !== "file:") {
    restoreSelections();
    const en = new URLSearchParams(location.search).get("lang") === "en";
    if (en !== english()) setLanguage(en);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target === search) {
    if (event.key === "Escape" && !reset.hidden) {
      event.preventDefault();
      reset.click();
    } else if (event.key === "Enter") {
      event.preventDefault();
      families.find((item) => !item.hidden)?.focus();
    }
  } else if (
    event.key === "/" &&
    !event.target.matches("input,select,textarea,[contenteditable]")
  ) {
    event.preventDefault();
    selectPanel(document.querySelector('[data-group="benchmarks"]'));
    search.focus({ preventScroll: true });
    const field = search.closest(".search").getBoundingClientRect();
    if (field.top < bar.offsetHeight || field.bottom > innerHeight) {
      const section = document.querySelector("#integrations");
      const fits =
        field.bottom - section.getBoundingClientRect().top <= innerHeight - bar.offsetHeight;
      (fits ? section : search.closest(".tools")).scrollIntoView();
    }
  }
});

function showMethod(button) {
  clearCopy();
  const method = button.dataset.method;
  const correct = method === "oracle";
  const filter = correct ? "--outcome pass" : "--outcome fail";
  document.querySelector("#outcome").textContent = filter;
  document.querySelector("#matched").textContent = `${method} #1 · ${method} #2`;
  document.querySelector("#raw-score").textContent = correct ? "valid · 1 / 1" : "valid · 0 / 1";
  document.querySelector("#evidence-filter").textContent = filter;
  document.querySelector('[data-copy="evidence-cmd"]').ariaLabel =
    label("复制 ", "Copy ") + evidence.textContent;
  for (const row of methods) {
    row.setAttribute("aria-pressed", String(button === row));
    document.getElementById(`${row.dataset.method}-note`).hidden = button !== row;
  }
}
for (const button of methods)
  button.addEventListener("click", () => {
    showMethod(button);
    saveSelection("report", { method: button.dataset.method });
  });

const copies = document.querySelectorAll("[data-copy]");
let activeCopy;
function clearCopy() {
  if (!activeCopy) return;
  clearTimeout(activeCopy.timer);
  activeCopy.button.classList.remove("done");
  notice.textContent = "";
  activeCopy = null;
}
for (const button of copies) {
  button.addEventListener("click", async () => {
    clearCopy();
    const request = { button };
    const focus = document.activeElement;
    const selected = window.getSelection()?.toString();
    activeCopy = request;
    const code = document.getElementById(button.dataset.copy);
    notice.classList.toggle("above", code.getBoundingClientRect().top > innerHeight / 2);
    try {
      await navigator.clipboard.writeText(code.textContent);
      if (activeCopy !== request) return;
      button.classList.add("done");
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
      notice.textContent = label("已选中文字，请手动复制", "Text selected. Copy manually.");
    }
    request.timer = setTimeout(clearCopy, 2100);
  });
}

function setLanguage(en) {
  clearCopy();
  document.documentElement.lang = en ? "en" : "zh-CN";
  document.title = label("Orbit · Agent 评测与资源调度", "Orbit · Agent evaluation and scheduling");
  for (const element of document.querySelectorAll("[data-en]")) {
    const key = element instanceof HTMLMetaElement ? "content" : "textContent";
    element.dataset.zh ??= element[key];
    element[key] = en ? element.dataset.en : element.dataset.zh;
  }
  const canonical = document.querySelector(
    `link[hreflang="${document.documentElement.lang}"]`,
  ).href;
  document.querySelector('link[rel="canonical"]').href = canonical;
  document.querySelector('meta[property="og:url"]').content = canonical;
  document.querySelector('meta[property="og:title"]').content = document.title;
  document.querySelector('meta[property="og:description"]').content = document.querySelector(
    'meta[name="description"]',
  ).content;
  syncGuideLinks();
  nav.ariaLabel = label("主导航", "Main navigation");
  menu.ariaLabel = label("菜单", "Menu");
  language.ariaLabel = label("Switch to English", "切换到中文");
  language.lang = label("en", "zh-CN");
  installer.ariaLabel = label("安装方式", "Installer");
  search.ariaLabel = label("搜索基准", "Search benchmarks");
  search.placeholder = label("搜索名称或 ID", "Search name or ID");
  slider.title = slider.ariaLabel = label(
    "拖动以暂停并调整卫星位置",
    "Drag to pause and position the satellite",
  );
  for (const button of copies) {
    const target = document.getElementById(button.dataset.copy);
    button.title = label("复制", "Copy");
    button.ariaLabel = `${button.title} ${target.textContent.split("\n")[0]}`;
  }
  updateStageHint();
  filterCatalog();
  markSection();
  syncMotion();
}
language.addEventListener("click", () => {
  const restore = readingPosition();
  setLanguage(!english());
  restore?.();
  saveSelection(null, { lang: english() ? "en" : "zh" });
});

// The original orbit is a tilted ellipse. Its ends appear slower and the near pass appears larger.
const slider = document.querySelector("#phase");
const degrees = document.querySelector(".degrees");
const motion = document.querySelector("#motion");
const track = document.querySelector("#orbit-path");
const flight = document.querySelector("#flight");
const satellite = document.querySelector("#satellite");
const panel = document.querySelector("#panel");
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
const orbitLength = track.getTotalLength();
let pauseOverride = null;
const isPaused = () => pauseOverride ?? reduced.matches;
let visible = false;
let frame;
let lastTime;
let phase = 0.875;

function positionSatellite() {
  const degree = Math.round(360 * phase);
  if (slider.valueAsNumber !== degree) slider.valueAsNumber = degree;
  const angleLabel = `${String(degree).padStart(3, "0")}°`;
  if (degrees.textContent !== angleLabel) {
    degrees.textContent = angleLabel;
    slider.setAttribute("aria-valuetext", angleLabel);
  }
  const angle = phase * 2 * Math.PI;
  const depth = Math.sin(angle);
  const turn = Math.cos(angle) ** 6;
  const distance = phase - (0.58 * Math.sin(2 * angle)) / (4 * Math.PI);
  const { x, y } = track.getPointAtLength(orbitLength * distance);
  satellite.setAttribute(
    "transform",
    `translate(${x} ${y}) rotate(${10 * (turn - depth)}) scale(${0.91 + 0.15 * depth})`,
  );
  // The solar arrays turn edge-on as the satellite rounds each end of the orbit.
  panel.setAttribute("transform", `scale(${1 - 0.65 * turn} 1)`);
  const clip = depth < 0 ? "url(#far-side)" : "none";
  if (flight.getAttribute("clip-path") !== clip) flight.setAttribute("clip-path", clip);
}

function orbit(time) {
  phase = (phase + (time - (lastTime ?? time)) / 24000) % 1;
  lastTime = time;
  positionSatellite();
  frame = requestAnimationFrame(orbit);
}

function syncMotion() {
  cancelAnimationFrame(frame);
  lastTime = undefined;
  const paused = isPaused();
  if (visible && !document.hidden && !paused && document.activeElement !== slider)
    frame = requestAnimationFrame(orbit);
  motion.classList.toggle("paused", paused);
  const labels =
    document.documentElement.lang === "en"
      ? ["Pause orbit", "Play orbit"]
      : ["暂停卫星动画", "播放卫星动画"];
  motion.ariaLabel = motion.title = labels[Number(paused)];
}

motion.addEventListener("click", () => {
  pauseOverride = !isPaused();
  syncMotion();
});
reduced.addEventListener("change", () => {
  // Respect a new motion preference without discarding a manually selected position.
  if (pauseOverride === false) pauseOverride = null;
  syncMotion();
});
document.addEventListener("visibilitychange", syncMotion);
slider.addEventListener("focus", syncMotion);
slider.addEventListener("blur", syncMotion);
slider.addEventListener("input", () => {
  pauseOverride = true;
  phase = slider.valueAsNumber / 360;
  positionSatellite();
  syncMotion();
});
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  syncMotion();
}).observe(document.querySelector(".art"));
document.documentElement.classList.add("enhanced");
restoreSelections();
showPanel("#integrations");
showPanel("#workflow");
showPanel(location.hash);
positionSatellite();
setLanguage(new URLSearchParams(location.search).get("lang") === "en");
motion.parentElement.hidden = false;
// Keep a slow initial fragment jump from undoing a reader's scroll to a command.
if (reading) requestAnimationFrame(reading);
