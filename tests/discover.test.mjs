import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createTripGuard,
  createTrips,
  snapshot,
  TRIPS_KEY,
} from "../src/preferences/trips.ts";

import {
  discoveryDate,
  calendarWindow,
  quickAgenda,
  agendaVersions,
  eventWindowNotice,
  watchAgenda,
  watchAgendaClock,
  admissionHint,
  admissionTitle,
  admissionSource,
  performerHint,
  visibleSchedule,
  quickPeriod,
  readQuickCity,
  discoveryGroups,
  discoveryEvents,
  discoveryCities,
  cityUrl,
  groupUrl,
  eventUrl,
} from "../src/discover/model.ts";
const group = (id, patch = {}) => ({
  id,
  name: id,
  isActive: true,
  activity: { province: null, city: null },
  founding: { province: "广东", city: "深圳" },
  ...patch,
});
const event = (id, date, patch = {}) => ({
  id,
  date,
  startsAt: null,
  city: null,
  status: "scheduled",
  ...patch,
});
const now = new Date("2026-09-08T12:00:00Z");
const normalize = (value) => value.replace(/市$/u, "");

test("按原定开演和结束毫秒分界，未开演优先，不推断开演、散场或在场", () => {
  const day = "2026-12-26";
  const start = Date.parse(day + "T12:30:00+08:00");
  const end = Date.parse(day + "T20:00:00+08:00");
  const noon = event("noon", day, {
    city: "北京",
    startsAt: "12:30",
    endsAt: "20:00",
  });
  const later = event("night", day, { startsAt: "20:30" });
  const next = event("next", "2026-12-27", { startsAt: "09:00" });
  const unknown = { ...noon, id: "unknown", startsAt: null };
  const cancelled = { ...noon, id: "cancel", status: "cancelled" };
  const postponed = { ...noon, id: "post", status: "postponed" };
  const list = [noon, cancelled, postponed, later, next, unknown];
  assert.equal(quickAgenda(list, new Date(start - 1), "today").dates[0], noon);
  assert.equal(eventWindowNotice(noon, new Date(start - 1)), "");
  for (const at of [start, end - 1]) {
    const t = new Date(at);
    const note = eventWindowNotice(noon, t, "20:00（尚未核实）");
    assert.match(note, /已到原定开演时间.*20:00（尚未核实）.*入场/);
    assert.doesNotMatch(note, /正在演出|已开演|已结束|仍可入场/);
    for (const e of [cancelled, postponed, unknown, { ...noon, endsAt: null }])
      assert.equal(eventWindowNotice(e, t), "");
    for (const period of ["upcoming", "weekend", "today"]) {
      const agenda = quickAgenda(list, t, period);
      assert.equal(agenda.dates[0], later);
      assert.equal(agenda.dates.at(-1), noon);
      assert.deepEqual(agenda.warnings, [cancelled, postponed]);
      assert.deepEqual(agenda.pending, []);
    }
    assert.deepEqual(discoveryEvents(list, t, 3), [later, unknown, next]);
    assert.equal(discoveryCities([], [noon], t, normalize)[0].upcomingCount, 0);
  }
  assert.equal(eventWindowNotice(noon, new Date(end)), "");
  assert.deepEqual(quickAgenda(list, new Date(end), "today").dates, [later]);
});

const version = Date.parse("2026-12-25T20:00:00Z");
const localShow = event("e-moved", "2026-12-26", {
  title: "本机记录",
  city: "武汉",
  province: null,
  address: null,
  venue: null,
  notes: "",
  opensAt: null,
  startsAt: "12:30",
  endsAt: "20:00",
  performers: [{ groupId: "g362", name: "甲" }],
});
const transfer = {
  ...localShow,
  city: "厦门市",
  performers: [{ groupId: "g409", name: "乙" }],
};
const encode = (row, revision = 1) =>
  JSON.stringify({ version: 2, trips: [snapshot(row, version + revision)] });

