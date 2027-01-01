import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import {
  buildGroupCatalog,
  readDisplayMap,
  writeGroupRecovery,
} from "../scripts/groupCatalog.mjs";
import { createPreviewServer } from "../scripts/preview.mjs";
import { entryPoints } from "../scripts/siteManifest.mjs";

const root = process.cwd();
const output = path.join(root, "reports", "group-recovery");
await mkdir(output, { recursive: true });
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const catalog = await buildGroupCatalog(root);
const archive = await readDisplayMap(root, "archive");
const cloud = catalog.groups.find((group) => group.id === "g410");
assert.ok(cloud);
const activityCity = cloud.activity.city || "城市待核实";
await writeGroupRecovery(root, catalog);
const dataset = JSON.parse(await readFile("data/events.v1.json", "utf8"));
const images = JSON.parse(
  await readFile("assets/media-optimized/manifest.v1.json", "utf8"),
).images;

// 只在内存编译两个入口，页面、静态路由和分包走本机白名单预览服务。
const candidate = await build({
  entryPoints: { group: entryPoints.group, groups: entryPoints.groups },
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  write: false,
  charset: "utf8",
  minify: true,
  outdir: "assets",
  legalComments: "none",
  define: {
    __PUBLISHED_PREFERENCES__: "true",
    __PREFERENCE_INDEX__: JSON.stringify({
      group: catalog.groups.map((g) => g.id),
      event: dataset.events.map((e) => e.id),
      city: [
        ...new Set(
          [
            ...catalog.groups.map((g) => g.activity.city),
            ...dataset.events.map((e) => e.city),
          ].filter(Boolean),
        ),
      ],
    }),
    __DIRECTORY_ONLY__: JSON.stringify(
      catalog.groups
        .filter((g) => !archive.groups.some((a) => a.id === g.id))
        .map((g) => g.id),
    ),
    __IMAGE_INDEX__: JSON.stringify(
      Object.fromEntries(
        Object.entries(images).map(([src, image]) => [
          src,
          [
            image.width,
            image.height,
            image.sha256.slice(0, 20),
            ...image.variants.map((v) => v.width),
          ],
        ]),
      ),
    ),
  },
  plugins: [
    {
      name: "compact-image-index",
      setup(builder) {
        builder.onLoad(
          { filter: /[\\/]src[\\/]media[\\/]variants\.json$/ },
          () => ({ loader: "json", contents: "{}" }),
        );
      },
    },
  ],
});
const scripts = new Map(
  candidate.outputFiles.map((item) => [
    "/assets/" + path.basename(item.path),
    item.contents,
  ]),
);
const server = await createPreviewServer(root);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const checks = [];
const errors = [];
let browser;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const probe = process.argv.includes("--probe");
const ready = '#group-main[aria-busy="false"]';
const scenario = async (name, width, run) => {
  const context = await browser.newContext({
    viewport: { width, height: 820 },
    reducedMotion: "reduce",
    deviceScaleFactor: width === 375 ? 3 : 1,
    javaScriptEnabled: name !== "noscript",
  });
  const requests = [];
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push([name, error.message]));
  page.on("request", (request) =>
    requests.push(new URL(request.url()).pathname),
  );
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (scripts.has(url.pathname))
      return route.fulfill({
        contentType: "text/javascript; charset=utf-8",
        body: Buffer.from(scripts.get(url.pathname)),
      });
    return route.continue();
  });
  const capture = async (label) => {
    const size = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      window.innerWidth,
    ]);
    assert.ok(size[0] <= size[1], `${label}: ${size}`);
    await page.screenshot({
      path: path.join(output, label + ".png"),
      scale: "css",
    });
  };
  try {
    await run(page, requests, capture, context);
    checks.push({
      name,
      width,
      detailRequests: requests.filter((path) =>
        path.startsWith("/assets/page-data/groups/"),
      ).length,
      images: requests.filter((path) => path.endsWith(".webp")).length,
    });
    console.log("通过", name, width);
  } catch (error) {
    errors.push([name, error.message.slice(0, 650)]);
    console.error(name, error.message.slice(0, 650));
    await page
      .screenshot({
        path: path.join(output, name + "-failed.png"),
        scale: "css",
      })
      .catch(() => {});
  } finally {
    await context.close();
  }
};

