import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  eventVerificationSnapshot,
  validateEventVerificationDataset,
  VERIFICATION_FIELDS,
} from "../src/events/verification.ts";
import { reviewTrips } from "../src/favorites/tripPlan.ts";
import {
  resolveField,
  venueEvidenceFromIndex,
} from "../src/content/correction.ts";
import {
  citySelection,
  cityGroups,
  cityGroupStatus,
  cityVenues,
  cityPeriod,
  knownCityNames,
} from "../src/city/model.ts";
import { followedEvents } from "../src/favorites/model.ts";
import {
  agendaVersions,
  archiveNotice,
  visibleSchedule,
} from "../src/discover/model.ts";
import { canAddTrip, createTrips, snapshot } from "../src/preferences/trips.ts";
const normalize = (value) => value.replace(/市$/u, "");
const event = (id, patch = {}) => ({
  id,
  date: "2026-09-19",
  city: "深圳市",
  startsAt: null,
  performers: [],
  sources: [],
  ...patch,
});
test("城市周末深链独立可访问，重复及未知范围安全回退", () => {
  assert.equal(cityPeriod("?city=深圳&period=weekend"), "weekend");
  assert.equal(cityPeriod("?city=深圳&period=past"), "past");
  for (const search of [
    "",
    "?period=unknown",
    "?period=weekend&period=upcoming",
    "?period=past&period=weekend",
  ])
    assert.equal(cityPeriod(search), "upcoming");
});
test("城市深链只接受唯一已知规范城市，不从建团地推断活动地", () => {
  assert.equal(citySelection("?city=深圳市", ["深圳"], normalize), "深圳");
  for (const query of [
    "",
    "?city=深圳&city=广州",
    "?city=<script>",
    "?city=未知",
  ])
    assert.equal(citySelection(query, ["深圳"], normalize), null);
  assert.deepEqual(
    cityGroups(
      [
        {
          id: "g1",
          isActive: true,
          activity: { city: null },
          founding: { city: "深圳" },
        },
        { id: "g2", isActive: false, activity: { city: "深圳" } },
        { id: "g3", isActive: true, activity: { city: "深圳市" } },
      ],
      "深圳",
      normalize,
      "active",
    ).map((item) => item.id),
    ["g3"],
  );
});
test("城市单团统计不纳入事务所和企划账号，同时保留已解散团体", () => {
  const rows = ["事务所账号", "企划账号", "已解散", "确认存续"].map(
    (status, index) => ({
      id: "g" + index,
      status,
      isActive: index === 0 || index === 3,
      activity: { city: "上海市" },
    }),
  );
  assert.deepEqual(cityGroups(rows, "上海", normalize), [rows[2], rows[3]]);
  assert.deepEqual(cityGroups(rows, "上海", normalize, "active"), [rows[3]]);
  assert.deepEqual(cityGroups(rows, "上海", normalize, "historical"), [
    rows[2],
  ]);
});
test("历史团体的主要活动城市可以访问，历史记录与存续名单分开", () => {
  const groups = [
    {
      id: "g1",
      isActive: false,
      activity: { city: "太原市" },
      founding: { city: "大同" },
    },
    { id: "g2", isActive: false, activity: { city: "吉林" } },
    { id: "g3", isActive: true, activity: { city: "吉林市" } },
  ];
  const known = knownCityNames(groups, [{ city: "深圳市" }]);
  assert.deepEqual(new Set(known), new Set(["太原", "吉林", "深圳"]));
  assert.equal(citySelection("?city=太原", known, normalize), "太原");
  assert.deepEqual(cityGroups(groups, "太原", normalize), [groups[0]]);
  assert.deepEqual(cityGroups(groups, "太原", normalize, "active"), []);
  assert.deepEqual(cityGroups(groups, "吉林", normalize), [
    groups[1],
    groups[2],
  ]);
  assert.deepEqual(cityGroups(groups, "吉林", normalize, "active"), [
    groups[2],
  ]);
  assert.equal(cityGroupStatus(""), "all");
  assert.equal(cityGroupStatus("?status=active"), "active");
  assert.equal(cityGroupStatus("?status=active&status=active"), "all");
  assert.deepEqual(knownCityNames([], [{ city: "深圳市" }], ["揭阳市"]), [
    "揭阳",
    "深圳",
  ]);
  assert.deepEqual(cityGroups(groups, "深圳", normalize), []);
  assert.deepEqual(cityGroups(groups, "吉林", normalize, "historical"), [
    groups[1],
  ]);
});

