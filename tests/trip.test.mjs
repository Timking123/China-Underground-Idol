import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  createFeedTripGuard,
  createTripGuard,
  createTrips,
  MAX_TRIP_BYTES,
  parseTrips,
  snapshot,
  TRIPS_KEY,
} from "../src/preferences/trips.ts";
import { PREFERENCES_KEY } from "../src/preferences/model.ts";
import { reviewTrips, tripGroup } from "../src/favorites/tripPlan.ts";
import { followedEvents } from "../src/favorites/model.ts";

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
const json = (...trips) => JSON.stringify({ version: 2, trips });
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
    for (const field of ["poster", "sources", "group", "activeCity"])
      assert.ok(!(field in trip));
  }
});

test("重复添加保留原始基线，确认只更新对应场次，跨标签移除不复活", () => {
  const storage = memory();
  const a = createTrips(storage),
    b = createTrips(storage);
  a.add(first, now);
  const changed = { ...first, venue: "新馆" };
  b.add(second, now);
  a.add(changed, now);
  const previous = a.read().trips[0];
  assert.equal(previous.venue, "旧馆");
  assert.equal(a.read().trips.length, 2);
  previous.performers[0].name = "外部修改";
  assert.equal(a.read().trips[0].performers[0].name, "甲团");
  const stale = a.read().trips[0];
  assert.equal(a.confirm(stale, changed, now).ok, true);
  assert.equal(b.confirm(stale, first, now).ok, false);
  assert.equal(b.read().trips[0].venue, "新馆");
  b.remove(first.id);
  assert.equal(a.confirm(snapshot(changed), first, now).ok, false);
  assert.deepEqual(a.read().trips, [snapshot(second)]);
  assert.equal(storage.data.get(PREFERENCES_KEY), "原有偏好字节");
});

test("损坏、未知版本、拒绝访问和空间不足均不覆盖原数据", () => {
  for (const raw of ["{", "null", '{"version":3,"trips":[]}']) {
    const storage = memory(raw),
      store = createTrips(storage);
    store.add(first, now);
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
    store.add(second, now);
    assert.equal(store.mode(), "memory");
    assert.equal(store.has(second.id), true);
    assert.equal(storage.data.get(TRIPS_KEY), json(snapshot(first)));
    assert.equal(store.has(first.id), method === "setItem");
  }
});

test("导出先于通知也同步整份清单，500 场等量换场及清空各通知一次", () => {
  const rest = Array.from({ length: 499 }, (_, i) =>
    snapshot({ ...first, id: "e-sync-" + i }, 1),
  );
  const disk = memory(json(snapshot(first, 1), ...rest));
  const tab = createTrips(disk, 1);
  const changes = [];
  tab.subscribe(() => changes.push(tab.read().trips[0]?.id));
  const next = json(snapshot(second, 1), ...rest);
  disk.setItem(TRIPS_KEY, next);
  assert.equal(tab.backup(), next);
  assert.equal(tab.has(first.id), false);
  assert.equal(tab.has(second.id), true);
  assert.equal(tab.conflicts([first, second]).size, 0);
  for (let i = 0; i < 10; i++) tab.sync();
  assert.equal(tab.backup(), next);
  disk.data.delete(TRIPS_KEY);
  tab.sync();
  assert.equal(tab.backupForDownload(), null);
  assert.equal(tab.backup(), json());
  assert.deepEqual(changes, [second.id, undefined]);
  tab.refresh();
  assert.equal(changes.length, 3, "时间边界仍须强制复核");
});

test("备份前读取被拒或盘面失效时保留上次清单，后续同步不覆盖暂存", () => {
  const saved = json(snapshot(first, 1));
  for (const mode of ["protected", "memory"]) {
    const disk = memory(saved);
    const tab = createTrips(disk, 1);
    const changes = [];
    tab.subscribe(() => changes.push(tab.mode()));
    if (mode === "protected") disk.setItem(TRIPS_KEY, "{");
    else
      disk.getItem = () => {
        throw new Error("拒绝读取");
      };
    assert.equal(tab.backupForDownload(), saved);
    assert.equal(tab.backup(), saved);
    assert.deepEqual(changes, [mode]);
    assert.equal(disk.data.get(TRIPS_KEY), mode === "protected" ? "{" : saved);
    assert.ok(tab.add(second, now).ok);
    disk.setItem(TRIPS_KEY, json());
    disk.getItem = (key) => disk.data.get(key) ?? null;
    tab.sync();
    assert.equal(
      tab.backupForDownload(),
      json(snapshot(first, 1), snapshot(second, 1)),
    );
    assert.equal(tab.backup(), json(snapshot(first, 1), snapshot(second, 1)));
    assert.deepEqual(changes, [mode, mode]);
    assert.equal(disk.getItem(TRIPS_KEY), json());
  }
});