try {
  browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL || "msedge",
  });
  const modes = probe
    ? ["404", "ok"]
    : ["slow", "offline", "404", "bad", "mismatch", "timeout", "recover", "ok"];
  for (const mode of modes)
    await scenario(mode, 320, async (page, requests, capture, context) => {
      let count = 0;
      const id = "g410";
      const pathname = `/assets/page-data/groups/${id}.json`;
      const raw = await readFile("." + pathname, "utf8");
      if (mode === "slow") {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 180,
          downloadThroughput: 96000,
          uploadThroughput: 32000,
        });
      }
      await page.route("**" + pathname, async (route) => {
        count++;
        if (mode === "offline") {
          await context.setOffline(true);
          return route.abort("internetdisconnected");
        }
        if (mode === "404" || (mode === "recover" && count === 1))
          return route.fulfill({ status: 404, body: "" });
        if (mode === "bad")
          return route.fulfill({ contentType: "application/json", body: "{" });
        if (mode === "timeout") {
          await sleep(3300);
          return route.abort().catch(() => {});
        }
        if (mode === "mismatch") {
          const changed = JSON.parse(raw);
          changed.catalog.groups[0].officialUrl = "https://example.org/other";
          return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify(changed),
          });
        }
        if (mode === "slow") await sleep(500);
        return route.continue();
      });
      await page.goto(origin + "/group.html?group=" + id, {
        waitUntil: "domcontentloaded",
      });
      if (mode === "timeout" || mode === "slow")
        await page.getByText("正在读取完整档案", { exact: false }).waitFor();
      await page.locator(ready).waitFor();
      assert.equal(
        await page.locator(`main a[href="index.html?group=${id}"]`).count(),
        1,
      );
      assert.doesNotMatch(
        await page.locator("main").innerText(),
        /尚无历史风格图坐标/u,
      );
      const countExpected = ["ok", "slow"].includes(mode) ? 1 : 2;
      assert.equal(
        requests.filter((name) => name === pathname).length,
        countExpected,
      );
      assert.equal(
        requests.filter((name) =>
          /groups-data\.js|catalog\.json|\/data\.js/u.test(name),
        ).length,
        0,
      );
      assert.match(await page.locator("main h1").innerText(), /云梦/);
      assert.ok(
        (await page.locator("main").innerText()).includes(activityCity),
      );
      assert.equal(
        (await page.locator('main a[href="groups/g410.html"]').count()) >= 1,
        true,
      );
      assert.equal(
        await page
          .locator('a[href^="contribute.html?kind=group&id=g410&field=name"]')
          .count(),
        1,
      );
      assert.equal(
        await page.locator('main a[href^="https://example.org"]').count(),
        0,
      );
      assert.equal(
        await page
          .locator('main a[href="events/e-weibo-5379710587503897.html"]')
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator('main a[href="https://weibo.com/detail/5376826710425988"]')
          .count(),
        1,
      );
      const complete = ["slow", "ok", "recover"].includes(mode);
      if (complete) {
        for (const field of ["activityCity", "officialUrl"])
          assert.equal(
            await page
              .locator(
                `a[href="contribute.html?kind=group&id=g410&field=${field}"]`,
              )
              .count(),
            1,
          );
        assert.equal(
          await page.locator(".groups-visual").count(),
          Number(Boolean(cloud.visual || cloud.avatar)),
        );
      }
      assert.equal(
        await page.locator(".groups-detail-hero").count(),
        Number(complete),
      );
      if (!complete)
        assert.match(
          await page.locator(".groups-notice").innerText(),
          /保留的资料/,
        );
      if (mode === "mismatch")
        assert.match(
          await page.locator(".groups-notice").innerText(),
          /版本不一致/,
        );
      await capture(mode + "-320");
    });

  if (!probe) {
    await scenario("invalid-id", 320, async (page, requests) => {
      for (const query of [
        "?group=g99999999",
        "?group=g410&group=g410",
        "?group=../g410",
        "",
      ]) {
        await page.goto(origin + "/group.html" + query);
        await page.locator("main [role=alert]").waitFor();
        assert.equal(
          await page.locator('main a[href^="index.html?group="]').count(),
          0,
        );
      }
      assert.equal(
        requests.filter((path) =>
          /page-data|groups-data|\/data\.js/u.test(path),
        ).length,
        0,
      );
    });
    await scenario("image-failure", 320, async (page, requests, capture) => {
      await page.route("**/assets/media-optimized/**", (route) =>
        route.abort(),
      );
      await page.goto(origin + "/group.html?group=g001");
      await page.getByText("图片未载入", { exact: true }).waitFor();
      assert.equal(
        await page.getByText("查看原图", { exact: true }).count(),
        1,
      );
      assert.equal(
        requests.filter((p) => p.startsWith("/assets/group-visuals/")).length,
        0,
      );
      await capture("image-failure");
    });
    for (const broken of [true, false])
      await scenario("retired-" + broken, 375, async (page, _, capture) => {
        if (broken)
          await page.route(
            "**/assets/page-data/groups/g105.json",
            async (route) => {
              const data = JSON.parse(
                await readFile("assets/page-data/groups/g105.json", "utf8"),
              );
              data.catalog.groups[0].officialUrl =
                "https://weibo.com/u/123456789";
              await route.fulfill({
                contentType: "application/json",
                body: JSON.stringify(data),
              });
            },
          );
        await page.goto(origin + "/group.html?group=g105");
        await page.locator(ready).waitFor();
        assert.match(await page.locator("main").innerText(), /账号用途/);
        assert.equal(
          await page.locator('main a[href*="weibo.com/u/"]').count(),
          0,
        );
        assert.equal(
          await page
            .locator('main a[href="https://weibo.com/detail/5376322941750258"]')
            .count(),
          1,
        );
        await capture("retired-" + broken);
      });
    await scenario("noscript", 320, async (page, _, capture) => {
      await page.goto(origin + "/groups/index.html");
      for (const id of ["g487", "g060", "g360"]) {
        const target = page.locator(`main a[href="../index.html?group=${id}"]`);
        assert.equal(await target.count(), 1);
        assert.equal(
          (await target.innerText()).includes("机构区"),
          id !== "g487",
        );
      }
      await page.locator('a[href="g410.html"]').click();
      assert.match(await page.locator("main h1").innerText(), /云梦/);
      assert.equal(
        await page
          .locator('a[href="../events/e-weibo-5379710587503897.html"]')
          .count(),
        1,
      );
      assert.ok(await page.locator('main details a[href^="https://"]').count());
      assert.equal(
        await page.locator('main a[href="../index.html?group=g410"]').count(),
        1,
      );
      await capture("static-320");
    });
    for (const width of [320, 375, 1440])
      await scenario(
        "return-" + width,
        width,
        async (page, requests, capture) => {
          await page.goto(origin + "/groups.html?status=all&sort=followers");
          await page.locator("#groups-next").click();
          const target = page.locator(".groups-card h3 a").nth(10);
          await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
          const before = await page.evaluate(() => window.scrollY);
          const title = await target.innerText();
          const address = page.url();
          assert.equal(await page.locator(".groups-card").count(), 24);
          await page.waitForFunction(() => {
            const visible = [
              ...document.querySelectorAll(".groups-avatar img"),
            ].filter(
              (img) =>
                img.getBoundingClientRect().top < window.innerHeight &&
                img.getBoundingClientRect().bottom > 0,
            );
            return (
              visible.length > 0 && visible.every((img) => img.naturalWidth > 0)
            );
          });
          assert.ok(
            requests
              .filter((name) => name.endsWith(".webp"))
              .every(
                (name) => Number(name.match(/-(\d+)\.webp$/u)?.[1]) <= 180,
              ),
          );
          await capture("list-" + width);
          await target.click();
          await page.locator(ready).waitFor();
          assert.equal(await page.locator("main h1").innerText(), title);
          if (width === 375) await page.locator(".groups-breadcrumb a").click();
          else await page.goBack();
          await page.locator('#groups-results[aria-busy="false"]').waitFor();
          assert.equal(page.url(), address);
          assert.equal(
            await page.locator("#groups-status").inputValue(),
            "all",
          );
          assert.equal(
            await page.locator("#groups-sort").inputValue(),
            "followers",
          );
          assert.match(
            await page.locator("#groups-page-info").innerText(),
            /第 2 /,
          );
          const after = await page.evaluate(() => window.scrollY);
          assert.ok(
            Math.abs(before - after) <= 2,
            `滚动偏差 ${before} → ${after}`,
          );
          await page.locator("#groups-query").fill("云梦");
          await page.locator("#groups-query").press("Enter");
          const card = page.locator('[data-group-id="g410"]');
          assert.ok((await card.innerText()).includes(activityCity));
          assert.equal(
            await card
              .locator('a[href="events.html?group=g410&period=all"]')
              .count(),
            1,
          );
          await card.locator("h3 a").click();
          await page.locator(ready).waitFor();
          await page.locator('a[href="#group-events"]').click();
          const position = await page.evaluate(() => window.scrollY);
          await page
            .locator('a[href="events/e-weibo-5379710587503897.html"]')
            .click();
          assert.match(await page.locator("main h1").innerText(), /云梦/);
          await capture("event-" + width);
          await page.goBack();
          await page.locator(ready).waitFor();
          const restored = await page.evaluate(() => window.scrollY);
          assert.ok(
            Math.abs(position - restored) <= 2,
            `详情滚动偏差 ${position} → ${restored}`,
          );
          await page.locator(".groups-breadcrumb a").click();
          await page.locator('#groups-results[aria-busy="false"]').waitFor();
          assert.equal(
            await page.locator("#groups-query").inputValue(),
            "云梦",
          );
        },
      );
    await scenario("original", 320, async (page, requests, capture) => {
      await page.goto(origin + "/group.html?group=g001");
      await page.locator(ready).waitFor();
      await page.waitForFunction(
        () => document.querySelector(".groups-visual img")?.naturalWidth > 0,
      );
      const loads = requests.filter((path) =>
        /\.(jpe?g|png|webp)$/iu.test(path),
      );
      assert.equal(loads.length, 1);
      assert.match(
        loads[0],
        /^\/assets\/media-optimized\/[a-f0-9]+-320\.webp$/u,
      );
      await capture("image-320");
      const original = page.getByText("查看原图", { exact: true });
      const href = await original.getAttribute("href");
      await original.click();
      await page.waitForFunction(
        () => document.querySelector("img")?.naturalWidth > 0,
      );
      assert.equal(page.url(), origin + "/" + href);
    });
  }
  const report = {
    browser: browser.version(),
    checks,
    errors,
    scriptGzip: Object.fromEntries(
      [...scripts].map(([name, bytes]) => [
        name,
        gzipSync(bytes, { level: 9 }).length,
      ]),
    ),
  };
  await writeFile(
    path.join(output, probe ? "probe.json" : "browser.json"),
    JSON.stringify(report, null, 2),
  );
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