test("相关活动按稳定团体 ID/城市/演出取并集，保留取消延期并跨日排除历史", () => {
  const preferences = {
    group: ["g1"],
    city: ["深圳"],
    event: ["e3"],
    activeCity: null,
    version: 1,
  };
  const rows = [
    event("e1", { date: "2026-09-18" }),
    event("e2", { status: "cancelled" }),
    event("e3", { city: null, status: "postponed" }),
    event("e4", { city: null, performers: [{ groupId: "g1", name: "未知" }] }),
    event("e5", { city: null, performers: [{ groupId: null, name: "g1" }] }),
  ];
  assert.deepEqual(
    followedEvents(rows, preferences, "2026-09-19", normalize).map(
      (item) => item.id,
    ),
    ["e2", "e3", "e4"],
  );
  assert.deepEqual(
    followedEvents(
      rows,
      { ...preferences, group: [], city: [], event: [] },
      "2026-09-19",
      normalize,
    ),
    [],
  );
});
test("当日已归档和跨日历史并存时不把整天写成已结束", () => {
  const show = event("e-today", { startsAt: "12:00", endsAt: "14:00" });
  const earlier = event("e-earlier", { date: "2026-09-18" });
  for (const now of [
    "2026-09-19T14:00:00+08:00",
    "2026-09-19T23:59:59.999+08:00",
  ]) {
    for (const list of [[show], [earlier, show]]) {
      const text = archiveNotice(list, new Date(now));
      assert.match(text, /原定时段已过.*不代表实际举办/);
      assert.doesNotMatch(text, /日期已过|日期已结束|没有活动/);
    }
  }
  assert.match(
    archiveNotice([show], new Date("2026-09-20T00:00:00+08:00")),
    /原定日期已过/,
  );
});

test("只剩历史的关注页按稳定编号、规范城市和单场并集识别新版，排除同名团与常看城市", () => {
  const now = new Date("2026-12-28T00:00:00+08:00");
  const history = event("e-past", {
    date: "2026-12-27",
    performers: [{ groupId: "g173", name: "甲" }],
  });
  const original = event("e-wuhan", {
    date: "2026-12-31",
    city: "武汉",
    performers: [{ groupId: "g001", name: "乙" }],
  });
  const moved = {
    ...original,
    status: "scheduled",
    title: "仅本机可见",
    notes: "本机说明",
    city: "厦门市",
    province: null,
    venue: null,
    address: null,
    opensAt: null,
    endsAt: null,
    performers: [
      { groupId: "g173", name: "甲" },
      { groupId: null, name: "g999" },
    ],
  };
  const events = [history, original];
  const version = now.getTime() - 1;
  const follow = { group: [], city: [], event: [], activeCity: "厦门" };
  for (const [patch, incoming, hidden] of [
    [{ group: ["g173"] }, true, 0],
    [{ city: ["厦门"] }, true, 0],
    [{ group: ["g173"], city: ["厦门"] }, true, 0],
    [{ city: ["武汉"] }, false, 1],
    [{ event: [original.id], group: ["g173"] }, false, 1],
    [{ event: ["e-past"] }, false, 0],
    [{ group: ["g999"] }, false, 0],
    [{}, false, 0],
  ]) {
    const followed = { ...follow, ...patch };
    const raw = JSON.stringify({
      version: 2,
      trips: [snapshot(moved, version + 1)],
    });
    const store = createTrips({ getItem: () => raw }, version);
    assert.equal(store.mode(), "persistent");
    const state = agendaVersions(store, events, { followed }, now, "upcoming");
    const selection = visibleSchedule(
      followedEvents(events, followed, now, normalize),
      state.stale,
    );
    assert.equal(state.incoming, incoming);
    assert.equal(selection.hidden, hidden);
    assert.equal(selection.total, hidden);
    assert.deepEqual(selection.visible, []);
    assert.doesNotMatch(JSON.stringify(state), /仅本机可见|本机说明/);
  }
});

