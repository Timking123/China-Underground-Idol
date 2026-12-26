import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import {
  createFeedRevision,
  validateFeedLedger,
  generateFeeds,
} from "../scripts/generateSubscriptions.mjs";
import { buildCalendarIcs } from "../src/events/model.ts";
import {
  indexEventRevisions,
  eventRevisionSummaries,
  lineupChangeMessages,
  calendarRevisions,
  checkSubscriptionRevisions,
} from "../src/events/revisions.ts";
import {
  currentInScope,
  buildSubscriptionIcs,
} from "../src/subscriptions/model.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const initial = "2026-12-20T11:59:00Z";
const changed = "2026-12-25T16:04:05Z";
const first = { groupId: "g001", name: "甲团" };
const second = { groupId: "g002", name: "乙团" };
const group = { type: "group", id: "g001", label: "甲团" };
const city = { type: "city", id: "深圳", label: "深圳" };
const event = {
  id: "e-test-calendar",
  title: "年末联演",
  province: "广东",
  city: "深圳",
  date: "2026-12-31",
  venue: "旧馆",
  address: "旧址",
  status: "scheduled",
  opensAt: "18:00",
  startsAt: "19:00",
  endsAt: "21:00",
  performers: [first, second],
  sources: [
    {
      kind: "organizer",
      publisher: "主办",
      label: "官宣",
      url: "https://example.org/news",
      observedAt: initial,
    },
  ],
  notes: "",
  poster: null,
};
const stage = (
  rows,
  prior,
  reason = "初始录入",
  recordedAt = prior ? changed : initial,
) =>
  createFeedRevision({
    events: { events: rows },
    previousState: prior?.state,
    previousUpdates: prior?.history,
    reason,
    recordedAt,
  });
const baseline = stage([event]);
const plain = (text) => text.replace(/\r\n /gu, "");
function exportsFor(row, ledger, scope = group) {
  validateFeedLedger(ledger.state, ledger.history);
  const index = indexEventRevisions(ledger.history);
  const map = calendarRevisions([row], ledger.history, ledger.state);
  const manual = buildCalendarIcs([row], new Date("2026-12-29T00:00:00Z"), map);
  assert.equal(
    manual,
    buildCalendarIcs([row], new Date("2027-01-05T00:00:00Z"), map),
  );
  const subscription = buildSubscriptionIcs(scope, ledger.state, index);
  for (const data of [manual, subscription]) {
    assert.equal(data.match(/^BEGIN:VEVENT\r$/gmu)?.length, 1);
    assert.ok(
      data.split("\r\n").every((line) => Buffer.byteLength(line) <= 75),
    );
    assert.match(data, /UID:e-test-calendar@idol-events.local\r\n/u);
    assert.match(data, /CREATED:20261220T115900Z\r\n/u);
    assert.ok(
      data.includes("SEQUENCE:" + ledger.state.records[0].sequence + "\r\n"),
    );
  }
  return [plain(manual), plain(subscription)];
}

test("改期改场跨年沿用编号和修订时间，原范围只传达更正，重复不增版", () => {
  const next = {
    ...event,
    city: "广州",
    date: "2027-01-01",
    opensAt: null,
    startsAt: "00:01",
    endsAt: null,
    venue: "新馆",
    address: null,
  };
  const ledger = stage([next], baseline, "改期改场");
  assert.deepEqual(
    stage([next], ledger, "再次回读", "2027-01-01T00:00:00Z"),
    ledger,
  );
  assert.equal(ledger.state.records[0].sequence, 1);
  const [manual, old] = exportsFor(next, ledger, city);
  for (const text of [manual, old]) {
    assert.match(text, /DTSTART:20261231T160100Z/u);
    assert.match(text, /LAST-MODIFIED:20261225T160405Z/u);
    assert.match(text, /2026-12-31 → 2027-01-01/u);
    assert.match(text, /旧馆 → 新馆/u);
    assert.doesNotMatch(text, /DTEND/u);
  }
  assert.match(old, /原城市已变更/u);
  assert.equal(currentInScope(ledger.state.records[0], city), false);
  assert.match(manual, /手动导入不会自动更新/u);
  assert.match(
    exportsFor(next, ledger, { ...city, id: "广州", label: "广州" })[1],
    /LOCATION:广州 · 新馆/u,
  );
});

