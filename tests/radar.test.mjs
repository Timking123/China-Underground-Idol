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
      export * from "./src/events/comparison";
      export {createPreferences} from "./src/preferences/model";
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

function restoreWindowAfter(t) {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "window", old);
    else delete globalThis.window;
  });
}

function calendarRadar(history, preferences, refresh = () => {}) {
  globalThis.window = Object.assign(new globalThis.EventTarget(), {
    history,
    idolPreferences: preferences,
  });
  return api.createRadar(refresh, () => {});
}

test("关注清空或换团无论先通知还是先下载，反复导出和恢复历史均不能跳过核对", (t) => {
  restoreWindowAfter(t);
  const choices = { group: ["g032", "g362"], city: [], event: [] };
  const raw = (group) =>
    JSON.stringify({ ...choices, group, version: 1, activeCity: null });
  for (const notify of [true, false])
    for (const group of [[], ["g362"]]) {
      let disk = raw(["g032"]);
      const preferences = api.createPreferences(choices, {
        getItem: () => disk,
      });
      let renders = 0;
      const history = {
        state: { followedOnly: true, followedScope: ["g032"] },
        replaceState(state) {
          this.state = state;
        },
      };
      const radar = calendarRadar(history, preferences, () => renders++);
      assert.equal(radar.changedBeforeExport(), false);
      disk = group.length ? raw(group) : null;
      if (notify) preferences.refresh();
      for (let i = 0; i < 3; i++) {
        assert.equal(radar.changedBeforeExport(), true);
        radar.restore();
        assert.equal(radar.reviewRequired, true);
        assert.equal(radar.only, Boolean(group.length));
      }
      assert.equal(renders, 1);
      assert.deepEqual(history.state, {
        followedOnly: Boolean(group.length),
        followedReview: true,
        followedScope: null,
      });
      // 确认点击与第二次盘面变化相撞，必须先展示新的范围。
      disk = raw(["g032"]);
      assert.equal(radar.confirmScope(), false);
      assert.equal(radar.changedBeforeExport(), true);
      assert.equal(renders, 2);
      assert.equal(radar.confirmScope(), true);
      assert.equal(radar.changedBeforeExport(), false);
      assert.equal(history.state.followedReview, false);
      radar.clear();
      disk = null;
      preferences.refresh();
      assert.equal(radar.changedBeforeExport(), false);
      history.state = { followedOnly: true };
      radar.restore();
      assert.equal(radar.only, false);
      assert.equal(radar.changedBeforeExport(), true);
    }
});

test("缺少范围的旧历史条目和重复团号不能当成已核对的多团筛选", (t) => {
  restoreWindowAfter(t);
  const current = { group: ["g032", "g362"], event: [], city: [] };
  for (const followedScope of [undefined, null, ["g032", "g032"]]) {
    const history = { state: { followedOnly: true, followedScope } };
    const radar = calendarRadar(
      history,
      api.createPreferences(current, {
        getItem: () =>
          JSON.stringify({ ...current, version: 1, activeCity: null }),
      }),
    );
    assert.equal(radar.only, true);
    assert.equal(radar.changedBeforeExport(), true);
  }
});