test("新版转入、新增、改期只阻止范围内的误报，不增加收录数或重复计数", () => {
  const before = new Date("2026-12-26T19:59:59.999+08:00");
  const after = new Date(before.getTime() + 1);
  for (const events of [[localShow], []]) {
    const store = createTrips({ getItem: () => encode(transfer) }, version);
    const match = (area, period, t = before) =>
      agendaVersions(store, events, area, t, period);
    for (const period of ["today", "weekend", "upcoming"])
      assert.equal(match({ city: "厦门" }, period).incoming, true);
    assert.equal(match({ city: "深圳" }, "today").incoming, false);
    assert.equal(match({ city: "厦门" }, "tomorrow").incoming, false);
    assert.equal(match({ city: "厦门" }, "past").incoming, false);
    assert.equal(match({ city: "厦门" }, "past", after).incoming, true);
    assert.equal(match({ city: "厦门" }, "today", after).incoming, false);
    assert.equal(match({ groupId: "g409" }).incoming, true);
    assert.equal(match({ groupId: "g362" }).incoming, false);
    const all = match({}, "upcoming");
    assert.equal(all.incoming, !events.length);
    assert.equal(all.stale.size, events.length);
    const result = quickAgenda(events, before, "today", all.stale);
    assert.equal(result.total, events.length);
    assert.deepEqual(result.dates, []);
  }
  for (const revision of [-1, 0]) {
    const store = createTrips(
      { getItem: () => encode(transfer, revision) },
      version,
    );
    assert.equal(
      agendaVersions(store, [], { city: "厦门" }, before).incoming,
      false,
    );
  }
  const changedDate = createTrips(
    { getItem: () => encode({ ...localShow, date: "2026-12-27" }) },
    version,
  );
  assert.equal(
    agendaVersions(
      changedDate,
      [localShow],
      { city: "武汉" },
      before,
      "tomorrow",
    ).incoming,
    true,
  );
});

function mockAgendaTimers(t) {
  const timers = new Map();
  globalThis.window = Object.assign(new globalThis.EventTarget(), {
    clearTimeout: (id) => timers.delete(id),
    setTimeout(fn, ms) {
      const id = Symbol();
      timers.set(id, { fn, ms });
      return id;
    },
  });
  globalThis.document = Object.assign(new globalThis.EventTarget(), {
    visibilityState: "visible",
  });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  return timers;
}

test("图谱和关注页仅恢复焦点也会撤下到期待核提示，重复通知不重复重绘", (t) => {
  const timers = mockAgendaTimers(t);
  let at;
  t.mock.method(Date, "now", () => at);
  const focus = () => window.dispatchEvent(new Event("focus"));
  const groupId = "g409";
  const followed = { group: [groupId], city: [], event: [] };
  for (const [endsAt, boundary] of [
    ["20:00", "2026-12-26T20:00:00+08:00"],
    [null, "2026-12-27T00:00:00+08:00"],
  ]) {
    for (const area of [{ groupId }, { followed }]) {
      at = Date.parse(boundary) - 1;
      const raw = encode({ ...transfer, endsAt });
      const storage = { getItem: () => raw };
      const store = area.groupId
        ? createTripGuard(storage, version)
        : createTrips(storage, version);
      const read = () =>
        agendaVersions(store, [], area, new Date(at), "upcoming").incoming;
      const draws = [];
      const render = () => {
        draws.push(read());
        // 模拟重绘时同步恢复焦点，不能遗留下第二个计时器。
        if (draws.length === 1) focus();
      };
      const stop = area.groupId
        ? watchAgendaClock(store, [], area, render).dispose
        : watchAgenda(store, [], area, render);
      assert.equal(read(), true);
      assert.equal(getEventListeners(window, "focus").length, 1);
      focus();
      assert.deepEqual(draws, []);
      const [pending] = timers.values();
      assert.equal(pending.ms, 1);
      at++;
      focus();
      assert.deepEqual(draws, [false]);
      assert.equal(timers.size, 1);
      focus();
      pending.fn();
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
      assert.deepEqual(draws, [false]);
      assert.equal(timers.size, 1);
      stop();
      assert.equal(timers.size, 0);
      assert.equal(getEventListeners(window, "focus").length, 0);
    }
  }
});

