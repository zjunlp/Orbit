// Exercise local files, a hosted root and a repository subpath without a deployment or daemon.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Locator, type Page } from "playwright-core";

const local = new URL("../../../../docs/", import.meta.url);
const docs = fileURLToPath(local);
const site = "https://orbit.test/Orbit/";

async function serveDocs(page: Page, blockScripts = false, base = site) {
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  const pages = ["", "index.html", "guide/", "guide/index.html"];
  const prefix = new URL(base).pathname;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(prefix.length);
    if (!url.href.startsWith(base) || !(pages.includes(path) || path.startsWith("assets/"))) {
      errors.push(url.pathname);
      return route.abort();
    }
    if (blockScripts && route.request().resourceType() === "script") return route.abort();
    return route.fulfill({
      path: join(docs, path || "index.html", path === "guide/" ? "index.html" : ""),
    });
  });
  return errors;
}

async function checkNavigation(page: Page, base: string) {
  const file = base === local.href;
  const home = base + (file ? "index.html" : "");
  const errors = await serveDocs(page, false, base);
  if (!file) await doubleTextSize(page);
  await page.goto(home);
  await page.evaluate(() => document.fonts.ready);
  if (!file) {
    for (const [link, hash, section] of [
      [".secondary", "#report", "#workflow"],
      [".primary", "#start", "#start"],
    ] as const) {
      await page.click(link);
      await page.focus("#language");
      await page.keyboard.press("Enter");
      const bar = await page.locator("header").boundingBox();
      const target = await page.locator(hash).boundingBox();
      assert(bar && target && Math.abs(bar.height - target.y) < 3, hash);
      assert.equal(await page.getAttribute("#nav [aria-current]", "href"), section);
    }
    // A stale #start must not pull the reader back to the top of the tutorial.
    const doctor = page.locator("#doctor");
    await doctor.evaluate((item) => item.scrollIntoView({ block: "center" }));
    const before = await doctor.boundingBox();
    await page.click("#language");
    const after = await doctor.boundingBox();
    assert(before && after && Math.abs(after.y - before.y) < 16);
    await page.click("#language");
    await checkCatalogShortcut(page);
  }
  await page.click('#start a[href$="#install-data"]');
  assert.equal(page.url(), `${base}guide/${file ? "index.html" : ""}#install-data`);
  assert(await page.isVisible("#install-data"));
  await page.click("header .brand");
  assert.equal(page.url(), home);
  assert(await page.isVisible("#start"));
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkCatalogShortcut(page: Page) {
  await page.keyboard.press("/");
  const field = await page.locator(".search:focus-within").boundingBox();
  const bar = await page.locator("header").boundingBox();
  const viewport = page.viewportSize();
  assert(
    field && bar && viewport && field.y >= bar.height && field.y + field.height <= viewport.height,
    "The / shortcut must put the complete search field in view below the header",
  );
  await page.keyboard.type("swebench");
  await page.keyboard.press("Enter");
  assert.equal(await page.getAttribute("#families a:focus", "data-family"), "swebench");
}

async function checkLocalUpgrade(page: Page) {
  const errors = await serveDocs(page, false, local.href);
  await page.goto(`${local.href}guide/index.html?installer=uv#install`);
  const heading = page.locator("#install-upgrade");
  await heading.evaluate((item) => item.scrollIntoView());
  await page.waitForSelector('#toc [href="#install-upgrade"][aria-current]', { state: "attached" });
  await page.click("#language");
  await page.waitForSelector('html.enhanced[lang="en"]');
  assert.equal(new URL(page.url()).hash, "#install-upgrade");
  assert.equal(await page.getAttribute(".choices [aria-pressed=true]", "aria-controls"), "uv");
  const box = await heading.boundingBox();
  const bar = await page.locator("header").boundingBox();
  assert(box && bar && box.y >= bar.height && box.y + box.height <= 844);
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkQuickstart(page: Page, width: number) {
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const clipped = await page
    .locator("#start pre:visible")
    .evaluateAll((blocks) =>
      blocks
        .filter((block) => block.scrollWidth > block.clientWidth + 1)
        .map((block) => block.textContent),
    );
  assert.deepEqual(clipped, []);
}

async function doubleTextSize(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send("Page.enable");
  await session.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
}

async function checkLargeNavigation(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  assert.equal(
    await page.evaluate(() => getComputedStyle(document.documentElement).fontSize),
    "32px",
  );
  const fits = await page
    .locator("header a:visible, header button:visible")
    .evaluateAll((items) => {
      const boxes = items
        .map((item) => item.getBoundingClientRect())
        .sort((a, b) => a.left - b.left);
      return boxes.every(
        (box, i) => box.left >= (boxes[i - 1]?.right ?? 0) && box.right <= innerWidth,
      );
    });
  assert(fits, "header controls must fit without overlap");
  await page.click("#menu");
  assert.equal(await page.getAttribute("#menu", "aria-expanded"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await page.getAttribute("#menu", "aria-expanded"), "false");
}

async function checkStatic(page: Page, width: number) {
  await checkQuickstart(page, width);
  const controls = page.locator("button:visible, input:visible, select:visible");
  assert.deepEqual(await controls.evaluateAll((items) => items.map((it) => it.outerHTML)), []);
  assert(await page.isVisible('header a[href$="/README.md#quickstart"]'));
  for (const id of ["npm", "pip", "uv"]) assert(await page.isVisible(`#${id} code`), id);
  assert.match(await page.innerText("#start"), /orbit bench calibrate demo/);
}

async function checkLanguage(page: Page, lang: string) {
  const en = lang === "en";
  const locale = en ? "en" : "zh-CN";
  assert.equal(await page.getAttribute("html", "lang"), locale);
  const summary = await page.getAttribute('meta[name="description"]', "content");
  assert.match(summary ?? "", en ? /\bbenchmarks\b/i : /评测/);
  const guide = new URL(page.url()).pathname.endsWith("/guide/");
  const canonical = `https://zjunlp.github.io/Orbit/${guide ? "guide/" : ""}${en ? "?lang=en" : ""}`;
  assert.equal(await page.getAttribute('link[rel="canonical"]', "href"), canonical);
  assert.equal(await page.getAttribute(`link[hreflang="${locale}"]`, "href"), canonical);
  if (!guide) {
    assert.equal(await page.getAttribute('meta[property="og:url"]', "content"), canonical);
    assert.equal(
      await page.getAttribute('meta[property="og:title"]', "content"),
      await page.title(),
    );
    assert.equal(await page.getAttribute('meta[property="og:description"]', "content"), summary);
  }
  assert.equal(await page.getAttribute("#language", "lang"), en ? "zh-CN" : "en");
}

async function checkDelayedReading(page: Page, path: string, selector: string) {
  const errors = await serveDocs(page);
  const script = Promise.withResolvers<void>();
  await page.route("**/*.js", async (route) => {
    await script.promise;
    await route.fallback();
  });
  await page.goto(site + path, { waitUntil: "commit" });
  await page.waitForFunction(() => document.readyState === "interactive");
  const target = page.locator(selector);
  const before = await target.evaluate((item) => {
    item.scrollIntoView({ block: "center", behavior: "instant" });
    return item.getBoundingClientRect().top;
  });
  script.resolve();
  await page.waitForLoadState();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const after = await target.boundingBox();
  assert(after && Math.abs(after.y - before) < 3, `${selector} moved after script load`);
  assert.equal(await page.getAttribute("html", "lang"), path.includes("lang=en") ? "en" : "zh-CN");
  if (path.startsWith("guide/")) {
    await page.click('#install-upgrade ~ p a[href="#install-restore"]:visible');
    await page.waitForSelector("#install-restore:focus");
    await page.goBack();
    await page.waitForSelector("#install-upgrade:focus");
    await page.goForward();
    await page.waitForSelector("#install-restore:focus");
    assert.equal(await page.getAttribute(".choices [aria-pressed=true]", "aria-controls"), "uv");
    const artwork = new URL("assets/home/moon.webp", site).href;
    assert(
      !(await page.requests()).some((request) => request.url() === artwork),
      "The installation chapter should not load the Quickstart illustration",
    );
    await page.click("#menu");
    await Promise.all([page.waitForResponse(artwork), page.click('#chapters a[href="#start"]')]);
    assert(await page.isVisible("#start .hero"));
  } else {
    assert.equal(await page.inputValue("#installer"), "uv");
  }
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkOrbitKeyboard(page: Page) {
  const errors = await serveDocs(page);
  await page.clock.install();
  await page.goto(site);
  const phase = page.locator("#phase");
  const moving = (from: string) =>
    page.waitForFunction(
      (value) => document.querySelector<HTMLInputElement>("#phase")?.value !== value,
      from,
    );
  await moving(await phase.inputValue());
  await page.focus("#motion");
  await page.keyboard.press("Tab");
  await page.waitForSelector("#phase:focus");
  const angle = await phase.inputValue();
  const label = await phase.getAttribute("aria-valuetext");
  await page.clock.runFor(250);
  assert.equal(await phase.inputValue(), angle, "The focused slider should hold its value");
  assert.equal(await phase.getAttribute("aria-valuetext"), label);
  await page.keyboard.press("Shift+Tab");
  await moving(angle);

  await page.keyboard.press("Tab");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+Tab");
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion });
    await page.clock.runFor(250);
    assert.equal(await phase.getAttribute("aria-valuetext"), "001°");
    assert(await page.isVisible("#motion.paused"));
  }
  await page.keyboard.press("Enter");
  await moving("1");
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkMobileEntry(page: Page) {
  const errors = await serveDocs(page);
  await page.goto(site);
  await page.evaluate(() => document.fonts.ready);
  for (const lang of ["zh-CN", "en"]) {
    if (lang === "en") await page.click("#language");
    await checkLanguage(page, lang);
    for (const selector of [".summary", ".primary", ".secondary"]) {
      const box = await page.locator(selector).boundingBox();
      assert(box && box.y >= 0 && box.y + box.height <= 320, `${lang} ${selector} above the fold`);
    }
  }
  await page.click(".secondary");
  assert.equal(new URL(page.url()).hash, "#report");
  assert(await page.isVisible("#report-panel"));
  await checkCatalogShortcut(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.click(".primary");
  assert.equal(new URL(page.url()).hash, "#start");
  for (const method of ["npm", "pip", "uv"]) {
    await page.selectOption("#installer", method);
    const command = page.locator(`#cmd-${method}`);
    assert(await command.isVisible());
    assert.equal(await page.textContent("#install-command"), await command.textContent());
    for (const code of [page.locator("#install-command"), command]) {
      const split = await code.evaluate((element) => {
        const text = element.firstChild as Text;
        const range = document.createRange();
        return [...text.data.matchAll(/\S+/g)]
          .filter((token) => {
            range.setStart(text, token.index);
            range.setEnd(text, token.index + token[0].length);
            return range.getClientRects().length > 1;
          })
          .map(([word]) => word);
      });
      assert.deepEqual(split, []);
    }
  }
  // A short viewport forces the menu to scroll before reaching Quickstart.
  await page.setViewportSize({ width: 568, height: 320 });
  await doubleTextSize(page);
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  const readingY = await page.evaluate(() => window.scrollY);
  await page.click("#menu");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  assert.equal(await page.getAttribute("#nav a:focus", "href"), "#start");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  const nav = await page.locator("#nav").boundingBox();
  const focus = await page.locator("#nav a:focus").boundingBox();
  assert(nav && focus && focus.y >= nav.y && focus.y + focus.height <= nav.y + nav.height);
  assert.equal(await page.evaluate(() => window.scrollY), readingY);
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.focus("footer .back-top");
  const header = await page.locator("header").boundingBox();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Shift+Tab");
    const link = await page.locator("footer a:focus").boundingBox();
    assert(header && link && link.y >= header.y + header.height && link.y + link.height <= 320);
  }
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Mobile homepage passed: landscape entry points and portrait installers");
}

async function checkCopyFeedback(page: Page) {
  const errors = await serveDocs(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async writeText(text: string) {
          if (text.startsWith("python -m pip")) {
            await new Promise((resolve) =>
              document.addEventListener("deny-copy", resolve, { once: true }),
            );
            throw new DOMException("Clipboard denied", "NotAllowedError");
          }
          document.documentElement.dataset.copied = text;
        },
      },
    });
  });
  const deny = () => page.evaluate(() => document.dispatchEvent(new Event("deny-copy")));
  await page.goto(`${site}?lang=en`);
  const install = page.locator('[data-copy="install-command"]');
  await install.click();
  assert.equal(await page.getAttribute("html", "data-copied"), "npm install -g @zjunlp/orbit");
  await page.selectOption("#installer", "pip");
  assert.equal(await page.locator(".copy.done").count(), 0);
  assert.equal(await page.innerText("#notice"), "");
  await install.click();
  await page.locator("#doctor").evaluate((code) => getSelection()?.selectAllChildren(code));
  await deny();
  assert.equal(await page.evaluate(() => getSelection()?.toString()), "orbit doctor");
  assert.equal(await page.innerText("#notice"), "");
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await install.click();
  await page.click('[data-copy="doctor"]');
  await deny();
  assert.equal(await page.getAttribute("html", "data-copied"), "orbit doctor");
  assert.equal(await page.innerText("#notice"), "Copied");
  assert.equal(await page.evaluate(() => getSelection()?.toString()), "");

  await page.goto(`${site}guide/?installer=pip#start-install`);
  await page.click("#pip .copy");
  await page.keyboard.press("Tab");
  await deny();
  assert.equal(await page.innerText("#notice"), "");
  assert.equal(await page.evaluate(() => getSelection()?.toString()), "");
  await page.click("#pip .copy");
  await page.click('.choices [aria-controls="uv"]');
  await deny();
  assert.equal(await page.innerText("#notice"), "");
  assert.deepEqual(errors, []);
  await page.close();
}

