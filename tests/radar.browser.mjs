import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { snapshot, TRIPS_KEY } from "../src/preferences/trips.ts";
import { PREFERENCES_KEY } from "../src/preferences/model.ts";

const asset = (name) => readFile(new URL("../" + name, import.meta.url));
const origin = "https://radar.invalid";
// 跨标签互斥写入在浏览器调度后完成，等待当前控件的回执再核对后续操作。
const waitPressed = (button, value = true) =>
  button
    .and(button.page().locator('[aria-pressed="' + value + '"]'))
    .waitFor({ state: "attached", timeout: 5000 });
const pages = ["events", "discover", "city", "favorites", "group"];
const files = new Set([
  ...pages.map((name) => name + ".html"),
  ...pages.map((name) => "assets/" + name + ".js"),
  "assets/groups-data.js",
  "assets/page-data/groups/g032.json",
  "app.css",
  ...["events", "discover", "city", "groups", "site", "preferences"].map(
    (name) => "styles/" + name + ".css",
  ),
]);

// 使用同一场上海演出穿过三种列表。留在页面等真实计时回调，不靠重新进入页面更新按钮。
async function checkAgendaStart(p, go, use, trip) {
  await p.evaluate(
    ({ key, prefs, id }) => {
      window.localStorage.removeItem(key);
      window.localStorage.setItem(
        prefs,
        JSON.stringify({
          version: 1,
          group: [],
          event: [id],
          city: ["上海"],
          activeCity: "上海",
        }),
      );
    },
    { key: TRIPS_KEY, prefs: PREFERENCES_KEY, id: trip.id },
  );
  for (const [path, scope, count] of [
    ["discover.html?city=上海&when=today", "#discover-agenda", 1],
    ["city.html?city=上海", ".city-event-row", 1],
    ["favorites.html", "#favorites-content", 2],
  ]) {
    await p.clock.setFixedTime(new Date("2026-12-26T05:59:59.750Z"));
    await go(path);
    const actions = p.locator(
      scope + ' button[data-trip-id="' + trip.id + '"]',
    );
    const checkActions = async (blocked) =>
      assert.deepEqual(
        await actions.evaluateAll((buttons) =>
          buttons.map((b) => [b.hidden, b.disabled]),
        ),
        Array(count).fill([blocked, blocked]),
        path,
      );
    await checkActions(false);
    await p.clock.setFixedTime(new Date("2026-12-26T06:00:00Z"));
    await actions.first().waitFor({ state: "hidden" });
    await checkActions(true);
    // 旧行程仍可在原定时段内移除，移除后不能立即重新加入。
    await p.evaluate(
      ({ key, trip }) =>
        window.localStorage.setItem(
          key,
          JSON.stringify({ version: 2, trips: [trip] }),
        ),
      { key: TRIPS_KEY, trip },
    );
    await p.clock.setFixedTime(new Date("2026-12-26T06:30:00Z"));
    await p.reload();
    const remove = actions.first();
    assert.equal(await remove.getAttribute("aria-pressed"), "true", path);
    await use(remove);
    await remove.waitFor({ state: "hidden" });
    await checkActions(true);
    assert.equal(await p.locator(".trip-feedback:focus").count(), 1, path);
    assert.equal(
      await p.evaluate(
        (key) => JSON.parse(window.localStorage.getItem(key)).trips.length,
        TRIPS_KEY,
      ),
      0,
      path,
    );
  }
  await p.clock.setFixedTime(new Date("2026-12-26T02:00:00Z"));
}

