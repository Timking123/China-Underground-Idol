import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildGroupCatalog } from "../scripts/groupCatalog.mjs";
import {
  readCurrentReview,
  reviewedDirectory,
} from "../scripts/reviewedGroups.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = async (name) =>
  readFile(new URL("../" + name, import.meta.url), "utf8");
const base = JSON.parse(
  (await read("data.js"))
    .split(/^[^=]*=/u)[1]
    .trim()
    .replace(/;$/u, ""),
).groups;
const catalog = await buildGroupCatalog(root, { through: "regional" });
const { groups } = catalog;
const current = await readCurrentReview(root, "regional");
const events = JSON.parse(await read("data/events.v1.json")).events;
const { outputFiles } = await build({
  stdin: {
    contents:
      'export * from "./src/groups/model.ts";export * from "./src/catalog/model.ts";export {parseGeographySearch} from "./src/geography/page.ts";export {buildGeographyModel, GEOGRAPHY_DATA} from "./src/geography/model.ts";',
    resolveDir: root,
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const m = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);
const all = { ...m.defaultCatalogFilters(), status: "all" };
const matches = (q, params = {}) =>
  m.filterCatalogGroups(groups, { ...all, ...params, q }).map((x) => x.id);
const get = (id) => groups.find((v) => v.id === id);

test("深圳六团按名与惯用写法各自命中，筹备与已披露预告保留区别", () => {
  for (const [name, id] of Object.entries({
    心象: "g153",
    "@youmyyoumyofficial": "g488",
    "@绯奏花铃official": "g490",
    永续心跳EternalHeartbeat: "g491",
    绘梦青空: "g487",
    "youMY youmy": "g488",
    虚像谬论: "g489",
    绯奏花铃: "g490",
    永续心跳: "g491",
    午前4时: "g136",
    青苔法则: "g141",
    MiracleTrip奇迹之旅: "g509",
  })) {
    assert.deepEqual(matches(name), [id], name);
    if (!["g136", "g141", "g509"].includes(id))
      assert.deepEqual(matches(name, { city: ["深圳"] }), [id], name);
  }
  assert.equal(get("g490").status, "已公布初披露");
  assert.deepEqual(matches("绯奏花铃", { status: "active" }), []);
  assert.equal(get("g532").status, "筹备中");
  assert.deepEqual(matches("心之引力"), ["g528"]);
  assert.deepEqual(matches("StarFairy"), ["g345", "g501"]);
  assert.notEqual(get("g345").officialUrl, get("g501").officialUrl);
  assert.equal(get("g125").status, "暂停活动");
  assert.equal(get("g168").status, "近况待核");
  for (const id of ["g125", "g168"]) assert.equal(get(id).isActive, false);
});
test("补查潮汕及香港演出，归属、原体制及跨城记录不虚增在演数", () => {
  for (const [q, id] of [
    ["风铃星愿", "g174"],
    ["Kuro Diamond", "g689"],
    ["ChuChuDoki", "g690"],
    ["DeviLapin", "g691"],
    ["宇宙平行线", "g692"],
    ["ラズベリーモンスター", "g695"],
    ["#51NK", "g697"],
    ["不思议轨迹", "g698"],
    ["Dystopia_Official", "g699"],
  ])
    assert.deepEqual(matches(q), [id], q);
  assert.equal(get("g689").activity.city, "汕头市");
  assert.equal(get("g690").status, "暂停活动");
  assert.equal(get("g691").status, "原体制已结束");
  assert.equal(get("g699").status, "已解散");
  assert.equal(get("g698").activity.city, "香港");
  assert.equal(get("g698").officialUrl, "https://weibo.com/u/7397390117");
  assert.ok(
    groups
      .filter(
        (g) => Number(g.id.slice(1)) >= 689 && Number(g.id.slice(1)) <= 700,
      )
      .every((g) => !g.isActive),
  );
  assert.ok(
    m
      .otherLocalGroups(groups, { ...all, city: ["广州市"] })
      .some((g) => g.id === "g690"),
  );
  assert.ok(
    !m
      .otherLocalGroups(groups, { ...all, city: ["珠海市"] })
      .some((g) => g.id === "g698"),
  );
});

test("省市、湾区和跨城单列，地址栏往返不增减本地团数", () => {
  const expected = {
    广东全省: [200, 98],
    深圳: [26, 12],
    广州: [163, 82],
    珠海: [4, 2],
    香港: [163, 92],
    澳门: [2, 2],
    粤港澳: [365, 192],
    大湾区: [360, 190],
  };
  const presets = m.directoryShortcuts(groups);
  assert.equal(presets.length, Object.keys(expected).length);
  for (const p of presets) {
    const query = m.applyGroupShortcut(m.defaultCatalogFilters(), p);
    const link = m.prepareGroupListSubmission(query, "archive", catalog);
    assert.ok(link.valid, p.label);
    const parsed = m.parseGroupListSearch(link.search, catalog);
    assert.equal(parsed.ignored, false, p.label);
    assert.ok(m.matchesGroupShortcut(parsed.filters, p));
    const selected = m.filterCatalogGroups(groups, parsed.filters);
    assert.deepEqual(
      [selected.length, selected.filter((g) => g.isActive).length],
      expected[p.label],
      p.label,
    );
    assert.equal(new Set(selected.map((g) => g.id)).size, selected.length);
    if (p.label === "大湾区") {
      assert.ok(
        !selected.some((g) => !g.activity.city || g.activity.city === "汕头市"),
      );
      assert.ok(selected.some((g) => g.id === "g530"));
    }
  }
  const sz = { ...all, city: ["深圳市"] };
  const other = (x) =>
    m.otherLocalGroups(groups, { ...sz, ...x }).map((g) => g.id);
  assert.deepEqual(other({}), [
    "g134",
    "g142",
    "g143",
    "g145",
    "g149",
    "g151",
    "g154",
    "g158",
    "g161",
    "g163",
    "g167",
    "g172",
    "g494",
    "g498",
    "g502",
    "g511",
    "g517",
    "g518",
    "g526",
    "g533",
    "g534",
    "g537",
    "g550",
    "g557",
    "g558",
    "g561",
    "g564",
    "g678",
    "g679",
    "g718",
    "g737",
  ]);
  assert.deepEqual(other({ q: "ELEWINK" }), ["g494"]);
  assert.deepEqual(other({ regionRole: "founding" }), []);
  assert.deepEqual(other({ status: "active" }), [
    "g142",
    "g145",
    "g149",
    "g154",
    "g161",
    "g167",
    "g494",
    "g498",
    "g502",
    "g511",
    "g557",
    "g558",
    "g561",
  ]);
  assert.deepEqual(other({ province: ["广东"] }), []);
  assert.deepEqual(matches("ELEWINK", sz), []);
  assert.equal(get("g494").activity.city, "珠海市");
});
test("旧团冻结，新团不继承原账号观察；港澳官号及未知值不混充微博", async () => {
  assert.deepEqual(matches("永续茶会"), ["g169"]);
  assert.equal(get("g169").officialUrl, null);
  assert.equal(get("g169").followers, null);
  assert.equal(get("g491").officialUrl, "https://weibo.com/u/7900435368");
  const own = JSON.parse(
    await read("data/follower-observations.v2.json"),
  ).records.find(
    (r) =>
      r.groupId === "g491" &&
      r.uid === "7900435368" &&
      r.identityGate === "reviewed_directory",
  );
  assert.equal(
    get("g491").followers?.value ?? null,
    own?.followersValue ?? null,
  );
  assert.equal(
    get("g491").followers?.observedAt ?? null,
    own?.followersObservedAt ?? null,
  );
  for (const g of groups.filter((g) =>
    g.activity.province?.includes("特别行政区"),
  )) {
    if (!g.officialUrl || !g.officialUrl.startsWith("https://weibo.com/"))
      assert.equal(g.followers, null, g.id);
  }
  for (const g of current.regional.newGroups) {
    assert.ok(g.evidence.length >= 2, g.id);
    if (!g.profileUrl) assert.equal(get(g.id).handle, "团体官号待核");
    if (g.followers !== null)
      assert.ok(g.capturedAt <= current.regional.reviewedAt);
  }
});
test("演出保留原名单，八场补录的45项身份均正确且原名可查", () => {
  const seats = {
    "e-weibo-5379620166701777": {
      虚像谬论_IF: "g489",
      永续心跳: "g491",
      双映夏: "g493",
      Lanikai: "g530",
      YoumyYoumy: "g488",
      氧气种子: "g498",
    },
    "e-weibo-5379645660725811": {
      "梦境放映部FILMi!": "g503",
      Prismatic: "g495",
      Memomelo: "g499",
    },
    "e-weibo-5379355875738079": {
      MiracleTrip奇迹之旅: "g509",
      KiraNeko: "g506",
      Anthemusic: "g508",
      BatteriesON: "g504",
      GLACIER: "g497",
      终焉蓝星: "g112",
    },
    "e-weibo-5379002155926484": {
      伊甸边界EdenVerge: "g505",
      "梦境放映部FILMi！": "g503",
      氧气种子: "g498",
      永续心跳: "g491",
    },
    "e-weibo-5378886930272725": { "G-FO4CE": "g512", MemoMelo: "g499" },
    "e-weibo-5378638465993485": {
      Solstella: "g507",
      "Diamond%": "g127",
      GLACIER: "g497",
      终焉蓝星: "g112",
      "Re:Comi!": "g130",
      宫灯百合: "g159",
      "WINTER SOLSTICE": "g531",
    },
    "e-weibo-5378638586839515": {
      Solstella: "g507",
      终焉藍星: "g112",
      "Kawa!!um": "g496",
      "Re:Comi!": "g130",
    },
    "e-weibo-5380336900902545": {
      白夜预言: "g148",
      跃动青空: "g173",
      绘梦青空: "g487",
      天枢Polaris: "g167",
      YoumyYoumy: "g488",
      ELEWINK: "g494",
      虚像谬论: "g489",
      心象Nagare: "g153",
      LuckySpell: "g502",
      时隙TIMESLOT: "g418",
      绯奏花铃: "g490",
      UMINE: "g142",
      Anthemusic: "g508",
    },
  };
  let total = 0;
  for (const [key, rows] of Object.entries(seats)) {
    const event = events.find((e) => e.id === key);
    assert.ok(event, key);
    for (const [name, id] of Object.entries(rows)) {
      const performers = event.performers.filter((p) => p.name === name);
      assert.deepEqual(
        performers.map((p) => p.groupId),
        [id],
        key + " " + name,
      );
      assert.ok(matches(name).includes(id), name);
      total++;
    }
  }
  assert.equal(total, 45);
  const regionalIds = new Set(
    [...current.regional.edits, ...current.regional.newGroups].map((r) => r.id),
  );
  for (const event of events)
    for (const p of event.performers)
      if (regionalIds.has(p.groupId))
        assert.ok(
          matches(p.name).includes(p.groupId),
          p.name + " " + p.groupId,
        );
});
test("拦截漏项、团名重复、错绑、伪造城市、非法外链和越界数据", () => {
  const reject = (mutate) => {
    const copy = JSON.parse(JSON.stringify(current));
    const region = copy.regional;
    const row = (id) =>
      [...region.edits, ...region.newGroups].find((r) => r.id === id);
    mutate(row, region, copy);
    assert.throws(
      () => reviewedDirectory(base, copy, "current"),
      /团体增量复核失败/u,
    );
  };
  for (const tamper of [
    (_, __, c) => delete c.regional,
    (_, r) => r.edits.pop(),
    (_, r) => r.newGroups.pop(),
    (_, r) => (r.reviewedAt = "2099-01-01T00:00:00.000Z"),
    (f) => (f("g153").uid = "8447113874"),
    (f) => f("g153").evidence.splice(2, 1),
    (f) => (f("g169").restoreProfile = true),
    (f) => (f("g490").city = "香港"),
    (f) => (f("g494").alsoIn = "珠海市"),
    (f) => (f("g494").alsoIn = "梅州市"),
    (f) => (f("g488").profileUrl = f("g487").profileUrl),
    (f) => (f("g491").previousId = null),
    (f) => {
      f("g491").followers = 10;
      f("g491").capturedAt = f("g490").capturedAt;
    },
    (f) => (f("g491").previousId = "g153"),
    (f) => (f("g678").state = "agency"),
    (f) => (f("g677").name = " 心之引力 "),
    (f) => (f("g677").name = "心 之 引 力"),
    (f) => f("g677").evidence.splice(1),
    (f) => (f("g565").handle = "@other"),
    (f) => (f("g565").evidence[0].url = "https://example.org/a%00b"),
    (f) => (f("g565").evidence[0].url = "javascript:alert(1)"),
    (f) => (f("g565").evidence[0].url = "https://x.com@example.org/test"),
    (f) => (f("g565").evidence[0].rawResponse = {}),
    (f) => (f("g565").aliases = ["Ab", "ＡＢ"]),
  ])
    reject(tamper);
});

test("同省多城逐城核证，单城沿用字符串，输出不重复的独立标签", () => {
  const copy = JSON.parse(JSON.stringify(current));
  const row = copy.regional.newGroups.find((group) => group.id === "g494");
  row.evidence.forEach((entry, i) => {
    entry.note = i ? "合成样本，揭阳活动。" : "合成样本，珠海、深圳活动。";
  });
  const project = (alsoIn) => {
    row.alsoIn = alsoIn;
    return reviewedDirectory(base, copy, "current").groups.find(
      (group) => group.id === row.id,
    ).secondaryTags;
  };
  const single = project("深圳市");
  assert.ok(single.includes("跨城活动 · 深圳市"));
  assert.deepEqual(project(["深圳市", "揭阳市"]), [
    ...single,
    "跨城活动 · 揭阳市",
  ]);
  for (const invalid of [
    [],
    ["深圳市"],
    ["深圳市", "深圳市"],
    ["深圳市", "珠海市"],
    ["深圳市", "香港"],
    ["深圳市", "虚构市"],
    ["深圳市", "梅州市"],
    ["深圳市", null],
    ["深圳市", ["揭阳市"]],
  ])
    assert.throws(() => project(invalid), /团体增量复核失败：g494/u);
});

test("仅有跨城记录的活动城市可分享，不计入主结果、建团地或地图筛选", () => {
  const group = {
    ...get("g154"),
    activity: { province: "广东省", city: "汕头市" },
    founding: { province: null, city: null },
    tags: ["轻摇滚", "跨城活动 · 深圳市", "跨城活动 · 揭阳市"],
    isActive: false,
  };
  const local = { ...catalog, groups: [group] };
  for (const city of ["揭阳市", "深圳市"]) {
    const filters = { ...all, city: [city] };
    const link = m.prepareGroupListSubmission(filters, "followers", local);
    assert.ok(link.valid);
    const restored = m.parseGroupListSearch(link.search, local);
    assert.deepEqual(restored, { filters, sort: "followers", ignored: false });
    assert.deepEqual(m.filterCatalogGroups(local.groups, filters), []);
    assert.deepEqual(m.otherLocalGroups(local.groups, filters), [group]);
    assert.equal(m.parseCatalogFilters("?city=" + city, local).ignored, true);
    const geo = m.parseGeographySearch(
      "?status=all&city=" + city,
      local,
      m.GEOGRAPHY_DATA,
    );
    assert.equal(geo.ignored, false);
    assert.equal(geo.state.filters.status, "all");
    assert.deepEqual(geo.state.filters.city, [city]);
    assert.equal(
      m.buildGeographyModel(local.groups, geo.state.filters).groups.length,
      0,
    );
    assert.equal(
      m.parseGroupListSearch("?regionRole=founding&city=" + city, local)
        .ignored,
      true,
    );
    for (const patch of [
      { city: ["深圳市", "揭阳市"] },
      { province: ["广东省"] },
      { regionRole: "founding" },
      { q: "不匹配的关键词" },
      { style: "不匹配的风格" },
      { status: "active" },
    ])
      assert.deepEqual(
        m.otherLocalGroups(local.groups, { ...filters, ...patch }),
        [],
      );
    const more = m.groupHistoryLink(
      { ...filters, status: "active" },
      "followers",
      local,
    );
    assert.match(more.label, /跨城/u);
    assert.equal(more.href, "groups.html" + link.search);
  }
  assert.deepEqual(
    m.filterCatalogGroups(local.groups, { ...all, province: ["广东省"] }),
    [group],
  );
  assert.equal(m.parseGroupListSearch("?city=不存在", local).ignored, true);
});

test("跨城补录不改变建团、主活动地和历史账号归属", () => {
  for (const [q, id] of [
    ["MoeMelo", "g782"],
    ["MemoMelo", "g499"],
    ["无限共鸣", "g172"],
    ["CrackedDreamWorld", "g783"],
    ["DiaRhythm", "g725"],
    ["VTX曜漩", "g701"],
    ["AzuAru", "g781"],
    ["Kurobamerodi", "g742"],
    ["サバト", "g785"],
    ["恋愛パラドックス", "g784"],
  ])
    assert.deepEqual(matches(q), [id], q);
  assert.notEqual(get("g782").officialUrl, get("g499").officialUrl);
  for (const [id, state] of Object.entries({
    g121: "已公告后续安排",
    g124: "已公告后续安排",
    g517: "已解散",
    g546: "筹备中",
    g563: "有活动记录",
    g679: "已解散",
    g680: "已解散",
    g683: "暂停活动",
    g779: "限定组合",
    g781: "暂停活动",
    g782: "原体制已结束",
  }))
    assert.equal(get(id).status, state, id);
  for (const id of ["g169", "g742", "g783"]) {
    for (const key of ["followers", "officialUrl", "avatar", "visual"])
      assert.equal(get(id)[key], null, id + " " + key);
  }
  assert.equal(get("g781").followers, null);
  assert.equal(get("g173").activity.city, "深圳市");
  assert.deepEqual(matches("跃动青空", { city: ["广州市"] }), []);
  for (const [city, ids] of Object.entries({
    广州: [
      "g150",
      "g158",
      "g173",
      "g494",
      "g502",
      "g516",
      "g538",
      "g563",
      "g689",
      "g690",
      "g701",
      "g703",
      "g704",
      "g725",
    ],
    揭阳: ["g154", "g689"],
    佛山: ["g124", "g125", "g143", "g146", "g518", "g520"],
    东莞: ["g163"],
    惠州: ["g163"],
  })) {
    const parsed = m.parseGroupListSearch(
      "?city=" + city + "&status=all",
      catalog,
    );
    assert.equal(parsed.ignored, false, city);
    const local = m.filterCatalogGroups(groups, parsed.filters);
    const across = m.otherLocalGroups(groups, parsed.filters);
    assert.deepEqual(
      across.map((g) => g.id),
      ids,
    );
    assert.ok(!across.some((g) => local.includes(g)));
    const mainCounts = { 广州: 163, 东莞: 2 };
    assert.equal(local.length, mainCounts[city] ?? 0, city);
  }
  for (const row of [
    ...current.regional.edits,
    ...current.regional.newGroups,
  ]) {
    const projected = get(row.id).sources;
    for (const { url, note } of row.evidence)
      assert.ok(
        projected.some((s) => s.url === url && s.note === note),
        row.id + " " + url,
      );
  }
});

test("跨城资料保留八条一般依据，额外条目只供列明的跨城活动，链接不能重用", () => {
  const copy = JSON.parse(JSON.stringify(current));
  const row = copy.regional.newGroups.find((g) => g.id === "g494");
  const project = () => reviewedDirectory(base, copy, "current");
  const evidence = Array.from({ length: 13 }, (_, i) => ({
    url: "https://example.org/record/" + i,
    note: i < 8 ? "珠海本地资料" : "深圳跨城活动",
  }));
  delete row.alsoIn;
  row.evidence = evidence.slice(0, 8);
  assert.doesNotThrow(project);
  row.evidence = evidence.slice(0, 9);
  assert.throws(project, /g494/u);
  row.alsoIn = "深圳市";
  row.evidence = evidence.slice(0, 12);
  const result = project().groups.find((g) => g.id === row.id);
  assert.deepEqual(
    result.regionalEvidence.map((p) => p.url),
    row.evidence.map((p) => p.url),
  );
  row.evidence = evidence;
  assert.throws(project, /g494/u);
  row.evidence = evidence.slice(0, 12);
  row.evidence[8] = { ...evidence[8], note: "珠海本地资料" };
  assert.throws(project, /g494/u);
  row.evidence[8] = { ...evidence[9] };
  assert.throws(project, /g494/u);
});

test("跨城场次与主页归属分离，单场及港澳客演只补来源", () => {
  for (const id of ["g505", "g530", "g570", "g579", "g580", "g699", "g742"]) {
    const g = get(id);
    assert.ok(
      g.sources.some((s) => /深圳|广州/u.test(s.note)),
      id,
    );
    assert.ok(!g.tags.some((t) => t.startsWith("跨城活动 · ")), id);
  }
  for (const id of ["g134", "g143", "g163", "g172", "g699"])
    assert.equal(get(id).isActive, false, id);
  for (const id of ["g149", "g161"]) {
    assert.equal(get(id).activity.city, "广州市", id);
    assert.ok(get(id).tags.includes("跨城活动 · 深圳市"), id);
  }
});

test("共用团号时，三葉草旋律的旧演出不计给后续组合 AzuAru", () => {
  for (const mid of ["5183041431404629", "5192069343875479"]) {
    const link = "https://www.sina.cn/news/detail/" + mid + ".html";
    const owners = groups.filter((g) => g.sources.some((s) => s.url === link));
    assert.deepEqual(
      owners.map((g) => g.id),
      ["g742"],
      mid,
    );
  }
  assert.equal(get("g742").status, "原体制已结束");
  assert.equal(get("g781").status, "暂停活动");
});
