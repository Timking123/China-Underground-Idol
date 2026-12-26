import { test } from "node:test";
import assert from "node:assert/strict";
import {
  beijingLabel,
  eventHasEnded,
  eventStartNotice,
  nextEventBoundary,
  preferredEventSource,
  watchEventClock,
} from "../src/events/facts.ts";

const late = {
  status: "scheduled",
  date: "2028-02-29",
  startsAt: "23:59",
  endsAt: null,
};
const start = Date.parse("2028-02-29T15:59:00Z");

test("无结束时间按原定开演点提示，跨日归档，不从入场时间推算", () => {
  assert.equal(nextEventBoundary([late], start - 1), start);
  assert.equal(eventStartNotice(late, new Date(start - 1)), "");
  for (const time of [start, start + 59999]) {
    assert.match(
      eventStartNotice(late, new Date(time)),
      /已到原定开演时间，结束时间未知.*入场.*核实/u,
    );
    assert.equal(eventHasEnded(late, new Date(time)), false);
    assert.equal(nextEventBoundary([late], time), start + 60000);
  }
  assert.equal(eventStartNotice(late, new Date(start + 60000)), "");
  assert.equal(eventHasEnded(late, new Date(start + 60000)), true);
  for (const change of [
    { startsAt: null, opensAt: "18:00" },
    { startsAt: "18:00", endsAt: "20:00" },
    { status: "cancelled" },
    { status: "postponed" },
  ]) {
    const event = { ...late, ...change };
    assert.equal(nextEventBoundary([event], start - 1), start + 60000);
    assert.equal(eventStartNotice(event, new Date(start)), "");
  }
});

test("后台越过原定开演点、缓存恢复越过午夜，各补算一次并解除定时器", (t) => {
  let time = start - 1;
  t.mock.method(Date, "now", () => time);
  const timers = new Map();
  const updates = [];
  globalThis.window = Object.assign(new globalThis.EventTarget(), {
    clearTimeout: (id) => timers.delete(id),
    setTimeout(fn, ms) {
      timers.set(ms, fn);
      return ms;
    },
  });
  globalThis.document = Object.assign(new globalThis.EventTarget(), {
    visibilityState: "visible",
  });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  const stop = watchEventClock([late], () =>
    updates.push(eventStartNotice(late, new Date(time))),
  );
  assert.deepEqual([...timers.keys()], [1]);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(timers.size, 0);
  time = start + 1;
  window.dispatchEvent(new Event("focus"));
  assert.deepEqual(updates, []);
  assert.equal(timers.size, 0);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pageshow"));
  assert.equal(updates.length, 1);
  assert.match(updates[0], /结束时间未知/u);
  assert.deepEqual([...timers.keys()], [59999]);
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(timers.size, 0);
  time += 60000;
  window.dispatchEvent(new Event("pageshow"));
  assert.deepEqual(updates, [updates[0], ""]);
  stop();
  const timed = {
    ...late,
    date: "2026-12-26",
    startsAt: "12:30",
    endsAt: "20:00",
  };
  time = Date.parse("2026-12-26T12:29:59.999+08:00");
  const changes = [];
  const quit = watchEventClock([timed], () => changes.push(time));
  assert.deepEqual([...timers.keys()], [1]);
  time++;
  timers.get(1)();
  assert.deepEqual(changes, [time]);
  assert.deepEqual([...timers.keys()], [27000000]);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  time += 27000000;
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pageshow"));
  assert.deepEqual(changes, [time - 27000000, time]);
  // 可见标签休眠到午夜时，首次焦点恢复应先于原定时器补算。
  time += 4 * 3600000;
  window.dispatchEvent(new Event("focus"));
  assert.equal(changes.length, 3);
  assert.equal(changes[2], time);
  assert.deepEqual([...timers.keys()], [86400000]);
  quit();
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("pageshow"));
  assert.equal(timers.size, 0);
});

test("北京时间跨日、已知结束、缺失时刻与临界刷新", () => {
  const show = { date: "2026-12-31", startsAt: "13:00", endsAt: "14:00" };
  const end = Date.parse("2026-12-31T06:00:00Z");
  const soon = Date.parse("2026-12-29T05:00:00Z");
  const start = Date.parse("2026-12-31T05:00:00Z");
  assert.equal(nextEventBoundary([show], start - 1), start);
  assert.equal(nextEventBoundary([show], start), end);
  const next = Date.parse("2026-12-31T16:00:00Z");
  assert.equal(nextEventBoundary([show], soon - 1), soon);
  assert.equal(nextEventBoundary([show], end - 1), end);
  assert.equal(nextEventBoundary([show], end), next);
  assert.equal(eventHasEnded(show, new Date(end - 1)), false);
  assert.equal(eventHasEnded(show, new Date(end)), true);
  assert.equal(eventHasEnded({ ...show, endsAt: null }, new Date(end)), false);
  assert.equal(eventHasEnded({ ...show, endsAt: null }, new Date(next)), true);
});

