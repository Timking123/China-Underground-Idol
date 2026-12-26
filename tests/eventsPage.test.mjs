import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// 分工阶段允许只读引用其他工作树；集成后默认使用本仓库依赖和真实模型。
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(
  path.join(process.env.EVENT_TEST_TOOLS_ROOT || root, "package.json"),
);
const { build } = require("esbuild");
const dataRoot = process.env.EVENT_TEST_DATA_ROOT;
const plugins = dataRoot
  ? [
      {
        name: "read-only-event-contract",
        setup(builder) {
          builder.onResolve({ filter: /^\.\/model$/ }, () => ({
            path: path.join(dataRoot, "src/events/model.ts"),
          }));
          builder.onResolve({ filter: /events\.v1\.json$/ }, () => ({
            path: path.join(dataRoot, "data/events.v1.json"),
          }));
        },
      },
    ]
  : [];
const output = await build({
  entryPoints: [path.join(root, "src/events/page.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  plugins,
});
const page = await import(
  `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const options = {
  groupIds: new Set(["g001", "g002", "g303"]),
  provinces: new Set(["广东省", "广西壮族自治区"]),
  cities: new Set(["深圳市", "桂林市"]),
};
const fixture = (overrides) => ({
  id: "e-test-only-a",
  title: "测试夹具：夜间 LIVE",
  date: "2026-09-06",
  province: "广东省",
  city: "深圳市",
  venue: "测试场地",
  address: null,
  opensAt: null,
  startsAt: null,
  endsAt: null,
  status: "scheduled",
  performers: [{ groupId: "g001", name: "测试团体" }],
  sources: [
    {
      url: "https://example.org/test-only",
      label: "测试夹具",
      publisher: "测试",
      observedAt: "2026-09-05T00:00:00Z",
      kind: "official",
    },
  ],
  notes: "",
  poster: null,
  ...overrides,
});

test("有团体而无演出的城市保留完整日程筛选，不展示其他城市的记录", () => {
  const events = [fixture({})];
  const { options, emptyCities } = page.eventRegionOptions(events, [
    { id: "g001", name: "测试团体", activity: { city: "深圳" } },
    { id: "g002", name: "历史团体", activity: { city: "太原市" } },
  ]);
  assert.deepEqual(emptyCities, ["太原"]);
  assert.deepEqual([...options.cities], ["深圳市", "太原"]);
  const parsed = page.parseFilters("?city=太原&period=all", options);
  assert.equal(parsed.ignored, false);
  assert.deepEqual(parsed.filters.city, ["太原"]);
  assert.deepEqual(page.selectPageEvents(events, parsed.filters), []);
  assert.deepEqual(
    page.parseFilters(page.serializeFilters(parsed.filters), options),
    parsed,
  );
});

test("URL 保留省市混选并去重，序列化可往返", () => {
  const parsed = page.parseFilters(
    "?province=广东省&city=桂林市&city=桂林市&group=g303&q=LIVE&from=2026-09-01&to=2026-09-30",
    options,
  );
  assert.equal(parsed.ignored, false);
  assert.deepEqual(parsed.filters.province, ["广东省"]);
  assert.deepEqual(parsed.filters.city, ["桂林市"]);
  assert.deepEqual(
    page.parseFilters(page.serializeFilters(parsed.filters), options).filters,
    parsed.filters,
  );
});

test("合法但未收录的团体不回到全国，重复单值、无效日期和倒置范围安全降级", () => {
  for (const query of [
    "?group=g001&group=g002",
    "?from=2026-02-30",
    "?from=2026-09-09&to=2026-09-01",
    "?group=g001%0a",
    "?group=" + "g".repeat(200),
  ]) {
    const parsed = page.parseFilters(query, options);
    assert.equal(parsed.ignored, true);
    assert.deepEqual(parsed.filters, page.emptyFilters());
  }
  assert.equal(page.parseFilters("?group=g303", options).filters.group, "g303");
  const unknown = page.parseFilters("?group=g999", options);
  assert.equal(unknown.filters.group, "g999");
  assert.deepEqual(
    page.selectPageEvents(
      [fixture({})],
      unknown.filters,
      new Date("2026-09-05"),
    ),
    [],
  );
});

test("超长地址、超多地区、控制字符和未知参数均受限", () => {
  assert.deepEqual(page.parseFilters("?q=" + "x".repeat(9000), options), {
    filters: page.emptyFilters(),
    ignored: true,
  });
  assert.equal(
    page.parseFilters("?q=" + "x".repeat(121), options).filters.q,
    "",
  );
  assert.equal(page.parseFilters("?q=%0a", options).ignored, true);
  assert.equal(
    page.parseFilters("?province=未知&city=桂林市", options).filters.city[0],
    "桂林市",
  );
  assert.equal(
    page.parseFilters(
      "?" + Array(33).fill("province=广东省").join("&"),
      options,
    ).filters.province.length,
    0,
  );
  assert.equal(
    page.parseFilters("?unknown=value&q=保留", options).filters.q,
    "保留",
  );
});

test("页面过滤真正消费领域模型：省市并集与日期、团体、模糊文本求交", () => {
  const events = [
    fixture({}),
    fixture({
      id: "e-test-only-b",
      province: "广西壮族自治区",
      city: "桂林市",
      date: "2026-09-07",
      status: "cancelled",
    }),
    fixture({
      id: "e-test-only-c",
      date: "2026-10-01",
      performers: [{ groupId: "g002", name: "另一测试团体" }],
    }),
  ];
  const filters = {
    ...page.emptyFilters(),
    period: "all",
    province: ["广东省"],
    city: ["桂林市"],
    from: "2026-09-01",
    to: "2026-09-30",
    group: "g001",
    q: "ｌｉｖｅ 夜间",
  };
  assert.deepEqual(
    page.selectPageEvents(events, filters).map((event) => event.id),
    ["e-test-only-a", "e-test-only-b"],
  );
  assert.equal(
    page.selectPageEvents(events, { ...filters, group: "g303" }).length,
    0,
  );
});

test("新版快照按完整筛选求交，取消、延期也属于手动日历，结果只含标识和时钟", () => {
  const filters = {
    ...page.emptyFilters(),
    period: "all",
    province: ["广东"],
    city: ["桂林"],
    from: "2026-09-06",
    to: "2026-09-07",
    group: "g001",
    q: "ｌｉｖｅ 另见",
  };
  const newer = (id, fields) =>
    fixture({ id, dataTime: 2, notes: "另见公告", ...fields });
  const rows = [
    newer("e-new"),
    newer("e-cancel", { status: "cancelled" }),
    newer("e-delay", {
      province: null,
      city: "桂林市",
      date: filters.to,
      status: "postponed",
    }),
    newer("e-region", { province: null, city: null }),
    newer("e-date", { date: "2026-09-08" }),
    newer("e-group", { performers: [{ groupId: "g002", name: "测试团体" }] }),
    newer("e-text", { notes: "" }),
  ];
  const now = new Date("2026-09-06T00:00:00Z");
  assert.deepEqual(page.calendarSnapshotScope(rows, filters, now), {
    ids: new Set(["e-new", "e-cancel", "e-delay"]),
    boundary: Infinity,
  });
});

test("新版场次在已知结束或北京时间跨日的毫秒边界进出筛选，不受范围外更早结束干扰", () => {
  for (const [endsAt, time] of [
    ["17:00", "2026-09-06T09:00Z"],
    [null, "2026-09-06T16:00Z"],
  ]) {
    const rows = [
      fixture({ id: "e-new", endsAt, startsAt: "15:00", dataTime: 2 }),
      fixture({
        id: "e-elsewhere",
        city: "桂林",
        endsAt: "16:00",
        dataTime: 2,
      }),
    ];
    const boundary = Date.parse(time);
    const scope = (period, ms) =>
      page.calendarSnapshotScope(
        rows,
        { ...page.emptyFilters(), city: ["深圳"], period },
        new Date(ms),
      );
    for (const period of ["upcoming", "past"]) {
      const before = scope(period, Date.parse("2026-09-06T07:59Z"));
      assert.equal(before.boundary, boundary);
      assert.equal(
        scope(period, boundary - 1).ids.has("e-new"),
        period === "upcoming",
      );
      assert.equal(scope(period, boundary).ids.has("e-new"), period === "past");
      assert.equal(scope(period, boundary).boundary, Infinity);
    }
  }
});

test("日程按日期和开演时间排序且不修改原始数组", () => {
  const events = [
    fixture({ id: "e-test-only-c", date: "2026-09-07" }),
    fixture({ id: "e-test-only-b" }),
    fixture({ id: "e-test-only-a", startsAt: "18:00" }),
  ];
  const before = globalThis.structuredClone(events);
  assert.deepEqual(
    page
      .selectPageEvents(events, { ...page.emptyFilters(), period: "all" })
      .map((event) => event.id),
    ["e-test-only-a", "e-test-only-b", "e-test-only-c"],
  );
  assert.deepEqual(events, before);
});

test("跳转仅选结束待核之后的首个未来原定开演点，不改变编年序或猜测入场", () => {
  const rows = [
    fixture({ id: "e-early", startsAt: "13:00" }),
    fixture({ id: "e-same", startsAt: "13:00", endsAt: "14:30" }),
    fixture({ id: "e-cancel", startsAt: "13:10", status: "cancelled" }),
    fixture({ id: "e-postpone", startsAt: "13:20", status: "postponed" }),
    fixture({ id: "e-unconfirmed", startsAt: "13:30", status: "unconfirmed" }),
    fixture({ id: "e-next", startsAt: "14:00", endsAt: "16:00" }),
    fixture({ id: "e-opens-only", opensAt: "15:00" }),
    fixture({ id: "e-monday", date: "2026-09-07", startsAt: "00:00" }),
  ];
  const saved = globalThis.structuredClone(rows);
  const at = (ms, events = rows) => page.nextAfterPending(events, new Date(ms));
  const start = Date.parse("2026-09-06T05:00:00Z");
  const next = Date.parse("2026-09-06T06:00:00Z");
  assert.equal(at(start - 1), null);
  assert.equal(at(start).event.id, "e-next");
  assert.equal(at(next - 1).start, next);
  assert.equal(at(next).event.id, "e-monday");
  assert.equal(at(next, rows.slice(0, -1)), null);
  assert.equal(at(start, rows.slice(1)), null);
  assert.equal(at(Date.parse("2026-09-06T16:00Z")), null);
  assert.deepEqual(rows, saved);
});

test("历史按日期倒序，同日仍按开演时间排列，筛选与 UTC+8 截点保持独立", () => {
  const records = [
    fixture({ id: "e-older", date: "2026-09-05" }),
    fixture({ id: "e-unknown" }),
    fixture({ id: "e-earlier", startsAt: "12:00", status: "cancelled" }),
    fixture({ id: "e-later", startsAt: "20:00", status: "postponed" }),
    fixture({ id: "e-today", date: "2026-09-07" }),
    fixture({ id: "e-other", city: "广州" }),
  ];
  const now = new Date("2026-09-06T16:00:00Z");
  const filters = { ...page.emptyFilters(), city: ["深圳"], period: "past" };
  assert.deepEqual(
    page.selectPageEvents(records, filters, now).map((item) => item.id),
    ["e-earlier", "e-later", "e-unknown", "e-older"],
  );
  assert.deepEqual(
    page
      .selectPageEvents(records, { ...filters, period: "upcoming" }, now)
      .map((item) => item.id),
    ["e-today"],
  );
});

test("月历按周一排列，覆盖闰年、跨年与边界", () => {
  const dates = page.monthDates("2024-02");
  assert.deepEqual(dates.slice(0, 4), [null, null, null, "2024-02-01"]);
  assert.equal(dates.filter(Boolean).length, 29);
  assert.equal(dates.length % 7, 0);
  assert.equal(page.monthDates("2026-02").filter(Boolean).length, 28);
  assert.deepEqual(page.monthDates("2026-13"), []);
  assert.equal(page.shiftMonth("2026-12", 1), "2027-01");
  assert.equal(page.shiftMonth("1900-01", -1), "1900-01");
  assert.equal(page.shiftMonth("2100-12", 1), "2100-12");
});

test("中国当地日期在 UTC 的下午四点切日", () => {
  assert.equal(page.chinaToday(new Date("2026-09-05T15:59:59Z")), "2026-09-05");
  assert.equal(page.chinaToday(new Date("2026-09-05T16:00:00Z")), "2026-09-06");
  assert.equal(page.isValidPageDate("2024-02-29"), true);
  assert.equal(page.isValidPageDate("2026-02-29"), false);
});

test("来源链接仅放行无凭据的 HTTP(S)", () => {
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,x",
    "//example.org",
    "https://user:password@example.org",
    "https://example.org/%0d%0a",
    "https://exa\nmple.org",
  ])
    assert.equal(page.safeExternalUrl(url), null);
  assert.equal(
    page.safeExternalUrl("https://example.org/source"),
    "https://example.org/source",
  );
});

test("HTML 保留原生键盘语义、数据缺失说明和普通脚本离线入口", async () => {
  const html = await readFile(path.join(root, "events.html"), "utf8");
  assert.match(html, /<html lang="zh-CN">/u);
  assert.match(html, /id="events-heading" tabindex="-1"/u);
  assert.match(
    html,
    /<script src="assets\/events\.js\?dir=2" defer><\/script>/u,
  );
  assert.match(html, /<noscript\s*>/u);
  assert.match(html, /id="events-export"[^>]*disabled/u);
  assert.match(html, /<details class="events-regions">/u);
});

test("页面海报入口与领域本地目录合同一致，远程规则保留", () => {
  assert.equal(
    page.safePosterUrl("assets/event-posters/event-1.png"),
    "assets/event-posters/event-1.png",
  );
  assert.equal(
    page.safePosterUrl("https://venue.org/poster.webp"),
    "https://venue.org/poster.webp",
  );
  for (const src of [
    "assets/posters/event-1.png",
    "assets/private/event.png",
    "assets/event-posters/../x.png",
    "assets/event-posters/x.svg",
  ])
    assert.equal(page.safePosterUrl(src), null);
});
