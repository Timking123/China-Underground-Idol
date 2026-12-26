import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const root = fileURLToPath(new URL("../", import.meta.url));
const group = {
  id: "g001",
  name: "合成团🎫",
  handle: "@公开账号",
  aliases: [],
  status: "确认存续",
  isActive: true,
  founding: { province: null, city: null },
  activity: { province: "广东省", city: "深圳市" },
  styleLabel: "测试",
  styleState: "editorial",
  styleNote: "",
  tags: [],
  avatar: null,
  visual: null,
  officialUrl: null,
  wikiUrl: null,
  followers: null,
  sources: [],
};
const catalog = {
  schemaVersion: "idol-catalog-v1",
  archiveDate: "2026-12-26",
  groups: [group],
};
const event = {
  id: "e-fixture",
  title: "合成演出",
  date: "2026-12-28",
  province: "广东省",
  city: "深圳",
  venue: "原场馆",
  address: null,
  opensAt: null,
  startsAt: "18:00",
  endsAt: null,
  status: "scheduled",
  performers: [{ groupId: group.id, name: group.name }],
  notes: "",
  poster: null,
  sources: [
    {
      kind: "organizer",
      label: "官宣",
      publisher: "主办方",
      url: "https://example.org/post",
      observedAt: "2026-12-26T03:00:00Z",
    },
  ],
};
const events = {
  schemaVersion: "idol-events-v1",
  coverage: "partial",
  updatedAt: "2026-12-26T04:00:00Z",
  events: [event],
};
const version = createHash("sha256")
  .update(JSON.stringify(["group", group.id, "handle", [group]]))
  .digest("hex");
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ["src/content/page.ts"],
  bundle: true,
  write: false,
  minify: true,
  format: "iife",
  target: "es2022",
  charset: "utf8",
  legalComments: "none",
  plugins: [
    {
      name: "synthetic-events",
      setup(api) {
        api.onLoad({ filter: /events\.v1\.json$/ }, () => ({
          contents: JSON.stringify(events),
          loader: "json",
        }));
      },
    },
  ],
});
const code = outputFiles[0].text;
const license = await readFile(
  new URL("LICENSE", import.meta.resolve("@noble/hashes/sha2.js")),
  "utf8",
);
assert.ok(code.includes(license.trim().replaceAll("\r\n", "\n")));
const files = new Map([
  [
    "contribute.html",
    await readFile(path.join(root, "contribute.html"), "utf8"),
  ],
  ["assets/contribute.js", code],
  [
    "assets/groups-data.js",
    "window.IDOL_GROUPS_DATA=" + JSON.stringify(catalog) + ";",
  ],
  ["assets/metrics.js", ""],
  ["app.css", ""],
  ["styles/content.css", ""],
  ["styles/site.css", ""],
]);
const scratch = path.join(root, ".build");
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(path.join(scratch, "field-version-"));
let browser;
try {
  for (const [name, body] of files) {
    const target = path.join(directory, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  const file = pathToFileURL(path.join(directory, "contribute.html")).href;
  const https = "https://correction.invalid/contribute.html";
  const query =
    "?kind=group&id=g001&field=handle&before=伪造内容&version=不可信";
  browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-gpu",
      "--disable-background-networking",
      "--renderer-process-limit=1",
      "--num-raster-threads=1",
    ],
  });
  const page = await browser.newPage({
    serviceWorkers: "block",
    locale: "zh-CN",
    viewport: { width: 375, height: 812 },
  });
  page.setDefaultTimeout(4000);
  const sent = [],
    errors = [],
    config = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // 只让本次生成的文件走文件系统。HTTP 与 HTTPS 都仅在浏览器内部应答。
  await page.route("**/*", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (
      url.protocol === "file:" &&
      req.url().startsWith(pathToFileURL(directory + path.sep).href)
    )
      return route.continue();
    if (url.hostname !== "correction.invalid") return route.abort();
    const name = url.pathname.slice(1);
    if (files.has(name))
      return route.fulfill({
        body: files.get(name),
        contentType:
          (name.endsWith(".html")
            ? "text/html"
            : name.endsWith(".js")
              ? "text/javascript"
              : "text/css") + "; charset=utf-8",
      });
    if (name === "api/v1/public-config") {
      config.push(url.protocol);
      return route.fulfill({
        json: {
          code: 0,
          data: { acceptFeedback: true, fieldCorrections: true },
        },
      });
    }
    if (name === "api/v1/feedback") {
      sent.push(req.postDataJSON());
      return route.fulfill({ status: 409, json: { code: 409 } });
    }
    return route.abort();
  });
  await page.addInitScript(() => {
    if (window.location.hash === "#denied")
      Object.defineProperty(window.crypto.subtle, "digest", {
        value: async () => {
          window.digestRejected = true;
          throw new Error("拒绝");
        },
      });
    if (window.location.hash === "#missing")
      Object.defineProperty(window, "crypto", { value: undefined });
    if (window.location.hash === "#blocked")
      Object.defineProperty(window, "crypto", {
        get() {
          throw new Error("不可访问");
        },
      });
    if (window.location.hash === "#unavailable")
      Object.defineProperty(window, "TextEncoder", { value: undefined });
  });
  const at = (id) => page.locator("#" + id);
  const observed = [];
  for (const [pageUrl, mode] of [
    [file, ""],
    [file, "#missing"],
    [https.replace("https:", "http:"), ""],
    [https, ""],
    [https, "#denied"],
  ]) {
    // 仅改变片段会沿用原文档和同意状态，必须让每次能力注入发生在挂载之前。
    await page.goto("about:blank");
    await page.goto(pageUrl + query + mode);
    await at("correction-card").waitFor();
    const env = await page.evaluate(() => ({
      protocol: window.location.protocol,
      secure: window.isSecureContext,
      subtle: !!window.crypto?.subtle,
    }));
    observed.push({ ...env, mode });
    if (mode === "#missing") assert.equal(env.subtle, false);
    if (mode === "#denied")
      assert.equal(await page.evaluate(() => window.digestRejected), true);
    if (env.protocol === "http:")
      assert.deepEqual(env, {
        protocol: "http:",
        secure: false,
        subtle: false,
      });
    assert.equal(await at("correction-version").getAttribute("title"), version);
    assert.match(await at("correction-current").textContent(), /@公开账号/u);
    assert.equal(await at("online-contact").count(), 0);
    assert.equal(await at("correction-reason").getAttribute("required"), "");
    await at("draft-source").fill("https://example.org/notice");
    await at("draft-details").fill("新公开账号");
    await at("correction-reason").fill("合成原文已注明");
    await page.locator("#draft-fields button[type=submit]").click();
    const draft = await at("draft-preview").inputValue();
    assert.ok(draft.includes("资料版本：" + version));
    assert.doesNotMatch(
      draft,
      /伪造内容|不可信|file:|field-version-|private@example/u,
    );
    if (env.protocol === "https:") {
      const before = sent.length;
      assert.equal(await at("online-consent").isChecked(), false);
      await at("online-submit").click();
      assert.equal(sent.length, before);
      await at("online-consent").check();
      await at("online-submit").click();
      await page.waitForFunction(() =>
        document
          .querySelector("#draft-status")
          .textContent.includes("资料或提交编号已变化"),
      );
      assert.equal(sent.length, before + 1);
      assert.equal(sent.at(-1).correction.version, version);
      assert.equal(sent.at(-1).contact, "");
      assert.equal(await at("draft-details").inputValue(), "新公开账号");
    }
  }
  assert.deepEqual(config, ["https:", "https:"]);
  for (const [kind, id, field, records] of [
    ["event", event.id, "venue", [event]],
    [
      "city",
      "深圳",
      "events",
      [
        [[group.id, group.name, group.activity]],
        [
          [
            event.id,
            event.title,
            event.city,
            event.venue,
            event.address,
            event.sources,
          ],
        ],
      ],
    ],
  ]) {
    const link = new URL(file);
    link.search = new URLSearchParams({ kind, id, field });
    link.hash = "blocked";
    await page.goto(link.href);
    await at("correction-card").waitFor();
    const expected = createHash("sha256")
      .update(JSON.stringify([kind, id, field, records]))
      .digest("hex");
    assert.equal(
      await at("correction-version").getAttribute("title"),
      expected,
    );
    assert.equal(await at("online-submit").count(), 0);
    assert.equal(await at("draft-target").inputValue(), id);
  }
  await page.goto("about:blank");
  await page.goto(https + query + "#unavailable");
  assert.match(await at("draft-context").textContent(), /无法核对资料版本/u);
  assert.equal(await at("online-submit").count(), 0);
  assert.equal(await at("draft-fields").isDisabled(), false);
  await at("draft-target").fill("手动核实");
  await at("draft-details").fill("测试说明");
  await page.locator("#draft-fields button[type=submit]").click();
  assert.match(await at("draft-preview").inputValue(), /测试说明/u);
  await page.goto(https + query + "&id=g002#denied");
  assert.match(await at("draft-context").textContent(), /入口参数无效/u);
  assert.equal(await at("correction-card").isHidden(), true);
  assert.equal(await at("draft-target").inputValue(), "");
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browser.version(),
      observed,
      syntheticSubmissions: sent.length,
    }),
  );
} finally {
  await browser?.close();
  assert.equal(path.dirname(directory), scratch);
  assert.ok(path.basename(directory).startsWith("field-version-"));
  await rm(directory, { recursive: true, force: true });
}