test("延期未定不沿用旧时刻，重新定档、取消和撤回、恢复各只推进一次", () => {
  const late = { ...event, status: "postponed" };
  let ledger = stage([late], baseline, "原场延期");
  for (const text of exportsFor(late, ledger)) {
    assert.match(text, /STATUS:TENTATIVE/u);
    assert.match(text, /DTSTART;VALUE=DATE:20261231/u);
    assert.doesNotMatch(text, /^DTSTART:|^DTEND:|^LOCATION:/mu);
  }
  const back = { ...event, date: "2028-02-29" };
  ledger = stage([back], ledger, "重新定档", "2027-01-01T00:00:00Z");
  for (const text of exportsFor(back, ledger)) {
    assert.match(text, /DTSTART:20280229T110000Z/u);
    assert.match(text, /STATUS:CONFIRMED/u);
  }
  const cancelled = { ...back, status: "cancelled" };
  const off = stage([cancelled], ledger, "整场取消", "2027-01-02T00:00:00Z");
  for (const text of exportsFor(cancelled, off))
    assert.match(text, /STATUS:CANCELLED/u);
  const down = stage([], ledger, "资料撤回", "2027-01-02T00:00:00Z");
  const withdrawn = plain(
    buildSubscriptionIcs(group, down.state, indexEventRevisions(down.history)),
  );
  assert.match(withdrawn, /资料已撤下/u);
  assert.match(withdrawn, /^STATUS:TENTATIVE$/mu);
  assert.match(withdrawn, /DTSTART;VALUE=DATE:20280229/u);
  assert.match(
    withdrawn,
    /历史安排.*原定开演 19:00.*原定结束 21:00.*旧馆.*旧址/u,
  );
  assert.doesNotMatch(
    withdrawn,
    /STATUS:CANCELLED|STATUS:CONFIRMED|^URL:|^LOCATION:|^DTSTART:|^DTEND|当前城市|字段核验/mu,
  );
  assert.equal(
    eventRevisionSummaries(down.history).get(event.id).withdrawn,
    true,
  );
  assert.throws(
    () => calendarRevisions([back], down.history, down.state),
    /不一致/u,
  );
  const restored = stage([back], down, "资料恢复", "2027-01-03T00:00:00Z");
  for (const text of exportsFor(back, restored))
    assert.match(text, /SEQUENCE:4/u);
});

test("退演、错绑、更名与售罄保持区别，单团更正不取消整场", () => {
  for (const [fields, reason, expected] of [
    [
      { performers: [second] },
      "甲团退出，其余照常",
      /阵容移除 · 甲团.*甲团退出/u,
    ],
    [
      { performers: [{ ...first, groupId: "g003" }, second] },
      "同名错绑",
      /档案关联更正 · 甲团（g001 → g003）/u,
    ],
    [
      { performers: [{ ...first, name: "新甲团" }, second] },
      "更名",
      /团名更新 · 甲团 → 新甲团/u,
    ],
    [{ notes: "预售票已售罄" }, "票务更新", /预售票已售罄/u],
  ]) {
    const row = { ...event, ...fields };
    const ledger = stage([row], baseline, reason);
    const [manual, subscribed] = exportsFor(row, ledger);
    for (const text of [manual, subscribed]) {
      assert.match(text, expected);
      assert.match(text, /STATUS:CONFIRMED/u);
      assert.match(text, /乙团/u);
      if (reason === "同名错绑" || reason === "更名")
        assert.doesNotMatch(text, /阵容移除|退出/u);
    }
    const attached = row.performers.some((p) => p.groupId === "g001");
    assert.equal(currentInScope(ledger.state.records[0], group), attached);
    assert.equal(subscribed.includes("该团已不在当前关联阵容"), !attached);
  }
});

