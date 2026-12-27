import assert from "node:assert/strict";
import test from "node:test";
import {
  createFeedRevision,
  validateFeedLedger,
} from "../scripts/generateSubscriptions.mjs";
import {
  buildSubscriptionIcs,
  buildFeedManifest,
  feedPath,
  foldIcsLine,
  escapeIcsText,
  requestedFeedId,
  validateFeedState,
} from "../src/subscriptions/model.ts";
import { buildCalendarIcs } from "../src/events/model.ts";
import { groupFollowing } from "../src/updates/following.ts";
import {
  distinctUpdateSources,
  formatUpdateValue,
  selectUpdates,
  withdrawnEventIds,
  validateUpdates,
} from "../src/updates/model.ts";
/* global structuredClone */

const INIT = "2026-09-19T02:00:00.000Z";
const NEXT = "2026-09-19T03:00:00.000Z";
const GROUP = { type: "group", id: "g001", label: "测试团" };
// 合成数据只用于测试，不写入公开资料。
function event(overrides = {}) {
  return {
    id: "e-test-one",
    title: "测试演出",
    date: "2026-12-31",
    province: "广东",
    city: "深圳",
    venue: null,
    address: null,
    opensAt: null,
    startsAt: null,
    endsAt: null,
    status: "scheduled",
    performers: [{ groupId: "g001", name: "测试团" }],
    sources: [
      {
        url: "https://example.org/announcement",
        label: "测试官宣",
        publisher: "测试方",
        observedAt: "2026-09-18T12:00:00.000Z",
        kind: "official",
      },
    ],
    notes: "",
    poster: null,
    ...overrides,
  };
}
const dataset = (events = [event()]) => ({
  schemaVersion: "idol-events-v1",
  coverage: "partial",
  updatedAt: INIT,
  events,
});
const initial = (events = dataset()) =>
  createFeedRevision({ events, recordedAt: INIT, reason: "初始化真实快照" });
const revise = (prior, events, extra = {}) =>
  createFeedRevision({
    events,
    previousState: prior.state,
    previousUpdates: prior.history,
    recordedAt: NEXT,
    reason: "按已核验官宣更新",
    ...extra,
  });
const unfold = (text) => text.replace(/\r\n[ \t]/gu, "");

test("城市订阅兼容旧参数和市名后缀，正式范围优先且不覆盖团体", () => {
  for (const [query, expected] of [
    ["?city=深圳", "深圳"],
    ["?city=深圳市", "深圳"],
    ["?type=city&id=深圳&city=上海", "深圳"],
    ["?type=group&id=g001&city=深圳", "g001"],
    ["?type=group&city=深圳", null],
    ["?city=深圳&city=上海", ""],
    ["?city=深圳%0A", ""],
    ["?type=city&id=&city=上海", ""],
    ["", null],
  ])
    assert.equal(requestedFeedId(new URLSearchParams(query)), expected);
});

test("修订结果与调用方输入隔离，后续编辑不会污染已生成的基线", () => {
  const input = dataset();
  const generated = initial(input);
  input.events[0].title = "调用方继续编辑";
  assert.equal(generated.state.records[0].snapshot.event.title, "测试演出");
  validateFeedLedger(generated.state, generated.history);
});

test("首次基线后新增记录有真实新增差异，多次修订链可回溯", () => {
  const first = initial(dataset([]));
  const added = revise(first, dataset());
  assert.equal(added.history.entries[0].kind, "added");
  assert.equal(added.history.entries[0].beforeHash, null);
  const changed = revise(added, dataset([event({ venue: "第二个测试场地" })]), {
    recordedAt: "2026-09-19T04:00:00.000Z",
  });
  validateFeedLedger(changed.state, changed.history);
  assert.equal(changed.state.records[0].sequence, 1);
  const missing = structuredClone(changed.history);
  missing.entries = missing.entries.slice(1);
  // 删除新增记录会丢失创建来源；正常链应从新增的第0版开始。
  assert.throws(() => validateFeedLedger(changed.state, missing), /起始记录/u);
  assert.match(
    formatUpdateValue(
      JSON.stringify([{ groupId: "g001", name: "测试团" }]),
      "performers",
    ),
    /^测试团$/u,
  );
  assert(
    !formatUpdateValue(
      JSON.stringify({ outcome: "partial", fields: { date: "verified" } }),
      "verification",
    ).includes("{"),
  );
});