// 只在独立、离线的浏览器上下文内使用本机包或同配置的内存产物。分享、剪贴板和打印均在夹具中拦截。
export async function runRadarChecks(browser, read = asset) {
  const dataset = JSON.parse(await asset("data/events.v1.json"));
  const trips = {
    version: 2,
    trips: ["e-weibo-5379307084188918", "e-weibo-5378972967769233"].map((id) =>
      snapshot(
        dataset.events.find((e) => e.id === id),
        Date.parse(dataset.updatedAt),
      ),
    ),
  };
  const errors = [];
  const results = [];
  for (const width of [320, 375, 1440]) {
    const context = await browser.newContext({
      viewport: { width, height: 800 },
      hasTouch: width === 375,
      timezoneId: "America/Los_Angeles",
      locale: "zh-CN",
      serviceWorkers: "block",
      offline: true,
      reducedMotion: "reduce",
    });
    try {
      const p = await context.newPage();
      let styles = "current";
      p.on("pageerror", (error) => errors.push(error.message));
      p.setDefaultTimeout(5000);
      await p.clock.setFixedTime(new Date("2026-12-26T02:00:00.000Z"));
      await p.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const file = url.pathname.slice(1);
        if (url.origin !== origin || !files.has(file)) return route.abort();
        if (file === "styles/preferences.css" && styles !== "current")
          return styles === "missing"
            ? route.abort()
            : route.fulfill({
                contentType: "text/css",
                body: (await read(file)).toString().split("@media print")[0],
              });
        return route.fulfill({
          body: await read(file),
          contentType: {
            js: "application/javascript",
            css: "text/css",
            html: "text/html; charset=utf-8",
            json: "application/json",
          }[file.split(".").at(-1)],
        });
      });
      await p.addInitScript(
        ({ prefs, key, trips }) => {
          if (window !== window.top) return;
          if (window.location.search.includes("denied")) {
            Object.defineProperty(window, "localStorage", {
              get() {
                throw new window.DOMException("拒绝", "SecurityError");
              },
            });
          } else if (!window.localStorage.getItem(prefs)) {
            window.localStorage.setItem(
              prefs,
              JSON.stringify({
                version: 1,
                group: ["g032"],
                event: [],
                city: [],
                activeCity: null,
              }),
            );
            window.localStorage.setItem(key, JSON.stringify(trips));
          }
          window.actions = [];
          window.downloads = [];
          const click = window.HTMLAnchorElement.prototype.click;
          window.HTMLAnchorElement.prototype.click = function () {
            if (this.download.endsWith(".ics")) {
              window.downloads.push(this.download);
              return;
            }
            click.call(this);
          };
          window.print = () => window.actions.push("误打印整页");
          // 只读取实际交给打印窗口的 DOM，不调用系统打印服务。
          const append =
            document.body?.append ?? window.Element.prototype.append;
          window.Element.prototype.append = function (...nodes) {
            append.apply(this, nodes);
            for (const node of nodes) {
              if (!(node instanceof window.HTMLIFrameElement)) continue;
              const target = node.contentWindow;
              target.print = () => {
                if (window.printBlocked) throw new Error("打印受限");
                window.actions.push(
                  [...target.document.body.children].map(
                    (child) => child.textContent,
                  ),
                );
                target.dispatchEvent(new target.Event("afterprint"));
              };
            }
          };
          Object.defineProperty(navigator, "share", {
            value: async (args) => window.actions.push(args),
          });
          Object.defineProperty(navigator, "clipboard", {
            value: {
              writeText: async () => {
                throw new Error("拒绝");
              },
            },
          });
        },
        { prefs: PREFERENCES_KEY, key: TRIPS_KEY, trips },
      );
      const go = async (path) => {
        await p.goto(origin + "/" + path);
        assert.ok(
          await p.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
          path,
        );
      };
      const use = async (button) =>
        width === 375 ? button.tap() : button.press("Enter");
      const only = p.locator("#radar-only");
      const peer = await context.newPage();
      await peer.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
      );
      await peer.goto(origin + "/peer");
      const setGroups = (group) =>
        peer.evaluate(
          ({ key, group }) =>
            window.localStorage.setItem(
              key,
              JSON.stringify({
                version: 1,
                group,
                city: [],
                event: [],
                activeCity: null,
              }),
            ),
          { key: PREFERENCES_KEY, group },
        );
      const checkMap = async (links, venue, hint) => {
        for (const link of await links.all()) {
          // 首屏以外的场次可能启用了 content-visibility，先滚至实际阅读位置。
          await link.scrollIntoViewIfNeeded();
          const label = await link.getAttribute("aria-label");
          assert.ok(label.startsWith(await link.textContent()));
          assert.ok(label.includes(venue));
          assert.match(label, /在新窗口打开/);
          const note = await link.getAttribute("aria-describedby");
          assert.match(await p.locator("#" + note).textContent(), hint);
        }
      };
      for (const path of [
        "events.html",
        "discover.html",
        "city.html?city=上海",
      ]) {
        await go(path);
        const url = p.url();
        const list = p.locator(
          "#events-list article,.discover-event,.city-event-row",
        );
        const count = await list.count();
        assert.ok(count > 2);
        assert.equal(await list.first().locator(".radar-badge").count(), 1);
        await p.evaluate(() => {
          window.card = document.querySelector("#events-list article");
        });
        await use(only);
        assert.equal(await list.count(), 2);
        assert.equal(
          await p.evaluate(() => window.history.state.followedOnly),
          true,
        );
        assert.equal(p.url(), url);
        if (path === "events.html")
          assert.equal(await p.evaluate(() => window.card.isConnected), true);
        await p.goBack();
        assert.equal(await list.count(), count);
        await p.goForward();
        assert.equal(await list.count(), 2);
        if (path === "events.html") {
          await p.locator(".skip-link").press("Enter");
          await p.waitForURL(origin + "/events.html#events-heading");
          assert.equal(await only.getAttribute("aria-pressed"), "true");
          await p.locator("#events-month-view").click();
          await p.locator('[data-date="2026-12-27"]').click();
          assert.equal(await list.count(), 1);
          await p.locator("#events-filters").evaluate((form) => form.reset());
          assert.equal(await only.getAttribute("aria-pressed"), "false");
          assert.equal(await list.count(), count);
          // 另一页刚清空关注，通知尚在排队。不能把 2 场的下载自动扩成整个目录。
          await use(only);
          await p.evaluate(
            (key) => window.localStorage.removeItem(key),
            PREFERENCES_KEY,
          );
          const download = p.locator("#events-export");
          const confirm = p.locator("#events-confirm-scope");
          const checkPaused = async (expected = count) => {
            assert.equal(await download.isDisabled(), true);
            await download.evaluate((button) => {
              button.click();
              button.click();
            });
            assert.deepEqual(await p.evaluate(() => window.downloads), []);
            assert.ok((await confirm.innerText()).includes(expected + " 场"));
            await use(confirm);
            assert.deepEqual(await p.evaluate(() => window.downloads), []);
            assert.equal(await download.isEnabled(), true);
            await use(download);
            assert.equal(await p.evaluate(() => window.downloads.length), 1);
          };
          await use(download);
          assert.match(
            await p.locator("#events-result-status").innerText(),
            /关注团体已变化/,
          );
          assert.equal(await only.count(), 0);
          assert.equal(await list.locator(".radar-badge").count(), 0);
          await checkPaused();
          await go("events.html");
          if (width === 1440) {
            // A 和 B 各有两场。关闭筛选时收到换团通知，再后退不能沿用旧范围的许可。
            const ids = () =>
              list.evaluateAll((rows) => rows.map((row) => row.id));
            await use(only);
            const a = await ids();
            await use(only);
            await setGroups(["g362"]);
            await p.waitForFunction(
              () => window.idolPreferences.read().group[0] === "g362",
            );
            await p.goBack();
            assert.equal(p.url(), url);
            assert.equal(await only.getAttribute("aria-pressed"), "true");
            assert.equal(await list.count(), a.length);
            assert.notDeepEqual(await ids(), a);
            await checkPaused(a.length);
            await p.goForward();
            assert.equal(await only.getAttribute("aria-pressed"), "false");
            await p.goBack();
            assert.equal(await only.getAttribute("aria-pressed"), "true");
            assert.equal(await download.isEnabled(), true);
            await p.reload();
            assert.equal(await download.isEnabled(), true);
            // 浏览器不保证命中页面缓存，显式投递恢复事件，检查通知仍在排队的情形。
            await p.evaluate((key) => {
              const value = JSON.parse(window.localStorage.getItem(key));
              value.group = ["g032", "g362"];
              window.localStorage.setItem(key, JSON.stringify(value));
              window.dispatchEvent(
                new window.PageTransitionEvent("pageshow", { persisted: true }),
              );
            }, PREFERENCES_KEY);
            assert.equal(await list.count(), 4);
            assert.equal(p.url(), url);
            await checkPaused(4);
            await setGroups(["g032"]);
            await go("events.html");
          }
          // 清空通知先于下载到达，筛选按钮被移除也不能让下载自动解锁。
          await use(only);
          await only.focus();
          await setGroups([]);
          await only.waitFor({ state: "detached" });
          assert.equal(
            await p.evaluate(() => document.activeElement.id),
            "events-result-status",
          );
          await checkPaused();
          await setGroups(["g032"]);
          await only.waitFor();
          // 真实通知先到。等量换团后原焦点场次离开列表，清空时则不抢其他控件的焦点。
          await use(only);
          await list.first().locator("button[data-trip-id]").focus();
          await setGroups(["g362"]);
          await confirm.waitFor();
          assert.equal(
            await p.evaluate(() => document.activeElement.id),
            "events-result-status",
          );
          await p.locator("#events-list-view").focus();
          await setGroups([]);
          await only.waitFor({ state: "detached" });
          assert.equal(
            await p.evaluate(() => document.activeElement.id),
            "events-list-view",
          );
          await p.reload();
          await checkPaused();
          const first = trips.trips[0];
          const card = p.locator("#" + first.id);
          const map = card.locator('a[href^="https://uri.amap.com/"]');
          assert.equal(await map.count(), 1);
          await checkMap(map, first.venue, /交给高德地图/);
          // 计时器尚未投递时，点击也不能按旧时点新增，已有场次可核对、移除。
          const saved = card.locator("button[data-trip-id]");
          await p.clock.setFixedTime(new Date("2026-12-26T06:30:00Z"));
          await p.reload();
          assert.match(await card.textContent(), /已到原定开演时间/);
          assert.equal(await saved.getAttribute("aria-pressed"), "true");
          await use(saved);
          await saved.waitFor({ state: "hidden" });
          assert.ok(await saved.isHidden());
          await p.clock.setFixedTime(new Date("2026-12-26T05:59:00Z"));
          await p.reload();
          assert.ok(await saved.isVisible());
          await p.clock.setFixedTime(new Date("2026-12-26T06:00:00Z"));
          assert.ok(
            await saved.evaluate((el) => {
              if (el.disabled) return false;
              el.click();
              return true;
            }),
          );
          await saved.waitFor({ state: "hidden" });
          assert.match(
            await card.locator(".trip-feedback").textContent(),
            /已到原定开演时间/,
          );
          assert.ok(await saved.isHidden());
          assert.equal(await saved.getAttribute("aria-pressed"), "false");
          await p.clock.setFixedTime(new Date("2026-12-26T10:30:00Z"));
          await p.reload();
          const pending = p.locator(
            "#" + trips.trips[1].id + " button[data-trip-id]",
          );
          assert.equal(await pending.getAttribute("aria-pressed"), "true");
          await use(pending);
          await pending.waitFor({ state: "hidden" });
          assert.ok(await pending.isHidden());
          await p.clock.setFixedTime(new Date("2026-12-26T02:00:00Z"));
          await p.evaluate(
            (key) => window.localStorage.removeItem(key),
            PREFERENCES_KEY,
          );
        } else if (path === "discover.html") {
          await p.locator('button[data-when="today"]').click();
          assert.equal(await list.count(), 0);
        } else {
          await p.locator(".city-agenda-tabs a").last().click();
          assert.equal(await only.getAttribute("aria-pressed"), "true");
        }
      }
      await go("favorites.html");
      const action = (name) => p.getByRole("button", { name, exact: true });
      assert.equal(await p.locator(".trip-transfer a").count(), 2);
      await checkMap(
        p.locator(".trip-transfer a"),
        trips.trips[1].venue,
        /未计路程和入场时间/,
      );
      await use(action("分享行程"));
      const text = p.locator(".trip-share-preview textarea");
      assert.equal(await text.evaluate((e) => e.readOnly), true);
      await use(action("复制文字"));
      await p.waitForFunction(
        () =>
          document.activeElement.tagName === "TEXTAREA" &&
          document.activeElement.selectionEnd ===
            document.activeElement.value.length,
      );
      assert.deepEqual(await p.evaluate(() => window.actions), []);
      await use(action("系统分享"));
      await use(action("打印行程卡"));
      assert.deepEqual(await p.evaluate(() => window.actions), [
        { text: await text.inputValue() },
        (await text.inputValue()).split("\n\n"),
      ]);
      assert.equal(await p.locator("iframe").count(), 0);
      await p.emulateMedia({ media: "print" });
      assert.equal(
        await p.locator("body").innerText(),
        await p.locator(".trip-paper").innerText(),
      );
      assert.equal(await p.locator(".trip-paper p").count(), 2);
      await p.emulateMedia({ media: "screen" });
      // 真实跨标签写入，轮流保留一场或两场。目标仍存在时按原动作恢复焦点。
      for (const [i, target] of ["print", "copy", "share", "text"].entries()) {
        const output = p.locator("#trip-output-" + target);
        await output.focus();
        const next = { ...trips, trips: trips.trips.slice(0, (i % 2) + 1) };
        await peer.evaluate(
          ({ key, next }) =>
            window.localStorage.setItem(key, JSON.stringify(next)),
          { key: TRIPS_KEY, next },
        );
        await p.waitForFunction(
          (n) => document.querySelectorAll(".trip-paper p").length === n,
          next.trips.length,
        );
        assert.equal(
          await output.evaluate((el) => el === document.activeElement),
          true,
          target,
        );
        assert.equal(await text.isVisible(), true);
        assert.match(await p.locator("#trip-status").innerText(), /重新核对/);
      }
      await peer.close();
      assert.equal(await p.evaluate(() => window.actions.length), 2);
      await p.evaluate((key) => window.localStorage.removeItem(key), TRIPS_KEY);
      await use(action("系统分享"));
      assert.equal(await p.evaluate(() => window.actions.length), 2);
      assert.match(await p.locator("#trip-status").innerText(), /行程已变化/);
      assert.equal(await p.locator(".trip-transfer a").count(), 0);
      if (width === 320) {
        await p.evaluate(
          ({ key, trips }) =>
            window.localStorage.setItem(key, JSON.stringify(trips)),
          { key: TRIPS_KEY, trips },
        );
        for (styles of ["missing", "old"]) {
          await go("favorites.html");
          await use(action("打印行程卡"));
          assert.deepEqual(await p.evaluate(() => window.actions), [
            (await text.inputValue()).split("\n\n"),
          ]);
          await p.evaluate(() => {
            window.printBlocked = true;
          });
          await use(action("打印行程卡"));
          assert.equal(
            await text.evaluate(
              (el) =>
                el === document.activeElement &&
                el.selectionEnd === el.value.length,
            ),
            true,
          );
          assert.match(
            await p.locator(".trip-share-preview [role=status]").innerText(),
            /无法单独打印/,
          );
          assert.equal(await p.locator("iframe").count(), 0);
          assert.equal(await p.evaluate(() => window.actions.length), 1);
        }
        styles = "current";
      }
      await go("group.html?group=g032");
      const trip = p.locator("#group-events button[data-trip-id]").first();
      await use(trip);
      await waitPressed(trip);
      assert.equal(await trip.getAttribute("aria-pressed"), "true");
      const id = await trip.getAttribute("data-trip-id");
      await go("events.html?period=all#" + id);
      const exact = p.locator("#" + id + " button[data-trip-id]");
      assert.equal(await exact.getAttribute("aria-pressed"), "true");
      await use(exact);
      await waitPressed(exact, false);
      assert.equal(await exact.getAttribute("aria-pressed"), "false");
      if (width === 1440) await checkAgendaStart(p, go, use, trips.trips[0]);
      await go("discover.html?denied");
      assert.equal(await only.count(), 0);
      const follow = p.locator('button[data-follow-type="group"]').first();
      await use(follow);
      await waitPressed(follow);
      await use(only);
      assert.equal(await only.getAttribute("aria-pressed"), "true");
      await use(follow);
      await only.waitFor({ state: "detached" });
      assert.equal(await only.count(), 0);
      assert.equal(
        await p.evaluate(() => window.history.state?.followedOnly),
        false,
      );
      results.push(width);
    } finally {
      await context.close();
    }
  }
  assert.deepEqual(errors, []);
  return results;
}