test("备份原子校验、身份限制和合并，不覆盖已确认的版本", () => {
  const store = createTrips(memory());
  const a = snapshot(first),
    b = snapshot(second);
  store.add(first, now);
  const before = store.backup();
  for (const raw of [
    "",
    "null",
    "[]",
    " ".repeat(MAX_TRIP_BYTES + 1),
    json(),
    json(b, b),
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
      { dataTime: "newer" },
      { dataTime: 1.5 },
      { notes: "<script>" },
      { notes: "字".repeat(4001) },
      { notes: null, dataTime: 1000 },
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

test("备份预览按主档版本区分冲突、可核对和未收录，未确认的记录不污染本页", () => {
  const index = new Map([
    [first.id, first],
    [second.id, second],
  ]);
  const safe = snapshot(second, 2);
  const missing = snapshot({ ...second, id: "e-absent" }, 3);
  for (const blocked of [
    snapshot({ ...first, status: "cancelled" }, 3),
    snapshot({ ...first, venue: "同代异馆" }, 2),
    { ...snapshot({ ...first, status: "postponed" }), notes: null },
  ]) {
    for (const selection of ["all", "known"]) {
      const disk = memory();
      const store = createTrips(disk, 2);
      const raw = json(blocked, safe, missing);
      const preview = store.restoreCandidates(parseTrips(raw), index);
      assert.deepEqual(preview, {
        eligible: [safe, missing],
        blocked: [blocked],
      });
      assert.equal(store.isStale(first.id), false);
      assert.equal(disk.getItem(TRIPS_KEY), null);
      const only = store.restore(json(blocked), index);
      assert.equal(only.ok, false);
      assert.equal(disk.getItem(TRIPS_KEY), null);
      const result = store.restore(
        raw,
        index,
        selection,
        new Set(preview.eligible.map((row) => row.id)),
      );
      assert.equal(result.ok, true);
      assert.match(result.message, /1 场因版本冲突未恢复/);
      assert.deepEqual(
        store.read().trips,
        selection === "all" ? [safe, missing] : [safe],
      );
    }
  }
  const newer = snapshot(first, 3);
  const stale = createTrips(memory(), 2);
  assert.equal(stale.restore(json(newer), known).ok, false);
  assert.equal(
    stale.restore(json(newer), index, "all", new Set([first.id])).ok,
    false,
  );
  assert.equal(createTrips(memory(), 4).restore(json(newer), index).ok, true);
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
    "pending",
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
  const binding = reviewTrips([a], [rebound], ["g001"], now).rows[0].changes;
  assert.deepEqual(binding, [
    { label: "档案关联更正 · 甲团", before: "g001", after: "g005", risk: 1 },
  ]);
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
  const later = { ...second, id: "e-later", startsAt: "14:00", city: "广州市" };
  const shows = [earlier, first, second, later];
  const middle = reviewTrips(
    shows.map((event) => snapshot(event)),
    shows,
    [],
    now,
  ).rows[1];
  assert.match(middle.conflicts[0], /重叠/);
  assert.match(middle.conflicts[1], /结束时间未知/);
  assert.match(middle.conflicts[2], /跨城.*广州市/);
  for (const patch of [
    { status: "cancelled" },
    { status: "postponed" },
    { date: "2026-12-28" },
    { startsAt: "14:00", city: "深圳" },
  ])
    assert.deepEqual(compare(first, { ...second, ...patch }), []);
});

test("同日衔接按城市和已知省份核对，简称不报跨城，同名异省仍双向提醒", () => {
  const compare = (city, province, nextCity, nextProvince) => {
    const shows = [
      { ...first, city, province },
      { ...second, city: nextCity, province: nextProvince, startsAt: "14:00" },
    ];
    return reviewTrips(
      shows.map((event) => snapshot(event)),
      shows,
      [],
      now,
    ).rows.map((row) => row.conflicts);
  };
  for (const pair of [
    ["深圳", "广东", "深圳市", "广东省"],
    ["深圳市", null, "深圳", "广东省"],
    ["北京市", "北京", "北京", "北京市"],
    ["南宁", "广西壮族自治区", "南宁市", "广西"],
    ["同名市", null, "同名市", "乙省"],
    [null, "广东", "广州", "广东省"],
  ])
    assert.deepEqual(compare(...pair), [[], []], pair.join(" / "));
  for (const pair of [
    ["深圳市", "广东", "广州", "广东省"],
    ["北京", null, "天津市", null],
    ["同名市", "甲省", "同名市", "乙省"],
    ["同名", "甲省", "同名市", "乙省"],
  ]) {
    const conflicts = compare(...pair);
    assert.equal(conflicts.length, 2, pair.join(" / "));
    for (const notices of conflicts) {
      assert.equal(notices.length, 1, pair.join(" / "));
      assert.match(notices[0], /^跨城，未计路程/);
    }
  }
});

test("旧页即使已经刷新清单也不能把新版取消记录改回计划举行", () => {
  const storage = memory();
  const old = createTrips(storage, 1000),
    current = createTrips(storage, 2000);
  assert.ok(old.add(first, now).ok);
  current.refresh();
  assert.ok(
    current.confirm(
      current.read().trips[0],
      { ...first, status: "cancelled" },
      now,
    ).ok,
  );
  const frozen = storage.getItem(TRIPS_KEY);
  for (const tab of [old, createTrips(storage, 2000), createTrips(storage)]) {
    tab.refresh();
    const saved = tab.read().trips[0];
    assert.equal(saved.status, "cancelled");
    const view = reviewTrips([saved], [first], [], now, tab.dataTime);
    assert.equal(view.rows[0].outdated, true);
    assert.equal(view.rows[0].group, "cancelled");
    assert.deepEqual(view.rows[0].changes, []);
    assert.equal(tab.confirm(saved, first, now).ok, false);
    assert.equal(storage.getItem(TRIPS_KEY), frozen);
  }
  const corrected = createTrips(storage, 3000);
  assert.ok(corrected.confirm(corrected.read().trips[0], first, now).ok);
  assert.equal(corrected.read().trips[0].status, "scheduled");
  const unversioned = createTrips(memory());
  unversioned.add(first, now);
  assert.ok(
    unversioned.confirm(
      unversioned.read().trips[0],
      { ...first, status: "cancelled" },
      now,
    ).ok,
  );
  assert.equal(
    unversioned.confirm(unversioned.read().trips[0], first, now).ok,
    false,
  );
});

test("同日结束前后关注与新增使用同一时钟，历史只读可移除，缺时间保留至次日", () => {
  const before = new Date("2026-12-27T05:59:59.999Z"),
    end = new Date("2026-12-27T06:00:00Z");
  const prefs = { group: [], city: [], event: [first.id, second.id] };
  const ids = (at) =>
    followedEvents([first, second], prefs, at, String).map((e) => e.id);
  assert.deepEqual(ids(before), [first.id, second.id]);
  assert.deepEqual(ids(end), [second.id]);
  assert.deepEqual(ids(new Date("2026-12-27T16:00:00Z")), []);
  const store = createTrips(memory());
  assert.equal(store.add(first, end).ok, false);
  for (const status of ["cancelled", "postponed"])
    assert.equal(store.add({ ...first, status }, before).ok, false);
  assert.ok(store.add(first, before).ok);
  assert.equal(
    store.confirm(store.read().trips[0], { ...first, venue: "另馆" }, end).ok,
    false,
  );
  assert.equal(store.read().trips[0].venue, first.venue);
  assert.ok(store.remove(first.id).ok);
  assert.ok(!store.has(first.id));
});

test("v1 原件不原位改写，混合备份可选择全部暂存或只恢复可核对项", () => {
  const legacy = snapshot(first);
  delete legacy.notes;
  delete legacy.dataTime;
  const orphan = { ...legacy, id: "e-removed", title: "已撤下" };
  const raw = JSON.stringify({ version: 1, trips: [legacy, orphan] });
  const storage = memory(raw),
    old = createTrips(storage, 3000);
  assert.equal(old.read().trips[0].notes, null);
  assert.equal(storage.getItem(TRIPS_KEY), raw);
  assert.equal(parseTrips(old.backup()).length, 2);
  assert.equal(JSON.parse(old.backup()).version, 1);
  assert.equal(old.backupForDownload(), old.backup());
  const oldCancellation = JSON.stringify({
    version: 1,
    trips: [{ ...legacy, status: "cancelled" }],
  });
  const cancelled = createTrips(memory(oldCancellation), 3000);
  assert.equal(
    cancelled.confirm(cancelled.read().trips[0], first, now).ok,
    false,
  );
  assert.equal(cancelled.read().trips[0].status, "cancelled");
  const store = createTrips(memory());
  assert.match(store.restore(raw, known, "known").message, /原备份/);
  assert.deepEqual(
    store.read().trips.map((x) => x.id),
    [first.id],
  );
  assert.match(store.restore(raw, known).message, /待核实/);
  const waiting = reviewTrips(store.read().trips, [first], [], now).rows.find(
    (x) => x.saved.id === orphan.id,
  );
  assert.equal(waiting.group, "pending");
  assert.equal(waiting.event, undefined);
  assert.deepEqual(waiting.conflicts, []);
  assert.equal(parseTrips(store.backup()).length, 2);
  assert.equal(
    parseTrips(
      JSON.stringify({ version: 1, trips: [{ ...legacy, notes: "夹带" }] }),
    ),
    null,
  );
});

test("只改说明也置顶，售罄与取消分开；先配稳定 ID 再处理同名错绑", () => {
  const before = { ...first, notes: "票务在售" };
  const next = { ...first, notes: "本场售罄" };
  const plan = reviewTrips([snapshot(before, 1000)], [next], [], now, 2000);
  assert.equal(plan.priority.length, 1);
  assert.match(plan.priority[0].changes[0].after, /售罄/);
  assert.equal(plan.rows[0].group, "soon");
  const lineup = [
    { name: "甲团", groupId: "g001" },
    { name: "甲团", groupId: "g002" },
  ];
  const rebound = [
    { name: "甲团", groupId: "g002" },
    { name: "甲团", groupId: null },
  ];
  const diff = reviewTrips(
    [snapshot({ ...first, performers: lineup })],
    [{ ...first, performers: rebound }],
    [],
    now,
  );
  assert.deepEqual(
    diff.rows[0].changes.map((c) => [c.before, c.after]),
    [["g001", "未绑定"]],
  );
});

test("恢复以预览为准，其他标签刚移除、刚添加或等量换场均要求重新预览", () => {
  const raw = json(snapshot(first, 1), snapshot(second, 1));
  for (const mode of ["all", "known"]) {
    const disk = memory(json(snapshot(first, 1)));
    const view = createTrips(disk, 1);
    const peer = createTrips(disk, 1);
    const expected = new Set([second.id]);
    peer.remove(first.id);
    assert.equal(view.restore(raw, known, mode, expected).ok, false);
    assert.deepEqual(view.read().trips, []);
    peer.add(second, now);
    assert.equal(
      view.restore(raw, new Set([second.id]), mode, expected).ok,
      false,
    );
    assert.deepEqual(
      view.read().trips.map((e) => e.id),
      [second.id],
    );
    assert.equal(view.restore(raw, known, mode, new Set([first.id])).ok, true);
  }
});
test("旧页面先于 storage 通知读到取消或改场时停用旧版，手动移除也不复活旧安排", () => {
  const disk = memory(json(snapshot(first, 1)));
  const view = createTrips(disk, 1);
  assert.equal(view.conflicts([first, second]).size, 0);
  disk.setItem(TRIPS_KEY, json(snapshot({ ...first, status: "cancelled" }, 2)));
  assert.deepEqual([...view.conflicts([first, second])], [first.id]);
  assert.equal(view.conflicts([second]).size, 0);
  view.refresh();
  view.remove(first.id);
  assert.equal(view.conflicts([first, second]).has(first.id), true);
  assert.equal(view.add(first, now).ok, false);
  assert.equal(view.add(second, now).ok, true);
  assert.equal(createTrips(disk, 2).conflicts([first, second]).size, 0);
});

test("未收到通知先移除新版，订阅回调同步获得新归属，写入失败及缺失原场也不丢证据", () => {
  const moved = snapshot(
    {
      ...first,
      city: "上海",
      performers: [{ groupId: "g173", name: "新阵容" }],
    },
    2,
  );
  for (const event of [first, undefined]) {
    for (const writable of [true, false]) {
      const disk = memory(json(snapshot(first, 1)));
      const tab = createTrips(disk, 1);
      disk.setItem(TRIPS_KEY, json(moved));
      if (!writable)
        disk.setItem = () => {
          throw new Error("拒绝写入");
        };
      const notifications = [];
      tab.subscribe(() => notifications.push(tab.newerSnapshots()));
      assert.equal(tab.remove(first.id, event).ok, true);
      assert.deepEqual(notifications, [[moved]]);
      assert.deepEqual(tab.conflicts([first, second]), new Set([first.id]));
      assert.deepEqual(tab.newerSnapshots(), [moved]);
      assert.equal(tab.mode(), writable ? "persistent" : "memory");
      assert.equal(tab.backup(), json());
      assert.equal(disk.getItem(TRIPS_KEY), writable ? json() : json(moved));
      assert.equal(tab.add(first, now).ok, false);
      assert.equal(tab.add(second, now).ok, true);
    }
  }
});

test("首次查询前连续覆盖仍保留已读到的最高版本，旧版和同代差异不冒充新版", () => {
  const newest = snapshot({ ...first, venue: "最新馆" }, 3);
  const disk = memory(json(newest));
  const tab = createTrips(disk, 1);
  disk.setItem(TRIPS_KEY, json(snapshot(second, 1)));
  tab.refresh();
  disk.setItem(TRIPS_KEY, json(snapshot(first, 2)));
  tab.remove(first.id);
  assert.deepEqual(tab.newerSnapshots(), [newest]);
  assert.deepEqual(tab.conflicts([first, second]), new Set([first.id]));
  assert.equal(tab.has(first.id), false);
  for (const version of [1, 2]) {
    const store = createTrips(
      memory(json(snapshot({ ...first, venue: "异馆" }, version))),
      2,
    );
    store.remove(first.id, first);
    assert.deepEqual(store.newerSnapshots(), []);
    assert.equal(store.isStale(first.id), version === 2);
  }
});

test("只核对新版移入范围后盘面被清空，原归属仍暂停，未关联场次不受影响", () => {
  const disk = memory();
  const tab = createTrips(disk, 1);
  const moved = snapshot({ ...first, city: "上海" }, 2);
  disk.setItem(TRIPS_KEY, json(moved));
  assert.deepEqual(tab.newerSnapshots(), [moved]);
  disk.data.delete(TRIPS_KEY);
  tab.refresh();
  assert.deepEqual(tab.conflicts([first, second]), new Set([first.id]));
  assert.deepEqual(tab.newerSnapshots(), [moved]);
  assert.equal(tab.add(first, now).ok, false);
  assert.equal(tab.add(second, now).ok, true);
});

test("守卫和清单的输入、读取副本均隔离阵容，旧版空字段和备份字节不变", () => {
  const current = snapshot(first, 3);
  const guard = createTripGuard(undefined, 1);
  guard.block(current);
  current.performers[0].groupId = null;
  current.performers.push({ groupId: null, name: "外部新增" });
  current.dataTime = 4;
  const returned = guard.newerSnapshots();
  returned[0].performers[1].name = "外部修改";
  returned[0].performers.splice(0, 1);
  returned.length = 0;
  assert.deepEqual(guard.newerSnapshots(), [snapshot(first, 3)]);
  const legacy = snapshot(first);
  delete legacy.dataTime;
  delete legacy.notes;
  const disk = memory(JSON.stringify({ version: 1, trips: [legacy] }));
  const tab = createTrips(disk, 1);
  const before = tab.backup();
  const copy = tab.read().trips[0];
  copy.performers[0].name = "外部修改";
  copy.notes = "外部说明";
  assert.deepEqual(tab.read().trips[0], {
    ...legacy,
    dataTime: null,
    notes: null,
  });
  assert.equal(tab.backup(), before);
  assert.equal(JSON.parse(before).version, 1);
});

test("移除后 v1 与 v2 旧备份均不能绕过本页冲突，写入前重验可恢复的 ID", () => {
  const legacy = snapshot(first);
  delete legacy.notes;
  delete legacy.dataTime;
  const old = JSON.stringify({ version: 1, trips: [legacy] });
  for (const raw of [old, json(snapshot(first, 1))]) {
    for (const selection of ["all", "known"]) {
      const disk = memory();
      const view = createTrips(disk, 1);
      const preview = view.restoreCandidates(parseTrips(raw));
      assert.deepEqual(preview.eligible, parseTrips(raw));
      const expected = new Set(preview.eligible.map((row) => row.id));
      // 预览后新版取消，随后被移除。此时本机清单又回到空表，不能只核对数量。
      disk.setItem(
        TRIPS_KEY,
        json(snapshot({ ...first, status: "cancelled" }, 2)),
      );
      assert.equal(view.conflicts([first]).has(first.id), true);
      view.remove(first.id);
      const frozen = disk.getItem(TRIPS_KEY);
      const refused = view.restore(raw, known, selection, expected);
      assert.equal(refused.ok, false);
      assert.match(refused.message, /重新选择备份/);
      const blocked = view.restoreCandidates(parseTrips(raw));
      assert.deepEqual(blocked, { eligible: [], blocked: parseTrips(raw) });
      for (const ids of [undefined, new Set()]) {
        const result = view.restore(raw, known, selection, ids);
        assert.equal(result.ok, false);
        assert.match(result.message, /版本冲突.*原备份/);
      }
      assert.equal(disk.getItem(TRIPS_KEY), frozen);
      assert.equal(view.has(first.id), false);
      assert.equal(
        createTrips(disk, 2).restore(raw, known, selection).ok,
        true,
      );
    }
  }
});

test("500 场混合备份只阻止冲突项，保留未知项和非冲突项，先于通知移除也有效", () => {
  const unknown = Array.from({ length: 498 }, (_, i) =>
    snapshot({ ...first, id: "e-unknown-" + i }, 1),
  );
  const raw = json(snapshot(first, 1), snapshot(second, 1), ...unknown);
  for (const newer of [
    snapshot({ ...first, venue: "新馆" }, 2),
    snapshot({ ...first, status: "postponed" }, 1),
  ]) {
    const disk = memory();
    const view = createTrips(disk, 1);
    disk.setItem(TRIPS_KEY, json(newer));
    view.remove(first.id, first);
    const preview = view.restoreCandidates(parseTrips(raw));
    assert.deepEqual(preview.blocked, [snapshot(first, 1)]);
    assert.equal(preview.eligible.length, 499);
    const result = view.restore(
      raw,
      known,
      "known",
      new Set(preview.eligible.map((row) => row.id)),
    );
    assert.ok(result.ok);
    assert.match(result.message, /已恢复 1 场.*498 场未收录.*1 场因版本冲突/);
    assert.deepEqual(view.read().trips, [snapshot(second, 1)]);
    assert.match(
      view.restore(raw, known).message,
      /已恢复 498 场.*待核实.*1 场因版本冲突/,
    );
    assert.deepEqual(parseTrips(view.backup()), [
      snapshot(second, 1),
      ...unknown,
    ]);
  }
});

test("其他标签重新放回完全匹配旧页的快照，只能待核实，不能确认或参与冲突计算", () => {
  const disk = memory(json(snapshot({ ...first, status: "cancelled" }, 2)));
  const view = createTrips(disk, 1);
  const events = [first, second];
  view.conflicts(events);
  view.remove(first.id);
  const raw = json(snapshot(first, 1), snapshot(second, 1));
  disk.setItem(TRIPS_KEY, raw);
  view.refresh();
  const { rows, priority } = reviewTrips(
    view.read().trips,
    events,
    [],
    now,
    1,
    view.conflicts(events),
  );
  assert.equal(priority.length, 1);
  assert.equal(priority[0].saved.id, first.id);
  assert.equal(priority[0].group, "pending");
  assert.equal(priority[0].event, undefined);
  assert.equal(priority[0].outdated, true);
  assert.deepEqual(
    rows.flatMap((row) => row.conflicts),
    [],
  );
  assert.equal(view.add(first, now).ok, false);
  assert.equal(view.confirm(view.read().trips[0], first, now).ok, false);
  assert.equal(disk.getItem(TRIPS_KEY), raw);
});

test("休眠期间新版确认后立刻移除，排队通知任意一端均能阻止旧页恢复、加入和导出旧安排", () => {
  for (const patch of [{ status: "cancelled" }, { venue: "改场后的馆" }]) {
    const current = { ...first, ...patch };
    const disk = memory();
    const fresh = createTrips(disk, 2);
    const starter = createTrips(disk, 1);
    starter.add(first, now);
    const before = starter.backup();
    fresh.refresh();
    assert.ok(fresh.confirm(fresh.read().trips[0], current, now).ok);
    const after = fresh.backup();
    fresh.remove(first.id);
    const empty = fresh.backup();
    const notices = [
      { key: TRIPS_KEY, storageArea: disk, oldValue: before, newValue: after },
      { key: TRIPS_KEY, storageArea: disk, oldValue: after, newValue: empty },
    ];
    for (const queue of [
      [notices[0]],
      [notices[1]],
      notices,
      notices.toReversed(),
    ]) {
      const tab = createTrips(disk, 1);
      const guard = createTripGuard(disk, 1);
      const newer = createTripGuard(disk, 3);
      const unchanged = createTripGuard(disk, 2);
      const entries = [first, second];
      let changes = 0;
      tab.subscribe(() => changes++);
      for (const event of queue) {
        tab.receive(event, entries);
        guard.observe(event, entries);
        newer.observe(event, entries);
        unchanged.observe(event, [current, second]);
      }
      assert.equal(changes, 1, "盘面不变时仅首次获得跨代证据才通知");
      assert.deepEqual([...tab.conflicts(entries)], [first.id]);
      assert.deepEqual([...guard.conflicts(entries)], [first.id]);
      assert.equal(guard.conflicts([second]).size, 0);
      assert.equal(newer.conflicts(entries).size, 0);
      assert.equal(unchanged.conflicts([current, second]).size, 0);
      assert.equal(tab.restore(before, known).ok, false);
      assert.equal(tab.add(first, now).ok, false);
      assert.equal(tab.backup(), empty);
      assert.equal(disk.getItem(TRIPS_KEY), empty);
    }
  }
});

test("非本机存储、无关键和畸形通知不污染，合法同代冲突和另一端有效证据可独立识别", () => {
  const disk = memory();
  const guard = createTripGuard(disk, 2);
  const events = [first, second];
  const raw = json(snapshot({ ...first, venue: "另一场馆" }, 2));
  const change = {
    storageArea: disk,
    key: TRIPS_KEY,
    newValue: raw,
    oldValue: null,
  };
  for (const patch of [
    { storageArea: memory() },
    { storageArea: null },
    { key: PREFERENCES_KEY },
    { key: null },
    { newValue: "坏数据" },
    { newValue: " ".repeat(MAX_TRIP_BYTES + 1) },
    { newValue: json(snapshot({ ...first, status: "cancelled" }, 1)) },
    { newValue: json(snapshot({ ...first, id: "e-unrelated" }, 3)) },
    { newValue: json(snapshot(first, 3), snapshot(first, 3)) },
  ]) {
    guard.observe({ ...change, ...patch }, events);
    assert.equal(guard.conflicts(events).size, 0);
  }
  guard.observe({ ...change, newValue: "坏数据", oldValue: raw }, events);
  assert.deepEqual([...guard.conflicts(events)], [first.id]);
  guard.observe({ ...change, key: null, newValue: null }, events);
  assert.deepEqual([...guard.conflicts(events)], [first.id]);
});

test("改期提前后仍提示到原结束毫秒，留在历史只读；原结束未知按北京时间跨日", () => {
  const earlier = { ...first, date: "2026-12-26" };
  for (const saved of [first, { ...first, endsAt: null }]) {
    const end = Date.parse(
      saved.endsAt ? "2026-12-27T06:00Z" : "2026-12-27T16:00Z",
    );
    const old = snapshot(saved, 1);
    const at = (ms) => reviewTrips([old], [earlier], [], new Date(ms), 2);
    const row = at(end - 1).priority[0];
    assert.equal(row.group, "ended");
    assert.equal(row.historical, true);
    assert.equal(
      row.scheduleWarning,
      "时间已提前，新时段已过，请勿按原安排出发。",
    );
    assert.equal(at(end).priority.length, 0);
    const disk = memory(json(old));
    assert.equal(
      createTrips(disk, 2).confirm(old, earlier, new Date(end - 1)).ok,
      false,
    );
    assert.equal(disk.getItem(TRIPS_KEY), json(old));
  }
  const instant = new Date("2026-12-27T03:00Z");
  const morning = {
    ...first,
    opensAt: null,
    startsAt: "09:00",
    endsAt: "11:00",
  };
  assert.ok(
    reviewTrips([snapshot(first, 1)], [morning], [], instant, 2).priority[0]
      .scheduleWarning,
  );
  const unknown = { ...morning, endsAt: null };
  assert.equal(
    reviewTrips([snapshot(unknown, 1)], [morning], [], instant, 2).priority
      .length,
    0,
  );
});

test("提前后已到开演点而结束未知，待核实仍保留同日冲突，原时段到期只撤下提前警告", () => {
  const original = { ...first, startsAt: "17:00", endsAt: "18:30" };
  const changed = { ...first, endsAt: null };
  const at = (iso) =>
    reviewTrips(
      [snapshot(original, 1), snapshot(second, 1)],
      [changed, second],
      [],
      new Date(iso),
      2,
    ).rows;
  const before = at("2026-12-27T03:59:59.999Z")[0];
  assert.equal(before.group, "soon");
  assert.equal(before.scheduleWarning, null);
  const [firstRow, secondRow] = at("2026-12-27T04:00:00Z");
  assert.equal(firstRow.group, "pending");
  assert.equal(firstRow.historical, false);
  assert.match(firstRow.scheduleWarning, /已提前，请勿按原安排出发/u);
  assert.doesNotMatch(firstRow.scheduleWarning, /已结束|时段已过/u);
  assert.match(firstRow.conflicts[0], /前场结束时间未知.*乙场/u);
  assert.match(secondRow.conflicts[0], /前场结束时间未知.*甲场/u);
  assert.ok(at("2026-12-27T10:29:59.999Z")[0].scheduleWarning);
  const expired = at("2026-12-27T10:30:00Z")[0];
  assert.equal(expired.scheduleWarning, null);
  assert.equal(expired.group, "pending");
  assert.equal(at("2026-12-27T16:00:00Z")[0].group, "ended");
});

test("跨日提前后不推断实际举办，取消、延期、缺档与版本冲突各自保留保护", () => {
  const original = snapshot(first, 1);
  const earlier = {
    ...first,
    date: "2026-12-26",
    startsAt: "22:30",
    endsAt: null,
  };
  const view = (events, stale) =>
    reviewTrips(
      [original],
      events,
      [],
      new Date("2026-12-26T16:00:00Z"),
      2,
      stale,
    ).priority[0];
  const row = view([earlier]);
  assert.equal(row.group, "ended");
  assert.match(row.scheduleWarning, /新日期已过，结束时间未知/u);
  for (const status of ["cancelled", "postponed"]) {
    const inactive = view([{ ...earlier, status }]);
    assert.equal(
      inactive.group,
      status === "cancelled" ? "cancelled" : "pending",
    );
    assert.match(
      inactive.scheduleWarning,
      status === "cancelled" ? /已取消/u : /已延期/u,
    );
    assert.doesNotMatch(inactive.scheduleWarning, /新时段已过/u);
  }
  for (const blocked of [view([]), view([earlier], new Set([first.id]))]) {
    assert.equal(blocked.scheduleWarning, null);
    assert.equal(blocked.event, undefined);
    assert.deepEqual(blocked.changes, []);
    assert.deepEqual(blocked.conflicts, []);
  }
});

test("失效状态优先于是否提前，旧结束未知时不因补录过去的结束点而丢掉提醒", () => {
  const original = snapshot({ ...first, endsAt: null }, 1);
  for (const status of ["cancelled", "postponed"]) {
    const current = { ...first, status };
    const read = (saved, iso) =>
      reviewTrips([saved], [current], [], new Date(iso), 2);
    for (const iso of [
      "2026-12-27T03:00Z",
      "2026-12-27T06:00Z",
      "2026-12-27T15:59:59.999Z",
    ]) {
      const result = read(original, iso);
      assert.equal(result.priority.length, 1);
      assert.match(
        result.priority[0].scheduleWarning,
        status === "cancelled" ? /整场已取消/u : /已延期，原安排失效/u,
      );
      assert.doesNotMatch(
        result.priority[0].scheduleWarning,
        /提前|新时段|已结束/u,
      );
    }
    assert.equal(read(original, "2026-12-27T16:00Z").priority.length, 0);
    assert.equal(
      read(snapshot(current, 2), "2026-12-27T03:00Z").priority.length,
      0,
    );
  }
});

test("旧版延期只能经本人核对后更新，升级前原样导出，升级后同版订阅解锁", (t) => {
  // 恢复预览会读取本机时钟，固定在改期之前，并在下方验证结束时刻。
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const old = snapshot({ ...first, status: "postponed" });
  delete old.dataTime;
  delete old.notes;
  const raw = JSON.stringify({ version: 1, trips: [old] });
  const current = { ...first, date: "2026-12-30", venue: "新馆" };
  const index = new Map([[current.id, current]]);
  const disk = memory();
  const tab = createTrips(disk, 3);
  const feed = createTripGuard(disk, 3);
  assert.equal(tab.restore(raw, index).ok, false);
  assert.equal(
    tab.restore(raw, index, "legacy", new Set([second.id])).ok,
    false,
  );
  assert.equal(tab.restore(raw, index, "legacy", new Set([first.id])).ok, true);
  assert.deepEqual(JSON.parse(tab.backup()), JSON.parse(raw));
  const saved = tab.read().trips[0];
  assert.equal(tab.conflicts([current]).has(first.id), true);
  assert.equal(feed.conflicts([current]).has(first.id), true);
  assert.equal(tab.confirm(saved, current, now).ok, false);
  for (const status of ["cancelled", "postponed", "unconfirmed"])
    assert.equal(
      tab.upgradeLegacy(saved, { ...current, status }, now).ok,
      false,
    );
  assert.equal(
    tab.upgradeLegacy(saved, current, new Date("2027-01-01")).ok,
    false,
  );
  assert.equal(tab.upgradeLegacy(saved, current, now).ok, true);
  assert.deepEqual(tab.read().trips, [snapshot(current, 3)]);
  assert.equal(tab.isStale(first.id), false);
  feed.observe(
    {
      key: TRIPS_KEY,
      storageArea: disk,
      oldValue: raw,
      newValue: tab.backup(),
    },
    [current],
  );
  assert.equal(feed.conflicts([current]).size, 0);
  assert.equal(createTripGuard(disk, 2).conflicts([first]).has(first.id), true);
  assert.equal(tab.upgradeLegacy(saved, current, now).ok, false);

  const restore = () =>
    createTrips(memory(), 3).restore(raw, index, "legacy", new Set([first.id]));
  t.mock.timers.tick(Date.parse("2026-12-30T05:59:59.999Z") - now.getTime());
  assert.equal(restore().ok, true);
  t.mock.timers.tick(1);
  assert.equal(restore().ok, false);
});

test("延期复核期间出现新版证据或他页删除，旧按钮不覆盖、不复活；取消不能自动转回计划举行", () => {
  const saved = { ...snapshot({ ...first, status: "postponed" }), notes: null };
  for (const raw of [
    null,
    json(snapshot({ ...first, status: "cancelled" }, 4)),
    json(snapshot({ ...first, venue: "错代场馆" }, 3)),
  ]) {
    const disk = memory(json(saved));
    const tab = createTrips(disk, 3);
    tab.conflicts([first]);
    disk.setItem(TRIPS_KEY, raw);
    assert.equal(tab.upgradeLegacy(saved, first, now).ok, false);
    assert.equal(disk.getItem(TRIPS_KEY), raw);
    if (raw) {
      tab.receive(
        { key: TRIPS_KEY, storageArea: disk, oldValue: raw, newValue: null },
        [first],
      );
      disk.setItem(TRIPS_KEY, json(saved));
      assert.equal(tab.upgradeLegacy(saved, first, now).ok, false);
    }
  }
  const cancelled = { ...saved, status: "cancelled" };
  const disk = memory(json(saved));
  const old = createTrips(disk, 3);
  old.conflicts([first]);
  old.receive(
    {
      key: TRIPS_KEY,
      storageArea: disk,
      oldValue: json(cancelled),
      newValue: json(saved),
    },
    [first],
  );
  assert.equal(old.canUpgradeLegacy(saved, first, now), false);
  assert.equal(old.upgradeLegacy(saved, first, now).ok, false);
  assert.equal(disk.getItem(TRIPS_KEY), json(saved));
  const invalid = createTrips(memory(json(cancelled)), NaN);
  assert.equal(invalid.dataTime, null);
  assert.equal(invalid.upgradeLegacy(cancelled, first, now).ok, false);
  assert.equal(
    createTrips(memory(json(cancelled)), 3).upgradeLegacy(cancelled, first, now)
      .ok,
    false,
  );
});

test("排队的 v1 取消和延期只隔离匹配的旧安排，不重建已移除记录", () => {
  for (const status of ["cancelled", "postponed"]) {
    const saved = snapshot({ ...first, status });
    delete saved.notes;
    delete saved.dataTime;
    const raw = JSON.stringify({ version: 1, trips: [saved] });
    for (const side of ["oldValue", "newValue"]) {
      const disk = memory();
      const tab = createTrips(disk, 3);
      tab.receive(
        {
          storageArea: disk,
          key: TRIPS_KEY,
          newValue: null,
          oldValue: null,
          [side]: raw,
        },
        [first, second],
      );
      assert.deepEqual([...tab.conflicts([first, second])], [first.id]);
      assert.equal(tab.has(first.id), false);
      assert.equal(tab.add(first, now).ok, false);
      assert.equal(tab.add(second, now).ok, true);
    }
  }
});

test("新增场次虽不在旧主档，仍能从通知两端按范围核对；副本不可改写原证据，旧代不会污染新页", () => {
  const disk = memory();
  const older = createTrips(disk, 1);
  const newer = createTrips(disk, 4);
  const entry = snapshot(second, 3);
  const raw = json(entry);
  for (const tab of [older, newer])
    tab.receive(
      { storageArea: disk, key: TRIPS_KEY, oldValue: raw, newValue: null },
      [first],
    );
  assert.equal(older.conflicts([first]).size, 0);
  assert.deepEqual(older.newerSnapshots(), [entry]);
  older.newerSnapshots()[0].city = "伪造";
  assert.equal(older.newerSnapshots()[0].city, second.city);
  assert.deepEqual(newer.newerSnapshots(), []);
  assert.equal(older.has(second.id), false);
});

test("订阅记住历次归属，通知乱序、重复、移除及盘面领先都不改变手动日历只看最新的语义", () => {
  const city = (id) => ({ type: "city", id });
  const group = (id) => ({ type: "group", id });
  const scopes = [
    city("武汉"),
    city("上海"),
    city("广州"),
    city("深圳"),
    group("g001"),
    group("g002"),
    group("g003"),
    group("g004"),
  ];
  const moved = (city, groupId, time) =>
    snapshot(
      {
        ...first,
        city,
        performers: [
          { name: "同名", groupId },
          { name: "待核", groupId: null },
        ],
      },
      time,
    );
  const original = {
    ...first,
    city: "武汉",
    performers: [{ name: "同名", groupId: "g001" }],
  };
  const via = moved("上海市", "g002", 2);
  const latest = moved("广州市", "g003", 3);
  for (const [oldValue, newValue] of [
    [json(via), json(latest)],
    [json(latest), json(via)],
    [json(via), null],
  ]) {
    const disk = memory(json(latest));
    const feed = createFeedTripGuard(disk, 1, scopes);
    const calendar = createTripGuard(disk, 1);
    const change = { key: TRIPS_KEY, storageArea: disk, oldValue, newValue };
    const check = (scope, originalIds = []) =>
      feed.conflicts([original], scope, originalIds);
    check(scopes[2]);
    calendar.conflicts([original]);
    disk.data.delete(TRIPS_KEY);
    for (const guard of [feed, calendar]) {
      guard.observe(change, [original]);
      guard.observe(change, [original]);
    }
    for (const i of [0, 1, 2, 4, 5, 6]) {
      const result = check(scopes[i], [0, 4].includes(i) ? [original.id] : []);
      assert.deepEqual(result, { ids: new Set([first.id]), overflow: false });
      result.ids.clear();
    }
    assert.deepEqual(check(scopes[1]).ids, new Set([first.id]));
    assert.equal(check(scopes[3]).ids.size, 0);
    assert.equal(check(scopes[7]).ids.size, 0);
    assert.deepEqual(calendar.newerSnapshots(), [latest]);
    assert.equal(disk.getItem(TRIPS_KEY), null);
  }
});

test("订阅归属只接受有效跨代证据和已发布范围，受限盘面不解除已知保护", () => {
  const disk = memory();
  const scope = { type: "city", id: "广州" };
  const guard = createFeedTripGuard(disk, 3, [scope]);
  const check = (item = scope) => guard.conflicts([], item, []).ids;
  const observe = (newValue, overrides) =>
    guard.observe(
      {
        key: TRIPS_KEY,
        storageArea: disk,
        oldValue: null,
        newValue,
        ...overrides,
      },
      [],
    );
  const raw = json(snapshot(second, 4));
  assert.equal(observe(raw, { storageArea: memory() }), false);
  assert.equal(observe(raw, { key: PREFERENCES_KEY }), false);
  for (const value of [
    json(snapshot(second, 2)),
    json(snapshot(second, 3)),
    json(snapshot(second)),
    json({ ...snapshot(second, 4), id: "<伪造>" }),
    "{",
  ])
    observe(value);
  assert.equal(check().size, 0);
  observe(raw);
  disk.getItem = () => {
    throw new Error("读取受限");
  };
  assert.deepEqual(check(), new Set([second.id]));
  assert.equal(check({ type: "group", id: "g001" }).size, 0);
});

test("单范围累计超过 500 场才降级为下限，继续拦截该范围并保留其他范围的独立计数", () => {
  const disk = memory();
  const scope = { type: "city", id: "广州" };
  const other = { type: "city", id: "深圳" };
  const guard = createFeedTripGuard(disk, 1, [scope, other]);
  const rows = Array.from({ length: 500 }, (_, n) =>
    snapshot({ ...second, id: "e-many-" + n }, 2),
  );
  const check = (item) => guard.conflicts([], item, []);
  disk.setItem(TRIPS_KEY, json(...rows));
  assert.equal(check(scope).ids.size, 500);
  assert.equal(check(scope).overflow, false);
  disk.setItem(TRIPS_KEY, json(snapshot(second, 2)));
  assert.equal(check(scope).overflow, true);
  assert.deepEqual(check(other), { ids: new Set(), overflow: false });
  disk.setItem(TRIPS_KEY, json(snapshot(first, 2)));
  assert.deepEqual(check(other), { ids: new Set([first.id]), overflow: false });
  assert.equal(check(scope).ids.size, 500);
  assert.equal(check(scope).overflow, true);
});

test("原日期经过仍能明确确认取消或延期，已结束的普通安排仍然只读", () => {
  const past = new Date("2026-12-29T00:00Z");
  for (const status of ["cancelled", "postponed", "scheduled", "unconfirmed"]) {
    const saved = snapshot(first, 1);
    const tab = createTrips(memory(json(saved)), 2);
    const changed = { ...first, status, venue: "另一馆" };
    const inactive = status === "cancelled" || status === "postponed";
    assert.equal(tab.confirm(saved, changed, past).ok, inactive);
    assert.deepEqual(tab.read().trips, [
      inactive ? snapshot(changed, 2) : saved,
    ]);
  }
});

test("同日提前并补录结束时刻，开演前一毫秒、开演、结束和原结束各按实时时段提示", () => {
  const early = { ...first, opensAt: null, startsAt: "10:00", endsAt: "11:00" };
  const read = (instant) =>
    reviewTrips(
      [snapshot(first, 1)],
      [early],
      [],
      new Date("2026-12-27T" + instant + "Z"),
      2,
    ).rows[0];
  assert.equal(read("01:59:59.999").scheduleWarning, null);
  assert.match(read("02:00").scheduleWarning, /原定时间已提前/);
  assert.match(read("02:59:59.999").scheduleWarning, /原定时间已提前/);
  assert.match(read("03:00").scheduleWarning, /新时段已过/);
  assert.equal(read("06:00").scheduleWarning, null);
  assert.equal(
    reviewTrips(
      [snapshot({ ...early, endsAt: null }, 1)],
      [early],
      [],
      new Date("2026-12-27T02:30Z"),
      2,
    ).rows[0].scheduleWarning,
    null,
  );
});
