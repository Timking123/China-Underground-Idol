import assert from "node:assert/strict";
import { build } from "esbuild";
import test from "node:test";
import { fileURLToPath } from "node:url";

const output = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/events/navigation.ts", import.meta.url)),
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const nav = await import(
  `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const now = new Date("2026-09-08T04:00:00Z");
const options = {
  groupIds: new Set(["g001"]),
  provinces: new Set(["广东省", "北京市"]),
  cities: new Set(["深圳市", "北京市"]),
};
const fixture = (id, date, extra = {}) => ({
  id: `e-fixture-${id}`,
  date,
  title: "测试活动",
  province: "广东省",
  city: "深圳市",
  venue: null,
  startsAt: null,
  performers: [{ groupId: "g001", name: "测试团" }],
  status: "scheduled",
  notes: "",
  ...extra,
});
const events = [
  fixture("past", "2026-09-07"),
  fixture("today", "2026-09-08", { status: "cancelled" }),
  fixture("future", "2026-09-09", {
    status: "postponed",
    province: null,
    city: null,
  }),
];
const ids = (filters, time = now) =>
  nav
    .selectPageEvents(events, { ...nav.emptyFilters(), ...filters }, time)
    .map((event) => event.id);

test("默认近期包含今天，历史与取消延期互相独立", () => {
  assert.deepEqual(ids({}), ["e-fixture-today", "e-fixture-future"]);
  assert.deepEqual(ids({ period: "past" }), ["e-fixture-past"]);
  assert.equal(ids({ period: "all" }).length, 3);
  assert.deepEqual(ids({}, new Date("2026-09-08T16:00:00Z")), [
    "e-fixture-future",
  ]);
});

test("一期显式日期保持历史可达，明确 period 则与日期求交", () => {
  const parsed = nav.parseFilters(
    "?from=2026-09-01&to=2026-09-07&group=g001",
    options,
  );
  assert.equal(parsed.filters.period, "all");
  assert.deepEqual(ids(parsed.filters), ["e-fixture-past"]);
  assert.deepEqual(ids({ ...parsed.filters, period: "upcoming" }), []);
  assert.deepEqual(ids({ period: "past", from: "2026-09-08" }), []);
});

test("非法及重复时间模式回退，控制字符与倒置日期被拒绝", () => {
  for (const search of [
    "?period=future",
    "?period=all&period=past",
    "?period=all%0a",
    "?from=2026-09-09&to=2026-09-01",
  ]) {
    const parsed = nav.parseFilters(search, options);
    assert.equal(parsed.ignored, true);
    assert.deepEqual(parsed.filters, nav.emptyFilters());
  }
});

test("所有时间模式与显式日期序列化往返不会暗改语义", () => {
  for (const period of ["upcoming", "past", "all"]) {
    for (const from of ["", "2026-09-01"]) {
      const filters = { ...nav.emptyFilters(), period, from, city: ["深圳市"] };
      assert.deepEqual(
        nav.parseFilters(nav.serializeFilters(filters), options).filters,
        filters,
      );
    }
  }
  assert.equal(nav.serializeFilters(nav.emptyFilters()), "");
});

test("本周末按中国周一至周日计算，周日剔除已过的周六并覆盖跨年", () => {
  assert.deepEqual(nav.weekendDates(now), {
    from: "2026-09-12",
    to: "2026-09-13",
  });
  assert.deepEqual(nav.weekendDates(new Date("2026-09-13T12:00:00Z")), {
    from: "2026-09-13",
    to: "2026-09-13",
  });
  assert.deepEqual(nav.weekendDates(new Date("2026-12-31T12:00:00Z")), {
    from: "2027-01-02",
    to: "2027-01-03",
  });
  assert.deepEqual(nav.weekendDates(new Date("2026-09-13T16:00:00Z")), {
    from: "2026-09-19",
    to: "2026-09-20",
  });
});

test("已知结束时刻当秒归档，未知结束跨日归档，明示全部日期保留原场次", () => {
  const timed = fixture("end", "2028-02-29", {
    startsAt: "12:00",
    endsAt: "14:00",
  });
  const unknown = fixture("unknown", "2028-02-29", {
    startsAt: "12:00",
    endsAt: null,
  });
  const idsAt = (iso, period = "upcoming") =>
    nav
      .selectPageEvents(
        [timed, unknown],
        { ...nav.emptyFilters(), period, from: timed.date, to: timed.date },
        new Date(iso),
      )
      .map((row) => row.id);
  assert.deepEqual(idsAt("2028-02-29T05:59:59.999Z"), [timed.id, unknown.id]);
  assert.deepEqual(idsAt("2028-02-29T06:00:00Z"), [unknown.id]);
  assert.deepEqual(idsAt("2028-02-29T06:00:00Z", "past"), [timed.id]);
  assert.deepEqual(idsAt("2028-02-29T16:00:00Z"), []);
  assert.deepEqual(idsAt("2028-02-29T16:00:00Z", "all"), [
    timed.id,
    unknown.id,
  ]);
  assert.equal(
    nav.isNearEvent(timed, new Date("2028-02-27T03:59:59.999Z")),
    false,
  );
  assert.equal(nav.isNearEvent(timed, new Date("2028-02-27T04:00:00Z")), true);
  assert.equal(
    nav.isNearEvent(unknown, new Date("2028-02-29T03:59:59.999Z")),
    true,
  );
  assert.equal(
    nav.isNearEvent(unknown, new Date("2028-02-29T04:00:00Z")),
    false,
  );
  assert.equal(nav.isNearEvent(timed, new Date("2028-02-29T04:00:00Z")), true);
  assert.equal(nav.isNearEvent(timed, new Date("2028-02-29T06:00:00Z")), false);
});

test("城市常见后缀合并且未知地区不混入具体城市", () => {
  assert.deepEqual(
    nav.parseFilters("?city=深圳&province=北京", options).filters.city,
    ["深圳市"],
  );
  assert.deepEqual(
    nav.parseFilters("?city=深圳&province=北京", options).filters.province,
    ["北京市"],
  );
  assert.deepEqual(ids({ city: ["深圳"] }), ["e-fixture-today"]);
  assert.deepEqual(ids({ city: ["不存在"] }), []);
  const mixed = [
    ...events,
    fixture("beijing", "2026-09-08", { province: "北京", city: "北京" }),
  ];
  assert.deepEqual(
    nav
      .selectPageEvents(mixed, { ...nav.emptyFilters(), city: ["北京市"] }, now)
      .map((e) => e.id),
    ["e-fixture-beijing"],
  );
  assert.equal(
    nav.selectPageEvents(
      mixed,
      { ...nav.emptyFilters(), province: ["广东"], city: ["北京市"] },
      now,
    ).length,
    2,
  );
});

test("未收录城市、省份和合法团体保持空范围，月末跨日也不放宽", () => {
  for (const query of [
    "?city=未收录市",
    "?province=未收录省",
    "?group=g999",
    "?city=未收录市&province=未知省&from=2026-08-30&to=2026-09-09",
  ]) {
    const { filters } = nav.parseFilters(query, options);
    assert.deepEqual(ids(filters), []);
    assert.deepEqual(
      nav.parseFilters(nav.serializeFilters(filters), options).filters,
      filters,
    );
    const target = nav.resolveEventLocation(
      query,
      "#e-fixture-past",
      options,
      events,
      now,
    );
    assert.equal(target.anchor.id, "e-fixture-past");
    assert.deepEqual(target.filters, filters);
  }
});

test("历史 hash 与冲突筛选仍可到达真实活动，并明确提示调整", () => {
  for (const search of [
    "",
    "?q=不匹配",
    "?from=2026-09-08",
    "?period=past&city=北京",
  ]) {
    const result = nav.resolveEventLocation(
      search,
      "#e-fixture-past",
      options,
      events,
      now,
    );
    assert.equal(result.anchor.id, "e-fixture-past");
    assert.equal(result.adjusted, true);
    assert.deepEqual(
      result.filters,
      search
        ? nav.parseFilters(search, options).filters
        : { ...nav.emptyFilters(), period: "all" },
    );
    assert.equal(result.invalidAnchor, false);
  }
  const visible = nav.resolveEventLocation(
    "",
    "#e-fixture-today",
    options,
    events,
    now,
  );
  assert.equal(visible.adjusted, false);
  assert.equal(visible.filters.period, "upcoming");
});

test("旧日历 event 查询定位历史记录，保留其他有效条件，显式锚点优先", () => {
  const query = "?event=e-fixture-past";
  const legacy = nav.resolveEventLocation(query, "", options, events, now);
  assert.equal(legacy.anchor.id, "e-fixture-past");
  assert.equal(legacy.adjusted, true);
  assert.equal(legacy.ignored, false);
  assert.equal(legacy.filters.period, "all");
  const compatible = nav.resolveEventLocation(
    `${query}&city=深圳&period=past`,
    "",
    options,
    events,
    now,
  );
  assert.equal(compatible.adjusted, false);
  assert.deepEqual(compatible.filters.city, ["深圳市"]);
  for (const [hash, id, invalid] of [
    ["#e-fixture-today", "e-fixture-today", false],
    ["#events-heading", null, false],
    ["#e-unknown", null, true],
    ["#%E0%A4%A", null, true],
  ]) {
    const target = nav.resolveEventLocation(query, hash, options, events, now);
    assert.equal(target.anchor?.id ?? null, id);
    assert.equal(target.invalidAnchor, invalid);
    assert.equal(target.adjusted, false);
  }
});

test("从历史场次跳到日程标题，恢复原范围但不重新定位或改变新链接的含义", () => {
  for (const [search, hash] of [
    ["", "#e-fixture-past"],
    ["?event=e-fixture-past", ""],
    ["?event=e-fixture-future", "#e-fixture-past"],
  ]) {
    const original = nav.resolveEventLocation(
      search,
      hash,
      options,
      events,
      now,
    );
    const restore = (period) =>
      nav.resolveEventLocation(
        search,
        "#events-heading",
        options,
        events,
        now,
        period,
      );
    const heading = restore(original.filters.period);
    assert.equal(original.filters.period, "all");
    assert.deepEqual(ids(heading.filters), ids(original.filters));
    assert.equal(heading.anchor, null);
    assert.equal(heading.requestedId, "");
    assert.equal(heading.adjusted, false);
    assert.equal(heading.invalidAnchor, false);
    // 首次从外部打开标题、旧历史无此字段、意外值，仍按链接本身解析。
    for (const value of [undefined, "past", "upcoming", "ALL", true])
      assert.deepEqual(restore(value).filters, nav.emptyFilters());
  }
});

test("结束点只将原近期场次移出下载范围，首次访问历史场次仍能展开全部日期", () => {
  const sameDay = [
    fixture("ending", "2026-09-08", { startsAt: "18:00", endsAt: "19:00" }),
    fixture("next", "2026-09-09"),
  ];
  const before = new Date("2026-09-08T10:59:59.999Z");
  const after = new Date(before.getTime() + 1);
  for (const [search, hash] of [
    ["", "#e-fixture-ending"],
    ["?event=e-fixture-ending", ""],
  ]) {
    const resolve = (time, period) =>
      nav.resolveEventLocation(search, hash, options, sameDay, time, period);
    const original = resolve(before);
    assert.equal(original.filters.period, "upcoming");
    assert.equal(original.adjusted, false);
    const restored = resolve(after, original.filters.period);
    assert.equal(restored.anchor, sameDay[0]);
    assert.equal(restored.adjusted, true);
    assert.equal(restored.filters.period, "upcoming");
    assert.deepEqual(nav.selectPageEvents(sameDay, restored.filters, after), [
      sameDay[1],
    ]);
    for (const saved of [undefined, "all"]) {
      const history = resolve(after, saved);
      assert.equal(history.filters.period, "all");
      assert.deepEqual(
        nav.selectPageEvents(sameDay, history.filters, after),
        sameDay,
      );
    }
  }
});

test("恢复标题的全部日期不能覆盖显式范围、其他锚点或无效链接保护", () => {
  for (const search of [
    "?period=upcoming",
    "?period=past",
    "?period=all",
    "?period=unknown",
    "?period=past&period=all",
    "?city=未收录市",
    "?province=广东&group=g001",
    "?q=%E6%B5%8B%E8%AF%95",
    "?from=2026-09-08&to=2026-09-09&period=upcoming",
    "?city=" + "超".repeat(65),
    "?" + "x".repeat(8192),
  ]) {
    const parsed = nav.resolveEventLocation(
      search,
      "#events-heading",
      options,
      events,
      now,
      "all",
    );
    const plain = nav.parseFilters(search, options);
    assert.equal(parsed.ignored, plain.ignored);
    assert.deepEqual(parsed.filters, plain.filters);
  }
  for (const hash of [
    "",
    "#e-fixture-today",
    "#e-missing",
    "#events-heading-old",
    "#%E0%A4%A",
  ])
    assert.deepEqual(
      nav.resolveEventLocation("", hash, options, events, now, "all"),
      nav.resolveEventLocation("", hash, options, events, now),
    );
});

test("旧日历中的空、重复、未知及恶意标识无法覆盖城市与日期筛选", () => {
  for (const value of [
    "",
    "e-missing",
    "invalid",
    "e-fixture-past&event=e-fixture-today",
    "%E0%A4%A",
    "e-fixture-past%00",
    "%2565-fixture-past",
    "e-" + "x".repeat(258),
  ]) {
    const result = nav.resolveEventLocation(
      `?city=深圳&period=past&event=${value}`,
      "",
      options,
      events,
      now,
    );
    assert.equal(result.anchor, null);
    assert.equal(result.invalidAnchor, true);
    assert.equal(result.adjusted, false);
    assert.deepEqual(result.filters.city, ["深圳市"]);
    assert.equal(result.filters.period, "past");
  }
});

test("无效明确范围不能回到全国，无关参数不影响既有有效选择", () => {
  for (const query of [
    "?city=" + "超".repeat(65),
    "?province=广东&city=北京%00",
    "?group=g001&group=g002",
    "?from=2026-02-29",
    "?to=2027-02-29",
    "?" + Array(33).fill("city=北京").join("&"),
  ]) {
    const parsed = nav.parseFilters(query, options);
    assert.ok(parsed.ignored && nav.invalidFilterScope(query, parsed.filters));
  }
  for (const query of [
    "?city=未知市",
    "?city=深圳&unknown=1",
    "?group=g999",
    "?period=all",
  ]) {
    assert.equal(
      nav.invalidFilterScope(query, nav.parseFilters(query, options).filters),
      false,
    );
  }
});

test("未知和恶意 hash 不能构造活动，普通页内锚点不误报", () => {
  for (const hash of [
    "#e-no-such-event",
    "#e-fixture-past%22",
    "#%E0%A4%A",
    "#" + "x".repeat(257),
  ]) {
    const result = nav.resolveEventLocation("", hash, options, events, now);
    assert.equal(result.anchor, null);
    assert.equal(result.invalidAnchor, true);
    assert.equal(result.adjusted, false);
  }
  assert.equal(
    nav.resolveEventLocation("", "#events-heading", options, events, now)
      .invalidAnchor,
    false,
  );
  assert.equal(
    nav.resolveEventLocation("", "#%65-fixture-past", options, events, now)
      .anchor.id,
    "e-fixture-past",
  );
});