test("旧页无此 ID 时响应移入、再移出、盘面领先与版本回放，只保留一个归档时钟", (t) => {
  let at = Date.parse("2026-12-26T19:59:59.999+08:00");
  t.mock.method(Date, "now", () => at);
  const timers = mockAgendaTimers(t);
  let raw = null;
  const storage = { getItem: () => raw };
  const store = createTrips(storage, version);
  const area = { city: "厦门" };
  const draws = [];
  const stop = watchAgenda(store, [], area, () =>
    draws.push(
      agendaVersions(store, [], area, new Date(at), "upcoming").incoming,
    ),
  );
  const notify = (oldValue, newValue = null) =>
    store.receive(
      { key: TRIPS_KEY, storageArea: storage, oldValue, newValue },
      [],
    );
  notify(encode(localShow));
  assert.deepEqual(draws, []);
  notify(encode(transfer, 2));
  notify(encode(transfer, 2));
  assert.deepEqual(draws, [true]);
  assert.deepEqual(
    [...timers.values()].map((v) => v.ms),
    [1],
  );
  raw = encode(localShow, 3);
  notify(encode(transfer, 2));
  assert.deepEqual(draws, [true, false]);
  raw = null;
  notify(null, encode(transfer, 4));
  assert.equal(timers.size, 1);
  at++;
  window.dispatchEvent(new Event("pageshow"));
  assert.deepEqual(draws, [true, false, true, false]);
  assert.equal(timers.size, 1);
  stop();
  store.refresh();
  assert.equal(timers.size, 0);
  // 切换到关注页，盘面已经领先通知；恢复焦点和可见性都要发现移入，且不重复挂钟。
  const followed = { group: ["g409"], city: [], event: [] };
  const updates = [];
  const read = () =>
    agendaVersions(store, [], { followed }, new Date(at), "upcoming").incoming;
  const unbind = watchAgenda(
    store,
    [],
    { followed },
    () => updates.push(read()),
    () => updates.push("到期:" + read()),
  );
  const later = { ...transfer, endsAt: "20:01" };
  raw = encode(later, 5);
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("focus"));
  assert.deepEqual(updates, [true]);
  assert.deepEqual(
    [...timers.values()].map((v) => v.ms),
    [60000],
  );
  raw = encode(localShow, 6);
  document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(updates, [true, false]);
  notify(encode(later, 7));
  at += 60000;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(updates, [true, false, true, "到期:false"]);
  assert.equal(timers.size, 1);
  unbind();
  window.dispatchEvent(new Event("focus"));
  assert.equal(timers.size, 0);
});

test("近期按 UTC+8 跨日，不依赖宿主时区", () => {
  assert.equal(discoveryDate(new Date("2026-09-07T15:59:59Z")), "2026-09-07");
  assert.equal(discoveryDate(new Date("2026-09-07T16:00:00Z")), "2026-09-08");
  assert.equal(discoveryDate(new Date("2026-09-08T16:00:00Z")), "2026-09-09");
  assert.throws(() => discoveryDate(new Date("bad-date")), RangeError);
});

test("近期不会借用历史活动，取消延期与日期维度分别保留", () => {
  const records = [
    event("e-past", "2026-09-07"),
    event("e-today", "2026-09-08", { status: "cancelled" }),
    event("e-future", "2026-09-13", { status: "postponed" }),
  ];
  assert.deepEqual(
    discoveryEvents(records, now).map((item) => [item.id, item.status]),
    [
      ["e-today", "cancelled"],
      ["e-future", "postponed"],
    ],
  );
  assert.deepEqual(discoveryEvents([records[0]], now), []);
  assert.deepEqual(discoveryEvents([], now), []);
});

test("同日按已知时刻排列，未知时间最后，且不修改源记录", () => {
  const records = [
    event("e-null", "2026-09-09"),
    event("e-b", "2026-09-09", { startsAt: "19:00" }),
    event("e-a", "2026-09-09", { startsAt: "12:00" }),
    event("e-earlier", "2026-09-08"),
  ];
  const before = JSON.parse(JSON.stringify(records));
  assert.deepEqual(
    discoveryEvents(records, now, 10).map((item) => item.id),
    ["e-earlier", "e-a", "e-b", "e-null"],
  );
  assert.deepEqual(records, before);
  assert.equal(discoveryEvents(records, now, 2).length, 2);
  assert.deepEqual(discoveryEvents(records, now, 0), []);
});

test("发现页选团和城市计数排除误标存续的事务所与企划账号", () => {
  const records = ["事务所账号", "企划账号", "确认存续"].map((status, i) =>
    group(String(i), { status, activity: { city: i ? "上海市" : "武汉市" } }),
  );
  assert.deepEqual(discoveryGroups(records, 1), [records[2]]);
  assert.deepEqual(discoveryCities(records, [], now, normalize), [
    { name: "上海", groupCount: 1, upcomingCount: 0, pastCount: 0 },
  ]);
});

