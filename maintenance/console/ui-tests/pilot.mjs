import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { baseline, capture, master, checks } from "../tests/pilot-fixture.mjs";
import { buildPilotProgress } from "../../../scripts/pilotWeeklySummary.mjs";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../../../src/admin/editorial.ts", import.meta.url)),
  ],
  platform: "browser",
  format: "iife",
  globalName: "editor",
  bundle: true,
  write: false,
});
const css = await readFile(
  new URL("../public/admin.css", import.meta.url),
  "utf8",
);
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 320, height: 720 },
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const requests = [],
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const origin = "https://pilot.invalid/";
  await context.route("**/*", (route) => {
    if (
      route.request().url() === origin &&
      route.request().isNavigationRequest()
    )
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>合成核对</title><body></body></html>',
      });
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(origin);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(async (data) => {
    for (const key of ["localStorage", "sessionStorage", "indexedDB"])
      Object.defineProperty(window, key, {
        get() {
          throw new Error("本机保存已禁用");
        },
      });
    window.writes = [];
    const api = async (key, method, request) => {
      if (key === "editorial/baseline") return data;
      if (key === "editorial?page=1")
        return { page: 1, pageSize: 10, total: 0, items: [] };
      if (key === "editorial/pilot-draft" && method !== "PATCH")
        return window.draft;
      window.writes.push({ key, method, request });
      // 合成保存回显只使用原有合同，不能依赖后端回传归档的完整性。
      if (
        window.acceptDraft &&
        (key === "editorial" || key === "editorial/pilot-draft")
      ) {
        const revision = {
          ...request.input,
          id: "pilot-draft",
          version: request.expectedVersion + 1,
          status: "draft",
          history: [],
        };
        window.draft = {
          revision,
          diff: Object.entries(revision.patch).map(([field, after]) => ({
            field,
            before: data.events[0][field],
            after,
          })),
          baselineConflict: false,
        };
        return revision;
      }
      throw new Error("合成请求已截获");
    };
    document.body.append(await window.editor.renderEditorial(api));
  }, baseline);
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const control = (name) =>
    (["省份", "城市", "场馆", "地址", "公开说明"].includes(name)
      ? page.locator(".editorial-patch-fields")
      : page
    ).getByLabel(name, { exact: true });
  const overflow = async () =>
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
  await page.getByText("六城试用周报 · 离线填写", { exact: true }).tap();
  assert.ok(
    await page
      .getByText("node scripts/pilotWeeklySummary.mjs --help", { exact: true })
      .isVisible(),
  );
  await click("新建活动修订");
  await control("关联投稿编号").fill("synthetic");
  await control("目标活动").selectOption(baseline.events[0].id);
  await control("修订场馆").check();
  await page.getByText("载入已核场馆提示（可选）", { exact: true }).tap();
  const fixture = (name, text) => ({
    name,
    mimeType: "application/json",
    buffer: Buffer.from(text),
  });
  const load = (raw) =>
    control("选择主档和核验文件").setInputFiles([
      fixture("events.v1.json", raw),
      fixture("event-verifications.v1.json", checks),
    ]);
  await load(master);
  await page.getByText(/已载入 4 条/u).waitFor();
  const options = page.locator("datalist option");
  assert.deepEqual(
    await options.evaluateAll((rows) => rows.map((o) => o.value)),
    ["合成甲馆", "合成乙馆"],
  );
  await control("场馆").fill("合成乙馆");
  await page.getByText(/同名多址，请核对本场原文/u).waitFor();
  await page.getByText(/旧地址.*公开说明/u).waitFor();
  await control("修订地址").check();
  assert.equal(await control("地址").inputValue(), "合成旧路一号");
  await load(master + " ");
  await page.getByText(/文件无法核对/u).waitFor();
  assert.equal(await options.count(), 0);
  assert.equal(await control("场馆").inputValue(), "合成乙馆");
  await control("修订公开说明").check();
  await control("公开说明").fill("请走南门");
  await control("公开修订依据").fill("已依据合成主办原文完成地点复核");
  await page.getByText("从原文归档摘录", { exact: true }).press("Enter");
  const raw = capture(
    {},
    "本次演出改至合成乙馆。\r\n合成新路二号。\r\n入场请走南门。",
  );
  const selected = raw.bodyText.split("\r\n").slice(0, 2).join("\r\n");
  const paste = control("粘贴归档 JSON");
  await paste.fill(JSON.stringify(capture({ kind: "wiki" })));
  await click("检查粘贴内容");
  await page.getByText(/百科不能作证/u).waitFor();
  assert.equal(await control("来源标题").inputValue(), "");
  await control("来源标题").fill("我的标题");
  await paste.fill(JSON.stringify(raw));
  await click("检查粘贴内容");
  const body = control("选中要摘录的连续原文（最多 3000 字）");
  await body.press("Control+a");
  await click("用选区填入本条证据");
  await page.getByText(/已有不同内容/u).waitFor();
  assert.equal(await control("来源标题").inputValue(), "我的标题");
  assert.equal(await control("公开来源链接").inputValue(), "");
  await control("来源标题").fill("");
  await click("清空临时内容");
  await control("或选取归档文件（最多 8 MiB）").setInputFiles(
    fixture("proof.json", JSON.stringify(raw)),
  );
  await body.waitFor();
  await overflow();
  for (const width of [375, 1440, 320]) {
    await page.setViewportSize({ width, height: 812 });
    await overflow();
  }
  await body.press("Control+Home");
  await body.press("Delete");
  assert.equal(await body.inputValue(), raw.bodyText.replaceAll("\r\n", "\n"));
  await body.press("Control+Shift+ArrowDown");
  await body.press("Control+Shift+ArrowDown");
  assert.equal(
    await body.evaluate((e) =>
      e.value.slice(e.selectionStart, e.selectionEnd).trim(),
    ),
    selected.replaceAll("\r\n", "\n"),
  );
  await body.press("Tab");
  assert.ok(
    await page
      .getByRole("button", { name: "用选区填入本条证据" })
      .evaluate((e) => document.activeElement === e),
  );
  await page.keyboard.press("Enter");
  const excerpt = control("支持修订的原文摘录");
  assert.equal(await excerpt.inputValue(), selected.replaceAll("\r\n", "\n"));
  assert.equal(
    await excerpt.evaluate((e) => document.activeElement === e),
    true,
  );
  assert.equal(
    await control("归档观察时间（含时区）").inputValue(),
    raw.fetchedAt,
  );
  assert.equal(await control("维护证据编号").inputValue(), raw.captureId);
  assert.equal(await paste.inputValue(), "");
  assert.equal(await body.count(), 0);
  const partial = page
    .locator(".editorial-evidence > .editorial-warning")
    .filter({ hasText: "部分归档，仅能辅助核对" });
  await partial.waitFor();
  assert.equal(
    await page
      .getByText("从原文归档摘录", { exact: true })
      .evaluate((e) => e.parentElement.open),
    false,
  );
  assert.equal(await page.locator(".editorial-supports :checked").count(), 0);
  for (const name of ["场馆", "地址", "公开说明"])
    await page
      .locator(".editorial-supports")
      .getByLabel(name, { exact: true })
      .check();
  const save = () => click("保存修订并待审核");
  await save();
  await page.getByText(/请修订地址或勾选未知/u).waitFor();
  const confirm = control("已核对本场原文，确认新场馆仍在这个地址");
  await control("地址").fill("合肥市合成旧路一号");
  await page.getByText(/省市前缀.*旧地址/u).waitFor();
  assert.equal(await confirm.isChecked(), false);
  await save();
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await confirm.check();
  await control("地址").fill("安徽省合肥市合成旧路一号");
  assert.equal(await confirm.isChecked(), false);
  await confirm.check();
  await control("场馆").fill("另一馆");
  assert.equal(await confirm.isChecked(), false);
  await control("场馆").fill("合成乙馆");
  await control("地址").fill("合成新路二号");
  assert.equal(await confirm.isVisible(), false);
  const saved = await excerpt.inputValue();
  await excerpt.fill("追加未经归档文字");
  await save();
  await page.getByText(/与导入的归档不符/u).waitFor();
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await excerpt.fill(saved);
  await save();
  await page.getByText(/合成请求已截获/u).waitFor();
  const writes = await page.evaluate(() => window.writes);
  assert.equal(writes.length, 1);
  const input = writes[0].request.input;
  assert.deepEqual(input.patch, {
    venue: "合成乙馆",
    address: "合成新路二号",
    notes: "请走南门",
  });
  assert.deepEqual(input.evidence, [
    {
      captureId: raw.captureId,
      url: raw.source.sourceUrl,
      label: raw.source.label,
      publisher: raw.source.publisher,
      kind: "organizer",
      observedAt: "2026-01-05T04:30:01.100Z",
      excerpt: selected,
      supports: ["venue", "address", "notes"],
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(input),
    /bodyText|schemaVersion|evidenceSha256|event-verifications/u,
  );
  await control("地址").fill("安徽省合肥市合成旧路一号");
  await partial.waitFor();
  await confirm.check();
  await page.evaluate(() => {
    window.acceptDraft = true;
  });
  await save();
  await page.getByRole("button", { name: "核验通过" }).waitFor();
  await page.getByText(/省市前缀.*旧地址/u).waitFor();
  await partial.waitFor();
  await page.getByText(/已复核同址的新场馆与地址/u).waitFor();
  const stored = await page.evaluate(() => window.writes[1].request.input);
  assert.deepEqual(stored, {
    ...input,
    patch: { ...input.patch, address: "安徽省合肥市合成旧路一号" },
  });
  await click("编辑修订 / 重载基线");
  // 保存后重开原证据，UTC 写法不应阻止从同一份归档重新选择更完整的原文。
  const observed = control("归档观察时间（含时区）");
  assert.equal(await observed.inputValue(), stored.evidence[0].observedAt);
  await excerpt.fill("");
  await page.getByText("从原文归档摘录", { exact: true }).press("Enter");
  await paste.fill(JSON.stringify(raw));
  await click("检查粘贴内容");
  await body.press("Control+a");
  await observed.fill("2026-01-05T18:31:01.1+14:01");
  await click("用选区填入本条证据");
  await page.getByText(/已有不同内容/u).waitFor();
  assert.equal(await excerpt.inputValue(), "");
  await observed.fill(stored.evidence[0].observedAt);
  await body.press("Control+a");
  await click("用选区填入本条证据");
  assert.equal(
    await excerpt.inputValue(),
    raw.bodyText.replaceAll("\r\n", "\n"),
  );
  assert.equal(await observed.inputValue(), raw.fetchedAt);
  assert.equal(await control("维护证据编号").inputValue(), raw.captureId);
  assert.equal(await page.locator("fieldset.editorial-evidence").count(), 1);
  await observed.fill("2026-01-05T04:30:01.1Z");
  // 在同份草稿中从同城切到异地。之前的勾选不能授权另一城市，也不能沿用同址问法。
  await control("地址").fill("合肥市，合成旧路一号");
  await confirm.check();
  for (const [key, value] of [
    ["城市", "宁波市"],
    ["省份", "浙江省"],
  ]) {
    await control("修订" + key).check();
    await control(key).fill(value);
    await page
      .locator(".editorial-supports")
      .getByLabel(key, { exact: true })
      .check();
  }
  await control("地址").fill("宁波市，");
  await page.getByText(/地址缺少具体地点/u).waitFor();
  await save();
  assert.equal(await page.evaluate(() => window.writes.length), 2);
  await control("地址").fill("宁波市，合成旧路一号");
  const newCity = control("已按本场原文核对新城市、场馆和门牌");
  assert.equal(await newCity.isChecked(), false);
  assert.equal(await confirm.count(), 0);
  await save();
  assert.equal(await page.evaluate(() => window.writes.length), 2);
  await newCity.check();
  await control("地址").fill("浙江省宁波市合成旧路一号");
  assert.equal(await newCity.isChecked(), false);
  await newCity.check();
  await save();
  await page.getByText(/已复核新城市、场馆和门牌/u).waitFor();
  assert.equal(await page.getByText(/已复核同址|仍在这个地址/u).count(), 0);
  const changed = await page.evaluate(() => window.writes[2]);
  assert.equal(changed.method, "PATCH");
  assert.deepEqual(changed.request.input.evidence, [
    {
      ...stored.evidence[0],
      excerpt: raw.bodyText,
      supports: ["province", "city", "venue", "address", "notes"],
    },
  ]);
  assert.deepEqual(changed.request.input.patch, {
    ...input.patch,
    province: "浙江省",
    city: "宁波市",
    address: "浙江省宁波市合成旧路一号",
  });
  await overflow();
  console.log("后台合成页面通过，含拒绝存储、键盘与触屏、320 / 375 / 1440。");
  // 只有本地交付目录另备主持人原表时才做原件互操作，不把交付物打进后台。
  if (process.env.PILOT_RECORD_HTML) {
    const html = await readFile(process.env.PILOT_RECORD_HTML, "utf8");
    await page.setContent(html);
    const progress = buildPilotProgress(1, {
      维护分钟: 120,
      "实扣 Credit": "0.01",
      重复收费次数: 0,
      未核公开条数: 0,
      合肥: 1,
      东莞: 2,
      长春: 3,
      南宁: 0,
      青岛: 0,
      宁波: 4,
    });
    assert.deepEqual(
      await page
        .locator("#ledger [name]")
        .evaluateAll((rows) => rows.map((row) => row.name)),
      Object.keys(progress.fields),
    );
    await page
      .locator("#pick")
      .setInputFiles(fixture("trial.json", JSON.stringify(progress)));
    await page.locator("#read").click();
    await page
      .locator("#notice")
      .filter({ hasText: "已在本页载入进度" })
      .waitFor();
    assert.deepEqual(
      await page
        .locator("#ledger [name]")
        .evaluateAll((rows) =>
          Object.fromEntries(rows.map((row) => [row.name, row.value])),
        ),
      progress.fields,
    );
    assert.match(await page.locator("#week1").textContent(), /10 条/u);
    console.log("主持人原表 66 项顺序和逐项回读通过。");
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
