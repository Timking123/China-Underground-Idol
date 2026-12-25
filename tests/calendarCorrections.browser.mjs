import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createFeedRevision } from "../scripts/generateSubscriptions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const base = "https://calendar.invalid/";
const read = (name) => readFile(path.join(root, name));
const eventId = "e-weibo-5379620166701777";
const images = path.join(root, ".build/calendar-browser");
const source = {
  kind: "organizer",
  publisher: "主办方",
  label: "原文",
  url: "https://example.org/notice",
  observedAt: "2026-12-20T09:00:00Z",
};
const first = { groupId: "g173", name: "甲团" };
const second = { groupId: "g148", name: "乙团" };
const initial = "2026-12-20T10:00:00Z";
const edited = "2026-12-22T17:01:02Z";
function fixtures() {
  const rows = [
    "move",
    "exit",
    "bind",
    "late",
    "cancel",
    "withdraw",
    "sold",
    "rename",
  ].map((key) => ({
    id: "e-test-" + key,
    title: "试演 " + key,
    date: "2026-12-27",
    province: "广东",
    city: "深圳",
    status: "scheduled",
    venue: "原场馆",
    address: "原地址",
    opensAt: "18:00",
    startsAt: "19:00",
    endsAt: null,
    performers: [first, second],
    notes: "",
    poster: null,
    sources: [source],
  }));
  const before = createFeedRevision({
    events: { events: rows },
    recordedAt: initial,
    reason: "原始场次",
  });
  const current = rows
    .filter((row) => row.id !== "e-test-withdraw")
    .map((row) => ({
      ...row,
      ...{
        "e-test-move": {
          date: "2027-01-01",
          city: "广州",
          venue: "新场馆",
          address: null,
          opensAt: null,
          startsAt: "00:01",
        },
        "e-test-exit": {
          performers: [second],
          notes: "主办公告甲团退出，整场照常。",
        },
        "e-test-bind": { performers: [{ ...first, groupId: null }, second] },
        "e-test-late": { status: "postponed" },
        "e-test-cancel": { status: "cancelled" },
        "e-test-sold": { notes: "票务已售罄。" },
        "e-test-rename": {
          performers: [{ ...first, name: "甲团新名" }, second],
        },
      }[row.id],
    }));
  const events = {
    schemaVersion: "idol-events-v1",
    coverage: "partial",
    updatedAt: edited,
    events: current,
  };
  const { state, history } = createFeedRevision({
    events,
    previousState: before.state,
    previousUpdates: before.history,
    recordedAt: edited,
    reason: "按主办公告更正 <img src=x onerror=alert(1)>",
  });
  return {
    "events.v1.json": events,
    "event-verifications.v1.json": {
      schemaVersion: "idol-event-verifications-v1",
      updatedAt: edited,
      coverage: "partial",
      records: [],
    },
    "feed-state.v1.json": state,
    "updates.v1.json": history,
  };
}

async function bundle(name, inputs) {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ["src/" + name + "/page.ts"],
    write: false,
    bundle: true,
    minify: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    charset: "utf8",
    plugins: inputs
      ? [
          {
            name: "calendar-scenarios",
            setup(builder) {
              builder.onLoad({ filter: /\.v1\.json$/ }, (args) => {
                const data = inputs[path.basename(args.path)];
                return data
                  ? { loader: "json", contents: JSON.stringify(data) }
                  : undefined;
              });
            },
          },
        ]
      : [],
  });
  return Buffer.from(outputFiles[0].contents);
}

async function downloadText(page, selector) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(selector).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  await download.delete();
  return Buffer.concat(chunks).toString("utf8").replace(/\r\n /gu, "");
}

