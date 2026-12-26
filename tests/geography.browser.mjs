import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";

// 使用宿主已有 Playwright，避免仅为人工验收增加生产依赖。
const modulePath = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(
  modulePath ? pathToFileURL(modulePath).href : "playwright"
);
const base = process.env.GEOGRAPHY_PREVIEW_URL ?? "http://127.0.0.1:4188";
const output = path.resolve("reports/geography-ui");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "msedge",
});
const results = [];
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1050 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${base}/geography.html`);
  await page.locator(".geography-marker").first().waitFor();
  assert.equal(await page.locator("#geography-map-status").isVisible(), false);
  const initialLinks = await page
    .locator("#geography-group-list a")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
  assert.equal(initialLinks.length, 24);
  assert.equal(new Set(initialLinks).size, 24);
  const firstItem = await page
    .locator("#geography-group-list li")
    .first()
    .elementHandle();
  await page.locator("#geography-more").click();
  assert.equal(await page.locator("#geography-group-list li").count(), 48);
  assert.equal(await firstItem.evaluate((node) => node.isConnected), true);
  await firstItem.dispose();
  results.push("加载更多只追加新团体，保留前一批名单节点");
  assert.equal((await page.locator(".geography-province").count()) > 20, true);
  const options = await page
    .locator("#geography-province option")
    .evaluateAll((nodes) =>
      nodes.map((node) => ({ value: node.value, label: node.textContent })),
    );
  const gd = options.find((entry) => /广东/u.test(entry.label));
  assert.ok(gd, "完整字典应有广东省");
  const draft = page.locator("#geography-query");
  await draft.fill("未提交的团名");
  await page.locator("#geography-province").selectOption(gd.value);
  assert.match(new URL(page.url()).searchParams.get("province"), /广东/u);
  const provinceUrl = page.url();
  const cities = await page
    .locator("#geography-city option")
    .evaluateAll((nodes) =>
      nodes.map((node) => ({ value: node.value, label: node.textContent })),
    );
  const sz = cities.find((entry) => /深圳/u.test(entry.label));
  assert.ok(sz);
  await page.locator("#geography-city").selectOption(sz.value);
  assert.equal(await draft.inputValue(), "未提交的团名");
  assert.equal(new URL(page.url()).searchParams.has("q"), false);
  assert.equal(new URL(page.url()).searchParams.has("province"), false);
  assert.match(new URL(page.url()).searchParams.get("city"), /深圳/u);
  assert.match(
    await page.locator("#geography-results-heading").textContent(),
    /深圳/u,
  );
  const cityMeta = await page
    .locator(".geography-group-meta")
    .allTextContents();
  assert.ok(
    cityMeta.length > 0 && cityMeta.every((text) => /深圳/u.test(text)),
  );
  await page.goBack();
  assert.equal(page.url(), provinceUrl);
  assert.equal(await draft.inputValue(), "");
  assert.equal(await page.locator("#geography-city").inputValue(), "");
  await page.locator("#geography-city").selectOption(sz.value);
  await page.locator("#geography-parent").click();
  assert.match(new URL(page.url()).searchParams.get("province"), /广东/u);
  assert.equal(new URL(page.url()).searchParams.has("city"), false);
  results.push("广东→深圳仅匹配深圳；浏览器后退恢复广东");

  await draft.fill("  未提交的团名  ");
  await page.locator("#geography-role").selectOption("founding");
  await page.locator("#geography-status").selectOption("all");
  await page.locator("#geography-fit").click();
  assert.equal(await draft.inputValue(), "  未提交的团名  ");
  assert.equal(new URL(page.url()).searchParams.has("q"), false);
  await draft.press("Enter");
  assert.equal(new URL(page.url()).searchParams.get("q"), "未提交的团名");
  assert.equal(await draft.inputValue(), "未提交的团名");
  await draft.fill("另一份未提交的草稿");
  await page.locator("#geography-reset").click();
  assert.equal(await draft.inputValue(), "");
  assert.equal(new URL(page.url()).searchParams.has("q"), false);
  results.push(
    "省市、口径、状态与适合区域保留未提交词，搜索、历史和重置同步草稿",
  );

  await page.goto(`${base}/geography.html?province=广东&city=深圳`);
  assert.equal(
    await page.locator("#geography-province").inputValue(),
    "__combined",
  );
  assert.equal(
    await page.locator("#geography-city").inputValue(),
    "__combined",
  );
  assert.match(
    await page.locator("#geography-result-summary").textContent(),
    /广东.*或.*深圳/u,
  );
  results.push("旧省市并集链接显示组合地区");

  await page.goto(`${base}/geography.html?province=青海`);
  await page.locator("#geography-empty").waitFor();
  assert.match(
    await page.locator("#geography-map-heading").textContent(),
    /青海/u,
  );
  await page.reload();
  assert.match(
    await page.locator("#geography-map-heading").textContent(),
    /青海/u,
  );
  results.push("空地区尚未收录与刷新恢复");

  await page.locator("#geography-reset").click();
  await page.locator("#geography-query").fill('<img src=x onerror="alert(1)">');
  await page.locator("#geography-query").press("Enter");
  await page.locator("#geography-empty").waitFor();
  assert.equal(await page.locator("#geography-result-summary img").count(), 0);
  assert.match(
    await page.locator("#geography-result-summary").textContent(),
    /<img/u,
  );
  results.push("团名检索、空结果和XSS文本呈现");

  await page.locator("#geography-reset").click();
  const viewport = page.locator("#geography-map svg");
  const focusedMarker = page.locator(".geography-marker:focus-visible");
  const resizeMap = async (width) => {
    const previous = await viewport.getAttribute("viewBox");
    await page.setViewportSize({ width, height: 1050 });
    await page.waitForFunction(
      (old) =>
        document.querySelector("#geography-map svg").getAttribute("viewBox") !==
        old,
      previous,
    );
  };
  // 桌面独立的武汉点在窄屏并入另一组，恢复桌面应回到原点。
  await viewport.press("Tab");
  await page.getByRole("button", { name: /^武汉市等/u }).focus();
  const original = await focusedMarker.getAttribute("data-cluster");
  await resizeMap(375);
  const merged = await focusedMarker.getAttribute("data-cluster");
  assert.notEqual(merged, original);
  assert.ok(merged.split("|").includes("geonames-1791247"));
  await resizeMap(1440);
  assert.equal(await focusedMarker.getAttribute("data-cluster"), original);
  results.push("键盘焦点跟随原城市跨聚合合并与拆分");

  // 武汉并入上海点后，聚合中心在窄屏右边界之外，不能先聚焦即将隐藏的点。
  await page.goto(`${base}/geography.html?lng=82&lat=31.8&zoom=1`);
  await viewport.press("Tab");
  await page.getByRole("button", { name: /^武汉市等/u }).focus();
  const readFocus = await viewport.evaluateHandle((svg) => {
    const targets = [];
    const record = (event) => targets.push(event.target.tagName);
    svg.addEventListener("focusin", record);
    return () => {
      svg.removeEventListener("focusin", record);
      return targets;
    };
  });
  await resizeMap(375);
  assert.deepEqual(await readFocus.evaluate((read) => read()), ["svg"]);
  await readFocus.dispose();
  assert.ok(
    await page
      .locator('.geography-marker[data-cluster*="geonames-1791247"]')
      .evaluate((node) => node.style.display === "none"),
  );
  assert.ok(await viewport.evaluate((svg) => svg.matches(":focus-visible")));
  await resizeMap(1440);
  await page.locator("#geography-reset").click();
  results.push("视口外聚合点仅回焦地图一次");

  await viewport.focus();
  await viewport.press("+");
  await page.waitForFunction(
    () => Number(new URL(window.location.href).searchParams.get("zoom")) > 1,
  );
  await viewport.press("ArrowRight");
  const beforePan = new URL(page.url()).searchParams.get("lng");
  await page.waitForFunction(
    (previous) =>
      new URL(window.location.href).searchParams.get("lng") !== previous,
    beforePan,
  );
  assert.equal(
    await viewport.evaluate((node) => node.matches(":focus-visible")),
    true,
  );
  results.push("键盘缩放、方向键平移与清晰焦点");

  await page.locator("#geography-reset").click();
  const initialZoom = await page.locator("#geography-scale").textContent();
  const box = await viewport.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -180);
  await page.waitForFunction(
    (text) => document.querySelector("#geography-scale").textContent !== text,
    initialZoom,
  );
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 + 60,
    box.y + box.height / 2 + 30,
    { steps: 8 },
  );
  await page.mouse.up();
  results.push("鼠标滚轮与拖动");

  await page.locator("#geography-reset").click();
  const multi = page.getByRole("button", { name: /个城市.*放大展开/u }).first();
  if (await multi.count()) {
    await multi.focus();
    await multi.press("Enter");
    await page.waitForFunction(
      () => Number(new URL(window.location.href).searchParams.get("zoom")) > 1,
    );
    results.push("全国聚合点键盘展开");
  }
  await page.locator("#geography-reset").click();
  const single = page
    .getByRole("button", { name: /支团体，查看名单/u })
    .first();
  if (await single.count()) {
    await single.click();
    assert.ok(new URL(page.url()).searchParams.has("city"));
    assert.ok((await page.locator(".geography-group-link").count()) > 0);
    const href = await page
      .locator(".geography-group-link")
      .first()
      .getAttribute("href");
    assert.match(href, /^group\.html\?group=g\d+/u);
    results.push("城市点点击联动名单与独立档案链接");
  }

  await page.locator("#geography-reset").click();
  if (await page.locator("#geography-unknown").isVisible()) {
    await page.locator("#geography-unknown").click();
    assert.equal(new URL(page.url()).searchParams.get("unknown"), "1");
    assert.equal(await page.locator(".geography-marker").count(), 0);
    assert.match(
      await page.locator("#geography-results-heading").textContent(),
      /待核实/u,
    );
    results.push("未知地区保留入口且不伪造地图点位");
  }
  await page.locator("#geography-reset").click();
  await page.screenshot({
    path: path.join(output, "desktop-1440.png"),
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  // 全站减少动画规则使用 0.01ms !important，允许该近零兼容值。
  assert.ok(
    parseFloat(
      await page
        .locator("#geography-reset")
        .evaluate((node) => window.getComputedStyle(node).transitionDuration),
    ) <= 0.001,
  );

  const mobile = await browser.newContext({
    viewport: { width: 375, height: 812 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  const phone = await mobile.newPage();
  phone.on("pageerror", (error) => errors.push(error.message));
  await phone.goto(`${base}/geography.html`);
  await phone.locator(".geography-marker").first().waitFor();
  assert.equal(
    await phone.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  // details 收起时，浏览器可能仍返回内部网格的零高矩形。分开实测两种状态，避免漏验折叠入口或二级链接。
  const menu = phone.locator(".site-nav > details");
  const toggle = menu.locator("summary");
  const links = menu.locator("a");
  const primary = phone.locator(".site-nav > a, .site-nav > details > summary");
  async function checkTargets(targets, count, width) {
    assert.equal(await targets.count(), count);
    const invalid = await targets.evaluateAll((nodes) =>
      nodes
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          const topmost = document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          );
          return (
            rect.width < 40 ||
            rect.height < 40 ||
            rect.left < 0 ||
            rect.right > window.innerWidth ||
            !node.contains(topmost)
          );
        })
        .map((node) => node.textContent.trim()),
    );
    assert.deepEqual(
      invalid,
      [],
      `${width}px 导航尺寸、边界或遮挡异常 ${invalid.join("、")}`,
    );
  }
  for (const width of [360, 390, 414, 375]) {
    await phone.setViewportSize({ width, height: 812 });
    assert.equal(await menu.evaluate((node) => node.open), false);
    await checkTargets(primary, 5, width);
    await toggle.tap();
    assert.equal(await menu.evaluate((node) => node.open), true);
    await checkTargets(links, 8, width);
    for (const link of await links.all()) {
      await link.tap({ trial: true, timeout: 3000 });
    }
    await toggle.tap();
    assert.equal(await menu.evaluate((node) => node.open), false);
    assert.equal(
      await phone.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      ),
      false,
    );
  }
  results.push("360、375、390、414px 下实测主导航与更多菜单的触摸尺寸和遮挡");
  const undersized = await phone
    .locator(
      ".geography-page button:not([hidden]), .geography-filters select, .geography-filters input",
    )
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && (rect.width < 40 || rect.height < 40);
        })
        .map((node) => node.textContent),
    );
  assert.deepEqual(undersized, []);
  await phone.screenshot({
    path: path.join(output, "mobile-375.png"),
    fullPage: true,
  });
  await phone.screenshot({
    path: path.join(output, "mobile-375-viewport.png"),
    fullPage: false,
  });
  await phone.locator("#geography-map").scrollIntoViewIfNeeded();
  const touchBox = await phone.locator("#geography-map svg").boundingBox();
  const centerX = touchBox.x + touchBox.width / 2;
  const centerY = touchBox.y + touchBox.height / 2;
  const cdp = await mobile.newCDPSession(phone);
  const touchPoints = (radius, dx = 0) => [
    { x: centerX - radius + dx, y: centerY, id: 1 },
    { x: centerX + radius + dx, y: centerY, id: 2 },
  ];
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: touchPoints(35),
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: touchPoints(65),
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await phone.waitForFunction(
    () => Number(new URL(window.location.href).searchParams.get("zoom")) > 1.5,
  );
  // 保持双指间距不变，单独检查平移确实改变了经度。
  const afterZoom = new URL(phone.url()).searchParams;
  assert.ok(afterZoom.has("lng"));
  for (const [type, points] of [
    ["touchStart", touchPoints(65)],
    ["touchMove", touchPoints(65, 25)],
    ["touchEnd", []],
  ]) {
    await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  }
  await phone.waitForFunction(
    (lng) => new URL(window.location.href).searchParams.get("lng") !== lng,
    afterZoom.get("lng"),
  );
  const afterPan = new URL(phone.url()).searchParams;
  assert.ok(afterPan.has("lng"));
  assert.equal(afterPan.get("zoom"), afterZoom.get("zoom"));
  results.push("375px真实触摸事件双指缩放与等距平移");
  await phone.locator("#geography-reset").click();
  await phone.locator("#geography-province").selectOption(gd.value);
  await phone.locator("#geography-city").selectOption(sz.value);
  await phone.screenshot({
    path: path.join(output, "mobile-375-city.png"),
    fullPage: true,
  });
  results.push(
    "1440px与375px无水平溢出，375px可见地图控件至少40px，减少动画偏好有效",
  );

  const failed = await context.newPage();
  await failed.route("**/assets/groups-data.js", (route) => route.abort());
  await failed.goto(`${base}/geography.html`);
  await failed.getByRole("alert").waitFor();
  assert.equal(await failed.locator("#geography-query").isDisabled(), true);
  assert.match(
    await failed.locator("#geography-result-summary").textContent(),
    /无法读取/u,
  );
  const failedMap = await context.newPage();
  await failedMap.addInitScript(() => {
    window.ResizeObserver = class {
      constructor() {
        throw new Error("模拟渲染资源不可用");
      }
    };
  });
  await failedMap.goto(`${base}/geography.html`);
  await failedMap.locator("#geography-map-status[role=alert]").waitFor();
  assert.ok((await failedMap.locator(".geography-group-link").count()) > 0);
  assert.equal(
    await failedMap.locator("#geography-province").isEnabled(),
    true,
  );
  results.push("团体资源失败和底图渲染失败有明确回退");
  const failedImages = await context.newPage();
  const blocked = new Set();
  await failedImages.route("**/*", (route) => {
    if (route.request().resourceType() !== "image") return route.continue();
    blocked.add(route.request().url());
    return route.abort();
  });
  await failedImages.goto(`${base}/geography.html`);
  const avatar = failedImages.locator(".geography-avatar:has(img)").first();
  await avatar.scrollIntoViewIfNeeded();
  await avatar.locator("img[hidden]").waitFor({ state: "attached" });
  const broken = await avatar.locator("img").evaluate((img) => img.src);
  assert.ok(blocked.has(broken));
  assert.ok(await avatar.isVisible());
  assert.ok((await avatar.textContent()).trim());
  results.push("头像加载失败保留文字与原有占位");
  assert.deepEqual(errors, []);
  await writeFile(
    path.join(output, "browser-evidence.json"),
    JSON.stringify({ passed: results, consoleErrors: errors }, null, 2),
    "utf8",
  );
  console.log(results.join("\n"));
} finally {
  await browser.close();
}
