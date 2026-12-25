import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packageSite } from "../scripts/packageSite.mjs";
import { withTinySite, failSwitch } from "./packageSiteFixture.mjs";
import { sha256 } from "../scripts/validateMedia.mjs";

// 仅打开合成候选本地文件，每次用全新上下文，避免浏览器缓存掩盖缺失和混版。
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const output = fileURLToPath(
  new URL("../reports/package-site/", import.meta.url),
);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  channel: process.env.BROWSER_CHANNEL || "msedge",
});
const checks = [];
const errors = [];
try {
  await withTinySite(async ({ root, read, put, at, build }) => {
    async function check(stage, label, width) {
      const context = await browser.newContext({
        viewport: { width, height: 640 },
        offline: true,
      });
      try {
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(error.message));
        const url = (name) => pathToFileURL(at(".build/site/" + name)).href;
        const event = JSON.parse(await read(".build/site/data/events.v1.json"))
          .events[0];
        assert.equal(event.title, "合成场次");
        await page.goto(url("index.html"));
        const text = await page.locator("main").innerText();
        assert.equal(text, label + " · " + event.title);
        assert.deepEqual(
          JSON.parse(await page.locator("body").getAttribute("data-summary")),
          {},
        );
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        );
        await page.screenshot({
          path: path.join(output, stage + "-script.png"),
          clip: { x: 0, y: 0, width, height: 70 },
        });
        await page.goto(url("events/" + event.id + ".html"));
        const title = await page.locator("h1").innerText();
        assert.equal(title, event.title);
        await page.screenshot({ path: path.join(output, stage + "-page.png") });
        checks.push({
          stage,
          width,
          text,
          title,
          sha256: sha256(await read(".build/site/manifest.sha256")),
        });
      } finally {
        await context.close();
      }
    }
    await packageSite(root);
    await check("initial", "甲版", 320);
    const data = await read("data/events.v1.json");
    await put("data/events.v1.json", data.replace("合成场次", "另一场次"));
    await assert.rejects(packageSite(root), /构建输入已变化/);
    await check("rejected", "甲版", 320);
    await put("data/events.v1.json", data);
    await build("乙版");
    await assert.rejects(
      failSwitch(() => packageSite(root)),
      /模拟切换失败/,
    );
    await check("restored", "甲版", 320);
    await packageSite(root);
    await check("replaced", "乙版", 390);
    assert.equal(
      new Set(checks.slice(0, 3).map((item) => item.sha256)).size,
      1,
    );
    assert.notEqual(checks[2].sha256, checks[3].sha256);
    assert.deepEqual(errors, []);
  });
} finally {
  await writeFile(
    path.join(output, "browser.json"),
    JSON.stringify({ browser: browser.version(), checks, errors }, null, 2),
  );
  await browser.close();
}
