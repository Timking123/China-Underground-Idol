import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const base = "https://trip.invalid/";
const read = (name) => readFile(path.join(root, name));
const shenzhen = "e-weibo-5379620166701777";
const guangzhou = "e-weibo-5379645660725811";
const preferences = {
  version: 1,
  city: [],
  group: ["g173"],
  event: [shenzhen, guangzhou],
  activeCity: "深圳",
};
const key = "idol.trips.v1";

async function bundle(entry, globalName, plugins = []) {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    minify: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    charset: "utf8",
    globalName,
    plugins,
  });
  return result.outputFiles[0].text;
}

// 全部由内存路由提供，不向网络提交数据，不复用浏览器身份，不改写发布目录。
export async function runTripChecks(
  browser,
  { probe = false, capture = async () => {} } = {},
) {
  const context = await browser.newContext({
    viewport: { width: 320, height: 860 },
    timezoneId: "America/Los_Angeles",
    locale: "zh-CN",
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  const errors = [];
  const checks = [];
  const check = (ok, message) => {
    assert.ok(ok, message);
    checks.push(message);
  };
  try {
    const assets = new Map();
    for (const file of [
      "favorites.html",
      "app.css",
      "styles/site.css",
      "styles/groups.css",
      "styles/preferences.css",
      "styles/city.css",
      "assets/groups-data.js",
    ])
      assets.set(file, await read(file));
    assets.set("assets/favorites.js", await bundle("src/favorites/page.ts"));
    assets.set("assets/metrics.js", "");
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (!url.startsWith(base)) {
        errors.push("非本地资源请求");
        return route.abort();
      }
      const filename = new URL(url).pathname.slice(1);
      if (/^assets\/media-optimized\/[a-f0-9]+-\d+\.webp$/u.test(filename))
        return route.fulfill({
          body: await read(filename),
          contentType: "image/webp",
        });
      if (!assets.has(filename))
        return route.fulfill({ status: 404, body: "" });
      const contentType = filename.endsWith(".html")
        ? "text/html"
        : filename.endsWith(".css")
          ? "text/css"
          : "application/javascript";
      return route.fulfill({
        body: assets.get(filename),
        contentType: contentType + "; charset=utf-8",
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.setFixedTime(new Date("2026-12-26T01:00:00Z"));
    const go = async () => {
      await page.goto(base + "favorites.html");
      await page.locator('#trip-board[aria-busy="false"]').waitFor();
    };
    const item = (id) => page.locator("#trip-" + id);
    const action = (id) =>
      page.locator('#favorites-events [data-trip-id="' + id + '"]');
    const state = () =>
      page.evaluate((k) => window.localStorage.getItem(k), key);
    const follow = () =>
      page.evaluate(() => window.localStorage.getItem("idol.preferences.v1"));
    const fits = () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <= window.innerWidth &&
          [...document.querySelectorAll("main *,header *,nav *")].every(
            (node) =>
              node.getBoundingClientRect().right <= window.innerWidth + 1,
          ),
      );
    await go();
    check(await fits(), "320 空态无溢出");
    await page.evaluate(
      (data) =>
        window.localStorage.setItem(
          "idol.preferences.v1",
          JSON.stringify(data),
        ),
      preferences,
    );
    await go();
    check(
      (await state()) === null && (await action(shenzhen).isVisible()),
      "历史关注不自动转为行程",
    );
    await action(shenzhen).press("Enter");
    check(
      (await item(shenzhen).isVisible()) &&
        (await item(shenzhen).innerText()).includes("12:00"),
      "键盘选择真实演出，读取整场开演",
    );
    check(
      (await follow()) === JSON.stringify(preferences),
      "写清单不改偏好字节",
    );
    check(await fits(), "320 首场及双按钮无溢出");
    await capture("first", page);
    if (probe) {
      assert.deepEqual(errors, []);
      return { checks, errors };
    }
    await action(guangzhou).click();
    await go();
    check(
      (await item(shenzhen).innerText()).includes("已知时段重叠"),
      "跨城已知时间重叠",
    );
    check(
      (await page.locator('[data-trip-group="soon"] .trip-item').count()) === 2,
      "海外浏览器按北京时间分组",
    );
    const source = item(shenzhen).getByRole("link", { name: /主办原文/ });
    check(
      (await source.getAttribute("rel")) === "noopener noreferrer" &&
        (await source.getAttribute("href")).startsWith("https://"),
      "直接返回本场主办来源",
    );
    const baseline = JSON.parse(await state());
    const old = baseline.trips.find((x) => x.id === shenzhen);
    old.venue = "原场馆";
    old.performers.push({ groupId: "g001", name: "此前关注的团" });
    const changed = JSON.stringify(baseline);
    await page.evaluate(
      ([k, data, p]) => {
        window.localStorage.setItem(k, data);
        window.localStorage.setItem(
          "idol.preferences.v1",
          JSON.stringify({ ...p, group: ["g001"] }),
        );
      },
      [key, changed, preferences],
    );
    await go();
    check(
      (await page.locator(".trip-priority").innerText()).includes("原场馆") &&
        (await page.locator(".trip-priority").innerText()).includes(
          "关注团阵容变动",
        ) &&
        (await item(shenzhen).innerText()).includes("关注团阵容变动") &&
        !(await item(shenzhen).innerText()).includes("整场已取消"),
      "重点改场并列关注团变动，未误报取消",
    );
    check((await state()) === changed, "仅查看未覆盖旧快照");
    for (const width of [320, 375, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      await page.evaluate(() => window.scrollTo(0, 0));
      check(await fits(), width + " 重点变化、来源、分组无横向溢出");
      await capture(String(width), page);
    }
    await page.locator(".trip-priority a").click();
    await item(shenzhen).locator("[data-confirm-trip]").click();
    await go();
    check(
      !(await page.locator(".trip-diff").count()),
      "确认变化并刷新后不再重复提示",
    );
    await page.setViewportSize({ width: 320, height: 860 });
    await page.locator("#trip-backup-link").click();
    check(
      (await page.locator("#trip-export").isVisible()) && (await fits()),
      "320 快捷进入备份，无溢出",
    );
    const downloaded = page.waitForEvent("download");
    await page.locator("#trip-export").click();
    const download = await downloaded;
    const data = await readFile(await download.path());
    check(
      data.toString() === (await state()) &&
        !data.toString().includes("activeCity"),
      "实际下载只含清单快照",
    );
    const upload = async (buffer) => {
      await page.locator("#trip-import").setInputFiles({
        name: "backup.json",
        mimeType: "application/json",
        buffer,
      });
    };
    const before = await state();
    await upload(Buffer.from([0xff, 0xfe]));
    await page
      .locator("#trip-backup-status")
      .getByText(/无法读取/)
      .waitFor();
    check((await state()) === before, "非法编码不改写清单");
    await upload(Buffer.alloc(1024 * 1024 + 1));
    await page.locator("#trip-backup-status").getByText(/超过/).waitFor();
    check((await state()) === before, "超限备份在读取前拒绝");
    await upload(
      Buffer.from(before.replace("青空偶像纪", "<img onerror=alert()>")),
    );
    await page.locator("#trip-backup-status").getByText(/无效/).waitFor();
    check((await state()) === before, "含标签备份原子拒绝");
    await item(shenzhen).locator("button[data-trip-id]").click();
    check(
      !(await item(shenzhen).count()) &&
        (await action(shenzhen).getAttribute("aria-pressed")) === "false",
      "取消标记同步多处按钮",
    );
    await upload(data);
    await page
      .locator("#trip-backup-status")
      .getByText(/已恢复 1 场/)
      .waitFor();
    check(
      (await page.locator(".trip-item").count()) === 2,
      "导出文件可合并恢复，重复场次不复制",
    );
    await page.locator("#favorites-clear").click();
    await page.locator("#favorites-confirm-yes").click();
    check(
      (await page.locator("#favorites-empty").isVisible()) &&
        (await page.locator(".trip-item").count()) === 2 &&
        JSON.parse(await follow()).activeCity === "深圳",
      "清空关注保留行程及已选城市",
    );

    // 与其他页面相同的单参数挂载，验证两次渲染、同 ID 多按钮及真实点击。
    await page.addScriptTag({
      content: await bundle("src/favorites/trip.ts", "tripModule"),
    });
    await page.evaluate((id) => {
      const holder = document.createElement("div");
      holder.id = "cards";
      for (let i = 0; i < 2; i++) {
        const button = document.createElement("button");
        button.dataset.tripId = id;
        holder.append(button);
      }
      document.body.append(holder);
      window.tripModule.mountTripButtons(holder);
      window.tripModule.mountTripButtons(holder);
    }, shenzhen);
    await page.locator("#cards button").first().click();
    check(
      (await page.locator('#cards button[aria-pressed="false"]').count()) ===
        2 && !(await item(shenzhen).count()),
      "多脚本重复挂载仅触发一次",
    );
    const peer = await context.newPage();
    await peer.goto(base + "favorites.html");
    await peer.locator("#trip-" + guangzhou + " button[data-trip-id]").click();
    await page.locator(".trip-item").waitFor({ state: "detached" });
    check(
      JSON.parse(await state()).trips.length === 0,
      "另一标签页移除即时同步",
    );
    await peer.close();
    // 只在本次内存编译中替换两项状态，沿普通主档校验和页面入口读取。
    const original = assets.get("assets/favorites.js");
    const revised = JSON.parse((await read("data/events.v1.json")).toString());
    revised.events.find((event) => event.id === shenzhen).status = "cancelled";
    revised.events.find((event) => event.id === guangzhou).status = "postponed";
    assets.set(
      "assets/favorites.js",
      await bundle("src/favorites/page.ts", undefined, [
        {
          name: "trip-status-fixture",
          setup(builder) {
            builder.onLoad({ filter: /[\\/]events\.v1\.json$/ }, () => ({
              loader: "json",
              contents: JSON.stringify(revised),
            }));
          },
        },
      ]),
    );
    await page.evaluate(
      ([k, raw]) => window.localStorage.setItem(k, raw),
      [key, before],
    );
    await go();
    check(
      (await page
        .locator('[data-trip-group="cancelled"] #trip-' + shenzhen)
        .count()) === 1 &&
        (await page
          .locator('[data-trip-group="pending"] #trip-' + guangzhou)
          .count()) === 1 &&
        !(await page.locator(".trip-times").count()),
      "取消与延期保留记录，旧时段不再推荐",
    );
    check(
      (await page.locator(".trip-priority").innerText()).includes(
        "整场已取消",
      ) && (await fits()),
      "320 整场取消在重点区可见",
    );
    await capture("cancelled", page);
    await item(shenzhen).locator("[data-confirm-trip]").click();
    check(
      (await item(shenzhen).isVisible()) &&
        !(await item(shenzhen).locator(".trip-diff").count()) &&
        (await item(guangzhou).locator(".trip-diff").count()) === 1,
      "确认取消只更新该场基线，仍保留取消标记",
    );
    assets.set("assets/favorites.js", original);
    const catalog = assets.get("assets/groups-data.js");
    assets.set("assets/groups-data.js", "");
    const protectedState = await state();
    await go();
    check(
      (await page.locator("#trip-board").innerText()).includes(
        "主档暂不可用",
      ) &&
        (await state()) === protectedState &&
        !(await page.locator(".trip-actions a[target]").count()) &&
        (await page.locator("#trip-import").isDisabled()),
      "主档缺失保留快照，禁用未核恢复与过时来源",
    );
    assets.set("assets/groups-data.js", catalog);
    await page.evaluate(
      ([k, p]) => {
        window.localStorage.setItem(k, "未识别的旧版本");
        window.localStorage.setItem("idol.preferences.v1", JSON.stringify(p));
      },
      [key, preferences],
    );
    await go();
    await action(shenzhen).click();
    check(
      (await state()) === "未识别的旧版本" &&
        (await page.locator("#trip-storage").innerText()).includes(
          "已保留原数据",
        ),
      "损坏清单保留原文，操作限本页",
    );
    await page.evaluate((k) => window.localStorage.removeItem(k), key);
    await page.addInitScript((k) => {
      const write = window.Storage.prototype.setItem;
      window.Storage.prototype.setItem = function (name, value) {
        if (name === k) throw new Error("拒绝保存");
        return write.call(this, name, value);
      };
    }, key);
    await go();
    await action(shenzhen).click();
    check(
      (await state()) === null &&
        (await item(shenzhen).isVisible()) &&
        (
          await page.locator("#favorites-events .trip-feedback").innerText()
        ).includes("暂存") &&
        (await page.locator("#trip-storage").innerText()).includes("暂存"),
      "存储只读，显示暂存并允许导出",
    );
    check(await fits(), "320 暂存反馈与本页导出无溢出");
    await capture("readonly", page);
    const pending = page.waitForEvent("download");
    await page.locator("#favorites-events .trip-feedback button").click();
    const temp = await readFile(await (await pending).path(), "utf8");
    check(
      JSON.parse(temp).trips[0].id === shenzhen,
      "拒写后能实际导出当页变更",
    );
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new Error("拒绝读取");
        },
      });
    });
    await go();
    check(
      (await page.locator("#trip-storage").innerText()).includes("暂存") &&
        (await page.locator("#favorites-storage").innerText()).includes("暂存"),
      "禁用整个本机存储时两套状态各自降级",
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
    args: ["--disable-gpu"],
  });
  try {
    console.log(browser.version());
    const result = await runTripChecks(browser, {
      probe: process.argv.includes("--probe"),
      capture: async (name, page) => {
        if (process.argv.includes("--screen"))
          console.log(
            "FRAME_" +
              name +
              " " +
              (await page.screenshot({ type: "jpeg", quality: 83 })).toString(
                "base64",
              ),
          );
      },
    });
    console.log(result);
  } finally {
    await browser.close();
  }
}
