import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createFeedRevision } from "../scripts/generateSubscriptions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const base = "https://calendar.invalid/";
const read = (name) => readFile(path.join(root, name));
const eventId = "e-weibo-5379620166701777";
const images = path.join(root, ".build/calendar-browser");
const source = {
  kind: "organizer",
  publisher: "主办方",
  label: "原文",
  url: "https://example.org/notice",
  observedAt: "2026-12-20T09:00:00Z",
};
const first = { groupId: "g173", name: "甲团" };
const second = { groupId: "g148", name: "乙团" };
const initial = "2026-12-20T10:00:00Z";
const edited = "2026-12-22T17:01:02Z";
const updatedSource = {
  ...source,
  url: "https://example.org/new",
  observedAt: edited,
  label: "新公告",
};
function fixtures() {
  const rows = [
    "move",
    "exit",
    "bind",
    "late",
    "cancel",
    "withdraw",
    "sold",
    "rename",
  ].map((key) => ({
    id: "e-test-" + key,
    title: "试演 " + key,
    date: "2026-12-27",
    province: "广东",
    city: "深圳",
    status: "scheduled",
    venue: "原场馆",
    address: "原地址",
    opensAt: "18:00",
    startsAt: "19:00",
    endsAt: null,
    performers: [first, second],
    notes: "",
    poster: null,
    sources: [source],
  }));
  const before = createFeedRevision({
    events: { events: rows },
    recordedAt: initial,
    reason: "原始场次",
  });
  const current = rows
    .filter((row) => row.id !== "e-test-withdraw")
    .map((row) => ({
      ...row,
      ...{
        "e-test-move": {
          date: "2027-01-01",
          city: "广州",
          venue: "新场馆",
          address: null,
          opensAt: null,
          startsAt: "00:01",
        },
        "e-test-exit": {
          performers: [second],
          notes: "主办公告甲团退出，整场照常。",
        },
        "e-test-bind": { performers: [{ ...first, groupId: "g003" }, second] },
        "e-test-late": { status: "postponed" },
        "e-test-cancel": { status: "cancelled" },
        "e-test-sold": { notes: "票务已售罄。" },
        "e-test-rename": {
          performers: [{ ...first, name: "甲团新名" }, second],
        },
      }[row.id],
    }));
  const events = {
    schemaVersion: "idol-events-v1",
    coverage: "partial",
    updatedAt: edited,
    events: current,
  };
  const changed = createFeedRevision({
    events,
    previousState: before.state,
    previousUpdates: before.history,
    recordedAt: edited,
    reason: "按主办公告更正 <img src=x onerror=alert(1)>",
  });
  const published = {
    ...events,
    updatedAt: "2026-12-23T00:00:00Z",
    events: current.map((row) =>
      ["e-test-move", "e-test-bind"].includes(row.id)
        ? {
            ...row,
            sources: [
              updatedSource,
              // 旧公告补录较晚，不能覆盖已核实的改场通知。
              { ...source, observedAt: "2026-12-22T23:00:00Z" },
              {
                ...source,
                kind: "aggregator",
                url: "https://example.org/extra",
                observedAt: "2026-12-22T22:00:00Z",
              },
            ],
          }
        : row,
    ),
  };
  const { state, history } = createFeedRevision({
    events: published,
    previousState: changed.state,
    previousUpdates: changed.history,
    recordedAt: published.updatedAt,
    reason: "补充出处",
  });
  return {
    "events.v1.json": published,
    "event-verifications.v1.json": {
      schemaVersion: "idol-event-verifications-v1",
      updatedAt: edited,
      coverage: "partial",
      records: [],
    },
    "feed-state.v1.json": state,
    "updates.v1.json": history,
  };
}

async function bundle(name, inputs, define = {}) {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ["src/" + name + "/page.ts"],
    write: false,
    bundle: true,
    minify: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    charset: "utf8",
    define,
    plugins: inputs
      ? [
          {
            name: "calendar-scenarios",
            setup(builder) {
              builder.onLoad({ filter: /\.v1\.json$/ }, (args) => {
                const data = inputs[path.basename(args.path)];
                return data
                  ? { loader: "json", contents: JSON.stringify(data) }
                  : undefined;
              });
            },
          },
        ]
      : [],
  });
  return Buffer.from(outputFiles[0].contents);
}

async function downloadText(page, selector) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(selector).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  await download.delete();
  return Buffer.concat(chunks).toString("utf8").replace(/\r\n /gu, "");
}