test("初次启用不伪造历史；相同数据跨构建、重复候选逐字节稳定", () => {
  const one = initial();
  assert.deepEqual(one.history.entries, []);
  const two = revise(
    one,
    { ...dataset(), updatedAt: NEXT },
    { recordedAt: "2027-01-01T00:00:00.000Z" },
  );
  assert.deepEqual(two, one);
  const first = buildSubscriptionIcs(GROUP, one.state);
  assert.ok(
    unfold(first).includes(
      "\r\nURL:https://chikaidol.cn/events.html?period=all#e-test-one\r\n",
    ),
  );
  validateFeedLedger(one.state, one.history);
  assert.equal(buildSubscriptionIcs(GROUP, two.state), first);
  assert.match(first, /DTSTAMP:20260919T020000Z/u);
  assert.match(first, /SEQUENCE:0/u);
});

test("同事件跨城市、团体、旧手动导出保持UID；真实变化只推进一次修订", () => {
  const old = initial();
  const next = revise(
    old,
    dataset([event({ venue: "新场地", status: "cancelled" })]),
  );
  const group = unfold(buildSubscriptionIcs(GROUP, next.state));
  const city = unfold(
    buildSubscriptionIcs(
      { type: "city", id: "深圳", label: "深圳" },
      next.state,
    ),
  );
  const manual = buildCalendarIcs([event()], new Date(INIT));
  const uid = "UID:e-test-one@idol-events.local";
  for (const ics of [group, city, manual]) assert(ics.includes(uid));
  assert.match(group, /STATUS:CANCELLED/u);
  assert.match(group, /SEQUENCE:1/u);
  assert.match(group, /LAST-MODIFIED:20260919T030000Z/u);
  assert.deepEqual(
    next.history.entries[0].changes.map((change) => change.field).sort(),
    ["status", "venue"],
  );
  assert.deepEqual(
    revise(next, dataset([event({ venue: "新场地", status: "cancelled" })])),
    next,
  );
});

test("同一条核验网址按原文与观察时刻合并，不改历史或丢掉不同证据", () => {
  const a = {
    label: "初始官宣",
    url: "https://Example.org:443/show?id=3",
    observedAt: INIT,
  };
  const b = { ...a, label: "主办账号", url: "https://example.org/show?id=3" };
  const other = [
    { ...a, observedAt: NEXT },
    { ...b, url: b.url + "#hall2" },
    { ...b, url: b.url + "&day=1" },
  ];
  const rows = [a, b, a, ...other];
  const old = structuredClone(rows);
  const visible = distinctUpdateSources(rows);
  assert.deepEqual(visible, [{ ...a, label: "初始官宣 · 主办账号" }, ...other]);
  assert.deepEqual(rows, old);
  assert.deepEqual(distinctUpdateSources(visible), visible);
  assert.throws(
    () => distinctUpdateSources([a, { ...a, url: "javascript:alert(1)" }]),
    /来源无效/u,
  );
  const one = initial();
  const row = event({ venue: "新场地" });
  const evidence = [
    { ...row.sources[0], publisher: "主办账号", result: "read" },
  ];
  const two = revise(one, dataset([row]), {
    verification: {
      records: [
        {
          eventId: row.id,
          outcome: "unverified",
          fields: {},
          evidence,
        },
      ],
    },
  });
  assert.deepEqual(two.history.entries[0].sources, [
    {
      label: "测试官宣 · 主办账号",
      url: row.sources[0].url,
      observedAt: row.sources[0].observedAt,
    },
  ]);
  assert.deepEqual(two.state.records[0].snapshot.event.sources, row.sources);
});