test("旧基线、缺失序号、错版与换行注入均有明确边界", () => {
  for (const text of exportsFor(event, baseline))
    assert.match(text, /SEQUENCE:0/u);
  const next = { ...event, venue: "新馆" };
  const ledger = stage([next], baseline, "核对\r\nATTACH:bad");
  assert.throws(
    () => calendarRevisions([event], ledger.history, ledger.state),
    /修订字段/u,
  );
  for (const text of exportsFor(next, ledger))
    assert.doesNotMatch(text, /^ATTACH:/mu);
  assert.throws(
    () => buildCalendarIcs([event], new Date(initial), new Map()),
    /修订/u,
  );
  assert.throws(
    () => buildSubscriptionIcs(group, ledger.state, new Map()),
    /不一致/u,
  );
  ledger.history.entries[0].sequence++;
  assert.throws(() => indexEventRevisions(ledger.history), /不连续/u);
});

test("场馆或票务发布的改场原文在两类 ICS 中优先，保留旧主办公告并清除旧址", () => {
  for (const kind of ["venue", "ticketing"]) {
    const evidence = {
      ...event.sources[0],
      kind,
      url: "https://example.org/move-" + kind,
      observedAt: changed,
    };
    const row = {
      ...event,
      venue: "新场",
      address: null,
      sources: [evidence, ...event.sources],
    };
    const [manual, feed] = exportsFor(
      row,
      stage([row], baseline, "改场，以新场地公告为准"),
    );
    assert.ok(manual.includes("URL:" + evidence.url + "\r\n"));
    assert.ok(feed.includes("优先核对原文：" + evidence.url));
    for (const text of [manual, feed]) {
      assert.ok(text.includes(event.sources[0].url));
      assert.match(text, /^LOCATION:.*新场$/mu);
      assert.doesNotMatch(text, /^LOCATION:.*旧址/mu);
    }
  }
});

test("补充出处保留实质修订的编号、时间和同名错绑摘要，新主办原文优先并保留旧链接", () => {
  const moved = {
    ...event,
    venue: "新馆",
    performers: [{ ...first, groupId: "g003" }, second],
  };
  const firstEdit = stage([moved], baseline, "改场与档案更正");
  const latest = {
    ...event.sources[0],
    url: "https://example.org/new",
    observedAt: changed,
  };
  const row = {
    ...moved,
    sources: [
      latest,
      ...event.sources,
      {
        ...latest,
        kind: "aggregator",
        observedAt: "2026-12-26T00:01:00Z",
        url: "https://example.org/aggregator",
      },
    ],
  };
  const revised = stage([row], firstEdit, "补出处", "2026-12-26T01:01:01Z");
  const history = {
    ...revised.history,
    entries: [...revised.history.entries].reverse(),
  };
  const summary = eventRevisionSummaries(history).get(row.id);
  assert.deepEqual(
    [summary.sequence, summary.recordedAt, summary.withdrawn],
    [1, changed, false],
  );
  const lineup = lineupChangeMessages(
    firstEdit.history.entries[0].changes.find(
      (change) => change.field === "performers",
    ),
  );
  assert.deepEqual(lineup, ["档案关联更正 · 甲团（g001 → g003）"]);
  assert.ok(summary.messages.includes(lineup[0]));
  assert.equal(indexEventRevisions(history).get(row.id).sequence, 2);
  const [manual, feed] = exportsFor(row, revised);
  for (const text of [manual, feed]) {
    assert.match(text, /第 1 次修订.*旧馆 → 新馆.*g001 → g003/u);
    assert.match(text, /SEQUENCE:2/u);
    for (const s of row.sources) assert.ok(text.includes(s.url));
  }
  assert.match(manual, /^URL:https:\/\/example.org\/new$/mu);
  assert.ok(feed.includes("优先核对原文：" + latest.url));
  // 如维护端确认原公告才是改场依据，后来才采集的旧公告也不能把它挤掉。
  const primary = {
    ...row,
    sources: [...event.sources, latest, row.sources[2]],
  };
  const alt = stage([primary], firstEdit, "补历史出处", "2026-12-26T01:01:01Z");
  const [local, subscription] = exportsFor(primary, alt);
  assert.match(local, /^URL:https:\/\/example.org\/news$/mu);
  assert.ok(subscription.includes("优先核对原文：" + event.sources[0].url));
  for (const s of primary.sources) {
    assert.ok(local.includes(s.url));
    assert.ok(subscription.includes(s.url));
  }
  assert.equal(eventRevisionSummaries(baseline.history).size, 0);
  assert.throws(() => eventRevisionSummaries({}), /无效/u);
});

