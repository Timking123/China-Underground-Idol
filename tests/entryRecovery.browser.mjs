import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

// 用组合构建后的真实入口复验。只提供白名单内的本地文件，所有其他请求就地拦截。
const root = new URL("../", import.meta.url);
const origin = "https://recovery.invalid";
const urls = [
  origin + "/events.html?period=all#e-weibo-5379620166701777",
  origin +
    "/discover.html?city=%E6%B7%B1%E5%9C%B3&when=weekend#discover-events-heading",
];

async function checkCalendar(page) {
  const day = page.locator("#events-month-grid button[data-date]").first();
  await page.locator("#events-advanced > summary").click();
  await page.locator("#events-month-view").click();
  await day.waitFor();
  for (const width of [375, 365, 364, 344, 320]) {
    await page.setViewportSize({ width, height: 700 });
    const faults = await page.evaluate(() => {
      const problems = [];
      const limit = document.documentElement.clientWidth;
      if (document.documentElement.scrollWidth > limit)
        problems.push("页面超宽");
      const controls = document.querySelectorAll(
        "#events-filters :is(button,summary,select,input:not([type=checkbox])), .events-results-top button, #events-calendar button",
      );
      for (const control of controls) {
        const r = control.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.width < 44 || r.height < 44 || r.left < 0 || r.right > limit)
          problems.push([
            control.id || control.dataset.date || control.textContent,
            r.width,
            r.height,
          ]);
      }
      const days = [...document.querySelectorAll("button[data-date]")];
      for (const button of [days[0], days[6], days.at(-1)]) {
        button.scrollIntoView({ block: "center" });
        const r = button.getBoundingClientRect();
        if (
          !button.contains(
            document.elementFromPoint(
              r.left + r.width / 2,
              r.top + r.height / 2,
            ),
          )
        )
          problems.push("日期按钮被遮挡 " + button.dataset.date);
      }
      return problems;
    });
    assert.deepEqual(faults, [], width + "px 控件应可见、可点击且不挤出页面");
  }
  await day.focus();
  await page.keyboard.press("Enter");
  assert.equal(await day.getAttribute("aria-pressed"), "true");
  assert.ok(await day.evaluate((node) => node === document.activeElement));
  await page.locator("#events-list-view").click();
  await page.locator("#events-query").fill("深圳");
  await page.locator("#events-query").press("Enter");
  assert.equal(new URL(page.url()).searchParams.get("q"), "深圳");
}

export async function runEntryRecovery(browser) {
  const files = new Map();
  for (const name of [
    "events.html",
    "discover.html",
    "app.css",
    "styles/site.css",
    "styles/events.css",
    "styles/discover.css",
    "styles/preferences.css",
    "assets/events.js",
    "assets/discover.js",
    "assets/metrics.js",
  ])
    files.set("/" + name, await readFile(new URL(name, root)));
  for (const mode of ["disabled", "blocked", "retry"]) {
    const context = await browser.newContext({
      javaScriptEnabled: mode !== "disabled",
      serviceWorkers: "block",
      locale: "zh-CN",
      viewport: { width: 320, height: 700 },
      reducedMotion: "reduce",
    });
    try {
      let recover = false;
      let documents = 0;
      await context.route("**/*", (route) => {
        const request = route.request();
        const { origin: host, pathname } = new URL(request.url());
        if (
          host !== origin ||
          !files.has(pathname) ||
          request.method() !== "GET"
        )
          return route.abort();
        const script = pathname.endsWith(".js");
        if (
          script &&
          !recover &&
          (mode !== "retry" || pathname !== "/assets/metrics.js")
        )
          return route.abort();
        if (request.isNavigationRequest()) documents++;
        const type = script
          ? "application/javascript"
          : pathname.endsWith(".css")
            ? "text/css"
            : "text/html";
        return route.fulfill({
          body: files.get(pathname),
          contentType: type + "; charset=utf-8",
        });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      for (const url of urls) {
        recover = false;
        const before = documents;
        await page.goto(url);
        const help = page.locator(".site-fallback");
        await help.locator('a[href="events/index.html"]').waitFor();
        await help.locator('a[href="groups/index.html"]').waitFor();
        assert.equal(documents, before + 1);
        assert.equal(page.url(), url);
        const retry = help.locator("[data-entry-reload]");
        const hint = help.locator("[data-entry-hint]");
        assert.equal(await retry.isVisible(), mode === "retry");
        assert.equal(await hint.isVisible(), mode !== "retry");
        assert.ok(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        );
        if (mode === "retry") {
          const box = await retry.boundingBox();
          assert.ok(box && box.width >= 44 && box.height >= 44);
          recover = true;
          await retry.focus();
          await Promise.all([
            page.waitForEvent("load"),
            page.keyboard.press("Enter"),
          ]);
          await help.waitFor({ state: "detached" });
        } else await page.reload();
        assert.equal(page.url(), url);
        assert.equal(documents, before + 2);
        if (mode === "retry" && url === urls[0]) {
          await page
            .locator(new URL(url).hash + " .events-detail[open]")
            .waitFor();
          await checkCalendar(page);
        }
      }
    } finally {
      await context.close();
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE
      ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
      : "playwright"
  );
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL ?? "msedge",
    args: ["--disable-background-networking", "--disable-gpu"],
  });
  try {
    await runEntryRecovery(browser);
    console.log("静态入口、整页刷新深链、320–375px 月历控件与搜索复验通过");
  } finally {
    await browser.close();
  }
}