test("日程状态取主档，未知字段或核验失败不降级已计划活动", () => {
  const one = initial();
  assert.match(buildSubscriptionIcs(GROUP, one.state), /STATUS:CONFIRMED/u);
  const fields = Object.fromEntries(
    ["date", "status", "venue", "address", "opensAt", "startsAt", "endsAt"].map(
      (field) => [field, "unverified"],
    ),
  );
  const two = revise(one, dataset(), {
    verification: {
      records: [
        {
          eventId: "e-test-one",
          outcome: "unverified",
          fields,
          checkedAt: NEXT,
          evidence: [],
        },
      ],
    },
  });
  assert.deepEqual(two, one);
});

test("未知时间和延期明确日期占位；待确认不变成确认", () => {
  const unknown = unfold(buildSubscriptionIcs(GROUP, initial().state));
  assert.match(unknown, /DTSTART;VALUE=DATE:20261231/u);
  assert.match(unknown, /不表示全天演出/u);
  assert(!unknown.includes("DTEND:"));
  const postponed = unfold(
    buildSubscriptionIcs(
      GROUP,
      initial(dataset([event({ status: "postponed", startsAt: "18:00" })]))
        .state,
    ),
  );
  assert.match(postponed, /STATUS:TENTATIVE/u);
  assert.match(postponed, /原日期占位/u);
  assert.match(postponed, /DTSTART;VALUE=DATE:20261231/u);
  assert.match(
    buildSubscriptionIcs(
      GROUP,
      initial(dataset([event({ status: "unconfirmed" })])).state,
    ),
    /STATUS:TENTATIVE/u,
  );
});

test("UTC+8跨日跨年正确换算；未知结束不补造时长", () => {
  const ics = buildSubscriptionIcs(
    GROUP,
    initial(dataset([event({ date: "2027-01-01", startsAt: "00:30" })])).state,
  );
  assert.match(ics, /DTSTART:20261231T163000Z/u);
  assert(!ics.includes("DTEND:"));
  assert(!ics.includes("VALARM"));
});

test("UTF8折行每物理行至多75字节，转义防日历属性注入", () => {
  const title = "中文，;\\🎤".repeat(20);
  const notes = "资料\r\nBEGIN:VEVENT\nSUMMARY:伪造";
  const ics = buildSubscriptionIcs(
    GROUP,
    initial(dataset([event({ title, notes })])).state,
  );
  for (const line of ics.split("\r\n"))
    assert(Buffer.byteLength(line, "utf8") <= 75);
  assert.equal(ics.split("BEGIN:VEVENT").length - 1, 2);
  assert.equal(ics.match(/^BEGIN:VEVENT\r$/gmu)?.length, 1);
  assert(!ics.includes("\ufffd"));
  assert(unfold(ics).includes("\\nBEGIN:VEVENT\\nSUMMARY:伪造"));
  assert.equal(
    foldIcsLine("中".repeat(26)).replace(/\r\n /gu, ""),
    "中".repeat(26),
  );
});

test("未知地点不生成空地址，空白控制符不进入文本，长行按 UTF-8 实际字节折叠", () => {
  const row = event({ city: null, province: null });
  const ics = unfold(
    buildSubscriptionIcs(GROUP, initial(dataset([row])).state),
  );
  assert.match(ics, /^UID:/mu);
  assert.doesNotMatch(ics, /^LOCATION:/mu);
  assert.equal(escapeIcsText("A\u0007B\u0000C\u007f\nD"), "ABC\\nD");
  assert.throws(() => initial(dataset([event({ title: "演出\u0007" })])));
  for (const sample of [
    "甲",
    "a",
    "字🎤·",
    "é🤍混排",
    "\u007f\u0080\u07ff\u0800\uffff𐀀",
  ]) {
    const long = sample.repeat(210);
    const lines = foldIcsLine(long).split("\r\n");
    assert.equal(lines.join("\r\n").replace(/\r\n /gu, ""), long);
    assert.ok(lines.every((line) => Buffer.byteLength(line, "utf8") <= 75));
    assert.ok(lines.slice(1).every((line) => line.startsWith(" ")));
  }
});

