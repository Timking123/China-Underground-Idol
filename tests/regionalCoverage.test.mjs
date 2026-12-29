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
const catalog = await buildGroupCatalog(root);
const { groups } = catalog;
const current = await readCurrentReview(root);
const events = JSON.parse(await read("data/events.v1.json")).events;
const { outputFiles } = await build({
  stdin: {
    contents:
      'export * from "./src/groups/model.ts";export * from "./src/catalog/model.ts";',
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
  for (const id of ["g125", "g168"]) {
    assert.equal(get(id).status, "近况待核");
    assert.equal(get(id).isActive, false);
  }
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
  assert.equal(get("g689").activity.city, null);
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
    广东全省: [157, 90],
    深圳: [21, 10],
    广州: [125, 77],
    珠海: [4, 2],
    香港: [121, 79],
    澳门: [2, 2],
    粤港澳: [280, 171],
    大湾区: [275, 170],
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
  assert.deepEqual(other({}), ["g494", "g534", "g557", "g558"]);
  assert.deepEqual(other({ q: "ELEWINK" }), ["g494"]);
  assert.deepEqual(other({ regionRole: "founding" }), []);
  assert.deepEqual(other({ status: "active" }), ["g494", "g557", "g558"]);
  assert.deepEqual(other({ province: ["广东"] }), []);
  assert.deepEqual(matches("ELEWINK", sz), []);
  assert.equal(get("g494").activity.city, "珠海市");
});
test("旧团冻结，新团不继承原账号观察；港澳官号及未知值不混充微博", () => {
  assert.deepEqual(matches("永续茶会"), ["g169"]);
  assert.equal(get("g169").officialUrl, null);
  assert.equal(get("g169").followers, null);
  assert.equal(get("g491").officialUrl, "https://weibo.com/u/7900435368");
  assert.equal(get("g491").followers, null);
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
    (f) => f("g677").evidence.pop(),
    (f) => (f("g565").handle = "@other"),
    (f) => (f("g565").evidence[0].url = "https://example.org/a%00b"),
    (f) => (f("g565").evidence[0].url = "javascript:alert(1)"),
    (f) => (f("g565").evidence[0].url = "https://x.com@example.org/test"),
    (f) => (f("g565").evidence[0].rawResponse = {}),
    (f) => (f("g565").aliases = ["Ab", "ＡＢ"]),
  ])
    reject(tamper);
});
