import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildGroupCatalog } from "../scripts/groupCatalog.mjs";

// 与 geography.browser.mjs 共用本机浏览器入口。统计金标直接数公开名录，不复用页面选择器。
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const base = process.env.GEOGRAPHY_PREVIEW_URL ?? "http://127.0.0.1:4188";
const output = path.resolve(
  process.env.GEOGRAPHY_REPORT_DIR ?? "reports/geography-ui",
);
const { groups: archives } = await buildGroupCatalog(
  fileURLToPath(new URL("../", import.meta.url)),
);
const groups = archives.filter(
  (g) => !["事务所账号", "企划账号"].includes(g.status),
);
const expected = (city, active = false) => {
  const rows = groups.filter((g) => !active || g.isActive);
  return [
    rows
      .filter((g) => [city, city + "市"].includes(g.activity.city))
      .map((g) => g.id),
    rows
      .filter((g) =>
        [city, city + "市"].some((name) =>
          g.tags.includes("跨城活动 · " + name),
        ),
      )
      .map((g) => g.id),
  ];
};
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "msedge",
});
try {
  for (const width of [1440, 375]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 375 ? 812 : 960 },
      hasTouch: width === 375,
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.name));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === new URL(base).origin
        ? route.continue()
        : route.abort(),
    );
    const checkWidth = async () => {
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        ),
        false,
      );
    };
    const ids = (locator) =>
      locator.evaluateAll((nodes) =>
        nodes.map((node) => new URL(node.href).searchParams.get("group")),
      );
    const checkMap = async (city, active = false) => {
      const [local, cross] = expected(city, active);
      assert.equal(
        await page.locator("#geography-count").innerText(),
        `本地 ${local.length} 支 · 跨城 ${cross.length} 支`,
      );
      const more = page.locator("#geography-more");
      for (let i = 24; i < local.length; i += 24) await more.click();
      assert.deepEqual(
        await ids(page.locator("#geography-group-list a")),
        local,
      );
      assert.deepEqual(await ids(page.locator("#geography-cross a")), cross);
      assert.equal(
        await page.locator("#geography-empty").isVisible(),
        !local.length && !cross.length,
      );
      await checkWidth();
    };
    const checkCity = async (city, active = false) => {
      const [local, cross] = expected(city, active);
      assert.equal(
        await page.locator(".city-group-counts").innerText(),
        `本地 ${local.length} 支 · 跨城 ${cross.length} 支`,
      );
      assert.deepEqual(await ids(page.locator("#city-local a")), local);
      assert.deepEqual(await ids(page.locator("#city-cross a")), cross);
      await checkWidth();
    };
    await page.goto(base + "/geography.html");
    assert.equal(
      await page.locator("#geography-count").innerText(),
      groups.length + " 支",
    );
    assert.equal(await page.locator("#geography-status").inputValue(), "all");
    assert.equal(await page.locator("#geography-province option").count(), 35);
    await page.locator("#geography-city").selectOption({ label: "深圳市" });
    await checkMap("深圳");
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(output, `map-${width}.png`) });
    await page.locator("#geography-status").selectOption("active");
    await page.reload();
    await checkMap("深圳", true);
    await page.locator("#geography-links a[href^='city.html']").click();
    await checkCity("深圳", true);
    await page.locator("[data-group-status=all]").click();
    await checkCity("深圳");
    await page.locator("#city-cross summary").click();
    const [local, cross] = expected("深圳");
    assert.equal(
      await page.locator("#city-cross li:visible").count(),
      cross.length,
    );
    assert.deepEqual(
      await ids(page.locator("#city-cross li:visible a")),
      cross,
    );
    await page
      .locator("#city-groups")
      .evaluate((node) => node.scrollIntoView());
    await page.screenshot({ path: path.join(output, `city-${width}.png`) });
    await page.locator(".city-directory-links a[href^='groups.html']").click();
    await page.waitForURL("**/groups.html?*");
    assert.equal(new URL(page.url()).searchParams.get("status"), "all");
    assert.equal(new URL(page.url()).searchParams.get("city"), "深圳");
    const cards = page.locator("#groups-results .groups-card h3 a");
    await cards.first().waitFor();
    // 全国档案、单团和账号总数在页首，地域计数只看当前状态下的单团。
    const archiveSummary = await page.locator("#groups-archive").innerText();
    assert.deepEqual(archiveSummary.split(" · ").slice(0, 3), [
      `共 ${archives.length} 份档案`,
      `${groups.length} 份团体档案（${groups.filter((g) => g.isActive).length} 份标记存续）`,
      `${archives.length - groups.length} 份账号档案`,
    ]);
    const [activeLocal, activeCross] = expected("深圳", true);
    assert.equal(
      await page.locator("#groups-area-note").innerText(),
      `其中 ${activeLocal.length} 个标记为存续，${local.length - activeLocal.length} 个为其他状态。`,
    );
    const status = page.locator("#groups-status");
    const next = page.locator("#groups-next");
    for (const [mode, localIds, crossIds] of [
      ["all", local, cross],
      ["active", activeLocal, activeCross],
    ]) {
      if (mode === "active") await status.selectOption(mode);
      assert.equal(await status.inputValue(), mode);
      assert.equal(
        await page.locator("#groups-count").innerText(),
        `本地 ${localIds.length} 份团体档案 · 另有跨城 ${crossIds.length} 份`,
      );
      // 同一跨城团既能开档案，也能回首页定位。逐行验两个去向，不能把链接数当团数。
      const crossRows = page.locator("#groups-other-cities li");
      assert.equal(await crossRows.count(), crossIds.length);
      for (const entry of ["group.html", "index.html"]) {
        const links = crossRows.locator(`a[href^="${entry}?group="]`);
        assert.deepEqual(await ids(links), crossIds);
        assert.ok(
          await links.evaluateAll((nodes) =>
            nodes.every(
              (node) => node.closest("li")?.querySelectorAll("a").length === 2,
            ),
          ),
        );
      }
      // 名录可能分页。每页必须前进，且最后一页不得遗漏或多出任何团号。
      const listed = [];
      while (listed.length < localIds.length) {
        if (listed.length) await next.click();
        const pageIds = await ids(cards);
        assert.ok(pageIds.length);
        listed.push(...pageIds);
        assert.equal(
          await next.isDisabled(),
          listed.length === localIds.length,
        );
      }
      assert.deepEqual(listed, localIds);
      await checkWidth();
    }
    for (const city of ["广州", "上海", "武汉", "揭阳"]) {
      await page.goto(base + "/geography.html?city=" + city);
      await checkMap(city);
      await page.locator("#geography-links a[href^='city.html']").click();
      await checkCity(city);
    }
    const missing = groups.filter((g) => !g.activity.province);
    await page.goto(base + "/geography.html?pending=province");
    assert.equal(
      await page.locator("#geography-count").innerText(),
      missing.length + " 支",
    );
    const province = groups.find((g) => g.activity.province && !g.activity.city)
      ?.activity.province;
    if (province) {
      await page.goto(
        base +
          "/geography.html?" +
          new URLSearchParams({ province, pending: "city" }),
      );
      const pending = groups.filter(
        (g) => g.activity.province === province && !g.activity.city,
      );
      assert.equal(
        await page.locator("#geography-count").innerText(),
        pending.length + " 支",
      );
      assert.equal(await page.locator(".geography-marker").count(), 0);
    }
    await page.goto(base + "/geography.html");
    const empty = await page
      .locator("#geography-province option")
      .evaluateAll(
        (nodes) => nodes.find((n) => n.textContent.endsWith(" · 0"))?.value,
      );
    if (empty) {
      await page.locator("#geography-province").selectOption(empty);
      await page.reload();
      assert.equal(
        await page.locator("#geography-province").inputValue(),
        empty,
      );
      assert.ok(await page.locator("#geography-empty").isVisible());
      assert.equal(
        await page.locator("#geography-empty h3").innerText(),
        "暂无已核实记录",
      );
      assert.equal(await page.locator("#geography-links a").count(), 0);
    }
    await checkWidth();
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        width,
        groups: groups.length,
        missing: missing.length,
        empty: empty ?? null,
        errors,
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