test("选读团体保持档案顺序，不按图片或粉丝数排序", () => {
  const records = [
    group("g001", { visual: null, followers: null }),
    group("g002", { isActive: false }),
    group("g003", {
      visual: { src: "assets/a.jpg" },
      followers: { value: 999999 },
    }),
    ...Array.from({ length: 6 }, (_, i) =>
      group(`g${String(i + 4).padStart(3, "0")}`),
    ),
  ];
  assert.deepEqual(
    discoveryGroups(records).map((item) => item.id),
    ["g001", "g003", "g004", "g005", "g006", "g007"],
  );
  assert.equal(records.length, 9);
  assert.deepEqual(discoveryGroups([group("g010", { isActive: false })]), []);
  assert.deepEqual(discoveryGroups(records, 0), []);
});

test("已知主要活动城市与活动城市并集，不把建团地或场馆名当活动地", () => {
  const groups = [
    group("g001"),
    group("g002", { activity: { city: "上海市", province: "上海" } }),
    group("g003", {
      isActive: false,
      activity: { city: "北京", province: "北京" },
    }),
  ];
  const events = [
    event("e-unknown", "2026-09-13", { venue: "深圳演出空间" }),
    event("e-known", "2026-09-15", { city: "上海" }),
    event("e-history", "2026-09-07", { city: "广州" }),
  ];
  const cities = discoveryCities(groups, events, now, normalize);
  assert.deepEqual(
    new Set(cities.map((city) => city.name)),
    new Set(["上海", "广州"]),
  );
  assert.deepEqual(
    cities.find((city) => city.name === "上海"),
    { name: "上海", groupCount: 1, upcomingCount: 1, pastCount: 0 },
  );
  assert.deepEqual(
    cities.find((city) => city.name === "广州"),
    { name: "广州", groupCount: 0, upcomingCount: 0, pastCount: 1 },
  );
});

test("城市按存续团体与全部演出之和降序，同分先看存续团数再按中文名排序", () => {
  const groups = ["安阳", "北京", "深圳", "深圳市", "上海", "上海市"].map(
    (city, index) => group(String(index), { activity: { city } }),
  );
  groups.push(group("old", { isActive: false, activity: { city: "安阳" } }));
  const events = [
    event("e-one", "2026-09-07", { city: "上海" }),
    event("e-two", "2026-09-08", { city: "武汉" }),
    event("e-three", "2026-09-10", { city: "武汉市" }),
  ];
  assert.deepEqual(
    discoveryCities(groups.reverse(), events, now, normalize).map(
      (city) => city.name,
    ),
    ["上海", "深圳", "武汉", "安阳", "北京"],
  );
});

test("缺失城市不会生成虚构入口，空资料保持空列表", () => {
  assert.deepEqual(
    discoveryCities(
      [group("g001")],
      [event("e-unknown", "2026-09-13")],
      now,
      normalize,
    ),
    [],
  );
  assert.deepEqual(discoveryCities([], [], now, normalize), []);
});

test("城市入口统一进入保留城市参数的专页", () => {
  assert.equal(
    cityUrl({ name: "上海", groupCount: 1, upcomingCount: 0, pastCount: 0 }),
    "city.html?city=%E4%B8%8A%E6%B5%B7",
  );
  assert.equal(
    cityUrl({ name: "上海", groupCount: 0, upcomingCount: 1, pastCount: 0 }),
    "city.html?city=%E4%B8%8A%E6%B5%B7",
  );
  assert.equal(
    cityUrl({ name: "上海", groupCount: 0, upcomingCount: 0, pastCount: 1 }),
    "city.html?city=%E4%B8%8A%E6%B5%B7&period=past",
  );
});

test("团体与活动使用稳定公开标识，跨日详情链接仍包含历史范围", () => {
  assert.equal(groupUrl("g001"), "group.html?group=g001");
  assert.equal(
    eventUrl({ id: "e-official-123" }),
    "events.html?period=all#e-official-123",
  );
  assert.equal(
    new URLSearchParams(groupUrl("g001&extra=1").split("?")[1]).get("group"),
    "g001&extra=1",
  );
});

