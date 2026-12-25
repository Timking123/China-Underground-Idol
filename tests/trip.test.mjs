import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  createTrips,
  MAX_TRIP_BYTES,
  parseTrips,
  snapshot,
  TRIPS_KEY,
} from "../src/preferences/trips.ts";
import { PREFERENCES_KEY } from "../src/preferences/model.ts";
import { reviewTrips, tripGroup } from "../src/favorites/tripPlan.ts";

const { events } = JSON.parse(
  readFileSync(new URL("../data/events.v1.json", import.meta.url), "utf8"),
);
const first = {
  ...events[0],
  id: "e-test-a",
  title: "甲场",
  date: "2026-12-27",
  city: "深圳",
  venue: "旧馆",
  opensAt: "11:30",
  startsAt: "12:00",
  endsAt: "14:00",
  status: "scheduled",
  performers: [
    { groupId: "g001", name: "甲团" },
    { groupId: "g002", name: "乙团" },
  ],
};
const second = {
  ...first,
  id: "e-test-b",
  title: "乙场",
  city: "广州",
  startsAt: "12:50",
  endsAt: null,
};
const now = new Date("2026-12-25T04:00:00Z");
const json = (...trips) => JSON.stringify({ version: 1, trips });
const known = new Set([first.id, second.id]);
function memory(raw) {
  const data = new Map([[PREFERENCES_KEY, "原有偏好字节"]]);
  if (raw) data.set(TRIPS_KEY, raw);
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  };
}

test("主档可逐场快照并回读，备份不含来源链接、海报或关注", () => {
  assert.ok(events.length);
  for (const event of events) {
    const trip = snapshot(event);
    assert.deepEqual(parseTrips(json(trip)), [trip], event.id);
    for (const field of ["poster", "notes", "sources", "group", "activeCity"])
      assert.ok(!(field in trip));
  }
});

test("重复添加保留原始基线，确认只更新对应场次，跨标签移除不复活", () => {
  const storage = memory();
  const a = createTrips(storage),
    b = createTrips(storage);
  a.add(first);
  const changed = { ...first, venue: "新馆" };
  b.add(second);
  a.add(changed);
  const previous = a.read().trips[0];
  assert.equal(previous.venue, "旧馆");
  assert.equal(a.read().trips.length, 2);
  previous.performers[0].name = "外部修改";
  assert.equal(a.read().trips[0].performers[0].name, "甲团");
  const stale = a.read().trips[0];
  assert.equal(a.confirm(stale, changed).ok, true);
  assert.equal(b.confirm(stale, first).ok, false);
  assert.equal(b.read().trips[0].venue, "新馆");
  b.remove(first.id);
  assert.equal(a.confirm(snapshot(changed), first).ok, false);
  assert.deepEqual(a.read().trips, [snapshot(second)]);
  assert.equal(storage.data.get(PREFERENCES_KEY), "原有偏好字节");
});

test("损坏、未知版本、拒绝访问和空间不足均不覆盖原数据", () => {
  for (const raw of ["{", "null", '{"version":2,"trips":[]}']) {
    const storage = memory(raw),
      store = createTrips(storage);
    store.add(first);
    assert.equal(store.mode(), "protected");
    assert.equal(storage.getItem(TRIPS_KEY), raw);
    assert.equal(store.has(first.id), true);
  }
  for (const method of ["getItem", "setItem"]) {
    const storage = memory(json(snapshot(first)));
    storage[method] = () => {
      throw new Error("拒绝");
    };
    const store = createTrips(storage);
    store.add(second);
    assert.equal(store.mode(), "memory");
    assert.equal(store.has(second.id), true);
    assert.equal(storage.data.get(TRIPS_KEY), json(snapshot(first)));
    assert.equal(store.has(first.id), method === "setItem");
  }
});

test("备份原子校验、身份限制和合并，不覆盖已确认的版本", () => {
  const store = createTrips(memory());
  const a = snapshot(first),
    b = snapshot(second);
  store.add(first);
  const before = store.backup();
  for (const raw of [
    "",
    "null",
    "[]",
    " ".repeat(MAX_TRIP_BYTES + 1),
    json(),
    json(b, b),
    json(a, { ...b, id: "e-unknown" }),
    '{"version":1,"trips":[],"__proto__":{}}',
    JSON.stringify({ version: 1, trips: [a], other: true }),
    json(...Array.from({ length: 501 }, (_, i) => ({ ...a, id: "e-" + i }))),
    ...[
      { id: "__proto__" },
      { id: "e-</script>" },
      { title: "<img onerror=alert(1)>" },
      { venue: "a\nb" },
      { title: "a".repeat(161) },
      { city: "深圳1" },
      { date: "2026-02-29" },
      { date: "2026-13-01" },
      { startsAt: "24:00" },
      { startsAt: "12:60" },
      { opensAt: "12:30" },
      { endsAt: "12:00" },
      { status: "soldout" },
      { address: undefined },
      { sources: [] },
      { performers: [{ groupId: "g001", name: "甲团", url: "javascript:1" }] },
      { performers: [{ groupId: "g1", name: "甲团" }] },
      { performers: [{ groupId: null, name: "<svg>" }] },
      { performers: Array(201).fill({ groupId: null, name: "甲团" }) },
    ].map((patch) => json(b, { ...a, ...patch })),
  ]) {
    assert.equal(store.restore(raw, known).ok, false);
    assert.equal(store.backup(), before);
  }
  assert.equal(
    store.restore(json({ ...a, venue: "更早的馆" }, b), known).ok,
    true,
  );
  assert.deepEqual(store.read().trips, [a, b]);
  const fresh = createTrips();
  assert.equal(fresh.restore(store.backup(), known).ok, true);
  assert.deepEqual(fresh.read().trips, [a, b]);
});