// 默认检查已打包文件。--source 用当前源码验证，独立工作树无须覆盖任何发行产物。
async function fromSource() {
  const { build } = await import("esbuild");
  const { entryPoints } = await import("../scripts/siteManifest.mjs");
  const { buildGroupCatalog, groupRecoveryIndex } =
    await import("../scripts/groupCatalog.mjs");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const recovery = groupRecoveryIndex(await buildGroupCatalog(root));
  const result = await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(
      pages.map((name) => [name, entryPoints[name]]),
    ),
    outdir: "assets",
    write: false,
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    minify: true,
    plugins: [
      {
        name: "radar-recovery",
        setup(builder) {
          builder.onResolve({ filter: /group-recovery\.json$/ }, () => ({
            path: "recovery",
            namespace: "radar",
          }));
          builder.onLoad({ filter: /.*/, namespace: "radar" }, () => ({
            loader: "json",
            contents: JSON.stringify(recovery),
          }));
        },
      },
    ],
  });
  const scripts = new Map(
    result.outputFiles.map((file) => [
      "assets/" + path.basename(file.path),
      Buffer.from(file.contents),
    ]),
  );
  return (name) => scripts.get(name) ?? asset(name);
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
  const read = process.argv.includes("--source") ? await fromSource() : asset;
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-gpu",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--renderer-process-limit=1",
      "--num-raster-threads=1",
    ],
  });
  try {
    console.log(browser.version(), await runRadarChecks(browser, read));
  } finally {
    await browser.close();
  }
}