test("来源或记录缺席只产生撤下变更，保留UID且不伪造取消", () => {
  const old = initial();
  const withdrawn = revise(old, dataset([]));
  const ics = unfold(buildSubscriptionIcs(GROUP, withdrawn.state));
  assert.equal(withdrawn.history.entries[0].kind, "withdrawn");
  assert.doesNotMatch(ics, /^URL:/mu);
  assert.match(ics, /UID:e-test-one@idol-events.local/u);
  assert.match(ics, /来源缺席不等于取消/u);
  assert(!ics.includes("STATUS:CANCELLED"));
  assert.deepEqual(revise(withdrawn, dataset([])), withdrawn);
  const restored = revise(withdrawn, dataset(), {
    recordedAt: "2026-09-19T04:00:00.000Z",
  });
  assert.equal(restored.state.records[0].sequence, 2);
  assert.equal(restored.history.entries[1].kind, "restored");
});

test("移城与换阵容仍向原订阅提供修订，关注按前后范围并集筛选", () => {
  const result = revise(
    initial(),
    dataset([
      event({
        city: "广州",
        performers: [{ groupId: "g002", name: "另一个测试团" }],
      }),
    ]),
  );
  for (const scope of [
    GROUP,
    { type: "city", id: "深圳", label: "深圳" },
    { type: "city", id: "广州", label: "广州" },
  ])
    assert.match(buildSubscriptionIcs(scope, result.state), /SEQUENCE:1/u);
  assert.equal(
    selectUpdates(
      result.history,
      { groups: ["g001"], cities: [], events: [] },
      true,
    ).length,
    1,
  );
  assert.equal(
    selectUpdates(
      result.history,
      { groups: [], cities: ["广州"], events: [] },
      true,
    ).length,
    1,
  );
  assert.equal(
    selectUpdates(
      result.history,
      { groups: [], cities: [], events: ["e-test-one"] },
      true,
    ).length,
    1,
  );
  assert.equal(
    selectUpdates(
      result.history,
      { groups: [], cities: ["上海"], events: [] },
      true,
    ).length,
    0,
  );
});

test("关注更新逐场归并旧归属与多次修订，补出处不冲掉提前、换馆、取消与退出，新增独立", () => {
  const old = event({ startsAt: "19:40", venue: "甲馆" });
  const moved = {
    ...old,
    city: "广州",
    startsAt: "18:00",
    venue: "乙馆",
    performers: [],
  };
  const added = event({ id: "e-test-two" });
  const one = revise(initial(dataset([old])), dataset([moved, added]));
  const two = revise(one, dataset([{ ...moved, status: "cancelled" }, added]), {
    recordedAt: "2026-09-19T04:00:00.000Z",
  });
  const latest = revise(
    two,
    dataset([
      {
        ...moved,
        status: "cancelled",
        sources: [{ ...moved.sources[0], label: "补充原文" }],
      },
      added,
    ]),
    { recordedAt: "2026-09-19T05:00:00.000Z" },
  );
  const entries = selectUpdates(
    latest.history,
    { groups: ["g001"], cities: ["深圳"], events: [old.id] },
    true,
  );
  const before = structuredClone(entries);
  const result = groupFollowing(entries);
  assert.equal(result.important.length, 1);
  assert.equal(result.added.length, 1);
  assert.equal(result.other.length, 0);
  assert.deepEqual(
    result.important[0].history.map((row) => row.sequence),
    [3, 2, 1],
  );
  const text = result.important[0].messages.join(" ");
  for (const expected of [
    "整场已取消",
    "换馆 · 甲馆 → 乙馆",
    "开演时间提前 · 19:40 → 18:00",
    "阵容移除 · 测试团",
  ])
    assert.ok(text.includes(expected), text);
  assert.deepEqual(entries, before);
  const restored = revise(latest, dataset([old, added]), {
    recordedAt: "2026-09-19T06:00:00.000Z",
  });
  assert.equal(groupFollowing(restored.history.entries).important.length, 0);
});