const browser = await chromium.launch({ executablePath: process.env.ORBIT_CHROMIUM_PATH });
try {
  await checkOrbitKeyboard(
    await browser.newPage({
      viewport: { width: 1280, height: 720 },
      reducedMotion: "no-preference",
    }),
  );
  for (const [path, selector] of [
    ["guide/?installer=uv", "#install-upgrade"],
    ["guide/?lang=en&installer=uv#install-data", "#install-upgrade"],
    ["?lang=en&installer=uv#start", "#calibrate"],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width: 320, height: 568 },
      reducedMotion: "reduce",
    });
    await checkDelayedReading(page, path, selector);
  }
  console.log("Delayed scripts passed: static reading position and history");
  for (const base of [local.href, new URL("/", site).href]) {
    const page = await browser.newPage({
      viewport: { width: 320, height: 568 },
      javaScriptEnabled: base !== local.href,
      reducedMotion: "reduce",
    });
    await checkNavigation(page, base);
  }
  await checkCopyFeedback(
    await browser.newPage({ viewport: { width: 320, height: 568 }, reducedMotion: "reduce" }),
  );
  await checkLocalUpgrade(
    await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" }),
  );
  console.log("Local files and hosted root passed: guide round trip and language position");
  await checkMobileEntry(
    await browser.newPage({ viewport: { width: 568, height: 320 }, reducedMotion: "reduce" }),
  );
  for (const [mode, width, large] of [
    ["disabled", 390],
    ["disabled", 320, true],
    ["blocked", 320],
    ["blocked", 1280],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width, height: 860 },
      javaScriptEnabled: mode !== "disabled",
      reducedMotion: "reduce",
    });
    const errors = await serveDocs(page, mode === "blocked");
    if (large) await doubleTextSize(page);
    await page.goto(site);
    await checkStatic(page, width);
    await page.click('.stats a[href="#agents"]');
    const agents = await page.locator("#agents-panel").boundingBox();
    assert(agents && agents.y >= 0 && agents.y < 200);
    await page.click(".secondary");
    assert.equal(new URL(page.url()).hash, "#report");
    for (const id of [
      "empty-note",
      "oracle-note",
      "evidence-cmd",
      "timeline-cmd",
      "read-cli",
      "read-python",
    ]) {
      assert(await page.isVisible(`#${id}`), id);
    }
    await page.click('#nav a[href="#start"]');
    assert.equal(new URL(page.url()).hash, "#start");
    await page.click('#nav a[href="guide/index.html"]');
    await checkStatic(page, width);
    assert(await page.isVisible('#chapters a[href$="/docs/README.md"]'));
    const chapters = await page
      .locator('#chapters a[href^="#"]')
      .evaluateAll((links) => links.map((a) => [a.getAttribute("href"), a.textContent]));
    assert.deepEqual(
      chapters,
      await page
        .locator("article:visible")
        .evaluateAll((items) =>
          items.map((item) => [`#${item.id}`, item.querySelector("h1")?.textContent]),
        ),
    );
    await page.click('#chapters a[href="#reports"]');
    assert.equal(new URL(page.url()).hash, "#reports");
    const reports = await page.locator("#reports h1").boundingBox();
    assert(reports && reports.y >= 60 && reports.y < 200);
    await page.close();
    assert.deepEqual(errors, []);
    console.log(`Static site passed: scripts ${mode}, ${width}px`);
  }

  for (const [lang, width, copyMode, large] of [
    ["zh", 360, "clipboard"],
    ["en", 940, "manual"],
    ["en", 1440, "clipboard"],
    ["en", 320, "manual", true],
    ["zh", 1280, "clipboard", true],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width, height: 860 },
      reducedMotion: "reduce",
    });
    const errors = await serveDocs(page);
    if (large) {
      await doubleTextSize(page);
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    }
    const manualCopy = copyMode === "manual";
    await page.addInitScript((manual) => {
      Object.defineProperty(navigator, "clipboard", {
        value: manual
          ? undefined
          : {
              async writeText(text: string) {
                document.documentElement.dataset.copied = text;
              },
            },
      });
    }, manualCopy);
    const checkCopy = async (button: Locator, expected: string) => {
      await button.click();
      const text = manualCopy
        ? await page.evaluate(() => window.getSelection()?.toString())
        : await page.getAttribute("html", "data-copied");
      assert.equal(text, expected);
      if (manualCopy) assert.match(await page.innerText("#notice"), /Copy manually/);
    };
    const report = "orbit bench report JOB_ID --revision 1 &&\norbit web --open";
    const tutorial =
      'demo_home=$(cd "$HOME" && pwd -P) &&\norbit bench init demo "$demo_home/orbit-demo"';
    const retry = "orbit bench coverage demo &&\norbit bench calibrate demo --sample 1";
    const diagnostics = "docker image ls --quiet python:3.12-slim\npython3 --version";

    await page.goto(`${site}?lang=${lang}&installer=uv#report`);
    await checkLanguage(page, lang);
    assert(await page.isVisible("#motion.paused"));
    if (large) {
      await checkLargeNavigation(page);
      await checkQuickstart(page, width);
      const motion = await page.locator("#motion").boundingBox();
      assert(motion && motion.x >= 0, "The orbit animation control must remain fully visible");
      const clipped = await page
        .locator(".report-row > span:visible")
        .evaluateAll((cells) =>
          cells
            .filter((cell) => cell.scrollWidth > cell.clientWidth + 1)
            .map((cell) => cell.textContent),
        );
      assert.deepEqual(clipped, []);
    }
    assert.equal(await page.locator(".static:visible").count(), 0);
    assert(!(await page.isVisible("#agents-panel")));
    assert(!(await page.isVisible("#evidence-panel")));
    assert(!(await page.isVisible("#empty-note")));
    await page.click("button[data-method=empty]");
    await page.click("[data-stage=evidence]");
    await page.reload();
    assert(await page.isVisible("#evidence-panel"));
    assert.equal(await page.textContent("#matched"), "empty #1 · empty #2");
    assert.match(await page.innerText("#evidence-cmd"), /--outcome fail/);
    assert.match(
      (await page.getAttribute('[data-copy="evidence-cmd"]', "aria-label")) ?? "",
      /--outcome fail/,
    );
    await page.click(".primary");
    assert.equal(await page.textContent("#check-install"), "orbit --version && orbit config");
    const doctor = page.locator(".setup").filter({ has: page.locator("#doctor") });
    assert.match(await doctor.innerText(), /5 GB/);
    assert(await doctor.locator('a[href$="#resources-queue"]').isVisible());
    assert.equal(await page.innerText("#check-image"), diagnostics);
    await checkCopy(page.locator('[data-copy="check-image"]'), diagnostics);
    assert.match(
      (await page.getAttribute('[data-copy="check-install"]', "aria-label")) ?? "",
      /orbit --version && orbit config/,
    );
    await checkCopy(page.locator('[data-copy="tutorial"]'), tutorial);
    await checkCopy(
      page.locator('[data-copy="calibrate"]'),
      ['orbit bench add-file "$HOME/orbit-demo/benchmark.json" --create-only', retry].join(" &&\n"),
    );
    await checkCopy(page.locator('[data-copy="read-cli"]'), report);
    await page.click("[data-reader=python]");
    await page.goBack();
    await page.waitForSelector("#read-cli");
    assert(await page.isVisible("#evidence-panel"));
    await page.goForward();
    await page.waitForSelector("#read-python");
    const bookmark = page.url();
    await page.goto("about:blank");
    await page.goto(bookmark);
    assert.equal(new URL(page.url()).hash, "#read-results");
    assert(await page.isVisible("#read-python"));
    await page.evaluate(() => document.fonts.ready);
    const heading = await page.locator("#read-results h3").boundingBox();
    const bar = await page.locator("header").boundingBox();
    assert(heading && bar && heading.y >= bar.height - 1 && heading.y + heading.height <= 860);
    assert.equal(await page.inputValue("#installer"), "uv");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

    const sdk = 'python -m pip install "$(orbit sdk-path)"';
    await checkCopy(page.locator('[data-copy="sdk-install"]'), sdk);
    await page.click('#python a[href$="#sdk-install"]');
    await page.waitForSelector("#sdk-install");
    await checkCopy(page.locator("#sdk .code-block").first().locator(".copy"), sdk);
    assert.match(await page.innerText("#sdk"), /command -v orbit/);
    if (width === 320) {
      const command = page.locator("#sdk .code-block").first();
      await command.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const before = await command.boundingBox();
      await page.click("#language");
      const after = await command.boundingBox();
      assert(before && after && Math.abs(after.y - before.y) < 3);
      await page.click("#language");
    }
    await page.goBack();
    await page.click('#read-results a[href$="#faq-report"]');
    await page.waitForSelector("#faq-report");
    if (large) await checkLargeNavigation(page);
    await checkLanguage(page, lang);
    const guideCopy = (text: string) =>
      page.locator(".code-block:visible").filter({ hasText: text }).locator(".copy");
    await checkCopy(guideCopy("orbit bench jobs --search"), "orbit bench jobs --search demo");
    await checkCopy(guideCopy("orbit bench show"), "orbit bench show JOB_ID --json");
    await checkCopy(guideCopy("orbit bench coverage"), retry);
    await page.goBack();
    await page.click('#read-results a[href$="#reports-evidence"]');
    await page.waitForSelector("#reports-evidence");
    assert.equal(await page.locator("article:visible").count(), 1);
    assert.equal(await page.getAttribute("html", "lang"), lang === "en" ? "en" : "zh-CN");
    assert.equal(await page.getAttribute(".choices [aria-pressed=true]", "aria-controls"), "uv");
    assert.equal(new URL(page.url()).searchParams.has("method"), false);
    const input = page.locator("#search input");
    for (const [query, target] of [
      ["Orbit install", "#start-install"],
      ["orbit bench add harbor-demo", "#benchmarks-harbor"],
      ["ORBIT   bench run", "#evaluate-submit"],
      ["orbit bench wait", "#evaluate-wait"],
      ["No sizing data", "#faq-usage"],
      ["no finished solve runs", "#faq-usage"],
      ["orbit bench report --revision", "#reports-revision"],
      ["orbit config", "#install-data"],
      [lang === "en" ? "data directory" : "数据目录", "#install-data"],
      ["data migration", "#install-migrate"],
      ["数据迁移", "#install-migrate"],
      [
        "orbit: This Orbit database uses /mnt/old, but the selected data directory is /mnt/new.",
        "#install-migrate",
      ],
      ["Cannot prepare migration backups at /mnt/demo/orbit.db.backups", "#install-restore"],
      [
        "orbit: Cannot replace migration backup /mnt/demo/orbit.db.backups/v2.sqlite.",
        "#install-restore",
      ],
      ["CPU demo", "#start-init"],
      ["CPU 快速开始", "#start-init"],
      [lang === "en" ? "first report" : "第一份报告", "#start-report"],
      ["orbit: directory already exists; choose a new directory", "#faq-directory"],
      ["benchmark already registered: demo", "#faq-directory"],
      ["orbit: command not found", "#faq-command"],
      [lang === "en" ? "command not found" : "找不到命令", "#faq-command"],
      [lang === "en" ? "install SDK" : "安装 SDK", "#sdk-install"],
      ["pip install SDK", "#sdk-install"],
      ["SDK path", "#sdk-install"],
      ["Permission denied", "#faq-sdk-permissions"],
      [lang === "en" ? "upgrade" : "升级", "#install-upgrade"],
      [lang === "en" ? "pip upgrade" : "pip 升级", "#install-upgrade"],
      [lang === "en" ? "upgrade uv" : "升级 uv", "#install-upgrade"],
      [lang === "en" ? "restore" : "恢复", "#install-restore"],
      ["orbit.db-wal", "#install-restore"],
      ["orbit.db.backups", "#install-restore"],
      [lang === "en" ? "uninstall" : "卸载", "#install-uninstall"],
      ["npm uninstall", "#install-uninstall"],
      ["orbit agent install", "#replay-agent"],
    ] as const) {
      await page.keyboard.press("Control+k");
      await input.fill(query);
      assert.equal(
        await page.locator("#matches").evaluate((el) => el.querySelector("a")?.hash),
        target,
        query,
      );
      if (target === "#evaluate-submit") assert.equal(await page.locator("#matches a").count(), 1);
      await page.keyboard.press("Enter");
      await page.waitForSelector(`${target}:focus`);
      assert.equal(new URL(page.url()).hash, target);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      if (target === "#install-data") await checkCopy(guideCopy("docker image ls"), diagnostics);
      if (target === "#start-init") await checkCopy(guideCopy("orbit bench init"), tutorial);
      if (target === "#benchmarks-harbor")
        await checkCopy(
          guideCopy("orbit bench add harbor-demo"),
          [
            "harbor_python='/opt/harbor-venv/bin/python'",
            `"$harbor_python" -I -B -c 'from harbor.trial.trial import Trial' &&`,
            "orbit bench add harbor-demo '/absolute/path/to/tasks' \\",
            '  --adapter harbor -c "harborPython=$harbor_python" &&',
            "orbit bench coverage harbor-demo --method codex",
          ].join("\n"),
        );
      if (target === "#evaluate-submit")
        await checkCopy(
          guideCopy("orbit bench run harbor-demo"),
          "orbit bench run harbor-demo -t 'TASK_ID' \\\n  -m candidate=codex,auth=codex --seeds 1",
        );
      if (target === "#evaluate-wait") {
        await checkCopy(
          guideCopy("orbit bench wait"),
          "orbit bench show JOB_ID &&\norbit bench wait JOB_ID &&\norbit bench report JOB_ID --latest",
        );
      }
      if (target === "#install-uninstall") {
        const instructions = await page.innerText("#install");
        for (const command of [
          "npm uninstall -g @zjunlp/orbit",
          "python -m pip uninstall zjunlp-orbit",
          "uv tool uninstall zjunlp-orbit",
        ])
          assert(instructions.includes(command));
      }
      if (target === "#start-install") {
        await checkQuickstart(page, width);
        if (large) {
          await page.click('.choices [aria-controls="pip"]');
          await checkCopy(page.locator("#pip .copy"), "python -m pip install zjunlp-orbit");
          await page.click('.choices [aria-controls="uv"]');
        }
        await checkCopy(guideCopy("orbit bench report"), report);
        for (const [term, installer] of [
          ["pip", "pip"],
          ["@zjunlp/orbit", "npm"],
          ["zjunlp-orbit", "pip"],
          ["uv", "uv"],
          ["zjunlp-orbit", "uv"],
          ["3.11", "pip"],
          ["venv", "pip"],
          ["Node.js 24.18", "npm"],
          ["3.10", "pip"],
          ["npm install", "npm"],
          ["Python 3.10", "pip"],
          ["24.18", "npm"],
          ["uv Python 3.10", "uv"],
          [lang === "en" ? "virtual environment" : "虚拟环境", "pip"],
          ["uv tool install", "uv"],
        ] as const) {
          await page.keyboard.press("/");
          await input.fill(term);
          assert.equal(await page.getAttribute("#matches a:first-child", "href"), target, term);
          await page.keyboard.press("Enter");
          await page.waitForSelector(`#${installer} .copy:visible`);
          assert.equal(
            await page.getAttribute(".choices [aria-pressed=true]", "aria-controls"),
            installer,
          );
        }
      }
    }
    await page.keyboard.press("/");
    await input.fill("orbit missing-command");
    assert.equal(await page.locator("#matches a").count(), 0);
    await page.keyboard.press("Escape");
    assert(!(await page.isVisible("#search")));
    assert.equal(await page.evaluate(() => document.activeElement?.id), "replay-agent");

    if (large) {
      await page.click("header .brand");
      assert.equal(await page.inputValue("#installer"), "uv");
      await page.selectOption("#installer", "pip");
      await page.click('a[href$="#install-upgrade"]');
      await page.waitForSelector("#install-upgrade");
      await page.evaluate(() => document.fonts.ready);
      const current = page.locator("#toc [aria-current]");
      for (const language of [lang === "en" ? "zh-CN" : "en", lang === "en" ? "en" : "zh-CN"]) {
        assert.equal(await current.getAttribute("href"), "#install-upgrade");
        await page.click("#language");
        await checkLanguage(page, language);
        assert.equal(new URL(page.url()).hash, "#install-upgrade");
      }
      await page.click('#install a[href="#install-restore"]:visible');
      await page.waitForSelector("#install-restore:focus");
      await page.goBack();
      await page.waitForSelector("#install-upgrade:focus");
      assert.equal(await current.getAttribute("href"), "#install-upgrade");
      assert.equal(await page.getAttribute(".choices [aria-pressed=true]", "aria-controls"), "pip");
    }

    await page.goto(`${site}?installer=x&reader=x&method=x#evidence`);
    assert.equal(await page.inputValue("#installer"), "npm");
    assert(await page.isVisible("#read-cli"));
    assert.match(await page.innerText("#evidence-cmd"), /--outcome pass/);
    await page.click('#cli a[href$="#workspace-open"]');
    await page.waitForSelector("#workspace-open");
    assert.match(await page.innerText("#workspace"), /127\.0\.0\.1/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (width === 1440) {
      // The last section reaches the bottom before its heading can align with the header.
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`${site}guide/#replay-export`);
      await page.evaluate(() => document.fonts.ready);
      await page.click("#language");
      assert.equal(await page.getAttribute("#toc [aria-current]", "href"), "#replay-export");
    }
    await page.close();
    assert.deepEqual(errors, []);
    console.log(`Public site passed: ${lang}, ${width}px`);
  }
} finally {
  await browser.close();
}