test("发现页只接入轻量索引、模块脚本和普通相对导航", async () => {
  const html = await readFile(
    new URL("../discover.html", import.meta.url),
    "utf8",
  );
  assert.match(html, /lang="zh-CN"/u);
  const scripts = [...html.matchAll(/<script src="([^"]+)"/gu)].map(
    (match) => match[1],
  );
  assert.deepEqual(scripts, ["assets/discover.js?dir=2", "assets/metrics.js"]);
  for (const path of ["groups.html", "events.html", "index.html", "guide.html"])
    assert.ok(html.includes(`href="${path}"`));
  assert.match(html, /action="groups.html"\s+method="get"/u);
  assert.match(html, /href="groups\.html\?status=all"\s*>全部档案/u);
  assert.match(html, /name="status" value="all"/u);
  assert.match(html, /page=discover&amp;kind=event/u);
  assert.match(html, /href="#discover-cities-heading"/u);
});

test("错误状态和图像回退在页面层显式处理，正文不经过 HTML 插入", async () => {
  const page = await readFile(
    new URL("../src/discover/page.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    page,
    /innerHTML|insertAdjacentHTML|fetch\(|XMLHttpRequest/u,
  );
  assert.match(page, /validateEventDataset/u);
  assert.match(page, /暂时无法读取/u);
  assert.match(page, /尚未收录近期活动/u);
  assert.match(page, /addEventListener\("error"/u);
  assert.match(page, /资料图不代表当前完整阵容/u);
});

test("出行速查按北京时间切日，周日不再推荐昨天，次日可跨年", () => {
  assert.deepEqual(
    calendarWindow(new Date("2026-12-25T16:00:00Z"), "weekend"),
    { from: "2026-12-26", to: "2026-12-27" },
  );
  assert.deepEqual(
    calendarWindow(new Date("2026-12-26T16:00:00Z"), "weekend"),
    { from: "2026-12-27", to: "2026-12-27" },
  );
  assert.deepEqual(
    calendarWindow(new Date("2026-12-27T16:00:00Z"), "weekend"),
    { from: "2027-01-02", to: "2027-01-03" },
  );
  assert.deepEqual(
    calendarWindow(new Date("2026-12-31T03:00:00Z"), "tomorrow"),
    { from: "2027-01-01", to: "2027-01-01" },
  );
  assert.equal(quickPeriod("yesterday"), "upcoming");
});
test("空城市显式全国，未知城市不会静默放宽，显式选择优先于本机偏好", () => {
  const city = (query) =>
    readQuickCity(new URLSearchParams(query), "上海", normalize);
  assert.equal(city(""), "上海");
  assert.equal(city("city="), null);
  assert.equal(city("city=深圳市"), "深圳");
  assert.equal(city("city=没有收录的城市名"), "没有收录的城市名");
  assert.equal(city("city=%3Cscript%3E"), "未识别的城市");
  assert.equal(city("city=%00"), "未识别的城市");
});
test("取消和延期仅列为提醒，时间待定的场次在同天排到最后，完整名单不截断", () => {
  const day = "2026-12-26";
  const shows = [
    event("later", day),
    event("cancel", day, { status: "cancelled" }),
    event("post", day, { status: "postponed" }),
    event("future", "2026-12-28"),
    ...Array.from({ length: 11 }, (_, i) =>
      event("show-" + i, day, { startsAt: "12:40" }),
    ),
  ];
  const { dates, warnings } = quickAgenda(
    shows,
    new Date(day + "T03:00:00Z"),
    "weekend",
  );
  assert.equal(dates.length, 12);
  assert.equal(dates.at(-1).id, "later");
  assert.deepEqual(
    warnings.map((e) => e.id),
    ["cancel", "post"],
  );
  assert.equal(shows.length, 15);
});

test("同日按已知结束时间归档，未知时刻仍保留，城市和日期速查一致", () => {
  const before = new Date("2026-12-27T05:59:59.999Z"),
    after = new Date("2026-12-27T06:00:00Z");
  const events = [
    event("ended", "2026-12-27", { city: "深圳", endsAt: "14:00" }),
    event("untimed", "2026-12-27", { city: "深圳" }),
  ];
  assert.equal(quickAgenda(events, before, "weekend").dates.length, 2);
  assert.deepEqual(
    quickAgenda(events, after, "weekend").dates.map((e) => e.id),
    ["untimed"],
  );
  assert.equal(
    discoveryCities([], events, after, normalize)[0].upcomingCount,
    1,
  );
  assert.equal(discoveryCities([], events, after, normalize)[0].pastCount, 1);
});

test("六场开演点同时到达，晚场优先，待核场次保留到北京时间午夜", () => {
  const day = "2026-12-26";
  const early = Array.from({ length: 6 }, (_, n) =>
    event("early-" + n, day, { city: "厦门", startsAt: "14:30", endsAt: null }),
  );
  const later = event("later", day, { city: "广州", startsAt: "21:00" });
  const list = [...early, later];
  const start = Date.parse(day + "T14:30:00+08:00");
  const before = quickAgenda(list, new Date(start - 1), "today");
  assert.deepEqual(before.dates, list);
  assert.deepEqual(before.pending, []);
  for (const time of [new Date(start), new Date(day + "T20:01:00+08:00")]) {
    const after = quickAgenda(list, time, "today");
    assert.deepEqual(after.dates, [later]);
    assert.deepEqual(after.pending, early);
    assert.deepEqual(discoveryEvents(list, time, 3), [
      later,
      ...early.slice(0, 2),
    ]);
    const cities = discoveryCities([], list, time, normalize);
    const city = cities.find((c) => c.name === "厦门");
    assert.equal(city.upcomingCount, 0);
    assert.equal(city.reviewCount, 6);
    assert.ok(!cityUrl(city).includes("period=past"));
    assert.equal(cities.find((c) => c.name === "广州").upcomingCount, 1);
  }
  const midnight = new Date("2026-12-27T00:00:00+08:00");
  assert.equal(quickAgenda(list, midnight, "upcoming").total, 0);
  assert.equal(discoveryCities([], list, midnight, normalize)[0].pastCount, 6);
});

test("只有筛选范围内的版本冲突进入隐藏数，隐藏后不推荐旧城市，其他时段保留真实空态", () => {
  const time = new Date("2026-12-26T20:01:00+08:00");
  const due = event("due", "2026-12-26", { city: "厦门", startsAt: "19:00" });
  const next = event("next", "2026-12-27", { city: "广州" });
  const stopped = event("off", "2026-12-26", {
    status: "cancelled",
    startsAt: "19:00",
  });
  const stale = new Set(["due", "unknown"]);
  const list = [due, next];
  const all = quickAgenda(list, time, "today", stale);
  assert.deepEqual(all, {
    dates: [],
    pending: [],
    warnings: [],
    total: 1,
    hidden: 1,
  });
  const partial = quickAgenda([...list, stopped], time, "weekend", stale);
  assert.deepEqual(partial, {
    dates: [next],
    pending: [],
    warnings: [stopped],
    total: 3,
    hidden: 1,
  });
  assert.equal(quickAgenda([due], time, "tomorrow", stale).hidden, 0);
  const { visible } = visibleSchedule(list, stale);
  assert.deepEqual(
    discoveryCities([], visible, time, normalize).map((c) => c.name),
    ["广州"],
  );
});

test("当天、周末与近期都保留行动位，入场待核按原定开演时间倒序，同刻按 ID", () => {
  const day = "2026-12-26";
  const show = (id, startsAt, patch = {}) =>
    event(id, day, { startsAt, endsAt: null, ...patch });
  const list = [
    show("late", "20:40"),
    show("early", "10:30"),
    show("recent-b", "17:25"),
    show("post", "13:00", { status: "postponed" }),
    show("off", "15:00", { status: "cancelled" }),
    show("recent-a", "17:25"),
    show("first", "19:00"),
    show("unknown", null),
    show("past", "09:00", { endsAt: "10:00" }),
    show("conflict", "17:59"),
  ];
  const before = JSON.stringify(list);
  const ids = (rows) => rows.map((row) => row.id);
  const now = new Date(day + "T18:00:00+08:00");
  for (const period of ["today", "weekend", "upcoming"]) {
    const schedule = quickAgenda(list, now, period, new Set(["conflict"]));
    assert.deepEqual(ids(schedule.dates), ["first", "late", "unknown"]);
    assert.deepEqual(ids(schedule.pending), ["recent-a", "recent-b", "early"]);
    assert.deepEqual(ids(schedule.warnings), ["post", "off"]);
    assert.equal(schedule.total, 9);
    assert.equal(schedule.hidden, 1);
  }
  assert.equal(JSON.stringify(list), before);
  assert.deepEqual(
    quickAgenda(list, new Date("2026-12-27T00:00:00+08:00"), "weekend").pending,
    [],
  );
});

test("81 个北京时间切片中，结束未知只进入待核区，晚场优先且不因六场上限遗漏待核场次", () => {
  for (const day of ["2026-12-26", "2026-12-27", "2026-12-31"]) {
    const starts = [
      "09:00",
      "10:30",
      "11:40",
      "12:00",
      "13:00",
      "13:30",
      "17:25",
      "18:30",
      "22:00",
    ];
    const shows = starts.map((startsAt, i) =>
      event("day-" + i, day, { startsAt, endsAt: null }),
    );
    const future = Array.from({ length: 32 }, (_, i) =>
      event("future-" + String(i).padStart(2, "0"), "2027-01-07"),
    );
    for (let i = 0; i < 27; i++) {
      const clock =
        String(9 + Math.floor(i / 2)).padStart(2, "0") +
        (i % 2 ? ":30" : ":00");
      const time = new Date(day + "T" + clock + ":00+08:00");
      const { dates, pending } = quickAgenda(
        [...future, ...shows],
        time,
        "upcoming",
      );
      assert.deepEqual(
        dates.slice(0, 6),
        [...shows.filter((s) => s.startsAt > clock), ...future].slice(0, 6),
      );
      assert.deepEqual(
        pending,
        shows.filter((s) => s.startsAt <= clock).reverse(),
      );
    }
  }
});

test("待核简版行和首屏六场后的时段提示都保留一次整场待确认状态", () => {
  const day = "2026-12-26";
  const show = event("e-a", day, {
    startsAt: "12:30",
    endsAt: null,
    status: "unconfirmed",
    performers: [{ name: "甲", groupId: "g001" }],
  });
  const timed = { ...show, id: "e-b", endsAt: "20:00" };
  const sold = { ...show, id: "e-c", status: "scheduled", notes: "票已售罄" };
  const warnings = ["cancelled", "postponed"].map((status) => ({
    ...show,
    id: "e-" + status,
    status,
  }));
  const later = Array.from({ length: 6 }, (_, i) =>
    event("e-late-" + i, day, { startsAt: "21:00" }),
  );
  const events = [show, timed, sold, ...warnings, ...later];
  for (const clock of ["12:30:00", "14:00:00", "19:59:59.999"]) {
    const now = new Date(day + "T" + clock + "+08:00");
    const agenda = quickAgenda(events, now, "upcoming");
    assert.deepEqual(agenda.warnings, warnings);
    assert.deepEqual(agenda.pending, [show, sold]);
    assert.match(admissionTitle(agenda.pending.length), /入场待核 · 2 场/u);
    assert.equal(admissionHint(show), "安排待确认 · 收录 1 组出演 · 甲");
    assert.equal(admissionHint(sold), "收录 1 组出演 · 甲");
    assert.deepEqual(agenda.dates.slice(6), [timed]);
    const note = eventWindowNotice(timed, now, "20:00（尚未核实）");
    assert.match(note, /原定 20:00（尚未核实） 结束。能否入场/u);
    assert.equal(admissionHint(timed, note), "安排待确认 · " + note);
    assert.equal(admissionHint({ ...timed, status: "scheduled" }, note), note);
  }
});

test("出演线索只展示原收录信息，不推断在场、散场或实际阵容", () => {
  assert.match(admissionTitle(2), /入场待核.*2 场.*结束时间未知/);
  assert.match(admissionSource("organizer"), /原文/);
  for (const kind of ["aggregator", "wiki"])
    assert.doesNotMatch(admissionSource(kind), /原文/);
  const performers = Array.from({ length: 35 }, (_, i) => ({
    name: "出演-" + (i + 1),
    groupId: null,
  }));
  assert.equal(
    performerHint({ performers }),
    "收录 35 组出演 · 出演-1、出演-2等",
  );
  assert.equal(performerHint({ performers: [] }), "出演名单待核实");
});