test("手动导出拒绝空白历史错代、漏场、错版台账及取表后替换同一 ID 的状态", () => {
  const cancelled = { ...event, status: "cancelled" };
  const off = stage([cancelled], baseline, "取消");
  assert.throws(
    () => calendarRevisions([cancelled], baseline.history, baseline.state),
    /不一致/u,
  );
  assert.throws(
    () => calendarRevisions([cancelled], baseline.history, off.state),
    /不一致/u,
  );
  assert.throws(
    () => calendarRevisions([event], baseline.history, undefined),
    /无效/u,
  );
  assert.throws(
    () => calendarRevisions([], baseline.history, baseline.state),
    /不一致/u,
  );
  assert.throws(
    () =>
      calendarRevisions(
        [event],
        { ...baseline.history, initializedAt: changed },
        baseline.state,
      ),
    /不一致/u,
  );
  const table = calendarRevisions([event], baseline.history, baseline.state);
  const stale = new Map([
    [
      event.id,
      { ...table.get(event.id), sourceUrl: "https://example.org/unlisted" },
    ],
  ]);
  assert.throws(
    () => buildCalendarIcs([event], new Date(changed), stale),
    /修订/u,
  );
  assert.throws(
    () => buildCalendarIcs([cancelled], new Date(changed), table),
    /修订/u,
  );
});

test("演出改城后漏掉旧订阅、误加其他团或混用旧台账时停止生成", () => {
  const row = { ...event, city: "广州", performers: [second] };
  const revised = stage([row], baseline, "改城和阵容更正");
  assert.equal(
    checkSubscriptionRevisions(revised.state, revised.history).size,
    1,
  );
  assert.throws(
    () => checkSubscriptionRevisions(baseline.state, revised.history),
    /不一致/u,
  );
  const missing = globalThis.structuredClone(revised);
  missing.state.records[0].scopes = missing.state.records[0].scopes.filter(
    (scope) => scope.id !== "深圳",
  );
  assert.throws(
    () => validateFeedLedger(missing.state, missing.history),
    /范围/u,
  );
  revised.history.entries[0].scopes.push({ ...group, id: "g003" });
  assert.throws(
    () => validateFeedLedger(revised.state, revised.history),
    /范围/u,
  );
});

test("正式四源只读，经正常生成入口在隔离目录复跑，所有未变文件保留原修改时间", async (t) => {
  const parent = path.join(root, ".build");
  await mkdir(parent, { recursive: true });
  const out = await mkdtemp(path.join(parent, "calendar-check-"));
  assert.equal(path.dirname(path.resolve(out)), parent);
  t.after(() => rm(out, { recursive: true, force: true }));
  const result = await generateFeeds(root, { outputRoot: out });
  assert.ok(result.files.length > 1);
  const stamp = new Date("2001-01-01T00:00:00Z");
  const files = result.files.map((name) => path.join(out, name));
  for (const file of files) await utimes(file, stamp, stamp);
  const secondRun = await generateFeeds(root, { outputRoot: out });
  assert.deepEqual(secondRun.files, result.files);
  for (const file of files)
    assert.equal((await stat(file)).mtimeMs, +stamp, file);
  const feed = result.manifest.feeds.find((item) => item.eventCount > 0);
  assert.match(
    await readFile(path.join(out, feed.path), "utf8"),
    /SEQUENCE:\d+\r\n/u,
  );
  t.diagnostic("未重写 " + files.length + " 个订阅文件（含清单）");
});