test("本次直接依据优先；首条为聚合页时选择较新的官宣", () => {
  const a = { kind: "organizer", observedAt: "2026-12-01T03:00:00Z" };
  const b = { kind: "official", observedAt: "2026-12-02T01:00:00Z" };
  const c = { kind: "aggregator", observedAt: "2026-12-02T07:00:00Z" };
  assert.equal(preferredEventSource({ sources: [c, a, b] }), b);
  assert.equal(preferredEventSource({ sources: [a, c, b] }), a);
  assert.equal(preferredEventSource({ sources: [a, b] }), a);
  for (const kind of ["official", "organizer", "venue", "ticketing"]) {
    const cancellation = { ...a, kind };
    const outdated = { ...b, primaryFor: "venue" };
    assert.equal(
      preferredEventSource({ sources: [cancellation, outdated] }),
      cancellation,
    );
  }
  assert.equal(preferredEventSource({ sources: [c, a] }), a);
  assert.equal(preferredEventSource({ sources: [] }), undefined);
});

test("历史资料以汇总或百科开头时，直接票务原文优先于较晚采集的线索", () => {
  const ticket = { kind: "ticketing", observedAt: "2026-12-24T11:00:00Z" };
  const venue = { kind: "venue", observedAt: "2026-12-24T10:00:00Z" };
  for (const kind of ["aggregator", "wiki"]) {
    const lead = { kind, observedAt: "2026-12-24T12:00:00Z" };
    const newer = { ...lead, observedAt: "2026-12-24T13:00:00Z" };
    assert.equal(
      preferredEventSource({ sources: [lead, ticket, newer] }),
      ticket,
    );
    assert.equal(
      preferredEventSource({ sources: [lead, ticket, venue] }),
      venue,
    );
    assert.equal(
      preferredEventSource({ sources: [ticket, lead, venue] }),
      ticket,
    );
    assert.equal(preferredEventSource({ sources: [lead, newer] }), newer);
  }
});

test("改场一手依据在前，旧公告即使更晚采集也不覆盖；汇总页没有优先权", () => {
  const old = { kind: "organizer", observedAt: "2026-12-24T11:30:00Z" };
  const venue = { kind: "venue", observedAt: "2026-12-24T10:30:00Z" };
  for (const change of [venue, { ...venue, kind: "ticketing" }]) {
    assert.equal(preferredEventSource({ sources: [change, old] }), change);
    assert.equal(preferredEventSource({ sources: [old, change] }), old);
    assert.equal(
      preferredEventSource({
        sources: [{ ...old, kind: "aggregator" }, old, change],
      }),
      old,
    );
  }
});

test("两份官方原文按核验过的改场依据排序，旧标记不会压过新公告", () => {
  const detail = { kind: "organizer", observedAt: "2026-12-24T11:30:00Z" };
  for (const primaryFor of ["city", "venue"]) {
    const move = {
      primaryFor,
      kind: "official",
      observedAt: "2026-12-24T10:30:00Z",
    };
    assert.equal(preferredEventSource({ sources: [move, detail] }), move);
    assert.equal(preferredEventSource({ sources: [detail, move] }), detail);
    assert.equal(
      preferredEventSource({ sources: [{ ...move, kind: "wiki" }, detail] }),
      detail,
    );
  }
});

test("公开日历、团体观察日与核验时间都按北京时间显示，历史资料保留当年的时区", () => {
  const samples = [
    "1991-08-03T15:22:01Z",
    "1999-12-31T23:59:59.999Z",
    "2000-01-01T00:00:00.000Z",
    "2000-02-29T16:00:00Z",
    "2026-12-31T15:59:59.999Z",
    "2026-12-31T16:00:00Z",
    "2027-01-01T00:00:00+14:00",
    "2028-02-29T20:52:54-09:30",
    "2099-12-31T23:59:59.999Z",
    "2100-01-01T00:00:00Z",
  ].map(Date.parse);
  for (let year = 2000; year < 2100; year++)
    for (let month = 0; month < 12; month++)
      samples.push(
        Date.UTC(year, month + 1, 0, 15, 59),
        Date.UTC(year, month + 1, 0, 16),
      );
  const options = {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
  };
  const display = {
    date: new Intl.DateTimeFormat("zh-CN", { ...options, year: "numeric" }),
    short: new Intl.DateTimeFormat("zh-CN", {
      ...options,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }),
    minute: new Intl.DateTimeFormat("zh-CN", {
      ...options,
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }),
  };
  for (const [form, native] of Object.entries(display)) {
    for (const t of samples)
      assert.equal(beijingLabel(t, form), native.format(t));
    assert.throws(() => beijingLabel(NaN, form), RangeError);
  }
  assert.equal(
    beijingLabel(Date.parse("1991-08-03T15:22:01Z"), "minute"),
    "1991/08/04 00:22",
  );
});