test("北京时间 48 小时边界、零点、入场不代替开演、延期取消和缺档", () => {
  const group = (patch, when = now) => tripGroup({ ...first, ...patch }, when);
  assert.equal(group({}), "soon");
  assert.equal(group({ startsAt: "12:01" }), "future");
  assert.equal(group({ startsAt: null }), "pending");
  assert.equal(group({ startsAt: null, date: "2026-12-26" }), "soon");
  assert.equal(group({ startsAt: null, date: "2026-12-28" }), "future");
  assert.equal(
    group({ endsAt: null }, new Date("2026-12-27T15:59:59Z")),
    "soon",
  );
  assert.equal(
    group({ endsAt: null }, new Date("2026-12-27T16:00:00Z")),
    "ended",
  );
  assert.equal(group({}, new Date("2026-12-27T06:00:00Z")), "ended");
  assert.equal(group({ status: "postponed", date: "2026-12-20" }), "pending");
  assert.equal(group({ status: "cancelled", date: "2026-12-20" }), "cancelled");
  assert.equal(tripGroup(undefined, now), "pending");
});

test("取消优先、已关注团缺席单独提示，团名和档案变化不冒充退演", () => {
  const a = snapshot(first),
    b = snapshot(second);
  const updated = {
    ...first,
    venue: "新馆",
    performers: [{ groupId: "g002", name: "乙团新名" }],
  };
  const result = reviewTrips(
    [a, b],
    [updated, { ...second, status: "cancelled" }],
    ["g001"],
    now,
  );
  assert.deepEqual(
    result.priority.map((r) => r.saved.id),
    [second.id, first.id],
  );
  assert.equal(result.rows[0].group, "soon");
  assert.deepEqual(
    result.rows[0].changes.map((c) => c.label),
    ["场馆", "关注团阵容变动", "团名更新"],
  );
  assert.match(result.rows[0].changes[1].after, /原因待核/);
  const rebound = {
    ...first,
    performers: [{ groupId: "g005", name: "甲团" }, first.performers[1]],
  };
  assert.match(
    reviewTrips([a], [rebound], ["g001"], now).rows[0].changes[0].after,
    /身份/,
  );
  assert.equal(
    reviewTrips(
      [a],
      [{ ...first, performers: first.performers.toReversed() }],
      [],
      now,
    ).priority.length,
    0,
  );
  assert.equal(reviewTrips([a], [], [], now).priority[0].group, "pending");
});

test("同日已知时段、缺时、跨城衔接及取消延期均不猜测交通结论", () => {
  const compare = (a, b) =>
    reviewTrips([snapshot(a), snapshot(b)], [a, b], [], now).rows.flatMap(
      (r) => r.conflicts,
    );
  assert.match(compare(first, second)[0], /重叠.*广州.*12:50/);
  assert.match(
    compare(first, { ...second, startsAt: "12:00" })[0],
    /开演时间相同/,
  );
  assert.match(compare(first, { ...second, startsAt: "14:00" })[0], /未计路程/);
  assert.match(compare(first, { ...second, startsAt: null })[0], /无法判断/);
  assert.match(compare({ ...first, endsAt: null }, second)[0], /结束时间未知/);
  const earlier = {
    ...second,
    id: "e-earlier",
    startsAt: "11:00",
    opensAt: null,
  };
  const three = [earlier, first, second];
  const middle = reviewTrips(three.map(snapshot), three, [], now).rows[1];
  assert.match(middle.conflicts[0], /重叠/);
  assert.match(middle.conflicts[1], /结束时间未知/);
  for (const patch of [
    { status: "cancelled" },
    { status: "postponed" },
    { date: "2026-12-28" },
    { startsAt: "14:00", city: "深圳" },
  ])
    assert.deepEqual(compare(first, { ...second, ...patch }), []);
});