// 一次只开一个时钟页面。依次越过已知结束、48 小时和午夜，不派发可见性事件。
async function checkClock(browser, localAssets, assets, inputs, check, errors) {
  const sample = inputs["events.v1.json"].events.find(
    (row) => row.id === "e-test-sold",
  );
  const fixture = (key, changes) => ({
    ...sample,
    notes: "",
    id: "e-clock-" + key,
    title: key,
    date: "2026-12-25",
    opensAt: null,
    startsAt: null,
    ...changes,
  });
  const events = {
    ...inputs["events.v1.json"],
    events: [
      fixture("ending", { startsAt: "18:00", endsAt: "19:00" }),
      fixture("unknown", {}),
      fixture("late", { startsAt: "19:02", endsAt: null }),
      fixture("future", { date: "2026-12-27", startsAt: "19:01" }),
      fixture("cancel", { status: "cancelled" }),
    ],
  };
  const { state, history } = createFeedRevision({
    events,
    recordedAt: events.updatedAt,
    reason: "时钟边界",
  });
  const clockInputs = {
    ...inputs,
    "events.v1.json": events,
    "updates.v1.json": history,
    "feed-state.v1.json": state,
  };
  for (const name of ["events", "subscriptions"]) {
    const context = await browser.newContext({
      locale: "zh-CN",
      timezoneId: "America/Los_Angeles",
      viewport: { width: 375, height: 812 },
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    try {
      assets.set("assets/" + name + ".js", await bundle(name, clockInputs));
      await context.route("**/*", localAssets);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.clock.install({ time: new Date("2026-12-25T10:58:00Z") });
      await page.clock.pauseAt(new Date("2026-12-25T10:59:59Z"));
      await page.goto(base + name + ".html?city=深圳");
      const at = (selector) => page.locator(selector);
      const selected = page.url();
      if (name === "events") {
        const card = "#e-clock-ending";
        const count = () => at("#events-list article").count();
        const near = () =>
          at("#e-clock-future").getByText("近 48 小时").count();
        await at("#events-query").fill("尚未提交");
        await at(card + " .events-detail > summary").click();
        await at(card + " .events-detail-body").waitFor();
        await at(card + " .events-corrections > summary").click();
        const field = at(card + ' .events-correct[href*="field=venue"]');
        await field.focus();
        assert.equal(await count(), 5);
        await page.clock.fastForward(1000);
        check(
          (await count()) === 4 &&
            (await near()) === 0 &&
            (await at(
              "#events-linked " + card + " .events-detail-body",
            ).isVisible()) &&
            (await field.evaluate((node) => document.activeElement === node)),
          "可见页面在结束时归档，阅读中的场次保留展开与字段焦点",
        );
        await page.clock.fastForward(60000);
        check(
          (await near()) === 1 &&
            (await at("#events-query").inputValue()) === "尚未提交" &&
            page.url() === selected,
          "进入 48 小时自动标记，保留未提交草稿和城市筛选",
        );
        const late = at("#e-clock-late");
        const jump = at("#events-list-caption .events-jump-next");
        assert.equal(await jump.count(), 0);
        assert.doesNotMatch(await late.innerText(), /已到原定开演时间/u);
        await page.clock.fastForward(60000);
        check(
          (await count()) === 4 &&
            /已到原定开演时间，结束时间未知.*入场.*核实/u.test(
              await late.innerText(),
            ) &&
            (await field.evaluate((node) => document.activeElement === node)),
          "跨原定开演点后提示核实，未推断已经开演或结束",
        );
        const listIds = () =>
          at("#events-list article").evaluateAll((nodes) =>
            nodes.map((node) => node.id),
          );
        const originalOrder = await listIds();
        assert.equal(
          await jump.getAttribute("aria-controls"),
          "e-clock-future",
        );
        assert.match(await jump.innerText(), /原定 2026-12-27 19:01 开演/u);
        await jump.focus();
        await page.keyboard.press("Enter");
        check(
          (await at("#e-clock-future").evaluate(
            (node) =>
              node === document.activeElement &&
              document.getElementById(node.getAttribute("aria-labelledby"))
                ?.textContent === "future",
          )) &&
            page.url() === selected &&
            (await at("#events-query").inputValue()) === "尚未提交",
          "结束未知后键盘可跳至下个原定开演点，保持地址和未提交筛选",
        );
        assert.deepEqual(await listIds(), originalOrder);
        await field.focus();
        await page.clock.fastForward((5 * 60 - 2) * 60000);
        assert.equal(await jump.count(), 0);
        check(
          (await count()) === 1 &&
            (await field.evaluate((node) => document.activeElement === node)) &&
            (await at("#events-export").getAttribute("aria-label")).includes(
              "1 场",
            ),
          "北京时间跨日无结束时刻场次归档，焦点与下载计数同步",
        );
        const download = await downloadText(page, "#events-export");
        check(
          download.includes("UID:e-clock-future@") &&
            download.match(/^UID:/gmu)?.length === 1,
          "跨日下载只含页面筛选项，排除正在阅读的过期场次",
        );
        const assertDates = async (from, to, shortcut) => {
          // goBack 先报告历史地址。等页面执行 popstate，在同一浏览器任务内读地址、表单和快捷按钮，避免混用两帧。
          if (shortcut)
            await at(`#events-${shortcut}[aria-pressed="true"]`).waitFor({
              state: "attached",
            });
          const state = await page.evaluate(() => ({
            href: document.location.href,
            from: document.querySelector("#events-from").value,
            to: document.querySelector("#events-to").value,
            today: document
              .querySelector("#events-today")
              .getAttribute("aria-pressed"),
            weekend: document
              .querySelector("#events-weekend")
              .getAttribute("aria-pressed"),
          }));
          const url = new URL(state.href);
          assert.equal(url.searchParams.get("city"), "深圳");
          for (const [key, value] of [
            ["from", from],
            ["to", to],
          ]) {
            assert.equal(state[key], value);
            assert.equal(url.searchParams.get(key), value);
          }
          for (const key of ["today", "weekend"])
            assert.equal(state[key], String(key === shortcut));
        };
        await at("#events-today").click();
        await assertDates("2026-12-26", "2026-12-26", "today");
        await at("#events-month-view").click();
        await at("#events-query").fill("保留未提交的搜索");
        await at('button[data-date="2026-12-26"]').click();
        const depth = await page.evaluate(() => history.length);
        await page.clock.fastForward(24 * 3600000);
        await assertDates("2026-12-27", "2026-12-27", "today");
        check(
          (await count()) === 1 &&
            (await at("#events-query").inputValue()) === "保留未提交的搜索" &&
            (await page.evaluate(
              () => document.activeElement?.dataset.date,
            )) === "2026-12-27" &&
            (await page.evaluate(() => history.length)) === depth &&
            (await downloadText(page, "#events-export")).includes(
              "UID:e-clock-future@",
            ),
          "周六的今天自动跨日，月历、焦点、搜索草稿、地址和下载保持一致，不增加历史步骤",
        );
        await at("#events-weekend").click();
        await assertDates("2026-12-27", "2026-12-27", "weekend");
        check(
          await page.evaluate(() => {
            const top = document
              .querySelector(".events-quick-actions")
              .getBoundingClientRect().top;
            const title = document
              .querySelector("#events-list h3")
              .getBoundingClientRect();
            return (
              top >= -1 &&
              title.top >= 0 &&
              title.bottom <= window.innerHeight &&
              document.activeElement.id === "events-weekend"
            );
          }),
          "手机选城市和周末后保留快捷按钮焦点，第一场标题可见",
        );
        await page.goBack();
        await assertDates("2026-12-27", "2026-12-27", "today");
        await page.goForward();
        await assertDates("2026-12-27", "2026-12-27", "weekend");
        await at("#events-month-view").click();
        await at('button[data-date="2026-12-27"]').focus();
        await page.clock.setSystemTime(new Date("2026-12-27T16:00:00Z"));
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await assertDates("2027-01-02", "2027-01-03", "weekend");
        check(
          (await page.evaluate(() => document.activeElement?.dataset.date)) ===
            "2027-01-02" &&
            (await count()) === 0 &&
            (await at("#events-export").isDisabled()),
          "周日快捷按钮互斥，休眠至周一后本周末指向新年首个周末",
        );
        await page.goBack();
        await assertDates("2026-12-28", "2026-12-28", "today");
        await at("#events-advanced > summary").click();
        await at("#events-from").fill("2026-12-27");
        await at("#events-to").fill("2026-12-27");
        await page.clock.fastForward(24 * 3600000);
        await assertDates("2026-12-27", "2026-12-27", null);
        check(
          (await count()) === 1 &&
            new URL(page.url()).searchParams.get("period") === "all",
          "手写日期跨日后仍能查看指定日期的历史演出",
        );
      } else {
        const count = async (total, near) => {
          const text = await at("#feed-count").textContent();
          assert.ok(
            text.includes("计划场次 " + total + " 场") &&
              text.includes("近 48 小时 " + near + " 场"),
            text,
          );
        };
        await count(4, 2);
        await at("#feed-corrections summary").click();
        const link = at("#feed-correction-list a").first();
        await link.focus();
        await page.clock.fastForward(1000);
        await count(3, 1);
        await page.clock.fastForward(60000);
        await count(3, 2);
        await page.clock.fastForward(60000);
        await count(3, 1);
        await page.clock.fastForward((5 * 60 - 2) * 60000);
        await count(1, 1);
        check(
          page.url() === selected &&
            (await link.isVisible()) &&
            (await link.evaluate((node) => document.activeElement === node)) &&
            (await at("#feed-range").inputValue()) === "深圳",
          "订阅依次刷新结束、48 小时和午夜计数，保留范围、展开和焦点",
        );
      }
    } finally {
      await context.close();
    }
  }
}

// 两个标签页共用浏览器的真实存储事件。只替换内存中的合成主档与配套台账。
async function checkTripConflicts(browser, localAssets, assets, check, errors) {
  const inputs = fixtures();
  const events = inputs["events.v1.json"];
  const sold = events.events.find((e) => e.id === "e-test-sold");
  const move = events.events.find((e) => e.id === "e-test-move");
  events.events = [
    sold,
    move,
    { ...sold, id: "e-test-history", date: "2026-12-01", title: "历史场次" },
  ];
  const fields = ["date", "status", "venue", "address", "opensAt", "startsAt"];
  const snapshot = Object.fromEntries(
    ["title", "city", "province", ...fields, "endsAt"].map((key) => [
      key,
      sold[key],
    ]),
  );
  inputs["event-verifications.v1.json"].records = [
    {
      eventId: sold.id,
      snapshot,
      checkedAt: edited,
      verifiedAt: source.observedAt,
      outcome: "verified",
      summary: "原主办已核实",
      fields: {
        ...Object.fromEntries(fields.map((key) => [key, "verified"])),
        endsAt: "unverified",
      },
      evidence: [
        {
          url: source.url,
          publisher: source.publisher,
          role: source.kind,
          observedAt: source.observedAt,
          result: "read",
          fields,
          note: "原场地已核验",
        },
      ],
      changes: [],
    },
  ];
  // 修订时间与主档编辑时间不同。旧归属即使不计入计划场次，也会收到该场更正。
  let prior = createFeedRevision({
    events: { ...events, events: [{ ...sold, city: "佛山" }] },
    recordedAt: initial,
    reason: "原归属",
  });
  const publish = async (recordedAt) => {
    prior = createFeedRevision({
      events,
      previousState: prior.state,
      previousUpdates: prior.history,
      recordedAt,
      reason: "合成主档",
    });
    const version = {
      ...inputs,
      "feed-state.v1.json": prior.state,
      "updates.v1.json": prior.history,
    };
    assets.set("assets/events.js", await bundle("events", version));
    return version;
  };
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 375, height: 812 },
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", localAssets);
    const open = async (path = "events.html?period=all#" + sold.id) => {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.clock.setFixedTime(new Date("2026-12-25T16:05:00Z"));
      await page.goto(base + path);
      return page;
    };
    const initialVersion = await publish(edited);
    assets.set(
      "assets/subscriptions.js",
      await bundle("subscriptions", initialVersion),
    );
    const oldBundle = assets.get("assets/events.js");
    const page = await open();
    const card = page.locator("#" + sold.id);
    const download = page.locator("#events-export");
    await card.locator(".events-detail-body").waitFor();
    assert.equal(
      await card.locator('a[href^="https://uri.amap.com/"]').count(),
      1,
    );
    await card.locator("[data-follow-type]").click();
    await card.locator('[data-follow-type][aria-pressed="true"]').waitFor();
    await card.locator("[data-trip-id]").click();
    await card.locator('[data-trip-id][aria-pressed="true"]').waitFor();
    assert.equal(await download.isEnabled(), true);
    const stored = () =>
      page.evaluate(() => window.localStorage.getItem("idol.trips.v1"));
    const original = await stored();
    assert.ok(original);
    const city = "subscriptions.html?city=深圳";
    const subscription = await open(city);
    const local = subscription.locator("#feed-download");
    const fixed = subscription.locator("#feed-url");
    const feedCount = subscription.locator("#feed-count");
    const warning = subscription.locator("#feed-mode");
    const address = await fixed.inputValue();
    assert.ok(address.endsWith(".ics"));
    assert.match(
      await feedCount.textContent(),
      /计划场次 1 场.*近 48 小时 1 场/u,
    );
    const beforeChange = await downloadText(subscription, "#feed-download");
    assert.ok(
      beforeChange.includes("UID:e-test-sold@") &&
        beforeChange.includes("STATUS:CONFIRMED"),
    );
    events.updatedAt = "2026-12-25T12:00:00Z";
    sold.status = "cancelled";
    inputs["event-verifications.v1.json"].records = [];
    const latestVersion = await publish(events.updatedAt);
    const fresh = await open();
    assert.ok(
      await fresh.evaluate((event) => {
        const store = window.idolTripState.store;
        return store.confirm(store.read().trips[0], event).ok;
      }, sold),
    );
    await card.getByRole("button", { name: "刷新页面复核" }).waitFor();
    const confirmed = await stored();
    await warning.getByRole("button", { name: "刷新核对" }).waitFor();
    check(
      (await local.isDisabled()) &&
        /计划场次 0 场.*近 48 小时 0 场/u.test(await feedCount.textContent()) &&
        (await warning.innerText()).includes("暂停整份") &&
        (await fixed.inputValue()) === address &&
        (await subscription.locator("#feed-open").getAttribute("href")) ===
          address &&
        (await subscription.locator("#feed-copy").isEnabled()) &&
        !(await subscription.locator("#feed-action-status").textContent()),
      "旧城市订阅收到确认取消，计划及临近计数更新，停用本地下载并保留固定订阅地址",
    );
    await subscription.locator("#feed-range").selectOption("佛山");
    check(
      (await local.isDisabled()) &&
        (await subscription.locator("#feed-corrections").isHidden()) &&
        (await warning.innerText()).includes("版本冲突"),
      "已转出的旧城市也阻断冲突记录，不再展示过时的场馆更正",
    );
    await subscription.locator("#feed-range").selectOption("广州");
    const unaffected = await downloadText(subscription, "#feed-download");
    check(
      unaffected.includes("UID:e-test-move@") &&
        unaffected.match(/^UID:/gmu)?.length === 1,
      "同页切换到无冲突城市仍可下载完整 ICS",
    );
    await subscription.goto(base + "subscriptions.html?type=group&id=g173");
    check(
      (await local.isDisabled()) &&
        (await warning.innerText()).includes("版本冲突") &&
        /计划场次 1 场.*近 48 小时 0 场/u.test(await feedCount.textContent()) &&
        (await subscription.locator("#feed-open").isVisible()),
      "团体订阅首开已冲突，混合范围保留其他计划场次，整份本地文件暂停",
    );
    check(
      (await card
        .locator("time, a, details, [data-trip-id], [data-follow-type]")
        .count()) === 0 &&
        !/原场馆|原地址|19:00|计划举行/u.test(await card.innerText()) &&
        (await download.isDisabled()) &&
        (await page.locator("#events-list article").count()) === 2 &&
        (await page.locator("#events-result-status").innerText()).includes(
          "整份 ICS 已暂停",
        ),
      "双标签确认取消后替换已展开的旧场次，混合筛选暂停整批导出",
    );
    await page.locator("#events-month-view").click();
    assert.equal(
      await page
        .locator('[data-date="2026-12-27"]')
        .getAttribute("data-has-events"),
      "false",
    );
    await page.locator("#events-list-view").click();
    await page.locator('[data-period="past"]').click();
    const safe = await downloadText(page, "#events-export");
    check(
      safe.includes("UID:e-test-history@") &&
        safe.match(/^UID:/gmu)?.length === 1,
      "冲突项不占用月历日期，不阻断无冲突历史场次的正常下载",
    );
    await fresh.close();
    assets.set("assets/events.js", oldBundle);
    await page.goto(base + "events.html?city=广州&period=all#" + sold.id);
    check(
      (await card.locator("a, time, details").count()) === 0 &&
        (await card.innerText()).includes("冲突") &&
        (await download.isEnabled()),
      "旧标签重新打开冲突深链只显示复核入口，筛选之外的场次不混入下载",
    );
    await page.evaluate(
      (raw) => window.localStorage.setItem("idol.trips.v1", raw),
      original,
    );
    await page.goto(base + "events.html?period=all");
    assert.ok(await download.isEnabled());
    // 同一任务写入后立即下载，模拟跨标签 storage 事件尚未派发的间隙。
    const blocked = await page.evaluate((raw) => {
      window.localStorage.setItem("idol.trips.v1", raw);
      const button = document.getElementById("events-export");
      let started = false;
      document.addEventListener(
        "click",
        (event) => {
          if (
            event.target instanceof HTMLAnchorElement &&
            event.target.download
          )
            started = true;
        },
        true,
      );
      button.click();
      return button.disabled && !started;
    }, confirmed);
    check(
      blocked && (await stored()) === confirmed,
      "下载前重读本机新版本，未派发存储事件也不生成旧 ICS",
    );
    await page.evaluate(() => window.idolPreferences.setActiveCity("深圳"));
    const preferences = () =>
      page.evaluate(() => window.localStorage.getItem("idol.preferences.v1"));
    const before = await preferences();
    assert.equal(JSON.parse(before).activeCity, "深圳");
    await page.locator("#events-city-shortcut").selectOption("广州");
    check(
      (await preferences()) === before &&
        new URL(page.url()).searchParams.get("city") === "广州",
      "临时切换日历城市不覆盖明确保存的常看城市和关注",
    );
    await subscription.evaluate(
      (raw) => window.localStorage.setItem("idol.trips.v1", raw),
      original,
    );
    await subscription.goto(base + city);
    assert.ok(await local.isEnabled());
    const stopped = await subscription.evaluate((raw) => {
      window.localStorage.setItem("idol.trips.v1", raw);
      const button = document.getElementById("feed-download");
      let downloaded = false;
      document.addEventListener(
        "click",
        (event) => {
          if (
            event.target instanceof HTMLAnchorElement &&
            event.target.download
          )
            downloaded = true;
        },
        true,
      );
      button.click();
      return button.disabled && !downloaded;
    }, confirmed);
    check(
      stopped &&
        (await fixed.inputValue()) === address &&
        (await stored()) === confirmed,
      "订阅下载前复核，storage 尚未派发也不会写出旧文件或改写清单",
    );
    // 在同一页写入并只触发一次焦点恢复，模拟另一页已保存、存储通知仍在排队。
    // 先检查屏幕上已可见的提示和计数，再考虑任何下载操作。
    for (const [view, path, button] of [
      [page, "events.html?period=all", "#events-export"],
      [subscription, city, "#feed-download"],
    ]) {
      await view.evaluate(
        (raw) => window.localStorage.setItem("idol.trips.v1", raw),
        original,
      );
      await view.goto(base + path);
      assert.ok(await view.locator(button).isEnabled());
      const href = view.url();
      await view.evaluate((raw) => {
        window.localStorage.setItem("idol.trips.v1", raw);
        window.dispatchEvent(new Event("focus"));
      }, confirmed);
      check(
        (await view.locator(button).isDisabled()) &&
          view.url() === href &&
          (await stored()) === confirmed &&
          (view === page
            ? (await card.innerText()).includes("冲突") &&
              (
                await page.locator("#events-result-status").innerText()
              ).includes("整份 ICS 已暂停")
            : (await fixed.inputValue()) === address &&
              (await warning.innerText()).includes("版本冲突") &&
              (await feedCount.innerText()).includes("计划场次 0 场")),
        path + " 恢复焦点时重读已确认的异议，保护当前范围和订阅地址",
      );
    }
    assets.set(
      "assets/subscriptions.js",
      await bundle("subscriptions", latestVersion),
    );
    await warning.getByRole("button", { name: "刷新核对" }).click();
    await subscription.waitForFunction(
      () => document.getElementById("feed-download")?.disabled === false,
    );
    const corrected = await downloadText(subscription, "#feed-download");
    const event = corrected
      .split("BEGIN:VEVENT")
      .find((row) => row.includes("UID:e-test-sold@"));
    check(
      event?.includes("STATUS:CANCELLED") &&
        (await fixed.inputValue()) === address,
      "刷新至已确认的新主档后可下载取消更正，固定地址不变",
    );
    await subscription.addInitScript(() =>
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new Error("合成禁用存储");
        },
      }),
    );
    await subscription.reload();
    check(
      (await fixed.inputValue()) === address &&
        (await downloadText(subscription, "#feed-download")) === corrected,
      "未允许站点存储时仍可使用固定地址并下载相同的公开订阅",
    );
  } finally {
    await context.close();
  }
}