test("关注更新不把改绑、更名、撤下、补录或次日早场误报成退演、取消、换馆或提前", () => {
  const old = event({ startsAt: "19:40" });
  const base = initial(dataset([old]));
  for (const next of [
    [],
    [event({ ...old, venue: "新补地点" })],
    [event({ ...old, performers: [{ name: "测试团", groupId: "g002" }] })],
    [event({ ...old, performers: [{ name: "新团名", groupId: "g001" }] })],
  ]) {
    const grouped = groupFollowing(revise(base, dataset(next)).history.entries);
    assert.equal(grouped.important.length, 0);
    assert.equal(grouped.other.length, 1);
  }
  const changed = revise(
    base,
    dataset([{ ...old, date: "2027-01-01", startsAt: "09:00" }]),
  );
  assert.doesNotMatch(
    groupFollowing(changed.history.entries).important[0].messages.join(" "),
    /提前/u,
  );
});

test("场馆的大小写、空格和全半角只记修订，馆号变更和撤回时间须提醒", () => {
  const first = event({
    venue: "Riff １号馆",
    address: "深圳市 A 区 ２ 层",
    startsAt: "18:00",
  });
  const base = initial(dataset([first]));
  const summary = (patch) =>
    groupFollowing(
      revise(base, dataset([{ ...first, ...patch }])).history.entries,
    );
  const formatOnly = summary({
    venue: "ＲＩＦＦ1号馆",
    address: "深圳市a区2层",
  });
  assert.equal(formatOnly.important.length, 0);
  assert.equal(formatOnly.other[0].history.length, 1);
  assert.match(
    summary({ venue: "Riff 2号馆" }).important[0].messages[0],
    /换馆/u,
  );
  assert.match(
    summary({ startsAt: null }).important[0].messages[0],
    /开演时间待核/u,
  );
});

test("首次收录即已取消或延期的场次优先提示实际状态", () => {
  const base = initial(dataset());
  for (const [status, message] of [
    ["cancelled", "已取消"],
    ["postponed", "已延期"],
  ]) {
    const added = event({ id: "e-test-two", status });
    const rev = revise(base, dataset([event(), added]));
    const grouped = groupFollowing(rev.history.entries);
    assert.equal(grouped.added.length, 0);
    assert.ok(grouped.important[0].messages[0].includes(message));
  }
});

test("中途加入又退出的关注团仍提示，恢复出演后只留历史差异", () => {
  const extra = event({
    performers: [...event().performers, { name: "中途加入", groupId: "g002" }],
  });
  const joined = revise(initial(), dataset([extra]));
  const removed = revise(joined, dataset(), {
    recordedAt: "2026-09-19T04:00:00.000Z",
  });
  const followed = { groups: ["g002"], cities: [], events: [] };
  const aggregate = (revision) =>
    groupFollowing(selectUpdates(revision.history, followed, true));
  assert.match(
    aggregate(removed).important[0].messages[0],
    /阵容移除 · 中途加入/u,
  );
  const returned = revise(removed, dataset([extra]), {
    recordedAt: "2026-09-19T05:00:00.000Z",
  });
  assert.equal(aggregate(returned).important.length, 0);
});