test("后退、前进和页面缓存恢复按团号集合核对，恢复前是否收到通知不影响结果", (t) => {
  restoreWindowAfter(t);
  const catalog = { group: ["g032", "g362", "g409"], city: [], event: [] };
  const raw = (group) =>
    JSON.stringify({ ...catalog, version: 1, activeCity: null, group });
  for (const [before, after, blocked] of [
    [["g032"], ["g362"], true],
    [["g032", "g362"], ["g032", "g409"], true],
    [["g032"], ["g032", "g362"], true],
    [["g032", "g362"], ["g362"], true],
    [["g032"], [], true],
    [["g032"], ["g032"], false],
    [["g032", "g362"], ["g362", "g032"], false],
    [[], ["g032"], false],
  ])
    for (const cached of [true, false])
      for (const notify of [true, false]) {
        let disk = raw(before);
        const store = api.createPreferences(catalog, { getItem: () => disk });
        const history = {
          state: { followedOnly: before.length > 0, followedScope: before },
          replaceState(next) {
            this.state = next;
          },
        };
        const radar = calendarRadar(history, store);
        const selected = radar.historyFlags();
        radar.clear();
        const all = radar.historyFlags();
        history.state = all;
        disk = raw(after);
        if (notify) store.refresh();
        history.state = selected;
        if (cached)
          globalThis.window.dispatchEvent(
            Object.assign(new Event("pageshow"), { persisted: true }),
          );
        else radar.restore();
        assert.equal(radar.reviewRequired, blocked);
        assert.equal(radar.only, !!before.length && !!after.length);
        assert.equal(radar.changedBeforeExport(), blocked);
        assert.equal(radar.changedBeforeExport(), blocked);
        assert.deepEqual(store.read().group, after);
        if (blocked) assert.equal(radar.confirmScope(), true);
        const approved = history.state;
        history.state = all;
        radar.restore();
        assert.equal(radar.only, false);
        history.state = approved;
        radar.restore();
        assert.equal(radar.changedBeforeExport(), false);
      }
});

test("选场先比较清单里同日的前后两场，不跳过待核时间，不用两次开演的时差", () => {
  const early = { ...first, id: "e-early", startsAt: "11:00", endsAt: "12:00" };
  const late = { ...second, id: "e-late", startsAt: "21:00" };
  const middle = { ...second, id: "e-mid", startsAt: "16:00", endsAt: null };
  const saved = [second, early, late, first];
  const rows = review(saved);
  const index = new Map(records).set(middle.id, {
    ...records.get(second.id),
    eventId: middle.id,
    snapshot: api.eventVerificationSnapshot(middle),
  });
  const mismatched = new Map(index).set(middle.id, records.get(second.id));
  assert.doesNotMatch(
    api.comparisons(middle, rows, mismatched)[0].text,
    /分钟/u,
  );
  const result = api.comparisons(middle, rows, index);
  const neighbors = result.filter((item) =>
    /^(?:上一场|下一场)/u.test(item.text),
  );
  assert.deepEqual(
    neighbors.map((item) => item.other.id),
    [second.id, first.id],
  );
  assert.match(neighbors[1].text, /上一场.*跨区.*40 分钟/u);
  assert.match(neighbors[0].text, /下一场.*前场结束时间待核/u);
  assert.doesNotMatch(neighbors[0].text, /分钟/u);
  assert.deepEqual(
    api.comparisons(middle, review([...saved, middle]), index),
    result,
  );
  const missing = { ...early, startsAt: null, endsAt: null };
  const more = api.comparisons(
    middle,
    review([...saved.slice(2), missing, second]),
    index,
  );
  assert.match(
    more.find((item) => item.other.id === missing.id).text,
    /同日.*开演时间待核/u,
  );
  const blocked = new Set([first.id]);
  const ignored = [
    first,
    { ...early, status: "postponed" },
    { ...late, status: "cancelled" },
  ];
  assert.equal(
    api.sameDayPlan(
      ignored.map((e) => api.snapshot(e)),
      ignored,
      now,
      0,
      blocked,
    ).size,
    0,
  );
});