// 使用无用户资料的独立浏览器上下文，全部资源由本地内存提供。
export async function runCalendarChecks(
  browser,
  { probe = false, screen = false } = {},
) {
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 320, height: 880 },
    timezoneId: "America/Los_Angeles",
    serviceWorkers: "block",
    reducedMotion: "reduce",
    acceptDownloads: true,
  });
  const errors = [];
  const checks = [];
  const check = (ok, label) => {
    assert.ok(ok, label);
    checks.push(label);
  };
  try {
    const assets = new Map();
    for (const name of [
      "events.html",
      "subscriptions.html",
      "updates.html",
      "app.css",
      "styles/events.css",
      "styles/preferences.css",
      "styles/site.css",
      "styles/subscriptions.css",
      "styles/updates.css",
      "assets/groups-data.js",
    ])
      assets.set(name, await read(name));
    assets.set("assets/metrics.js", "");
    assets.set("assets/events.js", await bundle("events"));
    const localAssets = async (route) => {
      const url = new URL(route.request().url());
      if (url.origin + "/" !== base) {
        errors.push("意外外部资源请求");
        return route.abort();
      }
      const name = url.pathname.slice(1);
      if (!assets.has(name)) return route.fulfill({ status: 404, body: "" });
      const type = name.endsWith(".html")
        ? "text/html"
        : name.endsWith(".css")
          ? "text/css"
          : "application/javascript";
      return route.fulfill({
        body: assets.get(name),
        contentType: type + "; charset=utf-8",
      });
    };
    await context.route("**/*", localAssets);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(15000);
    if (process.argv.includes("--trace")) {
      page.on("response", (response) =>
        console.log(
          "资源",
          new URL(response.url()).pathname,
          response.status(),
        ),
      );
      page.on("pageerror", (error) => console.log("页面异常", error.message));
      page.on("requestfailed", (request) =>
        console.log(
          "资源未载入",
          new URL(request.url()).pathname,
          request.failure()?.errorText,
        ),
      );
    }
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", async (dialog) => {
      errors.push("意外弹窗");
      await dialog.dismiss();
    });
    await page.clock.setFixedTime(new Date("2026-12-25T16:05:00Z"));
    const go = async (query = "") => {
      await page.goto(base + "events.html" + query);
    };
    const at = (selector) => page.locator(selector);
    const fits = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
    const capture = async (name) => {
      if (screen) {
        await mkdir(images, { recursive: true });
        await page.screenshot({ path: path.join(images, name + ".png") });
      }
    };
    await go("?city=深圳&from=2026-12-26&to=2026-12-27#" + eventId);
    const card = at("#" + eventId);
    await card.locator(".events-detail-body").waitFor();
    check(
      (await fits()) &&
        (await card.locator(".events-primary-source a").isVisible()),
      "320px 原始官宣与深链可达",
    );
    const corrections = card.locator(".events-corrections");
    check(
      (await corrections.locator("summary").isVisible()) &&
        (await card.getByText("纠错", { exact: true }).count()) === 1 &&
        (await corrections.locator("a").count()) === 0,
      "场内只有一个纠错入口，未展开时不预建字段链接",
    );
    await capture("detail-320");
    await corrections.locator("summary").focus();
    await page.keyboard.press("Enter");
    await corrections.locator("a").first().waitFor();
    check(
      (await fits()) &&
        (await corrections.locator("a,summary").evaluateAll((nodes) =>
          nodes.every((node) => {
            const rect = node.getBoundingClientRect();
            return (
              rect.height >= 44 &&
              rect.width >= 44 &&
              !!node.getAttribute("aria-label")
            );
          }),
        )),
      "320px 键盘激活纠错，十二项链接触控范围至少 44px",
    );
    const fields = await card
      .locator("a.events-correct")
      .evaluateAll((nodes) =>
        nodes
          .map((node) => new URL(node.href).searchParams)
          .map((p) => [p.get("kind"), p.get("id"), p.get("field")]),
      );
    assert.deepEqual(fields.map((row) => row[2]).sort(), [
      "address",
      "city",
      "date",
      "endsAt",
      "notes",
      "opensAt",
      "performers",
      "province",
      "startsAt",
      "status",
      "title",
      "venue",
    ]);
    check(
      fields.every(([kind, id]) => kind === "event" && id === eventId),
      "十二个纠错链接带场次和字段",
    );
    await capture("corrections-320");
    await corrections.locator("summary").click();
    const trip = card.locator("button[data-trip-id]");
    await trip.click();
    // 写入在取得浏览器锁后才执行，等这张卡的持久化回执出现再核对按钮。
    await card
      .locator('.trip-feedback a[href="favorites.html#trips"]')
      .waitFor();
    check(
      (await trip.getAttribute("aria-pressed")) === "true" &&
        (await card
          .locator('.trip-feedback a[href="favorites.html#trips"]')
          .isVisible()),
      "准备去已写入本机清单",
    );
    await at("#events-weekend").click();
    check(
      (await trip.getAttribute("aria-pressed")) === "true" &&
        (await at("#events-list article").count()) === 2,
      "跨时区按中国周末重绘后仍可取消标记",
    );
    await trip.click();
    await card.locator('button[data-trip-id][aria-pressed="false"]').waitFor();
    assert.equal(await trip.getAttribute("aria-pressed"), "false");
    await go("?city=未收录市&event=" + eventId);
    check(
      (await at("#events-linked #" + eventId).count()) === 1 &&
        (await at("#events-list article").count()) === 0 &&
        (await at("#events-export").isDisabled()),
      "冲突深链可读且不扩大下载范围",
    );
    await at("#events-query").fill("深圳");
    await at("#events-query").press("Enter");
    check(
      (await at("#events-city-shortcut").inputValue()) === "未收录市" &&
        (await at("#events-list article").count()) === 0,
      "未知城市跨表单提交保留",
    );
    check(
      await at(
        '.events-verification-intro a[href="favorites.html#trips"]',
      ).isVisible(),
      "手机空结果页仍可打开准备去清单",
    );
    if (probe || process.argv.includes("--conflicts")) {
      if (process.argv.includes("--conflicts"))
        await checkTripConflicts(browser, localAssets, assets, check, errors);
      assert.deepEqual(errors, []);
      return { checks, errors };
    }
    await go("?city=" + "超".repeat(65));
    check(
      (await at("#events-list article").count()) === 0 &&
        (await at("#events-export").isDisabled()) &&
        (await at("#events-empty-reset").isVisible()),
      "超限地区不展示全国，可主动清除",
    );
    await at("#events-empty-reset").click();
    check((await at("#events-list article").count()) > 0, "主动清除后恢复近期");
    // 上一张长阵容卡失焦时，不应从实测高度退回估高，否则松开鼠标会点到别处。
    const earlier = "#e-weibo-5379725620413475-hall8";
    const later = "#e-weibo-5379725620413475-hall5";
    await go("?city=上海&period=all" + earlier);
    const saveEarlier = at(earlier + " button[data-trip-id]");
    await saveEarlier.click();
    const compare = at(later + " .events-comparison");
    await compare.waitFor({ state: "attached" });
    await at(later + " button[data-trip-id]").scrollIntoViewIfNeeded();
    await compare.locator("summary").click();
    check(
      (await compare.locator("details").evaluate((node) => node.open)) &&
        (await compare.innerText()).includes("跨区") &&
        (await compare.innerText()).includes("前场结束时间待核"),
      "窄屏长列表跨卡点击一次就能展开两馆对照",
    );
    await saveEarlier.click();
    await compare.waitFor({ state: "detached" });
    await go("?city=上海");
    const hint = at(".events-verification-help summary");
    // 更新时缓存的旧页面没有日程锚点，旧版长标题须独占一行。
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, width: 375 });
    const legacyFits = await hint.evaluate((summary) => {
      const jump = document.querySelector(".events-jump");
      const stats = document.querySelector("#events-verification-summary");
      const title = summary.textContent;
      const parent = jump.parentElement;
      try {
        jump.remove();
        summary.textContent = "核验口径与日历订阅";
        return (
          stats.getBoundingClientRect().height > 0 &&
          summary.getBoundingClientRect().top >=
            stats.getBoundingClientRect().bottom
        );
      } finally {
        summary.textContent = title;
        parent.prepend(jump);
      }
    });
    check(legacyFits, "375px 旧版核验标题不遮挡统计信息");
    await page.setViewportSize(viewport);
    const top = (await hint.boundingBox()).y;
    await hint.click();
    check(
      Math.abs((await hint.boundingBox()).y - top) < 1 && (await fits()),
      "核验说明展开时入口留在原位",
    );
    await hint.click();
    await at(".events-jump").click();
    check(
      new URL(page.url()).hash === "#events-heading" &&
        (await at("#events-city-shortcut").inputValue()) === "上海",
      "直达日程保留单城选择",
    );
    await go("?period=all");
    const group = at("#events-group");
    const allIds = await page.evaluate(() =>
      window.IDOL_GROUPS_DATA.groups.map((row) => row.id).sort(),
    );
    assert.equal(await group.locator("option").count(), 1);
    await at("#events-advanced summary").first().click();
    await group.locator('option[value="g173"]').waitFor({ state: "attached" });
    assert.deepEqual(
      await group.evaluate((node) =>
        [...node.options]
          .slice(1)
          .map((item) => item.value)
          .sort(),
      ),
      allIds,
    );
    await group.selectOption("g173");
    await page.reload();
    check(
      (await group.inputValue()) === "g173" &&
        (await group.locator("option").count()) === allIds.length + 1,
      "团体选项展开后完整加载，筛选重载不丢失、不重复",
    );
    await go("?period=all&group=g173");
    check(
      (await group.inputValue()) === "g173" &&
        !(await at("#events-advanced").evaluate((node) => node.open)),
      "折叠状态下的团体深链保持明确筛选",
    );
    assets.set("assets/subscriptions.js", await bundle("subscriptions"));
    await go("?city=深圳&period=all");
    await at("#events-month-view").click();
    await at('button[data-date="2026-12-27"]').click();
    await card.locator(".events-detail > summary").click();
    await corrections.locator("summary").click();
    const jump = card.locator(
      '.events-detail-body a[href^="subscriptions.html"]',
    );
    await jump.scrollIntoViewIfNeeded();
    const position = await page.evaluate(() => window.scrollY);
    await jump.click();
    await at("#feed-range").waitFor();
    assert.equal(await at("#feed-range").inputValue(), "深圳");
    await page.goBack();
    await card.locator(".events-detail-body").waitFor();
    await page.waitForFunction(
      (y) => Math.abs(window.scrollY - y) < 6,
      position,
    );
    check(
      (await at('button[data-date="2026-12-27"]').getAttribute(
        "aria-pressed",
      )) === "true" &&
        (await at("#events-city-shortcut").inputValue()) === "深圳" &&
        (await corrections.locator("a").first().isVisible()),
      "跨页返回还原城市、月历、选日、展开详情和列表位置",
    );
    await at("#events-today").click();
    await page.goBack();
    await at('button[data-date="2026-12-27"][aria-pressed="true"]').waitFor();
    check(
      (await at('button[data-date="2026-12-27"]').getAttribute(
        "aria-pressed",
      )) === "true" &&
        (await at("#events-month-view").getAttribute("aria-pressed")) ===
          "true",
      "同页后退还原筛选前视图",
    );
    await go("?city=深圳&from=2026-12-27&to=2026-12-27");
    const file = await downloadText(page, "#events-export");
    check(
      file.includes("UID:" + eventId + "@idol-events.local") &&
        file.includes("SEQUENCE:0") &&
        file.includes("手动导入不会自动更新") &&
        file.includes("DTSTART:20261227T040000Z"),
      "真实筛选下载含稳定 UID、修订号、UTC 开演和静态提醒",
    );
    for (const width of [320, 375, 768, 1440]) {
      await page.setViewportSize({ width, height: 880 });
      await go("?city=深圳&period=all#" + eventId);
      await card.locator(".events-detail-body").waitFor();
      check(await fits(), width + "px 真数据详情无横向溢出");
      if (width === 1440 || width === 375) await capture("detail-" + width);
      await at("#events-advanced summary").first().click();
      await at(".events-regions summary").click();
      await at("#events-month-view").click();
      check(await fits(), width + "px 月历与多选无横向溢出");
      await page.goto(base + "subscriptions.html?city=未收录市");
      assert.equal(await at("#feed-range").inputValue(), "");
      await page.reload();
      check(
        (await fits()) &&
          (await at("#feed-download").isDisabled()) &&
          (await at("#feeds-load-state").isVisible()),
        width + "px 未收录订阅刷新不误选",
      );
    }

    const inputs = fixtures();
    assets.set("assets/updates.js", await bundle("updates", inputs));
    assets.set("assets/events.js", await bundle("events", inputs));
    assets.set(
      "assets/subscriptions.js",
      await bundle("subscriptions", inputs),
    );
    await page.setViewportSize({ width: 320, height: 880 });
    await go("?period=all#e-test-move");
    await at("#e-test-move .events-detail-body").waitFor();
    const text = (selector) => at(selector).innerText();
    check(
      (await text("#e-test-move .events-change")).includes("原场馆 → 新场馆") &&
        (await fits()),
      "改场与改期前后值优先显示",
    );
    check(
      (await at("#e-test-move .events-primary-source a").getAttribute(
        "href",
      )) === updatedSource.url &&
        (await text("#e-test-move .events-change")).includes("第 1 次修订") &&
        (await text("#e-test-move .events-detail-body")).includes("补充出处") &&
        (await at(
          '#e-test-move .events-detail-body a[href="https://example.org/notice"]',
        ).count()) > 0,
      "第 2 次补充出处后保留第 1 次修订与全部历史，改场公告优先于补录原文",
    );
    await capture("move-320");
    for (const [key, expected] of [
      ["exit", "阵容移除"],
      ["bind", "档案关联更正"],
      ["late", "延期未定"],
      ["cancel", "整场已取消"],
      ["rename", "团名更新"],
    ]) {
      check(
        (await text("#e-test-" + key + " .events-change")).includes(expected),
        "区别显示" + expected,
      );
    }
    for (const key of ["late", "cancel"])
      assert.ok(
        await at("#e-test-" + key + " button[data-trip-id]").isDisabled(),
      );
    check(
      (await text("#e-test-sold .events-change")).includes("票务已售罄") &&
        (await at("#e-test-sold [data-status=scheduled]").count()) === 1,
      "售罄保持计划举行",
    );
    check(
      (await text("#e-test-exit .events-change")).includes("甲团退出") &&
        (await at("#e-test-exit [data-status=scheduled]").count()) === 1,
      "单团退出保留公告与其他出演者",
    );
    assert.equal(await at(".events-change img").count(), 0);
    await go("?event=e-test-withdraw");
    check(
      (await text("#events-linked")).includes("资料已撤下") &&
        (await at("#events-linked button").count()) === 0,
      "旧日历链接显示撤下记录而非继续推荐",
    );
    await go("?city=广州&period=all");
    const moved = await downloadText(page, "#events-export");
    check(
      moved.includes("SEQUENCE:2") &&
        moved.includes("第 1 次修订") &&
        moved.includes("URL:" + updatedSource.url + "\r\n") &&
        moved.includes("原场馆 → 新场馆") &&
        moved.includes("DTSTART:20261231T160100Z"),
      "静态单场修订下载",
    );
    await page.goto(base + "subscriptions.html?city=深圳");
    await at("#feed-corrections summary").click();
    check(
      (await fits()) &&
        (await text("#feed-correction-list")).includes("已不在原城市") &&
        (await text("#feed-correction-list")).includes("第 1 次修订") &&
        (await text("#feed-correction-list")).includes("g173 → g003"),
      "旧城市仍可读修订",
    );
    await capture("subscription-320");
    await at("#feed-type").selectOption("group");
    await at("#feed-range").selectOption("g173");
    const feed = await downloadText(page, "#feed-download");
    const withdrawn = feed
      .split("BEGIN:VEVENT")
      .find((line) => line.includes("UID:e-test-withdraw@"));
    check(
      withdrawn?.includes("STATUS:TENTATIVE") &&
        withdrawn.includes("DTSTART;VALUE=DATE:") &&
        !/^(DTSTART:|LOCATION:|URL:|DTEND)/mu.test(withdrawn),
      "撤下用待定日期占位，时段与地点仅作历史",
    );
    check(
      feed.includes("该团已不在当前关联阵容") &&
        feed.includes("UID:e-test-withdraw@idol-events.local") &&
        feed.includes("STATUS:CANCELLED") &&
        feed.includes("档案关联更正"),
      "真实订阅下载区分旧关联、撤回与取消",
    );
    await at("#feed-range").selectOption("g148");
    await page.goBack();
    await at('#feed-range option[value="g173"]:checked').waitFor({
      state: "attached",
    });
    check(
      (await at("#feed-range").inputValue()) === "g173",
      "订阅后退恢复团体",
    );
    await at("#feed-following").check();
    assert.ok(await at("#feed-download").isDisabled());
    await at("#feed-following").uncheck();
    check(
      (await at("#feed-range").inputValue()) === "g173",
      "取消关注筛选恢复指定范围",
    );
    await page.goto(base + "updates.html");
    const binding = at(".updates-entry")
      .filter({ hasText: "试演 bind" })
      .filter({ hasText: "第 1 次修订" });
    await binding.locator("summary").click();
    await binding.locator(".updates-diff").waitFor();
    const diff = await binding.innerText();
    check(
      diff.includes("档案关联更正 · 甲团（g173 → g003）") &&
        diff.includes("修订前：甲团（g173）") &&
        diff.includes("修订后：甲团（g003）") &&
        diff.match(/乙团（g148）/gu)?.length === 2 &&
        (await fits()),
      "更新页同名换绑显示前后 ID，手机可读",
    );
    await binding.locator("summary").focus();
    check(
      await binding.locator("summary").evaluate((origin) => {
        window.dispatchEvent(
          new window.PageTransitionEvent("pageshow", { persisted: true }),
        );
        return (
          origin.isConnected &&
          origin.closest("details").open &&
          document.activeElement === origin
        );
      }),
      "返回更新页保留原节点、展开的差异和键盘焦点",
    );
    await capture("updates-320");
    // 旧链接首次进入时仍在近期列表靠后。重载后同一卡片移到前面的链接区或归档预览。
    for (const [id, area, after] of [
      ["e-test-sold", "linked", "2026-12-27T16:00:00Z"],
      ["e-test-move", "archive-list", "2027-01-01T16:00:00Z"],
    ]) {
      await page.clock.setFixedTime(new Date("2026-12-25T16:05:00Z"));
      await go("?event=" + id);
      const original = at("#events-list > #" + id);
      await original.locator(".events-detail-body").waitFor();
      await original.evaluate((node) =>
        node.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      await page.waitForFunction((id) => {
        const saved = window.history.state?.eventsView?.position;
        const rect = document.getElementById(id).getBoundingClientRect();
        return saved?.id === id && Math.abs(rect.top - saved.top) < 2;
      }, id);
      const offset = await original.evaluate(
        (node) => node.getBoundingClientRect().top,
      );
      await page.clock.setFixedTime(new Date(after));
      await page.reload();
      const restored = at("#events-" + area + " > #" + id);
      await restored.locator(".events-detail-body").waitFor();
      check(
        await restored.evaluate(async (node, offset) => {
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const rect = node.getBoundingClientRect();
          return (
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            Math.abs(rect.top - offset) < 6
          );
        }, offset),
        "旧场次移至" +
          (area === "linked" ? "独立定位区" : "归档区") +
          "后刷新保持原阅读位置",
      );
    }
    await page.clock.setFixedTime(new Date("2026-12-25T16:05:00Z"));
    await checkClock(browser, localAssets, assets, inputs, check, errors);
    await checkTripConflicts(browser, localAssets, assets, check, errors);
    assets.set(
      "assets/events.js",
      await bundle("events", inputs, {
        __PUBLISHED_EVENT_CALENDAR__: "true",
        __EVENT_CALENDAR__: JSON.stringify({
          initializedAt: initial,
          active: [],
          history: [],
        }),
      }),
    );
    await go("?period=all#e-test-move");
    await at("#e-test-move .events-detail-body").waitFor();
    check(
      (await at("#events-revision-warning").isVisible()) &&
        (await at("#events-export").isDisabled()) &&
        (await at("#events-list article").count()) === 7 &&
        (await at("#e-test-move .events-primary-source a").getAttribute(
          "href",
        )) === updatedSource.url,
      "正式包丢失已核对修订时阻断下载，仍能查看原文与详情",
    );
    assets.set(
      "assets/events.js",
      await bundle("events", {
        ...inputs,
        "updates.v1.json": { ...inputs["updates.v1.json"], entries: [] },
      }),
    );
    await go("?period=all");
    check(
      (await at("#events-revision-warning").isVisible()) &&
        (await at("#events-export").isDisabled()) &&
        (await at("#events-list article").count()) === 7,
      "有效格式的空历史错配新台账仍禁止冒充第 0 版下载",
    );
    assets.set(
      "assets/events.js",
      await bundle("events", {
        ...inputs,
        "updates.v1.json": { invalid: true },
      }),
    );
    await go("?period=all");
    check(
      (await at("#events-revision-warning").isVisible()) &&
        (await at("#events-export").isDisabled()) &&
        (await at("#events-list article").count()) === 7,
      "修订损坏时保留主档和来源、禁止误导下载",
    );
    assets.set(
      "assets/subscriptions.js",
      await bundle("subscriptions", {
        ...inputs,
        "updates.v1.json": { ...inputs["updates.v1.json"], entries: [] },
      }),
    );
    await page.goto(base + "subscriptions.html?city=深圳");
    check(
      (await at("#feeds-workspace").isHidden()) &&
        (await text("#feeds-load-state")).includes("读取失败"),
      "旧更新记录搭配新台账时停用订阅",
    );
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
    channel: process.env.PLAYWRIGHT_CHANNEL ?? "msedge",
    args: ["--disable-gpu", "--disable-background-networking"],
  });
  try {
    console.log(browser.version());
    const result = await runCalendarChecks(browser, {
      probe: process.argv.includes("--probe"),
      screen: process.argv.includes("--screen"),
    });
    console.log(result);
  } finally {
    await browser.close();
  }
}