// 使用无用户资料的独立浏览器上下文，全部资源由本地内存提供。
export async function runCalendarChecks(
  browser,
  { probe = false, screen = false } = {},
) {
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 320, height: 880 },
    timezoneId: "America/Los_Angeles",
    serviceWorkers: "block",
    reducedMotion: "reduce",
    acceptDownloads: true,
  });
  const errors = [];
  const checks = [];
  const check = (ok, label) => {
    assert.ok(ok, label);
    checks.push(label);
  };
  try {
    const assets = new Map();
    for (const name of [
      "events.html",
      "subscriptions.html",
      "app.css",
      "styles/events.css",
      "styles/preferences.css",
      "styles/site.css",
      "styles/subscriptions.css",
      "assets/groups-data.js",
    ])
      assets.set(name, await read(name));
    assets.set("assets/metrics.js", "");
    assets.set("assets/events.js", await bundle("events"));
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin + "/" !== base) {
        errors.push("意外外部资源请求");
        return route.abort();
      }
      const name = url.pathname.slice(1);
      if (!assets.has(name)) return route.fulfill({ status: 404, body: "" });
      const type = name.endsWith(".html")
        ? "text/html"
        : name.endsWith(".css")
          ? "text/css"
          : "application/javascript";
      return route.fulfill({
        body: assets.get(name),
        contentType: type + "; charset=utf-8",
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(15000);
    if (process.argv.includes("--trace")) {
      page.on("response", (response) =>
        console.log(
          "资源",
          new URL(response.url()).pathname,
          response.status(),
        ),
      );
      page.on("pageerror", (error) => console.log("页面异常", error.message));
      page.on("requestfailed", (request) =>
        console.log(
          "资源未载入",
          new URL(request.url()).pathname,
          request.failure()?.errorText,
        ),
      );
    }
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", async (dialog) => {
      errors.push("意外弹窗");
      await dialog.dismiss();
    });
    await page.clock.setFixedTime(new Date("2026-12-25T16:05:00Z"));
    const go = async (query = "") => {
      await page.goto(base + "events.html" + query);
    };
    const at = (selector) => page.locator(selector);
    const fits = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
    const capture = async (name) => {
      if (screen) {
        await mkdir(images, { recursive: true });
        await page.screenshot({ path: path.join(images, name + ".png") });
      }
    };
    await go("?city=深圳&from=2026-12-26&to=2026-12-27#" + eventId);
    const card = at("#" + eventId);
    await card.locator(".events-detail-body").waitFor();
    check(
      (await fits()) &&
        (await card.locator(".events-primary-source a").isVisible()),
      "320px 原始官宣与深链可达",
    );
    const fields = await card
      .locator("a.events-correct")
      .evaluateAll((nodes) =>
        nodes
          .map((node) => new URL(node.href).searchParams)
          .map((p) => [p.get("kind"), p.get("id"), p.get("field")]),
      );
    assert.deepEqual(fields.map((row) => row[2]).sort(), [
      "address",
      "date",
      "endsAt",
      "opensAt",
      "performers",
      "startsAt",
      "status",
      "venue",
    ]);
    check(
      fields.every(([kind, id]) => kind === "event" && id === eventId),
      "八个纠错链接带场次和字段",
    );
    await capture("detail-320");
    const trip = card.locator("button[data-trip-id]");
    await trip.click();
    check(
      (await trip.getAttribute("aria-pressed")) === "true" &&
        (await card
          .locator('.trip-feedback a[href="favorites.html#trips"]')
          .isVisible()),
      "准备去已写入本机清单",
    );
    await at("#events-weekend").click();
    check(
      (await trip.getAttribute("aria-pressed")) === "true" &&
        (await at("#events-list article").count()) === 2,
      "跨时区按中国周末重绘后仍可取消标记",
    );
    await trip.click();
    assert.equal(await trip.getAttribute("aria-pressed"), "false");
    await go("?city=未收录市&event=" + eventId);
    check(
      (await at("#events-linked #" + eventId).count()) === 1 &&
        (await at("#events-list article").count()) === 0 &&
        (await at("#events-export").isDisabled()),
      "冲突深链可读且不扩大下载范围",
    );
    await at("#events-query").fill("深圳");
    await at("#events-query").press("Enter");
    check(
      (await at("#events-city-shortcut").inputValue()) === "未收录市" &&
        (await at("#events-list article").count()) === 0,
      "未知城市跨表单提交保留",
    );
    check(
      await at(
        '.events-verification-intro a[href="favorites.html#trips"]',
      ).isVisible(),
      "手机空结果页仍可打开准备去清单",
    );
    if (probe) {
      assert.deepEqual(errors, []);
      return { checks, errors };
    }
    await go("?city=" + "超".repeat(65));
    check(
      (await at("#events-list article").count()) === 0 &&
        (await at("#events-export").isDisabled()) &&
        (await at("#events-empty-reset").isVisible()),
      "超限地区不展示全国，可主动清除",
    );
    await at("#events-empty-reset").click();
    check((await at("#events-list article").count()) > 0, "主动清除后恢复近期");
    assets.set("assets/subscriptions.js", await bundle("subscriptions"));
    await go("?city=深圳&period=all");
    await at("#events-month-view").click();
    await at('button[data-date="2026-12-27"]').click();
    await card.locator("summary").click();
    const jump = card.locator(
      '.events-detail-body a[href^="subscriptions.html"]',
    );
    await jump.scrollIntoViewIfNeeded();
    const position = await page.evaluate(() => window.scrollY);
    await jump.click();
    await at("#feed-range").waitFor();
    assert.equal(await at("#feed-range").inputValue(), "深圳");
    await page.goBack();
    await card.locator(".events-detail-body").waitFor();
    await page.waitForFunction(
      (y) => Math.abs(window.scrollY - y) < 6,
      position,
    );
    check(
      (await at('button[data-date="2026-12-27"]').getAttribute(
        "aria-pressed",
      )) === "true" &&
        (await at("#events-city-shortcut").inputValue()) === "深圳",
      "跨页返回还原城市、月历、选日、展开详情和列表位置",
    );
    await at("#events-today").click();
    await page.goBack();
    check(
      (await at('button[data-date="2026-12-27"]').getAttribute(
        "aria-pressed",
      )) === "true" &&
        (await at("#events-month-view").getAttribute("aria-pressed")) ===
          "true",
      "同页后退还原筛选前视图",
    );
    await go("?city=深圳&from=2026-12-27&to=2026-12-27");
    const file = await downloadText(page, "#events-export");
    check(
      file.includes("UID:" + eventId + "@idol-events.local") &&
        file.includes("SEQUENCE:0") &&
        file.includes("手动导入不会自动更新") &&
        file.includes("DTSTART:20261227T040000Z"),
      "真实筛选下载含稳定 UID、修订号、UTC 开演和静态提醒",
    );
    for (const width of [320, 375, 768, 1440]) {
      await page.setViewportSize({ width, height: 880 });
      await go("?city=深圳&period=all#" + eventId);
      await card.locator(".events-detail-body").waitFor();
      check(await fits(), width + "px 真数据详情无横向溢出");
      if (width === 1440) await capture("detail-1440");
      await at("#events-advanced summary").first().click();
      await at(".events-regions summary").click();
      await at("#events-month-view").click();
      check(await fits(), width + "px 月历与多选无横向溢出");
      await page.goto(base + "subscriptions.html?city=未收录市");
      assert.equal(await at("#feed-range").inputValue(), "");
      await page.reload();
      check(
        (await fits()) &&
          (await at("#feed-download").isDisabled()) &&
          (await at("#feeds-load-state").isVisible()),
        width + "px 未收录订阅刷新不误选",
      );
    }

    const inputs = fixtures();
    assets.set("assets/events.js", await bundle("events", inputs));
    assets.set(
      "assets/subscriptions.js",
      await bundle("subscriptions", inputs),
    );
    await page.setViewportSize({ width: 320, height: 880 });
    await go("?period=all#e-test-move");
    await at("#e-test-move .events-detail-body").waitFor();
    const text = (selector) => at(selector).innerText();
    check(
      (await text("#e-test-move .events-change")).includes("原场馆 → 新场馆") &&
        (await fits()),
      "改场与改期前后值优先显示",
    );
    await capture("move-320");
    for (const [key, expected] of [
      ["exit", "阵容移除"],
      ["bind", "档案关联更正"],
      ["late", "延期未定"],
      ["cancel", "整场已取消"],
      ["rename", "团名更新"],
    ]) {
      check(
        (await text("#e-test-" + key + " .events-change")).includes(expected),
        "区别显示" + expected,
      );
    }
    for (const key of ["late", "cancel"])
      assert.ok(
        await at("#e-test-" + key + " button[data-trip-id]").isDisabled(),
      );
    check(
      (await text("#e-test-sold .events-change")).includes("票务已售罄") &&
        (await at("#e-test-sold [data-status=scheduled]").count()) === 1,
      "售罄保持计划举行",
    );
    check(
      (await text("#e-test-exit .events-change")).includes("甲团退出") &&
        (await at("#e-test-exit [data-status=scheduled]").count()) === 1,
      "单团退出保留公告与其他出演者",
    );
    assert.equal(await at(".events-change img").count(), 0);
    await go("?event=e-test-withdraw");
    check(
      (await text("#events-linked")).includes("资料已撤下") &&
        (await at("#events-linked button").count()) === 0,
      "旧日历链接显示撤下记录而非继续推荐",
    );
    await go("?city=广州&period=all");
    const moved = await downloadText(page, "#events-export");
    check(
      moved.includes("SEQUENCE:1") &&
        moved.includes("原场馆 → 新场馆") &&
        moved.includes("DTSTART:20261231T160100Z"),
      "静态单场修订下载",
    );
    await page.goto(base + "subscriptions.html?city=深圳");
    await at("#feed-corrections summary").click();
    check(
      (await fits()) &&
        (await text("#feed-correction-list")).includes("已不在原城市"),
      "旧城市仍可读修订",
    );
    await capture("subscription-320");
    await at("#feed-type").selectOption("group");
    await at("#feed-range").selectOption("g173");
    const feed = await downloadText(page, "#feed-download");
    check(
      feed.includes("该团已不在当前关联阵容") &&
        feed.includes("UID:e-test-withdraw@idol-events.local") &&
        feed.includes("STATUS:CANCELLED") &&
        feed.includes("档案关联更正"),
      "真实订阅下载区分旧关联、撤回与取消",
    );
    await at("#feed-range").selectOption("g148");
    await page.goBack();
    check(
      (await at("#feed-range").inputValue()) === "g173",
      "订阅后退恢复团体",
    );
    await at("#feed-following").check();
    assert.ok(await at("#feed-download").isDisabled());
    await at("#feed-following").uncheck();
    check(
      (await at("#feed-range").inputValue()) === "g173",
      "取消关注筛选恢复指定范围",
    );
    assets.set(
      "assets/events.js",
      await bundle("events", {
        ...inputs,
        "updates.v1.json": { invalid: true },
      }),
    );
    await go("?period=all");
    check(
      (await at("#events-revision-warning").isVisible()) &&
        (await at("#events-export").isDisabled()) &&
        (await at("#events-list article").count()) === 7,
      "修订损坏时保留主档和来源、禁止误导下载",
    );
    assets.set(
      "assets/subscriptions.js",
      await bundle("subscriptions", {
        ...inputs,
        "updates.v1.json": { ...inputs["updates.v1.json"], entries: [] },
      }),
    );
    await page.goto(base + "subscriptions.html?city=深圳");
    check(
      (await at("#feeds-workspace").isHidden()) &&
        (await text("#feeds-load-state")).includes("读取失败"),
      "旧更新记录搭配新台账时停用订阅",
    );
    assert.deepEqual(errors, []);
    return { checks, errors };
  } finally {
    await context.close();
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
    args: ["--disable-gpu", "--disable-background-networking"],
  });
  try {
    console.log(browser.version());
    const result = await runCalendarChecks(browser, {
      probe: process.argv.includes("--probe"),
      screen: process.argv.includes("--screen"),
    });
    console.log(result);
  } finally {
    await browser.close();
  }
}
