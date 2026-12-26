import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, copyFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { createServer } from "node:net";
import { createConsoleServer } from "../server.ts";
import {
  createEditorialFixture,
  editorialDataset,
  editorialTime,
} from "../tests/editorial-fixture.mjs";
import {
  editorialSha256,
  mutateEditorial,
  recordEditorialReceipt,
} from "../editorial.ts";

// 只使用宿主已安装的浏览器工具，所有编译和截图写入 E 独占报告目录。
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(".");
const output = path.join(root, "reports/city-upgrade-e/ui");
await mkdir(output, { recursive: true });
const directory = await mkdtemp(path.join(output, "synthetic-"));
const password = randomBytes(32).toString("base64url");
const fixture = await createEditorialFixture(directory, password);
const first = {
  ...editorialDataset.events[0],
  startsAt: "14:00",
  venue: "合成午场馆",
};
const second = {
  ...first,
  id: "e-evening-synthetic-20260920",
  startsAt: "19:00",
  venue: "合成晚场馆",
};
await writeFile(
  path.join(fixture.site, "data/events.v1.json"),
  JSON.stringify({ ...editorialDataset, events: [first, second] }),
);
const admin = path.join(directory, "admin");
await build({
  absWorkingDir: root,
  entryPoints: ["src/admin/page.ts"],
  outfile: path.join(admin, "admin.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  charset: "utf8",
});
for (const name of ["index.html", "admin.css"])
  await copyFile(
    path.join(root, "maintenance/console/public", name),
    path.join(admin, name),
  );
const reservation = createServer();
await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const port = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const server = createConsoleServer({
  store: fixture.store,
  origin,
  trustedProxy: false,
  devStatic: true,
  adminDirectory: admin,
  siteDirectory: fixture.site,
  now: () => editorialTime,
  geo: {
    ready: false,
    locate: async () => ({ country: "未知", province: "未知", city: "未知" }),
    close() {},
  },
});
await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL,
});
const page = await browser.newPage({
  viewport: { width: 1440, height: 1050 },
  locale: "zh-CN",
});
const errors = [];
await page.route("**/*", (route) =>
  new URL(route.request().url()).origin === origin
    ? route.continue()
    : route.abort(),
);
page.on("pageerror", (error) => errors.push(error.message));
const checks = [];
function check(name, value) {
  assert.ok(value, name);
  checks.push(name);
}
async function screenshot(name) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: path.join(output, `${name}.png`),
    fullPage: true,
  });
}
async function ready() {
  await page.waitForFunction(() => {
    const title = { "#editorial": "活动资料修订", "#feedback": "投稿与反馈" }[
      location.hash
    ];
    return (
      document.querySelector("#view")?.getAttribute("aria-busy") === "false" &&
      !document.querySelector("#console")?.hidden &&
      (!title || document.querySelector("#view-title")?.textContent === title)
    );
  });
}
async function fillSource(section = page) {
  await section.getByLabel("来源标题", { exact: true }).fill("合成主办方公告");
  await section.getByLabel("发布者", { exact: true }).fill("合成主办方");
  await section
    .getByLabel("来源类型", { exact: true })
    .selectOption("organizer");
  await section
    .getByLabel("归档观察时间（含时区）", { exact: true })
    .fill("2026-09-19T09:00:00.1+08:00");
  await section
    .getByLabel("支持修订的原文摘录", { exact: true })
    .fill("合成验收演出将于合成星光现场举办。");
  await section
    .locator(".editorial-supports")
    .getByLabel("场馆", { exact: true })
    .check();
  await page
    .getByLabel("公开修订依据", { exact: true })
    .fill("已逐字段核对合成主办方原文，本次补充已公布场馆。");
}
try {
  await page.goto(origin + "/admin/");
  await page.getByLabel("管理员账号", { exact: true }).fill("editorial-admin");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录管理后台" }).click();
  await ready();
  await page.locator('[data-view="editorial"]').click();
  await ready();
  check(
    "空列表准确表达尚无修订",
    await page.getByText("尚无结构化修订。", { exact: false }).isVisible(),
  );
  await page.locator('[data-view="feedback"]').click();
  await ready();
  await page.getByRole("button", { name: "查看处理：", exact: false }).click();
  await page.getByRole("button", { name: "整理活动修订", exact: true }).click();
  await ready();
  check(
    "投稿编号与活动稳定身份自动带入",
    (await page.getByLabel("关联投稿编号").inputValue()) ===
      fixture.feedback.id &&
      (await page.getByLabel("目标活动").inputValue()) ===
        fixture.input.target.id,
  );
  await page.getByLabel("修订场馆", { exact: true }).check();
  const venue = page
    .locator(".editorial-patch-field")
    .filter({ has: page.getByLabel("修订场馆", { exact: true }) });
  await venue.getByLabel("尚未公布 / 未知", { exact: true }).uncheck();
  await venue.getByLabel("场馆", { exact: true }).fill("合成星光现场");
  await fillSource();
  check(
    "表单提供真实前后差异",
    await page
      .locator(".editorial-diff")
      .innerText()
      .then(
        (text) => text.includes(first.venue) && text.includes("合成星光现场"),
      ),
  );
  check(
    "活动状态以中文显示",
    await page.getByText("当前：尚未核实", { exact: true }).isVisible(),
  );
  await screenshot("desktop-editor");
  await page.setViewportSize({ width: 375, height: 812 });
  check(
    "375px 修订表单没有横向溢出",
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await screenshot("mobile-editor");
  const target = page.getByLabel("目标活动", { exact: true });
  const eventIdentity = (row, text) =>
    [row.id, row.venue, row.startsAt].every((value) => text.includes(value));
  for (const row of [first, second])
    check(
      "下拉区分同日同名场次 " + row.id,
      eventIdentity(
        row,
        await target.locator('option[value="' + row.id + '"]').innerText(),
      ),
    );
  const source = page.getByLabel("公开来源链接", { exact: true });
  const proof = await source.inputValue();
  await target.selectOption(second.id);
  await page.getByRole("button", { name: "继续编辑原场次" }).click();
  check(
    "取消切换保留场次与原文",
    (await target.inputValue()) === first.id &&
      (await source.inputValue()) === proof,
  );
  await target.selectOption(second.id);
  await page.getByRole("button", { name: "暂存并切换到空白表单" }).click();
  check(
    "新场次不继承原投稿、原文或修改",
    (await target.inputValue()) === second.id &&
      !(await source.inputValue()) &&
      !(await page.getByLabel("关联投稿编号").inputValue()) &&
      !(await page.getByLabel("修订场馆", { exact: true }).isChecked()),
  );
  await source.fill("https://example.org/evening");
  await target.selectOption(first.id);
  await page.getByRole("button", { name: "暂存并恢复目标场次" }).click();
  check(
    "切回完整恢复原始草稿",
    (await source.inputValue()) === proof &&
      (await venue.getByLabel("场馆", { exact: true }).inputValue()) ===
        "合成星光现场" &&
      (await page.getByLabel("支持修订的原文摘录").inputValue()).includes(
        "举办",
      ),
  );
  await page.setViewportSize({ width: 1440, height: 1050 });
  const excerpt = page.getByLabel("支持修订的原文摘录", { exact: true });
  const original = await excerpt.inputValue();
  const long = "演".repeat(3000);
  await excerpt.fill(long);
  const lastProof = page.locator("fieldset.editorial-evidence").last();
  for (const n of [1, 2]) {
    await page.getByRole("button", { name: "添加另一条证据" }).click();
    await lastProof
      .getByLabel("公开来源链接", { exact: true })
      .fill("https://example.org/proof-" + n);
    await fillSource(lastProof);
    await lastProof
      .getByLabel("支持修订的原文摘录", { exact: true })
      .fill(long);
  }
  let sent = 0;
  const countWrites = (request) => {
    if (
      request.method() === "POST" &&
      request.url() === origin + "/api/v1/admin/editorial"
    )
      sent++;
  };
  page.on("request", countWrites);
  await page.getByRole("button", { name: "保存修订并待审核" }).click();
  await page
    .getByText("超过 UTF-8 上限 24000 字节", { exact: false })
    .waitFor();
  page.off("request", countWrites);
  check(
    "超限时先提示 UTF-8 总字节并保留全部证据，不发请求",
    sent === 0 &&
      (await excerpt.count()) === 3 &&
      (await excerpt.last().inputValue()) === long,
  );
  for (let i = 0; i < 2; i++)
    await lastProof.getByRole("button", { name: "移除此证据" }).click();
  await excerpt.fill(original);
  await page.getByRole("button", { name: "保存修订并待审核" }).click();
  await page
    .getByRole("heading", { name: "待审核 · 第 1 版", exact: true })
    .waitFor();
  check(
    "归档时刻换算成旧版可读的 UTC 毫秒",
    (await page.locator(".editorial-detail").innerText()).includes(
      "2026-09-19T01:00:00.100Z",
    ),
  );
  check(
    "审批卡及列表常显场次身份",
    eventIdentity(first, await page.locator(".editorial-detail").innerText()) &&
      eventIdentity(
        first,
        await page.locator(".editorial-list-item").innerText(),
      ),
  );
  check(
    "未归档证据显示待核验且不能审核",
    await page
      .getByRole("button", { name: "核验通过", exact: true })
      .isDisabled(),
  );
  await page.getByRole("button", { name: "编辑修订 / 重载基线" }).click();
  await page
    .getByText("维护归档关联（尚未归档可留空）", { exact: true })
    .click();
  await page
    .getByLabel("维护证据编号", { exact: true })
    .fill("synthetic-editorial-capture");
  // 使用真实 API 失败响应核实输入保留，不修改 DOM 或模拟成功状态。
  await page
    .getByLabel("公开来源链接", { exact: true })
    .fill("http://127.0.0.1/private");
  await page.getByRole("button", { name: "保存修订并待审核" }).click();
  await page
    .getByText("证据须为不含凭据的公开网页链接；输入仍保留。", { exact: true })
    .waitFor();
  check(
    "保存错误保留表单",
    (await venue.getByLabel("场馆", { exact: true }).inputValue()) ===
      "合成星光现场",
  );
  await page
    .getByLabel("公开来源链接", { exact: true })
    .fill("https://example.org/editorial-proof");
  await page.getByRole("button", { name: "保存修订并待审核" }).click();
  await page
    .getByRole("heading", { name: "待审核 · 第 2 版", exact: true })
    .waitFor();
  await page
    .getByLabel("内部处理说明", { exact: true })
    .fill("已核验合成归档来源与所改字段");
  check(
    "公开预览须先核对隐私",
    await page
      .getByRole("button", { name: "核验通过", exact: true })
      .isDisabled(),
  );
  await screenshot("desktop-privacy");
  await page.getByLabel("已核对公开字段", { exact: false }).check();
  await page.getByRole("button", { name: "核验通过", exact: true }).click();
  await page
    .getByRole("heading", { name: "已审核待交付 · 第 3 版", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "交付维护候选", exact: true }).click();
  await page
    .getByRole("heading", { name: "已交付待维护 · 第 4 版", exact: true })
    .waitFor();
  check(
    "交付后只显示待维护并提供候选",
    await page.getByRole("button", { name: "下载受限候选" }).isVisible(),
  );
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "下载受限候选" }).click(),
  ]);
  check("候选可下载", download.suggestedFilename().startsWith("editorial-"));
  await screenshot("desktop-handoff");
  await page.setViewportSize({ width: 375, height: 812 });
  check(
    "375px 页面没有横向溢出",
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await screenshot("mobile-handoff");
  await page
    .getByLabel("内部处理说明", { exact: true })
    .fill("合成来源待重新核验，请求撤回");
  await page.getByRole("button", { name: "申请撤回候选", exact: true }).click();
  await page
    .getByRole("heading", { name: "等待维护确认撤回 · 第 5 版", exact: true })
    .waitFor();
  check(
    "撤回不会伪造完成状态",
    await page
      .getByText("已请求撤回，等待维护确认。", { exact: false })
      .isVisible(),
  );
  const revision = fixture.store.recordPage("editorial", 1, 20).items[0];
  recordEditorialReceipt(
    fixture.store,
    revision.id,
    {
      schemaVersion: "idol-editorial-receipt-v1",
      candidateId: revision.candidate.candidateId,
      candidateSha256: revision.candidateSha256,
      baselineSha256: revision.baselineSha256,
      resultSha256: null,
      snapshotManifestSha256: null,
      status: "withdrawn",
      runId: "synthetic-ui-maintenance",
      publicationId: null,
      message: "合成维护确认候选尚未应用，撤回完成。",
      completedAt: new Date(editorialTime).toISOString(),
    },
    "synthetic-maintenance",
    editorialTime,
  );
  await page.getByRole("button", { name: "刷新维护结果" }).click();
  await page.getByRole("button", { name: "已撤回 ·", exact: false }).click();
  await page
    .getByText("合成维护确认候选尚未应用，撤回完成。", { exact: true })
    .waitFor();
  check(
    "UI通过真实HTTP读取可信模块回执",
    await page.getByRole("heading", { name: "已撤回 · 第 6 版" }).isVisible(),
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("Tab");
  check(
    "键盘焦点可见且减少动画生效",
    await page.evaluate(() => {
      const active = document.activeElement;
      return (
        active instanceof HTMLElement &&
        active !== document.body &&
        getComputedStyle(document.querySelector("button"))
          .transitionDuration.split(",")
          .every((value) => parseFloat(value) <= 0.01)
      );
    }),
  );
  await screenshot("mobile-receipt");
  await page.setViewportSize({ width: 1440, height: 1050 });
  check(
    "1440px 页面没有横向溢出",
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await screenshot("desktop-receipt");
  // 模拟另一个编辑在同一场次换版后新建、重载修订，原窗口始终不重新登录或刷新整页。
  const saveOnBaseline = async (event, draft) => {
    const bytes = Buffer.from(
      JSON.stringify({ ...editorialDataset, events: [event, second] }),
    );
    await writeFile(path.join(fixture.site, "data/events.v1.json"), bytes);
    return mutateEditorial(
      fixture.store,
      draft ? "edit" : "create",
      draft?.id ?? null,
      {
        requestId: randomUUID(),
        expectedVersion: draft?.version ?? 0,
        input: { ...fixture.input, baselineSha256: editorialSha256(bytes) },
      },
      bytes,
      "synthetic-editor",
      editorialTime,
      () => {},
    );
  };
  const changed = { ...first, venue: "合成改场馆", startsAt: "16:00" };
  const draft = await saveOnBaseline(changed);
  await page.getByRole("button", { name: "刷新维护结果" }).click();
  const pending = page.getByRole("button", { name: "待审核 ·", exact: false });
  check(
    "刷新维护结果同步更新场次",
    eventIdentity(changed, await pending.innerText()),
  );
  const latest = { ...first, venue: "合成再改场馆", startsAt: "20:00" };
  const edited = await saveOnBaseline(latest, draft);
  await pending.click();
  await page.getByRole("heading", { name: "待审核 · 第 2 版" }).waitFor();
  const identity = page.locator(".editorial-detail > p.muted").first();
  const approval = page.getByRole("button", { name: "核验通过", exact: true });
  const privacy = page.getByLabel("已核对公开字段", { exact: false });
  await privacy.check();
  check(
    "旧窗口按详情基线展示最新馆名、开演时间和编号后才可审核",
    eventIdentity(latest, await identity.innerText()) &&
      eventIdentity(latest, await pending.innerText()) &&
      (await approval.isEnabled()),
  );
  await saveOnBaseline(changed, edited);
  // 详情返回时基线匹配，但重取场次身份前再次换版。即使勾选隐私核对也不能通过。
  await page.route(
    "**/api/v1/admin/editorial/baseline",
    async (route) => {
      await writeFile(
        path.join(fixture.site, "data/events.v1.json"),
        JSON.stringify({ ...editorialDataset, events: [first, second] }),
      );
      await route.continue();
    },
    { times: 1 },
  );
  await pending.click();
  await page.getByRole("heading", { name: "待审核 · 第 3 版" }).waitFor();
  await privacy.check();
  check(
    "读取场次时再次换版必须提示冲突并禁止通过",
    eventIdentity(first, await identity.innerText()) &&
      (await page
        .getByText("当前公开基线已变化", { exact: false })
        .isVisible()) &&
      (await approval.isDisabled()),
  );
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await page.locator("#login").waitFor({ state: "visible" });
  check(
    "退出清空修订私有节点",
    (await page.locator("#view").innerText()) === "",
  );
  assert.deepEqual(errors, []);
  await writeFile(
    path.join(output, "checks.json"),
    JSON.stringify(
      {
        checks,
        browserErrors: errors,
        screenshots: [
          "desktop-editor",
          "mobile-editor",
          "desktop-handoff",
          "mobile-handoff",
          "mobile-receipt",
          "desktop-receipt",
        ],
        limitation: "回执由可信本地模块写入合成结果；完整维护发布由 F 验证。",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  console.log(
    `编辑工作台真实浏览器验收通过：${checks.length} 项，截图位于 reports/city-upgrade-e/ui。`,
  );
} catch (error) {
  await screenshot("failure");
  throw error;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fixture.store.close();
  assert.ok(directory.startsWith(output + path.sep));
  await rm(directory, { recursive: true, force: true });
}
