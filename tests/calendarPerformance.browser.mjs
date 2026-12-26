import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

// 用法：node tests/calendarPerformance.browser.mjs 旧版events.js 新版events.js [轮数] [同版站点目录]
// 每次新建空上下文，交换先后次序。只比较本机相同资源与浏览器，不能外推到公网。
const [, , before, after, count = "5", root = "."] = process.argv;
assert.ok(
  before && after && Number.isInteger(+count) && +count >= 1 && +count <= 10,
);
const origin = "https://calendar.invalid";
const files = new Map();
for (const name of [
  "events.html",
  "app.css",
  "styles/events.css",
  "styles/preferences.css",
  "styles/site.css",
  "assets/groups-data.js",
  "assets/metrics.js",
]) {
  files.set("/" + name, await readFile(path.join(root, name)));
}
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const gzip = (bytes) => gzipSync(bytes, { level: 9 }).length;
const rest = [...files.values()].reduce((total, b) => total + gzip(b), 0);
const scripts = [await readFile(before), await readFile(after)];
const samples = [[], []];
const expected = JSON.parse(
  await readFile(path.join(root, "data/events.v1.json"), "utf8"),
).events;
const shanghai = expected
  .filter((row) => ["上海", "上海市"].includes(row.city))
  .map((row) => row.id)
  .sort();
assert.ok(shanghai.length);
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
const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
let reference;
async function measure(i, round) {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    const errors = [];
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const bytes =
        url.pathname === "/assets/events.js"
          ? scripts[i]
          : files.get(url.pathname);
      if (!bytes) return route.fulfill({ status: 204, body: "" });
      return route.fulfill({
        body: bytes,
        contentType:
          (url.pathname.endsWith(".js")
            ? "text/javascript"
            : url.pathname.endsWith(".css")
              ? "text/css"
              : "text/html") + "; charset=utf-8",
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => errors.push(e.message));
    // 全部日期与下载版本不依赖当前时间。保留浏览器原生导航计时，避免虚拟时钟替换 performance。
    await page.addInitScript(() =>
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          window.eventsReadyTime = performance.now();
        },
        { once: true },
      ),
    );
    await page.goto(origin + "/events.html?period=all");
    await page.locator("#events-list article").first().waitFor();
    const result = await page.evaluate(async () => {
      const list = document.getElementById("events-list");
      const ready = window.eventsReadyTime;
      if (!(ready > 0)) throw new Error("缺少演出页冷启动时间");
      const all = list.childElementCount;
      const elements = list.querySelectorAll("*").length;
      const selector = document.getElementById("events-city-shortcut");
      selector.value = Array.from(selector.options).find((option) =>
        ["上海", "上海市"].includes(option.value),
      ).value;
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
      const start = performance.now();
      selector.dispatchEvent(new Event("change", { bubbles: true }));
      const filter = performance.now() - start;
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      );
      const painted = performance.now() - start;
      return {
        ready,
        filter,
        painted,
        all,
        elements,
        ids: Array.from(list.children, (node) => node.id).sort(),
        blocked: document.getElementById("events-export").disabled,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    const { all, ids, blocked, overflow, ...times } = result;
    assert.equal(all, expected.length);
    assert.deepEqual(ids, shanghai);
    assert.equal(blocked, false);
    assert.equal(overflow, false);
    if (!round) {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#events-export").click(),
      ]);
      const bytes = await readFile(await download.path());
      assert.equal(bytes.toString().match(/^UID:/gmu)?.length, shanghai.length);
      reference ??= sha(bytes);
      assert.equal(sha(bytes), reference);
      await page.goBack();
      assert.equal(
        await page.locator("#events-list article").count(),
        expected.length,
      );
      const first = expected[0].id;
      await page.goto(origin + "/events.html?period=all#" + first);
      const card = page.locator("#" + first);
      await card.locator(".events-detail-body").waitFor();
      assert.ok(await card.locator(".events-primary-source a").isVisible());
      await card.locator(".events-corrections summary").click();
      await card.locator(".events-correct").first().waitFor();
      assert.equal(await card.locator(".events-correct").count(), 12);
    }
    assert.deepEqual(errors, []);
    samples[i].push(times);
  } finally {
    await context.close();
  }
}
try {
  for (let r = 0; r < +count; r++)
    for (const i of r % 2 ? [1, 0] : [0, 1]) await measure(i, r);
  console.log(
    JSON.stringify(
      {
        version: browser.version(),
        all: expected.length,
        shanghai: shanghai.length,
        download: reference,
        results: scripts.map((bytes, i) => ({
          sha256: sha(bytes),
          bytes: bytes.length,
          gzip: gzip(bytes),
          pageGzip: rest + gzip(bytes),
          medians: Object.fromEntries(
            Object.keys(samples[i][0]).map((key) => [
              key,
              median(samples[i].map((row) => row[key])),
            ]),
          ),
          samples: samples[i],
        })),
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