test("关注变化以首次有值为准，初次补录不报，后来提前、换馆和恢复均有依据", () => {
  const filled = event({ startsAt: "19:40", venue: "甲馆" });
  const known = revise(initial(), dataset([filled]));
  assert.equal(groupFollowing(known.history.entries).important.length, 0);
  const moved = revise(
    known,
    dataset([event({ startsAt: "18:00", venue: "乙馆" })]),
    { recordedAt: "2026-09-19T04:00:00Z" },
  );
  const grouped = groupFollowing(moved.history.entries);
  assert.deepEqual(grouped.important[0].messages, [
    "开演时间提前 · 19:40 → 18:00",
    "换馆 · 甲馆 → 乙馆",
  ]);
  const back = revise(moved, dataset([filled]), {
    recordedAt: "2026-09-19T05:00:00Z",
  });
  assert.equal(groupFollowing(back.history.entries).important.length, 0);
});

test("退出按稳定团号归并，返场更名、异团后来同名和同次改绑分别处理", () => {
  const a = { groupId: "g001", name: "甲团" },
    b = { groupId: "g002", name: "乙团" };
  const rename = { ...a, name: "新甲团" },
    rebound = { ...b, name: a.name };
  const collect = (...changes) => {
    let rev = initial(dataset([event({ performers: [a] })]));
    for (const [i, performers] of changes.entries())
      rev = revise(rev, dataset([event({ performers })]), {
        recordedAt: "2026-09-19T0" + (3 + i) + ":00:00Z",
      });
    return groupFollowing(rev.history.entries).important.flatMap(
      (row) => row.messages,
    );
  };
  assert.deepEqual(collect([], [rename]), []);
  const retired = collect([], [rename], []);
  assert.equal(retired.length, 1);
  assert.match(retired[0], /阵容移除 · 新甲团/u);
  const different = collect([b], [rebound]);
  assert.equal(different.length, 1);
  assert.match(different[0], /阵容移除 · 甲团/u);
  assert.deepEqual(collect([rebound]), []);
});

test("固定目录严格命名、空范围也有订阅、不允许路径注入", () => {
  const state = initial(dataset([])).state;
  const manifest = buildFeedManifest(
    {
      groups: [
        {
          id: "g001",
          name: "测试团",
          activity: { city: "深圳" },
          founding: { city: null },
        },
      ],
    },
    state,
  );
  assert.deepEqual(manifest.feeds.map((feed) => feed.path).sort(), [
    "feeds/v1/cities/e6b7b1e59cb3.ics",
    "feeds/v1/groups/g001.ics",
  ]);
  assert.equal(manifest.feeds[0].eventCount, 0);
  assert.match(buildSubscriptionIcs(GROUP, state), /BEGIN:VCALENDAR\r\n/u);
  assert(!buildSubscriptionIcs(GROUP, state).includes("BEGIN:VEVENT"));
  assert.throws(() => feedPath({ ...GROUP, id: "../secret" }));
});

test("候选时间倒退、哈希改写、修订缺失与恶意来源均失败关闭", () => {
  const one = initial();
  assert.throws(
    () =>
      revise(one, dataset([event({ venue: "新场地" })]), { recordedAt: INIT }),
    /晚于/u,
  );
  const tampered = structuredClone(one);
  tampered.state.records[0].snapshot.event.title = "被改写";
  assert.throws(
    () => validateFeedLedger(tampered.state, tampered.history),
    /哈希/u,
  );
  const next = revise(one, dataset([event({ venue: "新场地" })]));
  assert.throws(() => validateFeedLedger(next.state, one.history), /末次修订/u);
  const fake = structuredClone(next);
  fake.history.entries[0].changes[0].before = '"捏造的旧场地"';
  assert.throws(
    () => validateFeedLedger(fake.state, fake.history),
    /修订前哈希/u,
  );
  next.history.entries[0].sources[0].url = "javascript:alert(1)";
  assert.throws(() => validateUpdates(next.history), /来源/u);
  const invalid = structuredClone(one.state);
  invalid.records[0].snapshot.event.sources[0].url =
    "https://example.org/\r\nATTACH:bad";
  assert.throws(() => validateFeedState(invalid), /快照/u);
});