test("选场只在匹配且已核的时段上给间隔，跨城、开演相同、零间隔、重叠及已到场次各自处理", () => {
  const compare = (patch = {}, field, change = {}) => {
    const prior = { ...first, ...patch };
    const record = records.get(first.id);
    const checked = new Map(records).set(first.id, {
      ...record,
      snapshot: api.eventVerificationSnapshot(prior),
      fields: { ...record.fields, ...(field ? { [field]: "unverified" } : {}) },
    });
    const rows = api.sameDayPlan(
      [api.snapshot({ ...prior, ...change })],
      [prior],
      now,
      0,
      new Set(),
    );
    return api.comparisons(second, rows.get(first.date), checked)[0].text;
  };
  assert.match(compare(), /190 分钟/u);
  for (const field of [
    "endsAt",
    "startsAt",
    "address",
    "date",
    "status",
    "venue",
  ])
    assert.doesNotMatch(compare({}, field), /分钟/u);
  assert.match(compare({ endsAt: second.startsAt }), /没有换场间隔/u);
  for (const field of ["date", "status"]) {
    const notice = field === "date" ? "日期待核" : "举行安排待核";
    for (const [time, risk] of [
      [second.startsAt, "没有换场间隔"],
      ["19:00", "重叠"],
    ]) {
      const text = compare({ endsAt: time }, field);
      assert.ok(
        text.includes(notice) && text.indexOf(notice) < text.indexOf(risk),
        text,
      );
      assert.doesNotMatch(text, /分钟/u);
    }
  }
  assert.match(compare({ endsAt: "19:00" }), /重叠/u);
  assert.match(
    compare({ startsAt: second.startsAt, endsAt: "19:00" }),
    /开演时间相同/u,
  );
  assert.match(compare({ city: "北京", province: "北京" }), /跨城.*核对交通/u);
  assert.match(compare({ venue: second.venue }), /同名场馆.*跨区/u);
  for (const prefix of [
    "上海",
    "上海市",
    "上海 / ",
    "上海市　",
    "上海市、上海市",
  ]) {
    const same = compare({
      venue: second.venue,
      address: prefix + second.address,
    });
    assert.doesNotMatch(same, /跨区|地址不同/u);
  }
  assert.doesNotMatch(
    compare({ address: "上海黄浦区南京西路新世界城12楼" }),
    /跨区/u,
  );
  assert.match(
    compare({ address: "上海市黄浦区南京西路新世界城12楼" }),
    /跨区/u,
  );
  assert.doesNotMatch(compare({ address: "春日小区一号楼" }), /跨区/u);
  assert.match(compare({}, "endsAt"), /前场结束时间待核/u);
  assert.match(compare({}, undefined, { venue: "旧馆" }), /行程有变化/u);
  const started = { ...first, endsAt: null };
  const after = new Date("2026-12-26T15:20:00+08:00");
  assert.equal(
    api.sameDayPlan([api.snapshot(first)], [first], after, 0, new Set()).size,
    0,
  );
  assert.ok(
    api
      .sameDayPlan([api.snapshot(started)], [started], after, 0, new Set())
      .has(first.date),
  );
});

test("同日中间短场留出25分钟，仍优先显示更早的长场重叠和非邻场开演待核风险", () => {
  const a = { ...first, startsAt: "14:30", endsAt: "18:30" };
  const b = { ...first, id: "e-short", startsAt: "15:30", endsAt: "17:00" };
  const c = { ...second, startsAt: "17:25" };
  const early = {
    ...first,
    id: "e-unchecked",
    startsAt: "14:15",
    endsAt: "14:25",
  };
  const missing = { ...early, id: "e-missing", startsAt: null, endsAt: null };
  const safe = { ...early, id: "e-safe" };
  const plan = [safe, early, missing, a, b];
  const index = new Map(
    [...plan, c].map((e) => [
      e.id,
      {
        ...records.get(first.id),
        eventId: e.id,
        snapshot: api.eventVerificationSnapshot(e),
        fields: {
          ...records.get(first.id).fields,
          ...(e === early ? { startsAt: "unverified" } : {}),
        },
      },
    ]),
  );
  const compare = (rows) => api.comparisons(c, review(rows), index);
  const result = compare(plan);
  assert.equal(result.length, 4);
  assert.equal(result[0].other.id, a.id);
  assert.match(result[0].text, /重叠/u);
  for (const row of [early, missing])
    assert.match(
      result.find((item) => item.other.id === row.id).text,
      /开演时间待核/u,
    );
  assert.match(result.at(-1).text, /上一场.*25 分钟/u);
  assert.deepEqual(compare([...plan, c]), result);
});

