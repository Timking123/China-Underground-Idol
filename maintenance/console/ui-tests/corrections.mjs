import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { setup, ref, proposal, catalog } from "../tests/correction-fixture.mjs";
import {
  editorialDataset as initial,
  editorialTime,
} from "../tests/editorial-fixture.mjs";
import { createCorrection } from "../corrections.ts";
import { editorialSha256 } from "../editorial.ts";
import { resolveField } from "../../../src/content/correction.ts";
import { feedbackInput } from "../validation.ts";

// 定向验收使用正常浏览器入口和本机管理服务，仅代入合成团档和演出。
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
test("真实浏览器完成字段深链、投稿回执、冲突并列、复核与修订预填", async (t) => {
  const f = await setup(t, true);
  const editorialDataset = {
    ...initial,
    events: [
      {
        ...initial.events[0],
        venue: "合成旧馆",
        address: "合成旧址",
        status: "scheduled",
      },
    ],
  };
  f.replace(editorialDataset.events[0]);
  const output = path.join(f.root, "linked-review");
  await mkdir(output, { recursive: true });
  await mkdir(path.join(f.site, "styles"));
  for (const file of [
    "contribute.html",
    "styles/content.css",
    "styles/site.css",
    "app.css",
  ])
    await copyFile(file, path.join(f.site, file));
  for (const file of ["index.html", "admin.css"])
    await copyFile(
      "maintenance/console/public/" + file,
      path.join(f.admin, file),
    );
  for (const [entry, dest] of [
    ["content", "assets/contribute.js"],
    ["metrics", "assets/metrics.js"],
    ["admin", "admin.js"],
  ]) {
    const output = await build({
      entryPoints: ["src/" + entry + "/page.ts"],
      write: false,
      format: "iife",
      bundle: true,
      platform: "browser",
      charset: "utf8",
      target: "es2022",
      minify: entry !== "admin",
      plugins: [
        {
          name: "synthetic-events",
          setup(builder) {
            builder.onLoad({ filter: /[\\/]events\.v1\.json$/ }, () => ({
              contents: JSON.stringify(editorialDataset),
              loader: "json",
            }));
          },
        },
      ],
    });
    await writeFile(
      path.join(entry === "admin" ? f.admin : f.site, dest),
      output.outputFiles[0].contents,
    );
  }
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL ?? "msedge",
    args: ["--disable-gpu", "--disable-background-networking"],
  });
  const checks = [];
  try {
    const context = await browser.newContext({
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 320, height: 830 },
      reducedMotion: "reduce",
    });
    const errors = [];
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === f.base
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on("pageerror", (error) => errors.push(error.message));
    const sent = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/v1/feedback"))
        sent.push(request.postDataJSON());
    });
    const screenshot = async (name, locator = page) =>
      locator.screenshot({
        path: path.join(output, name + ".png"),
        ...(locator === page ? { fullPage: true } : {}),
      });
    const fits = async (name) => {
      const size = await page.evaluate(() => [
        document.documentElement.scrollWidth,
        innerWidth,
      ]);
      assert.ok(size[0] <= size[1], name + " " + size);
      checks.push(name);
    };
    const go = async (query) => {
      await page.goto(f.base + "/contribute.html?" + query);
      await page.waitForSelector("#online-submit:enabled");
    };
    const venue =
      "kind=event&id=" + ref.id + "&field=venue&oldValue=伪造&version=0";
    await go(venue);
    assert.equal(await page.locator("#online-contact").count(), 0);
    assert.match(
      await page.locator("#correction-current").textContent(),
      /合成旧馆/u,
    );
    assert.match(
      await page.locator("#correction-version").textContent(),
      /^版本 [a-f0-9]{10}$/u,
    );
    assert.equal(await page.locator("#draft-source").inputValue(), "");
    assert.ok(!(await page.locator("body").textContent()).includes("伪造"));
    await page.locator("#correction-references summary").click();
    assert.match(
      await page.locator("#correction-references").textContent(),
      /2026-09-18/u,
    );
    await page.locator("#correction-switch").click();
    assert.equal(await page.locator("#correction-alternatives a").count(), 11);
    await page.locator("#correction-switch").click();
    const fill = async (value) => {
      await page.locator("#draft-details").fill(value);
      await page.locator("#draft-source").fill(proposal().source);
      await page.locator("#online-consent").check();
    };
    await fill("<script>不应提交</script>");
    await page.locator("#online-submit").click();
    assert.match(await page.locator("#draft-status").textContent(), /纯文字/u);
    await fill("个人电话 １３８ ００００ ００００");
    await page.locator("#online-submit").click();
    assert.match(
      await page.locator("#draft-status").textContent(),
      /私人联系方式/u,
    );
    await fill(proposal().details);
    await page.getByRole("button", { name: "生成邮件草稿" }).click();
    assert.match(
      await page.locator("#draft-preview").inputValue(),
      /合成验收演出 · 场馆[\s\S]+合成星光现场/u,
    );
    assert.equal(sent.length, 0);
    await page.locator("#correction-reason").fill("合成主办方公布了场馆。");
    await fits("投稿页 320");
    await screenshot("01-投稿页-320");
    const accept = async (text) => {
      await page.locator("#online-submit").click();
      await page.locator("#draft-status").filter({ hasText: text }).waitFor();
    };
    await accept("已提交 · 待处理");
    const receipt = await page.locator("#draft-status").textContent();
    await page.locator("#online-consent").uncheck();
    await page.locator("#online-consent").check();
    await page.locator("#online-submit").click();
    assert.equal(await page.locator("#draft-status").textContent(), receipt);
    assert.equal(sent.length, 1);
    assert.equal(Object.hasOwn(sent[0].correction, "before"), false);
    assert.equal(sent[0].correction.version.length, 64);
    await go(venue);
    await fill(proposal().details);
    await accept("相同建议已受理");
    checks.push("旧值注入、执行内容、邮件草稿、重复状态");
    await go("kind=event&id=" + ref.id + "&field=startsAt");
    assert.equal(
      await page.locator("#draft-details").getAttribute("type"),
      "time",
    );
    await go("kind=event&id=" + ref.id + "&field=status");
    assert.equal(await page.locator("#draft-details option").count(), 5);
    await go("kind=city&id=深圳市");
    assert.match(
      await page.locator("#correction-title").textContent(),
      /深圳现场/u,
    );
    await go("kind=group&id=g101&field=name");
    assert.match(
      await page.locator("#correction-current").textContent(),
      /合成星团/u,
    );
    assert.equal(
      await page.locator("#correction-reason").getAttribute("required"),
      "",
    );
    await fill("合成新团名");
    await page.locator("#correction-reason").fill("新的官号公告，需复核身份。");
    await accept("已提交");
    await go("page=events&kind=event");
    assert.equal(await page.locator("#correction-card").isVisible(), false);
    assert.equal(await page.locator("#online-contact").isVisible(), true);
    assert.equal(await page.locator("#draft-target").inputValue(), "演出");
    checks.push("时间、状态、城市、团档、旧入口");
    // 同一字段的第九条关联意见必须能在详情内查看。
    const alternative = (details) => {
      const body = proposal(ref, details);
      body.correction.version = sent[0].correction.version;
      return body;
    };
    for (let i = 0; i < 8; i++)
      createCorrection(
        f.store,
        feedbackInput(alternative("合成备选地点" + i)),
        "192.0.2." + (30 + i),
        editorialTime,
        { ...catalog, ...editorialDataset },
      );
    assert.equal((await f.submit(alternative("另一合成场馆"))).status, 201);
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto(f.base + "/admin/#feedback");
    await page.locator("#username").fill(f.username);
    await page.locator("#password").fill(f.password);
    await page.locator("#login-submit").click();
    const open = async (name) =>
      page
        .locator("tbody tr")
        .filter({ hasText: name })
        .getByRole("button")
        .click();
    await open("合成星团");
    assert.equal(
      await page
        .locator('#review-status option[value="resolved"]')
        .isDisabled(),
      true,
    );
    assert.equal(await page.getByText("整理活动修订").count(), 0);
    await open("合成星光现场");
    const detail = page.locator(".detail-panel");
    await detail.getByRole("button", { name: "查看更多关联建议" }).click();
    await detail.getByText("合成备选地点0", { exact: false }).waitFor();
    assert.equal(
      await detail.getByText("冲突建议", { exact: true }).count(),
      9,
    );
    checks.push("关联建议第九条可见，显示版本和处理状态");
    for (const text of [
      "近 48 小时优先",
      "另一合成场馆",
      "同源 2 次",
      "影响范围",
      "合成星光现场",
    ])
      assert.ok((await detail.textContent()).includes(text), text);
    await page.locator("#review-checked").check();
    await page.locator("#review-observed").fill("2026-09-19T09:00");
    await page
      .locator("#review-note")
      .fill("已核对主办方原文，需跟进另一场馆的来源。");
    await screenshot("02-编辑核对-1440", detail);
    await page.setViewportSize({ width: 375, height: 900 });
    await fits("管理端 375");
    assert.ok(
      await page
        .locator(".feedback-table")
        .evaluate((node) => node.scrollWidth <= node.clientWidth),
    );
    await screenshot("04-收件箱-375", page.locator(".feedback-table"));
    await screenshot("03-编辑核对-375", detail);
    await page.getByRole("button", { name: "保存处理结果" }).click();
    await page.getByRole("button", { name: "整理活动修订" }).click();
    await page
      .locator(".editorial-workspace .editorial-patch-fields")
      .waitFor();
    assert.equal(
      await page.getByLabel("场馆", { exact: true }).first().inputValue(),
      proposal().details,
    );
    assert.equal(
      await page.getByLabel("公开来源链接", { exact: true }).inputValue(),
      proposal().source,
    );
    assert.equal(
      await page
        .getByLabel("归档观察时间（含时区）", { exact: true })
        .inputValue(),
      "",
    );
    assert.ok(await page.getByLabel("目标活动", { exact: true }).isDisabled());
    await page
      .getByLabel("归档观察时间（含时区）", { exact: true })
      .fill("2026-09-19T08:32:00.12+08:00");
    assert.equal(await page.getByLabel("来源类型").inputValue(), "");
    const address = page.getByLabel("修订地址", { exact: true });
    assert.ok(await address.isChecked());
    assert.ok(await address.isDisabled());
    const addressField = page
      .locator(".editorial-patch-field")
      .filter({ has: address });
    const unknown = addressField.getByLabel("尚未公布 / 未知");
    assert.ok(await unknown.isChecked());
    assert.ok(
      await page.getByLabel("修订活动状态", { exact: true }).isDisabled(),
    );
    assert.equal(
      await page
        .locator(".editorial-supports")
        .getByLabel("地址", { exact: true })
        .isChecked(),
      false,
    );
    const diff = page.locator(".editorial-workspace .editorial-diff");
    assert.match(await diff.textContent(), /合成旧址[\s\S]+尚未公布/u);
    await fits("改场修订 375");
    await screenshot("05-改场联动-375", diff);
    await unknown.uncheck();
    await addressField.getByLabel("地址", { exact: true }).fill("合成新址");
    assert.match(await diff.textContent(), /合成旧址[\s\S]+合成新址/u);
    checks.push("改场联动清空或重填地址、证据待选、无关字段锁定");
    assert.equal(
      await page
        .locator('.editorial-patch-fields option[value="scheduled"]')
        .textContent(),
      "计划举行",
    );
    const action = (name) => page.getByRole("button", { name, exact: true });
    const value = (name) => page.getByLabel(name, { exact: true });
    await value("来源标题").fill("合成改场公告");
    await value("发布者").fill("合成主办方");
    await value("来源类型").selectOption("organizer");
    await value("支持修订的原文摘录").fill("合成星光现场的新地址为合成新址。");
    await page
      .locator(".editorial-supports")
      .getByLabel("地址", { exact: true })
      .check();
    await page
      .getByText("维护归档关联（尚未归档可留空）", { exact: true })
      .click();
    await value("维护证据编号").fill("synthetic-linked-capture");
    await value("公开修订依据").fill("逐项对照主办改场公告与新地址原文。");
    await action("保存修订并待审核").click();
    await value("内部处理说明").fill("已核对改场原文及具体地址");
    await page.getByLabel("已核对公开字段").check();
    await action("核验通过").click();
    await action("交付维护候选").waitFor();
    const addressRef = { ...ref, field: "address" };
    const current = { ...catalog, ...editorialDataset };
    const objection = proposal(
      addressRef,
      "合成异议地址",
      "场馆补充公告给出了另一地址",
    );
    objection.correction.version = editorialSha256(
      resolveField(addressRef, current).material,
    );
    createCorrection(
      f.store,
      feedbackInput(objection),
      "192.0.2.85",
      editorialTime,
      current,
    );
    await action("交付维护候选").click();
    await page
      .locator(".editorial-detail .form-status")
      .filter({ hasText: "依据已变化" })
      .waitFor();
    await page.locator(".editorial-list-item").click();
    await page.getByText("另有建议 合成异议地址", { exact: true }).waitFor();
    assert.ok(await action("交付维护候选").isDisabled());
    await action("编辑修订 / 重载基线").click();
    await action("保存修订并待审核").click();
    await value("内部处理说明").fill("已重查异议原文，按经核实的合成新址处理");
    await page.getByLabel("已核对公开字段").check();
    assert.ok(await action("核验通过").isDisabled());
    await page.getByLabel("已逐项核对联动地点异议").check();
    await fits("联动异议复核 375");
    await screenshot(
      "06-地址异议-375",
      page.locator(".editorial-evidence").filter({ hasText: "合成异议地址" }),
    );
    await action("核验通过").click();
    await action("交付维护候选").click();
    await action("下载受限候选").waitFor();
    checks.push("改场后新地址异议暂停交付，重审逐项确认后可交付");
    const newer = proposal(addressRef, "后到的合成地址");
    newer.correction.version = objection.correction.version;
    createCorrection(
      f.store,
      feedbackInput(newer),
      "192.0.2.86",
      editorialTime,
      current,
    );
    let downloads = 0;
    page.on("download", () => downloads++);
    await value("内部处理说明").fill("保留本次核对记录");
    await action("下载受限候选").click();
    await page.getByText("另有建议 后到的合成地址", { exact: true }).waitFor();
    assert.equal(downloads, 0);
    assert.equal(await action("下载受限候选").count(), 0);
    assert.equal(await value("内部处理说明").inputValue(), "保留本次核对记录");
    checks.push("交付后异议使已打开页面停止导出，保留审核输入");
    await page.getByRole("button", { name: "新建活动修订" }).click();
    await page
      .getByRole("heading", { name: "新建活动修订", exact: true })
      .waitFor();
    for (const name of [
      "关联投稿编号",
      "目标活动",
      "公开来源链接",
      "归档观察时间（含时区）",
    ]) {
      const input = page.getByLabel(name, { exact: true });
      assert.equal(await input.inputValue(), "");
      assert.ok(await input.isEditable());
    }
    await page.getByLabel("目标活动").selectOption(ref.id);
    assert.equal(
      await page.getByLabel("修订场馆", { exact: true }).isDisabled(),
      false,
    );
    assert.equal(
      await page.getByLabel("修订场馆", { exact: true }).isChecked(),
      false,
    );
    await fits("新建修订 375");
    checks.push(
      "私人联系方式拦截、来源类型待选、计划举行措辞、一次性投稿与新建清空",
    );
    await page.locator("#logout").click();
    await page
      .locator("#login-status")
      .filter({ hasText: "已安全退出" })
      .waitFor();
    assert.equal(await page.locator(".detail-panel").count(), 0);
    checks.push("登录、高风险转人工、对照原文、修订预填与退出");
    f.replace({ venue: "新版场馆" });
    await go(venue);
    await fill("新建议");
    await accept("刷新核对现值");
    assert.equal(await page.locator("#draft-details").inputValue(), "新建议");
    checks.push("版本漂移保留未提交内容");
    await page.route("**/api/v1/public-config", (route) =>
      route.fulfill({
        json: { code: 0, data: { acceptFeedback: true, feedbackNotice: "" } },
      }),
    );
    await page.goto(f.base + "/contribute.html?" + venue);
    await page
      .locator("#draft-status")
      .filter({ hasText: "网页提交暂不可用" })
      .waitFor();
    assert.equal(await page.locator("#online-submit").isDisabled(), true);
    await fill(proposal().details);
    await page.getByRole("button", { name: "生成邮件草稿" }).click();
    assert.match(
      await page.locator("#draft-preview").inputValue(),
      /资料版本/u,
    );
    checks.push("旧接口仅开放邮件回退");
    assert.deepEqual(errors, []);
    const evidence = {
      browser: browser.version(),
      checks,
      errors,
      submitted: sent.length,
    };
    console.log(evidence);
    await writeFile(
      path.join(output, "browser.json"),
      JSON.stringify(evidence, null, 2) + "\n",
    );
  } finally {
    await browser.close();
  }
});
