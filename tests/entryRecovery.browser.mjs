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

async function checkHeading(page) {
  // 跨闰日和月末，不依赖当天是否有演出。只通过键盘激活页首跳转链接。
  await page.clock.setFixedTime(new Date("2028-02-29T15:59:59Z"));
  await page.goto(origin + "/events.html");
  await page.locator("#events-today").click();
  await page.locator("#events-month-view").click();
  await page.locator("#events-advanced > summary").click();
  await page.locator(".events-regions > summary").click();
  const before = page.url();
  const skip = page.locator('a.skip-link[href="#events-heading"]');
  await skip.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(before + "#events-heading");
  assert.ok(
    await page
      .locator("#events-heading")
      .evaluate((heading) => heading === document.activeElement),
  );
  const check = async (date) => {
    for (const id of ["month-view", "today"])
      assert.equal(
        await page.locator("#events-" + id).getAttribute("aria-pressed"),
        "true",
      );
    for (const field of ["from", "to"])
      assert.equal(await page.locator("#events-" + field).inputValue(), date);
    assert.equal(
      await page
        .locator("#events-advanced[open] .events-regions[open]")
        .count(),
      1,
    );
  };
  await check("2028-02-29");
  await page.goBack();
  assert.equal(page.url(), before);
  await check("2028-02-29");
  await page.goForward();
  assert.equal(page.url(), before + "#events-heading");
  await check("2028-02-29");
  await page.reload();
  await check("2028-02-29");
  await page.clock.setFixedTime(new Date("2028-02-29T16:00:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await check("2028-03-01");
  assert.equal(new URL(page.url()).hash, "#events-heading");
}

async function checkPastScope(page) {
  // 复用已验证的场次，固定在原定日期之后。用显式“全部”建立对照，逐份核对实际下载。
  await page.clock.setFixedTime(new Date("2028-03-02T04:00:00Z"));
  const base = origin + "/events.html";
  const { hash } = new URL(urls[0]);
  const list = () =>
    page
      .locator("#events-list > .events-entry")
      .evaluateAll((nodes) => nodes.map((node) => node.id));
  await page.goto(base + "?period=all");
  const expected = await list();
  assert.ok(expected.includes(hash.slice(1)));
  const check = async (href) => {
    assert.equal(page.url(), href);
    assert.equal(
      await page
        .locator('button[data-period="all"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.deepEqual(await list(), expected);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#events-export").click(),
    ]);
    const chunks = [];
    try {
      const stream = await download.createReadStream();
      for await (const chunk of stream) chunks.push(chunk);
    } finally {
      await download.delete();
    }
    const ics = Buffer.concat(chunks).toString("utf8").replace(/\r\n /gu, "");
    assert.deepEqual(
      ics.match(/^UID:.+$/gmu),
      expected.map((id) => "UID:" + id + "@idol-events.local"),
    );
  };
  for (const link of [base + hash, base + "?event=" + hash.slice(1)]) {
    await page.goto(link);
    await page.locator(hash + " .events-detail[open]").waitFor();
    await check(link);
    const heading = link.split("#")[0] + "#events-heading";
    await page.locator('a.skip-link[href="#events-heading"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(heading);
    await check(heading);
    await page.goBack();
    await check(link);
    await page.goForward();
    await check(heading);
    await page.reload();
    await check(heading);
    await page.locator('button[data-period="upcoming"]').click();
    assert.equal(
      await page
        .locator('button[data-period="upcoming"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    await page.goBack();
    await check(heading);
  }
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
  for (const mode of ["disabled", "blocked", "retry", "independent"]) {
    const independent = mode === "independent";
    const canRetry = mode === "retry" || independent;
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
          (independent
            ? pathname !== "/assets/discover.js"
            : !recover &&
              (mode !== "retry" || pathname !== "/assets/metrics.js"))
        )
          return route.abort();
        if (request.isNavigationRequest()) documents++;
        const type = script
          ? "application/javascript"
          : pathname.endsWith(".css")
            ? "text/css"
            : "text/html";
        let body = files.get(pathname);
        // 发现脚本可用，导航一直被拦截。首份旧网页缺少挂载节点，刷新后再提供完整页面。
        if (independent && !recover && pathname === "/discover.html")
          body = body
            .toString("utf8")
            .replace('id="discover-city-list"', 'id="missing-city-list"');
        return route.fulfill({
          body,
          contentType: type + "; charset=utf-8",
        });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      for (const url of independent ? [urls[1]] : urls) {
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
        assert.equal(await help.locator('a[href=""]').count(), 0);
        assert.equal(await retry.isVisible(), canRetry);
        assert.equal(await hint.isVisible(), !canRetry);
        if (independent)
          assert.match(
            await page.locator("#discover-event-status").textContent(),
            /页面内容不完整/u,
          );
        assert.ok(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        );
        if (canRetry) {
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
      if (mode === "retry") {
        await checkHeading(page);
        await checkPastScope(page);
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
    console.log(
      "静态与独立入口重试、日程标题历史与 ICS 成员、跨月快选、320–375px 月历控件与搜索复验通过",
    );
  } finally {
    await browser.close();
  }
}