test("已核实同日跨馆才生成两端明确的路线，地址和场馆用参数传递", () => {
  const [a, b] = review([second, first]);
  const trip = api.transferBetween(a, b, records, now);
  assert.equal(trip.fromId, first.id);
  assert.ok(trip.places.includes(first.venue));
  assert.ok(trip.places.includes(second.city + " " + second.venue));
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

function transfer(start, end) {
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
}

test("跨馆比较共用两端的行政区，省市省略、同址异名与地域矛盾不指路", () => {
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

test("地址各级前缀与分隔符交叉组合，同址或只剩标点时两个方向都不指路", () => {
  const errors = [];
  const check = (left, right, expected = false) => {
    for (const [a, b] of [
      [left, right],
      [right, left],
    ])
      if (Boolean(transfer({ address: a }, { address: b })) !== expected)
        errors.push([a, b, expected]);
  };
  for (const sep of [
    "",
    "，",
    " / ",
    "、",
    "：",
    " · — ",
    "\u200b|",
    "。；（",
  ]) {
    for (const prefix of [
      "合肥市",
      "合肥",
      "安徽省" + sep + "合肥市",
      "安徽" + sep + "合肥",
    ]) {
      for (const street of [
        "合成路一号",
        "合肥路一号",
        "安徽路一号",
        "合肥东路１号",
        "市府路二号",
      ]) {
        const full = prefix + sep + street;
        check(full, street);
        check(full, "合肥市" + street.normalize("NFKC"));
        check(full, street.replace(/[一二１]号/u, "三号"), true);
      }
      check(prefix + sep, "合成路二号");
    }
  }
  for (const short of [
    "，。",
    "合肥市，—…",
    "安徽省：合肥市 /",
    "安徽省合肥市📍",
    "安徽省，合肥市，合肥市，",
    "安徽省 / 芜湖市，合成路三号",
    "合肥市，1",
    "合肥市，1号",
    "合肥市，一号",
    "合肥市，待定",
  ]) {
    check(short, "合成路二号");
  }
  check("合肥，东路一号", "安徽省合肥市东路一号");
  check("安徽省合肥市市府路二号", "合肥市府路二号");
  assert.equal(errors.length, 0, JSON.stringify(errors.slice(0, 5)));
});

test("直辖市与自治区的层级写法不同，仍区分同名路和不同门牌", () => {
  for (const [province, city] of [
    ["上海市", "上海"],
    ["广西壮族自治区", "南宁"],
    ["内蒙古自治区", "呼和浩特"],
  ]) {
    for (const name of new Set([
      city,
      province.replace(/(?:壮族自治区|自治区|市)$/u, ""),
    ])) {
      const base = { province, city };
      const start = {
        ...base,
        address: province + "，" + city + "市 / " + name + "路一号",
      };
      const end = { ...base, province: null, address: name + "路一号" };
      assert.equal(transfer(start, end), undefined);
      assert.ok(transfer(start, { ...end, address: name + "路二号" }));
    }
  }
});

test("与省市同名的道路和不同门牌仍能指路，传给地图的地址保留核实原文", () => {
  for (const [from, to] of [
    ["合肥路一号", "安徽路一号"],
    ["安徽省，合肥市·合肥路１号", "合肥市，合肥路２号"],
    ["合肥市，合肥东路１号", "合肥西路１号"],
    ["安徽省 / 合肥市：市府路一号", "合肥市市府路二号"],
    ["合成路１－２号", "合成路１２号"],
  ]) {
    const trip = transfer({ address: from }, { address: to });
    assert.ok(trip, from + " → " + to);
    const params = new URL(trip.route).searchParams;
    assert.equal(params.get("origin"), "合肥市 " + from + " 甲馆");
    assert.equal(params.get("destination"), "合肥 " + to + " 乙馆");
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
