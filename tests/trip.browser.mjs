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
    await page.clock.install({ time: new Date("2026-12-25T03:58:00Z") });
    await page.clock.pauseAt(new Date("2026-12-25T03:59:59Z"));
    const advance = async (time) =>
      page.clock.fastForward(
        Date.parse(time) - (await page.evaluate(() => Date.now())),
      );
    const go = async () => {
      await page.goto(base + "favorites.html");
      await page.locator('#trip-board[aria-busy="false"]').waitFor();
    };
    const item = (id) => page.locator("#trip-" + id);
    const action = (id) =>
      page.locator('#favorites-events [data-trip-id="' + id + '"]');
    // 键盘和点击只提交操作意图。等写入后的界面结果，再读取清单或离开当前页。
    const remove = async (card) => {
      await card.locator("button[data-trip-id]").click();
      await card.waitFor({ state: "detached" });
    };
    const clearFollows = async () => {
      await page.locator("#favorites-clear").click();
      await page.locator("#favorites-confirm-yes").click();
      await page.locator("#favorites-empty").waitFor();
    };
    const state = () =>
      page.evaluate((k) => window.localStorage.getItem(k), key);
    const follow = () =>
      page.evaluate(() => window.localStorage.getItem("idol.preferences.v1"));
    const fits = (tab = page) =>
      tab.evaluate(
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
      (await action(shenzhen).count()) === 1 &&
        (await page
          .locator('#favorites-upcoming [data-trip-id="' + shenzhen + '"]')
          .count()) === 1,
      "关注列表每行只生成一个行程操作",
    );
    check(
      (await state()) === null && (await action(shenzhen).isVisible()),
      "历史关注不自动转为行程",
    );
    await action(shenzhen).press("Enter");
    await item(shenzhen).waitFor();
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
    check(
      (await page
        .locator('[data-trip-group="future"] #trip-' + shenzhen)
        .count()) === 1,
      "距开演逾 48 小时归未来",
    );
    await advance("2026-12-25T04:00:00Z");
    check(
      (await page
        .locator('[data-trip-group="soon"] #trip-' + shenzhen)
        .count()) === 1,
      "页面持续可见，在 48 小时边界立即刷新",
    );
    await advance("2026-12-26T01:00:00Z");
    await capture("first", page);
    if (probe) {
      assert.deepEqual(errors, []);
      return { checks, errors };
    }
    await action(guangzhou).click();
    await item(guangzhou).waitFor();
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
    old.dataTime -= 1000;
    old.venue = "原场馆";
    old.performers.find((p) => p.groupId === "g173").groupId = "g999";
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
    const rebound = item(shenzhen)
      .locator(".trip-diff p")
      .filter({ hasText: "档案关联更正" });
    check(
      (await rebound.count()) === 1 &&
        (await rebound.innerText()).includes("g999 → g173") &&
        !(await item(shenzhen)
          .locator(".trip-diff p")
          .filter({ hasText: "当前阵容 原清单未列此项" })
          .count()),
      "同名改绑只显示一次，两个稳定 ID 均可见",
    );
    for (const width of [320, 375, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      await page.evaluate(() => window.scrollTo(0, 0));
      check(await fits(), width + " 重点变化、来源、分组无横向溢出");
      await capture(String(width), page);
    }
    await page.locator(".trip-priority a").click();
    await item(shenzhen).locator("[data-confirm-trip]").click();
    await item(shenzhen).locator(".trip-diff").waitFor({ state: "detached" });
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
    const upload = async (buffer, tab = page) => {
      await tab.locator("#trip-import").setInputFiles({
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
    await remove(item(shenzhen));
    check(
      !(await item(shenzhen).count()) &&
        (await action(shenzhen).getAttribute("aria-pressed")) === "false",
      "取消标记同步多处按钮",
    );
    const afterRemoval = await state();
    const confirmImport = async (mode, result = /已恢复 1 场/) => {
      await page.locator('[data-trip-restore="' + mode + '"]').click();
      // 预览收起时写入可能仍在排队，等本次合并、取消或拒绝的回执。
      await page.locator("#trip-backup-status").getByText(result).waitFor();
    };
    await upload(data);
    await confirmImport("cancel", /已取消恢复/);
    check((await state()) === afterRemoval, "取消恢复预览不写清单");
    // 建立预览后另一标签移除原有场次，确认不能把它偷偷恢复。
    await upload(data);
    await page.locator(".trip-preview").waitFor();
    const other = await context.newPage();
    await other.goto(base + "favorites.html");
    await remove(other.locator("#trip-" + guangzhou));
    await page.locator("#trip-" + guangzhou).waitFor({ state: "detached" });
    await confirmImport("all", /重新选择备份/);
    check(
      !JSON.parse(await state()).trips.length &&
        (await page.locator("#trip-backup-status").innerText()).includes(
          "重新选择备份",
        ) &&
        !(await page.locator(".trip-preview").isVisible()),
      "恢复预览后其他标签移除一场，要求重新预览并保留移除结果",
    );
    await other.evaluate(
      ([k, raw]) => window.localStorage.setItem(k, raw),
      [key, afterRemoval],
    );
    await item(guangzhou).waitFor();
    await other.close();
    const legacy = JSON.parse(before).trips.find((e) => e.id === shenzhen);
    delete legacy.notes;
    delete legacy.dataTime;
    const mixed = Buffer.from(
      JSON.stringify({
        version: 1,
        trips: [legacy, { ...legacy, id: "e-unknown", title: "原档已撤下" }],
      }),
    );
    await upload(mixed);
    await page.locator(".trip-preview").waitFor();
    check(
      (await state()) === afterRemoval &&
        (await page.locator(".trip-preview").innerText()).includes(
          "原档已撤下",
        ) &&
        (await fits()),
      "320 旧版混合备份预览列出未收录场次，写入前可选",
    );
    await capture("restore", page);
    await confirmImport("known");
    check(
      (await page.locator(".trip-item").count()) === 2,
      "只恢复旧版可核对场次，重复场次不复制",
    );
    await upload(mixed);
    await confirmImport("all");
    check(
      (await page
        .locator('[data-trip-group="pending"] #trip-e-unknown')
        .count()) === 1 &&
        !(await item("e-unknown").locator("a,[data-confirm-trip]").count()) &&
        JSON.parse(await state()).trips.length === 3,
      "未知记录完整保留，隔离显示且没有失效链接",
    );
    await remove(item("e-unknown"));
    await remove(item(shenzhen));
    await upload(data);
    await confirmImport("all");
    check(
      (await page.locator(".trip-item").count()) === 2,
      "新版本的实际下载文件可重新合并恢复",
    );
    await clearFollows();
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
    await item(shenzhen).waitFor({ state: "detached" });
    check(
      (await page.locator('#cards button[aria-pressed="false"]').count()) ===
        2 && !(await item(shenzhen).count()),
      "多脚本重复挂载仅触发一次",
    );
    const peer = await context.newPage();
    await peer.goto(base + "favorites.html");
    await remove(peer.locator("#trip-" + guangzhou));
    await page.locator(".trip-item").waitFor({ state: "detached" });
    check(
      JSON.parse(await state()).trips.length === 0,
      "另一标签页移除即时同步",
    );
    await peer.close();
    await page.evaluate(
      ([k, raw]) => window.localStorage.setItem(k, raw),
      [key, before],
    );
    await page.evaluate(
      (data) =>
        window.localStorage.setItem(
          "idol.preferences.v1",
          JSON.stringify(data),
        ),
      preferences,
    );
    const stale = await context.newPage();
    stale.on("pageerror", (error) => errors.push(error.message));
    await stale.clock.install({ time: new Date("2026-12-25T06:00:00Z") });
    stale.setDefaultTimeout(4000);
    await stale.goto(base + "favorites.html");
    await stale.locator("#trip-" + shenzhen).waitFor();
    const relatedButton =
      '#favorites-upcoming [data-trip-id="' + shenzhen + '"]';
    await stale.locator(relatedButton).waitFor();
    // 公开说明、来源与状态只在本次内存编译中变更，沿普通主档校验和页面入口读取。
    const original = assets.get("assets/favorites.js");
    const revised = JSON.parse((await read("data/events.v1.json")).toString());
    revised.updatedAt = new Date(
      Date.parse(revised.updatedAt) + 10000,
    ).toISOString();
    const show = revised.events.find((event) => event.id === shenzhen);
    const originalNote = show.notes;
    show.notes = "本场票务已售罄";
    const directUrl = show.sources[0].url;
    show.sources.push({
      ...show.sources[0],
      url: "https://source.invalid/latest",
      observedAt: revised.updatedAt,
    });
    const loadRevision = async () =>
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
    await loadRevision();
    await go();
    check(
      (await page.locator(".trip-priority").innerText()).includes(
        "本场票务已售罄",
      ) &&
        (await page
          .locator('[data-trip-group="soon"] #trip-' + shenzhen)
          .count()) === 1 &&
        (await item(shenzhen).locator(".trip-diff p").count()) === 1,
      "只改公开说明时提示售罄，仍按计划场次展示",
    );
    check(
      (await source.getAttribute("href")) === directUrl,
      "后来采集的同类来源不覆盖已排在首位的主办依据",
    );
    show.sources.unshift({
      ...show.sources[0],
      kind: "venue",
      publisher: "场馆",
      label: "改场公告",
      url: "https://source.invalid/venue",
      observedAt: revised.updatedAt,
    });
    await loadRevision();
    await go();
    const changedCard = item(shenzhen);
    await changedCard.getByText(/^其他出处/).click();
    check(
      (await changedCard
        .getByRole("link", { name: /场馆原文/ })
        .getAttribute("href")) === "https://source.invalid/venue" &&
        (await changedCard
          .locator('details a[href="https://source.invalid/latest"]')
          .isVisible()) &&
        (await fits()),
      "320 改场原文比旧公告优先，旧公告仍可展开查看",
    );
    show.sources.shift();
    show.notes = originalNote;
    show.status = "cancelled";
    revised.events.find((event) => event.id === guangzhou).status = "postponed";
    await loadRevision();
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
    const inactiveSummary = await page.locator(".trip-priority").innerText();
    check(
      inactiveSummary.includes("整场已取消") &&
        inactiveSummary.includes("已延期，原安排失效") &&
        !/出发前先核对|时间已提前|新时段已过|开演 ·/u.test(inactiveSummary) &&
        (await fits()),
      "320 取消和延期优先显示确切失效状态，重点区不指向新时段",
    );
    await capture("cancelled", page);
    await item(shenzhen).locator("[data-confirm-trip]").click();
    await stale
      .locator("#trip-" + shenzhen + " .trip-warning")
      .getByText(/旧|冲突/)
      .waitFor();
    const protectedCancellation = await state();
    check(
      !(await stale
        .locator("#trip-" + shenzhen + " [data-confirm-trip]")
        .count()) &&
        !(await stale.locator("#trip-" + shenzhen + " .trip-times").count()) &&
        (await stale.locator("#trip-" + shenzhen).innerText()).includes(
          "已取消",
        ) &&
        (await stale.locator(".trip-priority").innerText()).includes(
          "整场已取消",
        ),
      "真实双标签旧页面收到新取消后禁止反向确认和旧时段",
    );
    const savedRow = stale
      .locator("#favorites-events li")
      .filter({ has: stale.locator('[data-follow-id="' + shenzhen + '"]') });
    check(
      !(await stale.locator(relatedButton).count()) &&
        (await stale
          .locator("#favorites-upcoming .trip-warning button")
          .isVisible()) &&
        (await savedRow.locator(".trip-warning button").isVisible()) &&
        !(await savedRow.locator("a,time,[data-trip-id]").count()) &&
        (await stale
          .locator('#favorites-events [data-trip-id="' + guangzhou + '"]')
          .isVisible()),
      "双标签已知取消同样使关注与近期卡片移除旧日程、场馆和链接，另场不受影响",
    );
    const staleWrite = await stale.evaluate((id) => {
      const store = window.idolTripState.store;
      const saved = store.read().trips.find((t) => t.id === id);
      return store.confirm(saved, { ...saved, status: "scheduled" }).ok;
    }, shenzhen);
    check(
      !staleWrite && (await state()) === protectedCancellation,
      "旧标签直接尝试写回同样被拒，保留新记录原字节",
    );
    check(
      (await item(shenzhen).isVisible()) &&
        !(await item(shenzhen).locator(".trip-diff").count()) &&
        (await item(guangzhou).locator(".trip-diff").count()) === 1,
      "确认取消只更新该场基线，仍保留取消标记",
    );
    const previous = stale.locator("#trip-" + shenzhen);
    await remove(previous);
    await item(shenzhen).waitFor({ state: "detached" });
    const removed = await state();
    await stale.locator("#trip-backup-link").click();
    await upload(data, stale);
    const preview = stale.locator(".trip-preview");
    await preview.getByText(/1 场版本冲突/).waitFor();
    check(
      !(await preview
        .locator('[data-trip-restore="all"],[data-trip-restore="known"]')
        .count()) &&
        (await preview.innerText()).includes(shenzhen) &&
        !(await previous.count()) &&
        (await state()) === removed &&
        (await fits(stale)),
      "320 旧页移除取消场次后导回实际下载文件，预览保留冲突说明且无恢复入口",
    );
    await preview.scrollIntoViewIfNeeded();
    await capture("blocked", stale);
    await upload(mixed, stale);
    await preview.getByRole("button", { name: "恢复其余 1 场" }).click();
    await stale
      .locator("#trip-backup-status")
      .getByText(/因版本冲突未恢复/)
      .waitFor();
    check(
      !(await previous.count()) &&
        (await stale
          .locator('[data-trip-group="pending"] #trip-e-unknown')
          .isVisible()) &&
        (await fits(stale)) &&
        data.toString() === before,
      "旧版混合备份只恢复待核实的未知场次，原文件和冲突保护仍在",
    );
    await item("e-unknown").waitFor();
    await remove(stale.locator("#trip-e-unknown"));
    await item("e-unknown").waitFor({ state: "detached" });
    // 新页可以正常导入，旧页再次收到与旧主档相同的快照也必须保留冲突。
    await page.locator("#trip-backup-link").click();
    await upload(data);
    await confirmImport("all");
    await stale
      .locator('[data-trip-group="pending"] #trip-' + shenzhen)
      .waitFor();
    check(
      !(await previous
        .locator("time,a,.trip-times,.trip-venue,[data-confirm-trip]")
        .count()) &&
        !(await stale.locator(relatedButton).count()) &&
        !(await stale.locator("#trip-board").innerText()).includes(
          "已知时段重叠",
        ) &&
        !(await previous.innerText()).includes("计划举行") &&
        (await previous.innerText()).includes("请勿按原安排出发") &&
        (await page
          .locator('[data-trip-group="cancelled"] #trip-' + shenzhen)
          .isVisible()),
      "新标签恢复后仍按新版取消展示，旧标签只列待核实，不推荐旧时间、场馆或重叠行程",
    );
    await previous.scrollIntoViewIfNeeded();
    await capture("stale", stale);
    await item(shenzhen).locator("[data-confirm-trip]").click();
    await stale
      .locator('[data-trip-group="cancelled"] #trip-' + shenzhen)
      .waitFor();
    const sortedTrips = (raw) =>
      JSON.parse(raw).trips.sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(
      sortedTrips(await state()),
      sortedTrips(protectedCancellation),
    );
    await stale.close();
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
    await item(shenzhen).waitFor();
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
    await item(shenzhen).waitFor();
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
    await clearFollows();
    const pending = page.waitForEvent("download");
    await page.locator("#trip-temporary button").click();
    const temp = await readFile(await (await pending).path(), "utf8");
    check(
      JSON.parse(temp).trips[0].id === shenzhen,
      "拒写后重绘关注列表仍能实际导出当页变更",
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
    for (const file of ["discover.html", "styles/discover.css"])
      assets.set(file, await read(file));
    assets.set("assets/discover.js", await bundle("src/discover/page.ts"));
    await page.goto(base + "discover.html?city=深圳&when=upcoming");
    await page
      .locator('#discover-agenda [data-trip-id="' + shenzhen + '"]')
      .click();
    await page.locator("#trip-temporary").waitFor();
    await page.locator("#discover-active-city").selectOption("广州");
    await page.locator("#trip-temporary summary").click();
    check(
      !(await page
        .locator('#discover-agenda [data-trip-id="' + shenzhen + '"]')
        .count()) &&
        (await page.locator("#trip-temporary").innerText()).includes(
          "青空偶像纪",
        ) &&
        (await page.locator("#trip-temporary button").isVisible()) &&
        (await fits()),
      "禁用存储时发现页切换城市，清单及导出持续可达",
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture("temporary", page);

    const clockPage = await context.newPage();
    clockPage.setDefaultTimeout(4000);
    await clockPage.goto(base + "favorites.html");
    // 从正常保存的清单模拟早一版较晚的安排。17:37 仅存在于旧清单，不能依赖新主档定时刷新。
    const later = JSON.parse(before);
    for (const saved of later.trips) {
      saved.dataTime -= 1000;
      saved.startsAt = saved.id === shenzhen ? "16:00" : "16:20";
      saved.endsAt = saved.id === shenzhen ? "17:37" : null;
    }
    const savedBeforeAdvance = JSON.stringify(later);
    await clockPage.evaluate(
      ([k, raw, p]) => {
        window.localStorage.setItem(k, raw);
        window.localStorage.setItem("idol.preferences.v1", JSON.stringify(p));
      },
      [key, savedBeforeAdvance, preferences],
    );
    await clockPage.reload();
    await clockPage.locator('#trip-board[aria-busy="false"]').waitFor();
    const elapsed = (id) =>
      clockPage.locator('[data-trip-group="ended"] #trip-' + id);
    const upcoming = (id) =>
      clockPage.locator('#favorites-upcoming [data-trip-id="' + id + '"]');
    const pendingEnd = clockPage.locator(
      '[data-trip-group="pending"] #trip-' + guangzhou,
    );
    const notice = (id) =>
      clockPage.locator('.trip-priority a[href="#trip-' + id + '"]');
    await advance("2026-12-27T04:49:59Z");
    check(
      await clockPage
        .locator('[data-trip-group="soon"] #trip-' + guangzhou)
        .isVisible(),
      "原定开演前一秒仍在近 48 小时",
    );
    await advance("2026-12-27T04:50:00Z");
    check(
      (await pendingEnd.isVisible()) &&
        /已提前.*请勿按原安排出发/u.test(await notice(guangzhou).innerText()) &&
        /结束时间未知[\s\S]*已知时段重叠/u.test(await pendingEnd.innerText()) &&
        !/新时段已过|开演时间未知/u.test(await pendingEnd.innerText()),
      "开演点转待核实，提前提示、未知结束和同日冲突并列",
    );
    await advance("2026-12-27T05:59:59Z");
    check(await upcoming(shenzhen).isVisible(), "结束前 1 秒仍在关注近期清单");
    await advance("2026-12-27T06:00:00Z");
    check(
      (await elapsed(shenzhen).isVisible()) &&
        !(await upcoming(shenzhen).count()) &&
        (await upcoming(guangzhou).isVisible()),
      "持续可见跨过结束时刻，关注与行程同步归档",
    );
    const warning = "时间已提前，新时段已过，请勿按原安排出发。";
    check(
      (await notice(shenzhen).innerText()).includes(warning) &&
        (await elapsed(shenzhen).innerText()).includes(warning) &&
        /上次记录（已失效）[\s\S]*17:37[\s\S]*更正后（仅供回查）[\s\S]*14:00/u.test(
          await elapsed(shenzhen).innerText(),
        ) &&
        !(await elapsed(shenzhen).locator("[data-confirm-trip]").count()) &&
        !(await pendingEnd.innerText()).includes("已知时段重叠"),
      "新时段已过且旧安排未过，重点区和历史卡都明确劝阻，已过场次退出冲突比较",
    );
    await notice(shenzhen).click();
    check(
      new URL(clockPage.url()).hash === "#trip-" + shenzhen,
      "提醒可定位回只读历史卡",
    );
    await advance("2026-12-27T09:36:59.999Z");
    check(await notice(shenzhen).isVisible(), "原结束前一毫秒提醒仍在");
    await advance("2026-12-27T09:37:00Z");
    check(
      !(await notice(shenzhen).count()) &&
        !(await elapsed(shenzhen).innerText()).includes(warning) &&
        (await pendingEnd.isVisible()) &&
        (await clockPage.evaluate(
          (k) => window.localStorage.getItem(k),
          key,
        )) === savedBeforeAdvance,
      "旧时段独有的结束点只移除对应提醒，清单保持原样",
    );
    await remove(elapsed(shenzhen));
    check(
      !(await clockPage
        .locator('#favorites-events [data-trip-id="' + shenzhen + '"]:visible')
        .count()),
      "已结束记录可移除但不可重新加入",
    );
    await advance("2026-12-27T16:00:00Z");
    check(
      (await elapsed(guangzhou).isVisible()) &&
        !(await notice(guangzhou).count()) &&
        !(await elapsed(guangzhou).innerText()).includes("已到原定开演时间") &&
        !(await upcoming(guangzhou).count()),
      "结束时刻未知的场次在北京时间零点归档",
    );
    await clockPage.close();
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
    console.log(result.checks.length, result);
  } finally {
    await browser.close();
  }
}
