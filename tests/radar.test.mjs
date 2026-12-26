import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const read = (name) =>
  JSON.parse(readFileSync(new URL("../data/" + name, import.meta.url), "utf8"));
const { events } = read("events.v1.json");
const data = read("event-verifications.v1.json");
const compiled = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export * from "./src/discover/radar";
      export * from "./src/favorites/tripShare";
      export {eventVerificationSnapshot, validateEventVerificationDataset} from "./src/events/verification";
      export {snapshot} from "./src/preferences/trips";
      export {reviewTrips} from "./src/favorites/tripPlan";`,
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const api = await import(
  "data:text/javascript;base64," +
    Buffer.from(compiled.outputFiles[0].contents).toString("base64")
);
const checked = api.validateEventVerificationDataset(data, events);
assert.equal(checked.valid, true);
const records = new Map(checked.data.records.map((row) => [row.eventId, row]));
const now = new Date("2026-12-26T13:59:59.999+08:00");
const first = events.find((e) => e.id === "e-weibo-5379307084188918");
const second = events.find((e) => e.id === "e-weibo-5378972967769233");
const review = (rows, when = now) =>
  api.reviewTrips(
    rows.map((e) => api.snapshot(e, null)),
    rows,
    [],
    when,
  ).rows;

test("只按稳定团号匹配，首四场与剩余各自保序，不改变原日期范围和数据", () => {
  const list = Array.from({ length: 10 }, (_, i) => ({
    ...second,
    id: String(i),
    performers: [{ groupId: i % 2 ? "g032" : "g080", name: "同名团" }],
  }));
  const groups = new Set(["g032"]);
  const ids = (rows) => rows.map((row) => row.id).join("");
  assert.equal(api.radarOrder(list, new Set(), now), list);
  assert.equal(ids(api.radarOrder(list, groups, now)), "1357024689");
  assert.equal(ids(list), "0123456789");
  assert.equal(
    api.followedLineup(
      { ...first, performers: [{ groupId: null, name: "g032" }] },
      groups,
    ),
    false,
  );
  assert.equal(
    api.followedLineup(
      { ...first, performers: [{ groupId: "g032", name: "旧团名" }] },
      groups,
    ),
    true,
  );
  for (const value of [
    { status: "cancelled" },
    { status: "postponed" },
    { status: "unconfirmed" },
    { date: "2026-12-25" },
    { startsAt: "13:59", endsAt: null },
    { startsAt: "12:00", endsAt: "23:00" },
  ]) {
    const input = [list[0], { ...list[1], ...value }];
    assert.equal(api.radarOrder(input, groups, now), input);
  }
});

test("已核实同日跨馆才生成两端明确的路线，地址和场馆用参数传递", () => {
  const [a, b] = review([second, first]);
  const trip = api.transferBetween(a, b, records, now);
  const route = new URL(trip.route);
  assert.equal(route.origin, "https://api.map.baidu.com");
  assert.equal(
    route.searchParams.get("origin"),
    [first.city, first.address, first.venue].join(" "),
  );
  assert.equal(
    route.searchParams.get("destination"),
    [second.city, second.address, second.venue].join(" "),
  );
  assert.equal(
    new URL(trip.destination).searchParams.get("keyword"),
    second.venue + " " + second.address,
  );
  for (const update of [
    { startsAt: "15:20" },
    { startsAt: "14:30" },
    { date: "2026-12-27" },
    { city: "深圳" },
    { province: "广东" },
    { venue: first.venue },
    { address: first.address },
    { address: "上海市 " + first.address },
    { address: "上海市" },
    { endsAt: "18:29" },
    { venue: " " },
    { address: "" },
    { status: "cancelled" },
    { status: "postponed" },
    { startsAt: null },
  ]) {
    const event = { ...second, ...update };
    const aligned = new Map(records);
    aligned.set(event.id, {
      ...records.get(second.id),
      snapshot: api.eventVerificationSnapshot(event),
    });
    assert.equal(
      api.transferBetween(a, { ...b, event }, aligned, now),
      undefined,
    );
  }
  for (const key of [
    "endsAt",
    "venue",
    "address",
    "startsAt",
    "status",
    "date",
  ]) {
    const edited = new Map(records);
    const record = records.get(first.id);
    edited.set(first.id, {
      ...record,
      fields: { ...record.fields, [key]: "unverified" },
    });
    assert.equal(api.transferBetween(a, b, edited, now), undefined);
  }
  assert.equal(
    api.transferBetween(
      a,
      { ...b, event: { ...second, address: "旧地址" } },
      records,
      now,
    ),
    undefined,
  );
  assert.equal(
    api.transferBetween(a, b, records, new Date("2026-12-26T14:00:00+08:00")),
    undefined,
  );
});

test("跨馆比较共用两端的行政区，省市省略、同址异名与地域矛盾不指路", () => {
  const transfer = (start, end) => {
    const shows = [
      {
        ...first,
        city: "合肥市",
        province: null,
        venue: "甲馆",
        address: "安徽省合肥市合成路一号",
        ...start,
      },
      {
        ...second,
        city: "合肥",
        province: "安徽省",
        venue: "乙馆",
        address: "合肥市合成路一号",
        ...end,
      },
    ];
    const checked = new Map(
      shows.map((event) => [
        event.id,
        {
          ...records.get(event.id),
          snapshot: api.eventVerificationSnapshot(event),
        },
      ]),
    );
    const [a, b] = review(shows);
    return api.transferBetween(a, b, checked, now);
  };
  for (const address of [
    "合肥市合成路一号",
    "安徽合肥市合成路一号",
    " 合成路一号",
    "安徽省 合肥市 合成路一号",
    "安徽省芜湖市合成路二号",
    "江苏省合肥市合成路二号",
    "芜湖市合成路二号",
    "安徽省合肥市",
  ]) {
    assert.equal(transfer({}, { address }), undefined, address);
  }
  assert.equal(
    transfer(
      { province: "安徽", address: "合肥市合成路一号" },
      { province: null, address: "安徽省合肥市合成路一号" },
    ),
    undefined,
  );
  assert.equal(
    transfer(
      { city: "南宁", address: "广西壮族自治区南宁市合成路一号" },
      { city: "南宁市", province: "广西", address: "合成路一号" },
    ),
    undefined,
  );
  for (const address of [
    "安徽省合肥市合成路二号",
    "合肥市合成路二号",
    "合成路二号",
    "市府路二号",
  ]) {
    assert.ok(transfer({}, { address }), address);
  }
});

test("分享和打印不读取过时快照、内部编号或未确认的变化，未核实字段不推测", () => {
  const [a, b] = review([first, second]);
  const card = api.tripCard([a, b], records, now);
  assert.equal(card.items.length, 2);
  assert.ok(
    card.text.includes(first.title) && card.text.includes(second.title),
  );
  assert.ok(!card.text.includes(first.id) && !card.text.includes("http"));
  assert.match(card.text, /结束 尚未核实/);
  const stale = api.tripCard(
    [{ ...a, event: { ...first, venue: "更正后的场地" } }],
    records,
    now,
  );
  assert.match(stale.text, /2026-12-26（尚未核实）/);
  assert.match(stale.text, /举行状态待核/);
  for (const update of [
    { outdated: true },
    { event: undefined },
    { changes: [{}] },
    { historical: true },
    { scheduleWarning: "改期" },
    { event: { ...first, status: "postponed" } },
    { event: { ...first, status: "cancelled" } },
  ]) {
    const skip = { ...a, ...update };
    const result = api.tripCard([skip, b], records, now);
    assert.equal(result.items.length, 1);
    assert.equal(result.text.includes(first.title), false);
    assert.equal(api.transferBetween(skip, b, records, now), undefined);
  }
  assert.equal(
    api.tripCard([a, b], records, new Date("2026-12-26T18:30:00+08:00")).items
      .length,
    0,
  );
});
