import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const context = { window: {} };
vm.runInNewContext(
  await readFile(path.join(root, "assets/groups-data.js"), "utf8"),
  context,
);
const { groups } = context.window.IDOL_GROUPS_DATA;
const single = groups.filter(
  (g) => !["事务所账号", "企划账号"].includes(g.status),
);
const images = process.env.MAP_SHOTS;
if (images) await mkdir(images, { recursive: true });
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "msedge",
  headless: true,
  args: ["--disable-background-networking", "--disable-gpu"],
});
const base = "https://home.invalid/";
try {
  for (const width of [1440, 375, 320]) {
    const ctx = await browser.newContext({
      viewport: { width, height: width > 860 ? 1000 : 850 },
      locale: "zh-CN",
      serviceWorkers: "block",
      reducedMotion: "reduce",
      hasTouch: width <= 860,
    });
    try {
      const page = await ctx.newPage();
      const failures = [],
        requests = [];
      page.on("pageerror", (e) => failures.push(e.message.slice(0, 150)));
      page.setDefaultTimeout(4500);
      let noCatalog = false;
      await ctx.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (
          url.origin !== new URL(base).origin ||
          route.request().method() !== "GET"
        )
          return route.abort();
        const file = url.pathname.slice(1);
        if (
          !/^(?:index\.html|app\.(?:js|css)|styles\/site\.css|assets\/[a-z0-9/._-]+)$/iu.test(
            file,
          ) ||
          file.includes("..")
        )
          return route.abort();
        requests.push(file);
        if (noCatalog && file === "assets/groups-data.js") return route.abort();
        try {
          await route.fulfill({ path: path.join(root, file) });
        } catch {
          failures.push("读取 " + file);
          await route.abort();
        }
      });
      await page.goto(base + "index.html");
      const shot = async (label) => {
        if (images)
          await page.screenshot({
            path: path.join(images, width + "-" + label + ".png"),
            animations: "disabled",
          });
      };
      const report = async () =>
        page.evaluate(() => ({
          shown: document.querySelectorAll(".idol-node:not(.is-filtered)")
            .length,
          selected: document.querySelector(".idol-node.is-selected")?.dataset
            .id,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          coverage: document.querySelector("#public-coverage-line").textContent,
          avatars: document.querySelectorAll(".node-visual image").length,
        }));
      await page.waitForTimeout(225);
      await shot("overview");
      const initial = await report();
      console.log(width, initial, requests.length, "首屏请求", failures);
      assert.equal(initial.overflow, false);
      assert.equal(initial.shown, groups.length);
      assert.equal(
        initial.coverage,
        `图位 ${groups.length} / ${groups.length} · 团体档案 ${single.length} 份 · 机构或企划 ${groups.length - single.length} 份`,
      );
      assert.equal(initial.avatars, 0);
      assert.equal(
        await page.locator('[data-scope="all"]').getAttribute("aria-pressed"),
        "true",
      );
      assert.deepEqual(
        (
          await page
            .locator(".idol-node")
            .evaluateAll((items) => items.map((item) => item.dataset.id))
        ).sort(),
        Array.from(groups, (g) => g.id).sort(),
      );
      const input = page.locator("#idol-search");
      for (const [query, id] of [
        ["心象", "g153"],
        ["繪夢青空", "g487"],
        ["绘梦青空", "g487"],
        ["抹茶核Macha_c0re", "g300"],
        ["CheckPoint", "g1033"],
        ["2BAD", "g1167"],
        ["i-stage星辉旅途", "g1052"],
        ["YAIX", "g407"],
        ["g063", "g063"],
        ["g105", "g105"],
        ["g213", "g213"],
        ["g1110", "g1110"],
        ["g1156", "g1156"],
        ["g488", "g488"],
        ["g489", "g489"],
        ["g490", "g490"],
        ["g491", "g491"],
        ["g111", "g111"],
        ["g396", "g396"],
        ["g530", "g530"],
        ["空皇冠", "g532"],
      ]) {
        const g = groups.find((g) => g.id === id);
        await input.fill(query);
        assert.equal(
          await input.getAttribute("aria-activedescendant"),
          "search-option-" + id,
        );
        if (query === "心象") await shot("search");
        await input.press("Enter");
        await page.waitForTimeout(200);
        const found = await report();
        // 检查实际选中的详情图，避免把完整海报误作头像，也避免原图比格子大时被裁掉。
        if (g.avatar && !g.visual) {
          const result = await page
            .locator("#detail-poster")
            .evaluate(async (image) => {
              await image.decode();
              const frame = image
                .closest(".poster-stage")
                .getBoundingClientRect();
              const rect = image.getBoundingClientRect();
              const label = document
                .querySelector("#poster-label")
                .getBoundingClientRect();
              return {
                fit: image.ownerDocument.defaultView.getComputedStyle(image)
                  .objectFit,
                visible:
                  rect.width > 0 && rect.height > 0 && image.naturalWidth > 0,
                inside:
                  rect.left >= frame.left &&
                  rect.right <= frame.right &&
                  rect.top >= frame.top &&
                  rect.bottom <= label.top &&
                  label.bottom <= frame.bottom,
              };
            });
          assert.deepEqual(result, {
            fit: "scale-down",
            visible: true,
            inside: true,
          });
        }
        console.log(width, id, found);
        assert.equal(found.overflow, false);
        assert.equal(found.selected, id);
        assert.equal(await page.locator("#detail-name").textContent(), g.name);
        const displayed = await page
          .locator("#evidence-link")
          .getAttribute("href");
        assert.equal(displayed, g.sources[0].url, id);
        assert.notEqual(displayed, g.officialUrl, id);
        assert.doesNotMatch(
          displayed,
          /^https:\/\/(?:www\.sina\.cn\/media\/|weibo\.com\/(?:u|n)\/)/u,
        );
        const kind = g.profileInfo?.styleBasis ?? "unknown";
        assert.equal(
          await page.locator("#detail-editorial-style").textContent(),
          { official: "官方自述", editorial: "编辑分类", unknown: "依据不足" }[
            kind
          ],
          id,
        );
        assert.equal(
          await page.locator("#detail-style").textContent(),
          kind === "unknown" ? "风格待核" : g.styleLabel,
          id,
        );
        assert.ok(
          (
            await page.locator("#detail-activity-region").textContent()
          ).includes(g.activity.city),
        );
        // 易主档案须隔离原号和粉丝值，区别于当前账号仍在、数据待核的普通缺数档。
        const value = await page.locator("#detail-followers").textContent();
        if (id === "g105") {
          assert.equal(g.handle, "原账号用途已变");
          assert.equal(g.officialUrl, null);
          assert.equal(g.followers, null);
          assert.equal(value, "账号已变更");
          assert.equal(
            await page.locator("#profile-link").getAttribute("href"),
            null,
          );
        } else {
          assert.equal(value, g.followers?.display || "待核实");
        }
        assert.equal(
          await page.locator("#detail-status").textContent(),
          g.status,
        );
        assert.equal(
          await page.locator("#group-profile-link").getAttribute("href"),
          "group.html?group=" + id,
        );
        assert.ok(
          await page.locator(".idol-node.is-selected").evaluate((item) => {
            const point = new DOMPoint(0, 0).matrixTransform(
              item.getScreenCTM(),
            );
            const box = item.ownerSVGElement.getBoundingClientRect();
            return (
              point.x >= box.left &&
              point.x <= box.right &&
              point.y >= box.top &&
              point.y <= box.bottom
            );
          }),
        );
      }
      await shot("selected");
      const jump = page.locator("#map-jump");
      const option = jump.locator("option").filter({ hasText: "粉丝量 待核" });
      if (await option.count()) {
        await jump.selectOption({
          index: await option.evaluate((el) => el.index),
        });
        const target = (await report()).selected;
        assert.equal(groups.find((g) => g.id === target).followers, null);
        await input.fill("绘梦青空");
        await input.press("Enter");
      }
      await page.locator("#detail-panel").scrollIntoViewIfNeeded();
      await shot("detail");
      await page.locator('[data-scope="active"]').click();
      assert.equal(
        (await report()).shown,
        single.filter((g) => g.isActive).length,
      );
      await page.locator("#reset-filters").click();
      assert.equal((await report()).shown, groups.length);
      await page.locator(".site-evidence-details summary").click();
      await page.locator('[data-evidence-filter="unknown_followers"]').click();
      assert.equal(
        (await report()).shown,
        single.filter((g) => g.followers === null).length,
      );
      await page.locator("#reset-filters").click();
      for (const g of groups.filter((g) => !single.includes(g))) {
        await input.fill(g.name);
        await input.press("Enter");
        assert.equal((await report()).selected, g.id);
        assert.equal(
          await page.locator("#detail-band").textContent(),
          "机构与企划独立区",
        );
        assert.ok(
          (await page.locator("#account-note").textContent()).includes(
            g.status,
          ),
        );
      }
      await page.goto(base + "index.html?group=g487");
      await page.locator(".idol-node.is-selected").waitFor();
      assert.equal((await report()).selected, "g487");
      assert.equal(requests.includes("assets/page-data/catalog.json"), false);
      assert.equal(requests.includes("data.js"), false);
      noCatalog = true;
      await page.reload();
      assert.equal(await page.locator("#map-loading-help").isVisible(), true);
      assert.equal(await page.locator(".idol-node").count(), 0);
      assert.deepEqual(failures, []);
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}