test("可信场馆须同时有地址与合格来源，按最近记录去重但不猜测营业", () => {
  const venue = {
    venue: "现场",
    address: "测试路 1 号",
    sources: [{ kind: "venue" }],
  };
  const records = [
    event("old", { ...venue, date: "2020-01-01" }),
    event("new", venue),
    event("missing", { ...venue, address: null }),
    event("wiki", { ...venue, venue: "仅百科", sources: [{ kind: "wiki" }] }),
  ];
  assert.deepEqual(
    cityVenues(records).map((item) => item.event.id),
    ["new"],
  );
});

// 用同一套合成原文核验演出、城市场馆、关注和行程的实际视图，不读公开演出资料。
test("开演、结束与场馆来源各自采用本场核验依据", async (t) => {
  const stamp = "2026-09-18T04:00:00Z";
  const shows = ["ticketing", "organizer", "venue"].map((kind) =>
    event("e-" + kind, {
      title: "合成活动",
      province: "广东省",
      status: "scheduled",
      startsAt: "12:00",
      endsAt: "14:00",
      opensAt: "11:00",
      venue: "测试场馆",
      address: "测试路 1 号",
      poster: null,
      notes: "",
      sources: [
        {
          kind,
          label: "原文",
          url: "https://example.org/" + kind,
          publisher: "测试",
          observedAt: stamp,
        },
      ],
    }),
  );
  const [ticket, official, venue] = shows;
  const proof = {
    schemaVersion: "idol-event-verifications-v1",
    updatedAt: stamp,
    coverage: "partial",
    records: shows.map((show) => {
      const { url, publisher, kind } = show.sources[0];
      const confirmed = VERIFICATION_FIELDS.filter(
        (field) => show !== ticket || field !== "endsAt",
      );
      return {
        eventId: show.id,
        snapshot: eventVerificationSnapshot(show),
        checkedAt: stamp,
        verifiedAt: stamp,
        outcome: "verified",
        summary: "合成核验",
        changes: [],
        fields: Object.fromEntries(
          VERIFICATION_FIELDS.map((field) => [
            field,
            confirmed.includes(field) ? "verified" : "unverified",
          ]),
        ),
        evidence: [
          {
            url,
            publisher,
            role: kind,
            observedAt: stamp,
            result: "read",
            fields: confirmed,
            note: "合成来源",
          },
        ],
      };
    }),
  };
  const result = validateEventVerificationDataset(proof, shows);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
      export {eventEntry} from "./src/events/page";
      export {eventRow} from "./src/city/views";
      export {cityVenueList} from "./src/city/page";
      export {watchStaleTrips} from "./src/favorites/trip";
      export {renderTrip,mountTripReview} from "./src/favorites/tripView";`,
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    loader: { ".json": "empty" },
    plugins: [
      {
        name: "synthetic-verification",
        setup(builder) {
          builder.onLoad({ filter: /event-verifications\.v1\.json$/ }, () => ({
            loader: "json",
            contents: JSON.stringify(proof),
          }));
        },
      },
    ],
  });
  const views = await import(
    "data:text/javascript;base64," +
      Buffer.from(bundle.outputFiles[0].contents).toString("base64")
  );
  const at = (time) => new Date(ticket.date + "T" + time + "+08:00");
  class Element extends globalThis.EventTarget {
    dataset = {};
    children = [];
    classList = { toggle() {} };
    append(...items) {
      for (const item of items)
        if (item instanceof Element) item.parentElement = this;
      this.children.push(...items);
    }
    prepend(...items) {
      this.children.unshift(...items);
    }
    replaceChildren(...items) {
      this.children = items;
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    querySelector(selector) {
      assert.equal(selector, "#trip-output-text");
      return all(this).find((item) => item.id === "trip-output-text") ?? null;
    }
    querySelectorAll() {
      return [];
    }
    before() {}
    get childElementCount() {
      return this.children.length;
    }
  }
  const nodes = new Map();
  const field = (id) => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const all = (node) =>
    typeof node === "string" ? [node] : [node, ...node.children.flatMap(all)];
  const text = (node) =>
    all(node)
      .map((part) => (typeof part === "string" ? part : part.textContent))
      .join("");
  globalThis.document = Object.assign(new globalThis.EventTarget(), {
    visibilityState: "visible",
    createElement: () => new Element(),
    getElementById: field,
  });
  t.after(() => {
    delete globalThis.document;
  });
  await t.test(
    "从原定开演到结束前只提示一次，结束字段单独待核，用户仍可主动操作",
    () => {
      for (const show of [ticket, official]) {
        const record = proof.records.find((item) => item.eventId === show.id);
        for (const time of [
          "11:59:59.999",
          "12:00:00",
          "13:59:59.999",
          "14:00:00",
        ]) {
          const now = at(time);
          const within = now >= at("12:00:00") && now < at("14:00:00");
          const [row] = reviewTrips(
            [snapshot(show, 1)],
            shows,
            [],
            now,
            1,
          ).rows;
          for (const card of [
            views.eventEntry(show, now, record),
            views.eventRow(show, show.date, shows, now),
            views.renderTrip(row, now, record),
          ]) {
            const copy = text(card);
            assert.equal(
              copy.split("能否入场请向主办方核实").length - 1,
              Number(within),
              copy,
            );
            if (within) {
              assert.match(copy, /原定时段内/u);
              assert.doesNotMatch(copy, /计划举行|近 48 小时|正在演出/u);
              assert.match(
                copy,
                show === ticket
                  ? /原定 14:00（尚未核实） 结束/u
                  : /原定 14:00 结束/u,
              );
              assert.ok(
                all(card).some((node) => node.dataset?.tripId === show.id),
              );
            }
          }
          assert.equal(canAddTrip(show, now), now < at("14:00:00"));
        }
      }
    },
  );
  await t.test("取消、延期、待确认、未知结束和过期快照互不覆盖", () => {
    const now = at("13:59:59.999");
    const stale = proof.records[1];
    for (const status of [
      "cancelled",
      "postponed",
      "unconfirmed",
      "scheduled",
    ]) {
      const show = {
        ...official,
        status,
        endsAt: status === "scheduled" ? null : "14:00",
      };
      const [row] = reviewTrips([snapshot(show, 1)], [show], [], now, 1).rows;
      for (const card of [
        views.eventEntry(show, now),
        views.eventRow(show, show.date, [show], now),
        views.renderTrip(row, now),
      ]) {
        const copy = text(card);
        if (status === "scheduled")
          assert.match(copy, /结束时间未知.*请向主办方核实/u);
        else if (status === "unconfirmed") assert.match(copy, /待确认/u);
        else assert.doesNotMatch(copy, /已到原定开演时间|原定时段内|入场待核/u);
      }
    }
    const later = { ...official, endsAt: "15:00" };
    assert.match(
      text(views.eventEntry(later, now, stale)),
      /原定 15:00（尚未核实）/u,
    );
    const [blocked] = reviewTrips(
      [snapshot(official, 1)],
      shows,
      [],
      now,
      1,
      new Set([official.id]),
    ).rows;
    assert.doesNotMatch(
      text(views.renderTrip(blocked, now, stale)),
      /14:00|原定时段内|能否入场/u,
    );
    const old = {
      ...snapshot(official, 1),
      status: "postponed",
      dataTime: null,
    };
    const legacy = views.renderTrip(
      { ...blocked, saved: old },
      now,
      stale,
      official,
    );
    assert.match(text(legacy), /原定 14:00 结束.*核实.*更新旧记录/u);
  });
  await t.test(
    "行程板跨越开演点转入待核实，休眠恢复后从已过时段撤下入场提示",
    (clock) => {
      clock.mock.timers.enable({
        apis: ["Date", "setTimeout"],
        now: at("11:59:59.999").getTime(),
      });
      const raw = JSON.stringify({
        version: 2,
        trips: [snapshot(official, 1)],
      });
      const store = createTrips({ getItem: () => raw }, 1);
      globalThis.HTMLButtonElement = class {};
      globalThis.window = Object.assign(new globalThis.EventTarget(), {
        idolTripState: { store },
        setTimeout,
        clearTimeout,
      });
      clock.after(() => {
        delete globalThis.window;
        delete globalThis.HTMLButtonElement;
      });
      views.mountTripReview(shows, {
        read: () => ({ group: [] }),
        subscribe() {},
      });
      const stop = views.watchStaleTrips(shows, () => store.refresh());
      const board = field("trip-board");
      const output = board.querySelector("#trip-output-text");
      assert.equal(output?.readOnly, true);
      assert.equal(output.parentElement.hidden, true);
      const group = () =>
        all(board).find((node) => node.dataset?.tripGroup)?.dataset.tripGroup;
      try {
        assert.equal(group(), "soon");
        clock.mock.timers.tick(1);
        assert.equal(group(), "pending");
        assert.match(text(board), /原定 14:00 结束。能否入场请向主办方核实/u);
        assert.doesNotMatch(text(board), /计划举行|近 48 小时/u);
        document.visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        clock.mock.timers.tick(7200000);
        document.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        assert.equal(group(), "ended");
        assert.doesNotMatch(text(board), /能否入场|原定时段内/u);
      } finally {
        stop();
      }
    },
  );
  await t.test(
    "可导航的票务地址不等于场馆来源，版本冲突只解释实际隐藏的合格记录",
    () => {
      const venues = (rows, hidden = []) =>
        views.cityVenueList(rows, shows, new Set(hidden));
      const limited = venues([ticket]);
      assert.equal(limited.records.length, 0);
      assert.match(limited.empty, /缺少官方、主办方或场馆来源/u);
      assert.doesNotMatch(limited.empty, /版本/u);
      assert.equal(venues([official], [ticket.id]).records.length, 1);
      assert.match(venues([official], [official.id]).empty, /版本待核/u);
      assert.match(
        venues([ticket, official], [official.id]).empty,
        /版本待核.*缺少官方/u,
      );
      assert.deepEqual(
        venues([official, venue], [official.id]).records.map(
          (row) => row.event.id,
        ),
        [venue.id],
      );
      assert.doesNotMatch(
        venues([{ ...official, address: "别处" }]).empty,
        /版本待核|已有核验/u,
      );
    },
  );
});

test("城市场馆纠错只带入同版已核地址，版本涵盖日期、状态和实际来源", () => {
  const id = "e-city-1",
    other = "e-city-2",
    stamp = "1".repeat(64);
  const raw = '<ul data-verified-venues="v1:' + id + "." + stamp + '">';
  const proof = venueEvidenceFromIndex(raw);
  assert.deepEqual(proof, { [id]: stamp });
  assert.equal(venueEvidenceFromIndex("<ul>"), undefined);
  assert.equal(venueEvidenceFromIndex(raw + raw), undefined);
  assert.equal(
    venueEvidenceFromIndex(raw.replace(stamp, "x".repeat(64))),
    undefined,
  );
  assert.deepEqual(
    venueEvidenceFromIndex('<ul data-verified-venues="v1:">'),
    {},
  );
  const reference = { kind: "city", id: "深圳", field: "venues" };
  const source = { kind: "venue", url: "https://venue.invalid/1" };
  const input = {
    groups: [],
    updatedAt: "2026-12-13",
    archiveDate: "2026-01-01",
    events: [
      event(id, {
        venue: "一号馆",
        address: "新址",
        status: "scheduled",
        sources: [source],
      }),
      event(other, {
        venue: "二号馆",
        address: "未核址",
        status: "scheduled",
        sources: [source],
      }),
    ],
  };
  const get = (fields, venueEvidence = proof) =>
    resolveField(reference, {
      ...input,
      venueEvidence,
      events: [{ ...input.events[0], ...fields }, input.events[1]],
    });
  assert.equal(resolveField(reference, input), null);
  const base = get({});
  assert.equal(base.snapshot.before, "一号馆 · 新址");
  assert.equal(get({ status: "cancelled" }).snapshot.before, null);
  assert.equal(get({ status: "postponed" }).snapshot.before, null);
  assert.equal(get({}, {}).snapshot.before, null);
  for (const sample of [
    get({ status: "cancelled" }),
    get({ date: "2026-12-31" }),
    get({}, {}),
    get({}, { [id]: "2".repeat(64) }),
  ])
    assert.notEqual(sample.material, base.material);
});
