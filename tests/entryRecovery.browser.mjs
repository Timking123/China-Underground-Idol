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

// Chromium 的同文档回退有时先完成 goBack，再通知 Playwright 地址变化。
// 先监听精确目标，再核对同一帧中的文档和历史条目，不能只凭原地址或某个现成控件判定。
async function traverse(page, direction, href) {
  await Promise.all([
    page.waitForURL((url) => url.href === href),
    page[direction](),
  ]);
  const entry = await page.evaluate(() => [
    document.location.href,
    window.history.state?.eventsView?.url,
  ]);
  assert.deepEqual(entry, [href, href]);
}

async function checkHeading(page) {
  // 跨闰日和月末，不依赖当天是否有演出。只通过键盘激活页首跳转链接。
  await page.clock.setFixedTime(new Date("2028-02-29T15:59:59Z"));
  await page.goto(origin + "/events.html");
  await page.locator("#events-today").click();
  await page.locator("#events-month-view").click();
  await page.locator("#events-advanced > summary").click();
  await page.locator(".events-regions > summary").click();
  const before = await page.evaluate(() => document.location.href);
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
  await traverse(page, "goBack", before);
  assert.equal(page.url(), before);
  await check("2028-02-29");
  await traverse(page, "goForward", before + "#events-heading");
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
  const check = async (href, period = "all", ids = expected) => {
    assert.equal(page.url(), href);
    assert.equal(
      await page
        .locator('button[data-period="' + period + '"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.deepEqual(await list(), ids);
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
      ids.map((id) => "UID:" + id + "@idol-events.local"),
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
    await traverse(page, "goBack", link);
    await check(link);
    await traverse(page, "goForward", heading);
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
    await traverse(page, "goBack", heading);
    await check(heading);
  }

  // 从当前构建选一个有明确结束点且后续仍有演出的样本。以同一时刻显式近期作下载对照。
  const sample = await page
    .locator("#events-list > .events-entry")
    .evaluateAll((nodes) => {
      const last = nodes.at(-1).querySelector("time").dateTime;
      for (const node of nodes) {
        const date = node.querySelector("time").dateTime;
        const term = [...node.querySelectorAll(".events-facts dt")].find(
          (dt) => dt.textContent === "结束",
        );
        const time =
          term?.nextElementSibling?.textContent.match(/^\d\d:\d\d/u)?.[0];
        if (time && date < last)
          return {
            id: node.id,
            end: Date.parse(date + "T" + time + ":00+08:00"),
          };
      }
    });
  assert.ok(sample && Number.isFinite(sample.end));
  await page.clock.setFixedTime(new Date(sample.end));
  await page.goto(base + "?period=upcoming");
  const remaining = await list();
  assert.ok(remaining.length && !remaining.includes(sample.id));
  for (const link of [base + "#" + sample.id, base + "?event=" + sample.id]) {
    await page.clock.setFixedTime(new Date(sample.end - 1000));
    await page.goto(link);
    assert.ok((await list()).includes(sample.id));
    const heading = link.split("#")[0] + "#events-heading";
    await page.locator('a.skip-link[href="#events-heading"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(heading);
    await page.clock.setFixedTime(new Date(sample.end));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await traverse(page, "goBack", link);
    await check(link, "upcoming", remaining);
    await page.locator("#events-linked #" + sample.id).waitFor();
    await page.reload();
    await check(link, "upcoming", remaining);
    await traverse(page, "goForward", heading);
    await check(heading, "upcoming", remaining);
  }
}

// 预期从本次构建的公开名录读取，恢复不能依赖可选的历史图。
function mapExpectation(source) {
  const payload =
    /^\s*window\.IDOL_GROUPS_DATA\s*=\s*(\{[\s\S]*\})\s*;?\s*$/u.exec(
      source,
    )?.[1];
  assert.ok(payload, "缺少正式名录赋值");
  const { schemaVersion, groups } = JSON.parse(payload);
  assert.equal(schemaVersion, "idol-catalog-v1");
  const ids = groups.map((g) => g.id).sort();
  assert.equal(new Set(ids).size, ids.length, "名录 ID 重复");
  const target = groups.find((g) => g.id === "g303");
  assert.ok(target, "名录缺少深链样本 g303");
  return { ids, target };
}

function verifyRestoredMap(actual, expected, mode) {
  const { ids, target } = expected;
  assert.deepEqual(actual.ids, ids, mode + " 恢复后图位不齐或重复");
  assert.equal(actual.visible, ids.length, mode + " 全档案应全部可见");
  assert.equal(actual.all, "true", mode + " 应处于全档案范围");
  assert.deepEqual(actual.selected, [target.id], mode + " 深链选中项");
  assert.deepEqual(actual.current, [target.id], mode + " 无障碍当前项");
  assert.equal(actual.name, target.name, mode + " 深链详情");
  assert.equal(actual.status, target.status, mode + " 深链状态");
  assert.equal(
    actual.href,
    "group.html?group=" + target.id,
    mode + " 深链档案地址",
  );
  assert.equal(
    actual.notice,
    `已定位 ${target.name}。当前显示 ${ids.length} / ${ids.length} 份档案。`,
    mode + " 深链提示",
  );
}

async function checkMapRecovery(browser) {
  const files = new Map();
  for (const name of [
    "index.html",
    "app.css",
    "styles/site.css",
    "assets/metrics.js",
    "assets/site.js",
    "assets/groups-data.js",
    "app.js",
  ])
    files.set("/" + name, await readFile(new URL(name, root)));
  const dataPath = "/assets/groups-data.js";
  const expected = mapExpectation(files.get(dataPath).toString("utf8"));
  const url = origin + "/index.html?group=g303#map-heading";
  for (const [mode, width, scripts, retry] of [
    ["disabled", 320, [], false],
    ["blocked", 1440, [], false],
    [
      "missing-script",
      375,
      ["/assets/metrics.js", dataPath, "/assets/site.js"],
      true,
    ],
    [
      "missing-data",
      320,
      ["/assets/metrics.js", "/assets/site.js", "/app.js"],
      true,
    ],
    ["stale-history", 375, ["/assets/metrics.js", dataPath, "/app.js"], true],
    ["missing-app", 1440, ["/assets/site.js"], true],
    ["only-nav", 320, ["/assets/metrics.js"], true],
    ["only-app", 375, ["/app.js"], false],
    ["stale-cache", 320, ["/assets/metrics.js", "/app.js"], true],
  ]) {
    const context = await browser.newContext({
      javaScriptEnabled: mode !== "disabled",
      serviceWorkers: "block",
      locale: "zh-CN",
      viewport: { width, height: 740 },
      reducedMotion: "reduce",
      extraHTTPHeaders: { DNT: "1" },
    });
    try {
      let recovered = false;
      let navigations = 0;
      const writes = [];
      const errors = [];
      const scriptsSeen = [[], []];
      await context.addInitScript(() =>
        Object.defineProperty(navigator, "doNotTrack", { value: "1" }),
      );
      await context.route("**/*", (route) => {
        const request = route.request();
        const { origin: host, pathname, search } = new URL(request.url());
        if (host === origin && pathname.endsWith(".js"))
          scriptsSeen[Number(recovered)].push(pathname);
        if (request.method() !== "GET") writes.push(request.method());
        if (
          host !== origin ||
          !files.has(pathname) ||
          request.method() !== "GET"
        )
          return route.abort();
        const script = pathname.endsWith(".js");
        if (script && !recovered && !scripts.includes(pathname))
          return route.abort();
        // 旧缓存误返历史图时，不能冒充全国图或抢占恢复入口。
        if (mode === "stale-history" && !recovered && pathname === dataPath)
          return route.fulfill({
            contentType: "application/javascript; charset=utf-8",
            body: 'window.IDOL_MAP_DATA={groups:[{id:"g303",name:"历史缓存"}]};',
          });
        // 旧脚本在缺少图表数据时会覆盖整个页面，旧样式不会隐藏失效控件。
        if (mode === "stale-cache" && (!search || search === "?v=nation1")) {
          if (pathname === "/app.js")
            return route.fulfill({
              contentType: "application/javascript",
              body: 'if (!window.IDOL_MAP_DATA) document.body.textContent = "旧脚本";',
            });
          if (pathname === "/styles/site.css")
            return route.fulfill({ contentType: "text/css", body: "" });
        }
        if (request.isNavigationRequest()) navigations++;
        return route.fulfill({
          body: files.get(pathname),
          contentType:
            (script
              ? "application/javascript"
              : pathname.endsWith(".css")
                ? "text/css"
                : "text/html") + "; charset=utf-8",
        });
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(url);
      const help = page.locator("#map-loading-help");
      assert.equal(
        await page.locator(".idol-node").count(),
        0,
        mode + " 缺失时不能展示历史子集",
      );
      if (mode !== "disabled") {
        assert.ok(scriptsSeen[0].includes(dataPath), mode + " 未请求名录");
        assert.ok(scriptsSeen[0].includes("/app.js"), mode + " 未请求应用脚本");
      }
      assert.equal(await help.isVisible(), true, mode);
      assert.equal(await page.locator(".site-nav").isVisible(), true);
      assert.equal(
        await page.locator(".icp-link").innerText(),
        "粤ICP备2026186202号-2",
      );
      assert.equal(await page.locator(".icp-link").isVisible(), true);
      assert.deepEqual(
        await help
          .locator("a")
          .evaluateAll((links) =>
            links.map((link) => link.getAttribute("href")),
          ),
        ["groups/index.html", "events/index.html", "guide.html"],
      );
      for (const selector of [
        ".topbar-controls",
        ".chart-tools",
        ".chart-frame",
        "#detail-panel",
      ])
        assert.equal(
          await page.locator(selector).isVisible(),
          false,
          mode + selector,
        );
      assert.ok(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
        mode,
      );
      const button = help.locator("button[data-entry-reload]");
      assert.equal(await button.isVisible(), retry, mode);
      assert.equal(await help.locator("[data-entry-hint]").isVisible(), !retry);
      if (retry) {
        const box = await button.boundingBox();
        assert.ok(box && box.width >= 44 && box.height >= 44);
        recovered = true;
        await button.focus();
        await Promise.all([
          page.waitForEvent("load"),
          page.keyboard.press("Enter"),
        ]);
      } else if (mode !== "disabled") {
        // 没有独立重试脚本时，按照静态提示使用浏览器刷新同一条深链。
        recovered = true;
        await page.reload();
      }
      if (recovered) {
        await help.waitFor({ state: "detached", timeout: 5000 });
        await page.locator("#group-link-status").waitFor({ timeout: 5000 });
        assert.ok(
          scriptsSeen[1].includes(dataPath),
          mode + " 恢复时未加载名录",
        );
        const actual = await page.evaluate(() => {
          const nodes = [...document.querySelectorAll(".idol-node")];
          const text = (sel) => document.querySelector(sel).textContent.trim();
          return {
            ids: nodes.map((node) => node.dataset.id).sort(),
            visible: nodes.filter((node) => {
              const style = document.defaultView.getComputedStyle(node);
              return (
                !node.classList.contains("is-filtered") &&
                style.display !== "none" &&
                style.visibility !== "hidden"
              );
            }).length,
            all: document
              .querySelector('[data-scope="all"]')
              .getAttribute("aria-pressed"),
            selected: nodes
              .filter((node) => node.classList.contains("is-selected"))
              .map((node) => node.dataset.id),
            current: nodes
              .filter((node) => node.getAttribute("aria-current") === "true")
              .map((node) => node.dataset.id),
            name: text("#detail-name"),
            status: text("#detail-status"),
            href: document
              .querySelector("#group-profile-link")
              .getAttribute("href"),
            notice: text("#group-link-status"),
          };
        });
        verifyRestoredMap(actual, expected, mode);
        assert.equal(await page.locator("#idol-search").isVisible(), true);
        assert.equal(await page.locator("#idol-map").isVisible(), true);
      }
      assert.equal(page.url(), url);
      assert.equal(navigations, recovered ? 2 : 1);
      assert.ok(
        !scriptsSeen.flat().includes("/data.js"),
        mode + " 首屏与恢复不应依赖历史图",
      );
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
}

// 先呈现静态入口，再放行实际脚本；兼顾正在读档案、深链和正在打字三种情况。
async function checkDelayedEntry(browser, files) {
  for (const [url, action, focus] of [
    [urls[0], "help", new URL(urls[0]).hash],
    [origin + "/events.html", "skip", ".skip-link"],
    [origin + "/discover.html", "skip", ".skip-link"],
    [origin + "/discover.html", "search", "#discover-query"],
    [origin + "/groups.html", "group-ready", "#groups-heading"],
    [
      origin + "/groups.html",
      "group-failed",
      '#groups-results a[href="groups/index.html"]',
    ],
    [origin + "/groups.html", "group-nav", ".skip-link"],
  ]) {
    const context = await browser.newContext({
      serviceWorkers: "block",
      locale: "zh-CN",
      reducedMotion: "reduce",
      viewport: { width: 1440, height: 900 },
    });
    const gate = Promise.withResolvers();
    try {
      await context.route("**/*", async (route) => {
        const req = route.request();
        const { origin: host, pathname } = new URL(req.url());
        if (host !== origin || !files.has(pathname) || req.method() !== "GET")
          return route.abort();
        const script = pathname.endsWith(".js");
        if (script) await gate.promise;
        if (action === "group-failed" && pathname === "/assets/groups-data.js")
          return route.abort();
        await route.fulfill({
          contentType:
            (script
              ? "application/javascript"
              : pathname.endsWith(".css")
                ? "text/css"
                : "text/html") + "; charset=utf-8",
          body: files.get(pathname),
        });
      });
      const p = await context.newPage();
      p.setDefaultTimeout(6000);
      await p.goto(url, { waitUntil: "commit" });
      if (action.startsWith("group-")) {
        const link = p.locator(".groups-loading a");
        await link.waitFor();
        const before = action === "group-nav" ? p.locator(".skip-link") : link;
        await before.focus();
        assert.equal(
          await before.evaluate((el) => document.activeElement === el),
          true,
        );
        gate.resolve();
        await p.waitForLoadState("load");
        await link.waitFor({ state: "detached" });
        assert.equal(await p.locator(focus + ":focus").count(), 1, action);
        continue;
      }
      await p.locator("main > .site-fallback").waitFor();
      const top = () =>
        p
          .locator("h1")
          .evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
      const y = await top();
      await p.keyboard.press("Tab");
      assert.equal(
        await p.locator(".entry-archive-skip:focus").count(),
        1,
        url,
      );
      if (action === "help")
        await p.locator(".site-fallback a").first().focus();
      if (action === "search") await p.locator("#discover-query").fill("深圳");
      gate.resolve();
      await p.waitForLoadState("load");
      await p.locator("main > .site-fallback").waitFor({ state: "detached" });
      assert.equal(p.url(), url);
      assert.ok(Math.abs((await top()) - y) <= 1, "静态入口不应推挤标题");
      assert.equal(
        await p.locator(focus + ":focus").count(),
        1,
        action + " " + url,
      );
      if (action === "search")
        assert.equal(await p.locator("#discover-query").inputValue(), "深圳");
    } finally {
      gate.resolve();
      await context.close();
    }
  }
}

export async function runEntryRecovery(browser) {
  await checkMapRecovery(browser);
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
    "groups.html",
    "styles/groups.css",
    "assets/groups-data.js",
    "assets/groups.js",
    "assets/metrics.js",
  ])
    files.set("/" + name, await readFile(new URL(name, root)));
  await checkDelayedEntry(browser, files);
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
        assert.equal(await page.locator("main > .site-fallback").count(), 1);
        assert.equal(
          await page.locator(".entry-archive-skip").isVisible(),
          true,
        );
        const headerY = await page
          .locator("h1")
          .evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
        if (url === urls[0]) {
          assert.equal(await page.locator("#events-query").isVisible(), false);
        } else {
          assert.equal(await page.locator("#discover-query").isVisible(), true);
          // 静态入口保留原生搜索，其余区域不应短暂露出空列表或重复标题。
          if (await page.locator("#discover-event-status > a").count()) {
            const otherSections = await page
              .locator(".discover-groups > :not(.discover-search)")
              .evaluateAll((items) =>
                items.map((item) => globalThis.getComputedStyle(item).display),
              );
            assert.ok(otherSections.length >= 4);
            assert.ok(otherSections.every((display) => display === "none"));
          }
          assert.equal(
            await page.locator(".discover-search").getAttribute("action"),
            "groups.html",
          );
          if (independent)
            assert.equal(
              await page.locator("#discover-event-status").isVisible(),
              true,
            );
        }
        assert.equal(
          await page.locator(".entry-archive-skip").getAttribute("href"),
          "events/index.html",
        );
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
          assert.equal(
            await page.locator(".entry-archive-skip").isVisible(),
            false,
          );
          assert.equal(
            await page
              .locator(".skip-link:not(.entry-archive-skip)")
              .isVisible(),
            true,
          );
          const loadedY = await page
            .locator("h1")
            .evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
          assert.ok(
            Math.abs(headerY - loadedY) <= 1,
            "重试前后标题位置应保持稳定",
          );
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
      "风格图深链、静态与独立入口重试、日程标题历史与 ICS 成员、跨月快选、320–375px 月历控件与搜索复验通过",
    );
  } finally {
    await browser.close();
  }
}