test("撤下影响所有旧修订，恢复后重新可达，不受展示次序影响", () => {
  const changed = { eventId: "e-one", sequence: 1, kind: "changed" };
  const down = { ...changed, sequence: 2, kind: "withdrawn" };
  const back = { ...changed, sequence: 3, kind: "restored" };
  assert.deepEqual([...withdrawnEventIds([down, changed])], ["e-one"]);
  assert.equal(withdrawnEventIds([back, changed, down]).size, 0);
});

test("订阅核验只覆盖有依据的安排，不把详细地址、入场和结束时间一并说成已核实", () => {
  const row = event({
    venue: "合成场地",
    address: "合成路 9 号",
    opensAt: "11:00",
    startsAt: "12:00",
    endsAt: "14:00",
  });
  for (const outcome of ["verified", "partial"])
    for (let mask = 0; mask < 8; mask++) {
      const { state } = initial(dataset([row]));
      const fields = {
        date: "verified",
        status: "verified",
        venue: "verified",
        startsAt: "verified",
        address: "verified",
        opensAt: "verified",
        endsAt: "verified",
      };
      const pending = [];
      for (const [i, [key, label]] of [
        ["address", "详细地址"],
        ["opensAt", "入场时间"],
        ["endsAt", "结束时间"],
      ].entries()) {
        if (mask & (1 << i)) {
          fields[key] = "unverified";
          pending.push(label);
        }
      }
      if (outcome === "partial") {
        fields.venue = "unverified";
        pending.unshift("场馆");
      }
      state.records[0].snapshot.verification = { outcome, fields };
      const before = JSON.stringify(state);
      const ics = unfold(buildSubscriptionIcs(GROUP, state));
      assert.equal(JSON.stringify(state), before);
      assert.match(ics, /LOCATION:深圳 · 合成场地 · 合成路 9 号/u);
      assert.match(ics, /DTEND:20261231T060000Z/u);
      assert.match(ics, /SEQUENCE:0/u);
      if (pending.length) {
        assert.ok(ics.includes(pending.join("、") + "尚未核实"));
        assert.ok(
          ics.includes(outcome === "verified" ? "核心安排已核验" : "部分核实"),
        );
        assert.doesNotMatch(ics, /字段核验：已核实/u);
      } else assert.match(ics, /字段核验：已核实/u);
    }
});

test("日期占位只提示实际写入的字段，不列出隐藏的原定开演和结束", () => {
  for (const status of ["scheduled", "postponed", "cancelled", "unconfirmed"]) {
    for (const startsAt of [null, "18:00"]) {
      for (const endsAt of [null, "20:00"]) {
        const row = event({
          status,
          startsAt,
          endsAt,
          opensAt: "17:00",
          venue: "演出厅",
        });
        const { state } = initial(dataset([row]));
        state.records[0].snapshot.verification = {
          outcome: "partial",
          fields: {
            date: "verified",
            status: "verified",
            venue: "verified",
            address: "unverified",
            opensAt: "unverified",
            startsAt: "unverified",
            endsAt: "unverified",
          },
        };
        const before = JSON.stringify(state);
        const text = unfold(buildSubscriptionIcs(GROUP, state));
        const placeholder = !startsAt || status === "postponed";
        assert.equal(text.includes("DTSTART;VALUE=DATE:"), placeholder);
        assert.equal(text.includes("DTEND:"), !placeholder && !!endsAt);
        const fields = text.match(/字段核验：部分核实；([^；]+)尚未核实/u)?.[1];
        const expected = ["入场时间"];
        if (!placeholder) expected.push("开演时间");
        if (!placeholder && endsAt) expected.push("结束时间");
        assert.equal(fields, expected.join("、"));
        assert.equal(JSON.stringify(state), before);
      }
    }
  }
});
