import { test } from "node:test";
import assert from "node:assert/strict";
import {
  eventHasEnded,
  nextEventBoundary,
  preferredEventSource,
} from "../src/events/facts.ts";

test("北京时间跨日、已知结束、缺失时刻与临界刷新", () => {
  const show = { date: "2026-12-31", startsAt: "13:00", endsAt: "14:00" };
  const end = Date.parse("2026-12-31T06:00:00Z");
  const soon = Date.parse("2026-12-29T05:00:00Z");
  const next = Date.parse("2026-12-31T16:00:00Z");
  assert.equal(nextEventBoundary([show], soon - 1), soon);
  assert.equal(nextEventBoundary([show], end - 1), end);
  assert.equal(nextEventBoundary([show], end), next);
  assert.equal(eventHasEnded(show, new Date(end - 1)), false);
  assert.equal(eventHasEnded(show, new Date(end)), true);
  assert.equal(eventHasEnded({ ...show, endsAt: null }, new Date(end)), false);
  assert.equal(eventHasEnded({ ...show, endsAt: null }, new Date(next)), true);
});

test("后核对的主办原文优先，不把较新的聚合信息当官宣", () => {
  const a = { kind: "organizer", observedAt: "2026-12-01T03:00:00Z" };
  const b = { kind: "official", observedAt: "2026-12-02T01:00:00Z" };
  const c = { kind: "aggregator", observedAt: "2026-12-02T07:00:00Z" };
  assert.equal(preferredEventSource({ sources: [a, c, b] }), b);
  assert.equal(preferredEventSource({ sources: [c, a] }), a);
  assert.equal(preferredEventSource({ sources: [] }), undefined);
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
