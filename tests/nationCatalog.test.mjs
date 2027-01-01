import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  buildGroupCatalog,
  readDisplayMap,
  writeGroupCatalog,
} from "../scripts/groupCatalog.mjs";
import {
  eventGroupIds,
  readCurrentReview,
  reviewedDirectory,
} from "../scripts/reviewedGroups.mjs";
import { catalogPageData, renderGroup } from "../scripts/prerender.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const geoPath = "data/geography/cities.v1.json";
const geography = JSON.parse(await readFile(path.join(root, geoPath), "utf8"));
const { outputFiles } = await build({
  stdin: {
    contents:
      'export * from "./src/catalog/model.ts"; export * from "./src/groups/model.ts";',
    resolveDir: root,
  },
  write: false,
  bundle: true,
  platform: "node",
  format: "esm",
});
const model = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);
const stamp = "2026-09-01T19:00:00.000Z";
const styleUrl = "https://example.org/style";
const evidence = [
  { url: styleUrl, note: "南京与上海、香港、澳门的公开活动安排。" },
];
const old = {
  id: "g001",
  name: "旧称",
  handle: "@old",
  profileUrl: "https://weibo.com/u/123456",
  status: "暂停活动",
  isActive: false,
  regionPlacement: {
    activity: { province: "江苏省", city: "南京市" },
    founding: { province: "四川省", city: "成都市" },
  },
  followersValue: 50,
  followersText: "50",
  profileObservedAt: "2026-08-01T01:00:00.000Z",
  editorialStyle: { epistemicStatus: "guess", displayLabel: "摇滚" },
};
const patch = {
  op: "update",
  id: old.id,
  name: "新称",
  handle: "@renamed",
  profileUrl: old.profileUrl,
  aliases: ["确认的译名"],
  followers: 0,
  capturedAt: stamp,
  state: "return",
  observedAt: stamp,
  evidence,
};
const fresh = {
  op: "new",
  id: "g990001",
  name: "样本团",
  province: "江苏省",
  city: "南京市",
  alsoIn: [{ province: "上海市", city: "上海市" }, "香港", "澳门"],
  profileUrl: "https://space.bilibili.com/123456",
  handle: "@sample",
  state: "preparing",
  intro: "简介 & 公开活动",
  styleBasis: "official",
  direction: "流行",
  styleNote: "团体自述定位",
  styleUrl,
  website: "https://example.org/group",
  observedAt: stamp,
  evidence,
};
const nation = (records) => ({ schemaVersion: "nation-reviewed-v1", records });
const project = (records, groups = [old]) =>
  reviewedDirectory(groups, { nation: nation(records), geography }, "current")
    .groups;
async function fixture(original = old) {
  const dir = await mkdtemp(path.join(tmpdir(), "catalog-nation-"));
  await mkdir(path.join(dir, "data/geography"), { recursive: true });
  await copyFile(path.join(root, geoPath), path.join(dir, geoPath));
  const raw =
    "window.IDOL_MAP_DATA=" +
    JSON.stringify({
      meta: { archiveCutoffDate: "2026-09-01", population: { total: 1 } },
      groups: [original],
    }) +
    ";";
  await writeFile(path.join(dir, "data.js"), raw);
  const save = (records) =>
    writeFile(
      path.join(dir, "data/nation-reviewed.v1.json"),
      JSON.stringify(nation(records)),
    );
  return { dir, raw, save };
}

test("可选全国源贯通目录、演出、轻量资料与静态详情，保留旧身份和独立观察时点", async () => {
  const { dir, raw, save } = await fixture();
  const original = await buildGroupCatalog(dir);
  assert.equal(original.groups.length, 1);
  assert.ok(!Object.hasOwn(original.groups[0], "profileInfo"));
  await save([]);
  assert.deepEqual(await buildGroupCatalog(dir), original);
  await save([patch, fresh]);
  const catalog = await writeGroupCatalog(dir);
  const full = JSON.parse(
    (await readFile(path.join(dir, "assets/groups-data.js"), "utf8"))
      .split("=")[1]
      .trim()
      .slice(0, -1),
  );
  assert.deepEqual(full, catalog);
  assert.deepEqual(eventGroupIds(raw, await readCurrentReview(dir), [old.id]), [
    old.id,
    fresh.id,
  ]);
  const [renamed, added] = catalog.groups;
  assert.deepEqual(renamed.aliases, ["旧称", "@old", "确认的译名"]);
  assert.deepEqual(renamed.followers, {
    value: 0,
    display: "0",
    observedAt: stamp,
  });
  assert.equal(renamed.profileInfo.styleBasis, "editorial");
  assert.match(renamed.profileInfo.styleNote, /猜测/u);
  assert.equal(renamed.founding.city, "成都市");
  assert.equal(added.followers, null);
  assert.equal(added.isActive, false);
  assert.equal(added.status, "筹备中");
  assert.equal(added.profileInfo.styleBasis, "official");
  assert.equal(model.describeStyle(added), "团体自述 · 流行");
  const light = catalogPageData(catalog);
  assert.ok(model.validateCatalog(light).valid);
  assert.deepEqual(light.groups[1].profileInfo, added.profileInfo);
  assert.equal(light.groups[1].sources[0].url, styleUrl);
  assert.equal(
    model.validateCatalog({
      ...catalog,
      groups: [
        {
          ...added,
          profileInfo: { ...added.profileInfo, styleUrl: "javascript:bad" },
        },
      ],
    }).valid,
    false,
  );
  const html = renderGroup(
    added,
    catalog,
    { events: [] },
    { images: {} },
    "https://example.org/",
  );
  for (const text of [
    `href="../${model.groupMapTarget(added).href}"`,
    "简介 &amp; 公开活动",
    "团体自述 · 流行",
    fresh.website,
    stamp,
    styleUrl,
    evidence[0].note,
  ])
    assert.ok(html.includes(text), text);
  const archive = await readDisplayMap(dir, "archive");
  assert.deepEqual(
    archive.groups.map((g) => g.id),
    [old.id],
  );
  assert.equal(archive.groups[0].followersValue, 50);
  assert.equal(archive.groups[0].status, "已恢复活动");
  const initial = model.defaultCatalogFilters();
  assert.deepEqual(
    model.filterCatalogGroups(catalog.groups, { ...initial, q: "@old" }),
    [renamed],
  );
  assert.deepEqual(
    model.filterCatalogGroups(catalog.groups, { ...initial, q: "@sample" }),
    [],
  );
  const submitted = model.prepareGroupListSubmission(
    { ...initial, status: "preparing", city: ["上海市"] },
    "archive",
    catalog,
  );
  assert.ok(submitted.valid);
  assert.equal(
    model.parseGroupListSearch(submitted.search, catalog).filters.status,
    "preparing",
  );
  assert.deepEqual(
    model.filterCatalogGroups(catalog.groups, submitted.filters),
    [],
  );
  assert.deepEqual(model.otherLocalGroups(catalog.groups, submitted.filters), [
    added,
  ]);
  assert.deepEqual(model.otherActivityCities(added), [
    "上海市",
    "香港",
    "澳门",
  ]);
});

test("34 个省级地区校验各自城市，未知城市不推断，无官号须有两份来源", () => {
  assert.equal(geography.provinces.length, 34);
  for (const province of geography.provinces) {
    const city = geography.cities.find(
      (c) => c.provinceId === province.id,
    )?.name;
    const row = { ...fresh, province: province.name, city };
    delete row.alsoIn;
    assert.equal(project([row])[1].regionPlacement.activity.city, city);
    assert.throws(
      () => project([{ ...row, city: city === "香港" ? "南京市" : "香港" }]),
      /主活动地/u,
    );
  }
  const unbound = { ...fresh, profileUrl: null, handle: null, city: null };
  delete unbound.alsoIn;
  assert.throws(() => project([unbound]), /官号待核/u);
  for (const mirror of [
    "https://weibo.com/u/123456",
    "https://m.weibo.cn/u/123456?from=share",
  ]) {
    const duplicate = {
      ...unbound,
      styleBasis: "unknown",
      direction: undefined,
      styleUrl: undefined,
      styleNote: undefined,
      evidence: [
        { url: "https://www.sina.cn/media/123456", note: "公开主页。" },
        { url: mirror, note: "同账号的另一入口。" },
      ],
    };
    assert.throws(() => project([duplicate]), /官号待核/u);
  }
  unbound.evidence = [
    ...evidence,
    { url: "https://example.net/group", note: "第二条来源" },
  ];
  const g = project([unbound])[1];
  assert.equal(g.handle, "团体官号待核");
  assert.equal(g.regionPlacement.activity.city, null);
});

test("拒绝错绑、冻结账户复活、覆盖新观察、无据跨城或风格、空字段与额外原始字段", () => {
  for (const invalid of [
    { id: "g095" },
    { op: "update" },
    { profileUrl: old.profileUrl },
    { handle: "@OLD" },
    { intro: " " },
    { name: " 旧称" },
    { name: "旧 称" },
    { aliases: ["a", "Ａ"] },
    { city: "上海市" },
    { alsoIn: ["南京市"] },
    { alsoIn: ["上海市", "上海市"] },
    { alsoIn: [{ province: "江苏省", city: "上海市" }] },
    { alsoIn: ["北京市"] },
    { state: "programme" },
    { website: "javascript:bad" },
    { styleBasis: "unknown" },
    { styleUrl: "https://example.org/other" },
    { styleNote: "" },
    { evidence: [] },
    { evidence: [...evidence, ...evidence] },
    { evidence: [{ url: styleUrl, note: "", rawResponse: {} }] },
    { observedAt: "2099-01-01T00:00:00.000Z" },
    { rawResponse: {} },
    { followers: -1, capturedAt: stamp },
    { followers: 123 },
    { avatarPath: "assets/avatars/../g1.webp", avatarSourceUrl: styleUrl },
  ])
    assert.throws(
      () => project([{ ...fresh, ...invalid }]),
      /团体增量复核失败/u,
      Object.keys(invalid).join(","),
    );
  assert.throws(() => project([fresh, fresh]), /全国编号/u);
  assert.throws(
    () => project([patch], [{ ...old, retiredAccount: true }]),
    /复核失败/u,
  );
  assert.throws(
    () =>
      project(
        [patch],
        [{ ...old, fieldEvidence: { profileIdentity: { state: "blocked" } } }],
      ),
    /官号/u,
  );
  assert.throws(
    () => project([{ ...patch, capturedAt: "2026-07-01T00:00:00.000Z" }]),
    /倒序/u,
  );
  assert.throws(
    () => project([{ ...patch, profileUrl: "https://weibo.com/u/111111" }]),
    /官号/u,
  );
});
test("新团身份有两条独立记录可不指定主省市，不归入出演城市或跨城名单", async () => {
  const row = {
    id: "g990002",
    name: "未定位样本",
    province: null,
    city: null,
    state: "disbanded",
    observedAt: stamp,
    evidence: [
      {
        url: "https://www.sina.cn/news/detail/1234567890123456.html",
        note: "广州出演记录。",
      },
      {
        url: "https://www.sina.cn/news/detail/2234567890123456.html",
        note: "澳门演出及解散公告。",
      },
    ],
  };
  const { dir, save, raw } = await fixture();
  await save([row]);
  const catalog = await buildGroupCatalog(dir);
  const group = catalog.groups[1];
  assert.deepEqual(group.activity, { province: null, city: null });
  assert.equal(group.status, "已解散");
  assert.equal(group.isActive, false);
  assert.equal(group.profileInfo.styleBasis, "unknown");
  assert.deepEqual(model.otherActivityCities(group), []);
  assert.deepEqual(eventGroupIds(raw, await readCurrentReview(dir)), [
    old.id,
    row.id,
  ]);
  const all = { ...model.defaultCatalogFilters(), status: "all", q: row.name };
  assert.deepEqual(model.filterCatalogGroups(catalog.groups, all), [group]);
  for (const city of ["广州市", "澳门"]) {
    const selected = { ...all, city: [city] };
    assert.deepEqual(model.filterCatalogGroups(catalog.groups, selected), []);
    assert.deepEqual(model.otherLocalGroups(catalog.groups, selected), []);
  }
  const linked = { ...row, profileUrl: fresh.profileUrl, handle: fresh.handle };
  for (const change of [
    { province: undefined },
    { city: undefined },
    { city: "广州市" },
    { alsoIn: "澳门" },
    { evidence: row.evidence.slice(0, 1) },
    ...[
      "https://m.weibo.cn/detail/1234567890123456",
      row.evidence[0].url + "?from=share#link",
    ].map((url) => ({
      evidence: [row.evidence[0], { url, note: "同篇的不同入口。" }],
    })),
  ])
    assert.throws(() => project([{ ...linked, ...change }]), /主活动地/u);
  assert.throws(
    () =>
      project([
        { ...patch, province: null, city: null, evidence: row.evidence },
      ]),
    /主活动地/u,
  );
  assert.throws(() => project([{ ...row, name: "旧 称" }]), /同名冲突/u);
  const located = { ...fresh, name: row.name };
  for (const records of [
    [row, located],
    [located, row],
    [row, { ...row, id: "g990003" }],
  ])
    assert.throws(() => project(records), /同名冲突/u);
  assert.equal(
    project(
      [{ ...patch, province: "江苏省", city: "南京市" }],
      [
        {
          ...old,
          regionPlacement: { activity: { province: null, city: null } },
        },
      ],
    )[0].regionPlacement.activity.city,
    "南京市",
  );
});

test("本次未判定保留历史分类与来源，未知占位不得升级为编辑或团体自述", async () => {
  const { dir, save } = await fixture({
    ...old,
    editorialStyle: { ...old.editorialStyle, sourceUrl: styleUrl },
  });
  await save([{ ...patch, styleBasis: "unknown" }]);
  const [retained] = (await buildGroupCatalog(dir)).groups;
  assert.equal(retained.styleLabel, "摇滚");
  assert.equal(retained.styleState, "editorial");
  assert.equal(retained.profileInfo.styleBasis, "editorial");
  assert.equal(retained.profileInfo.styleUrl, styleUrl);
  assert.match(retained.profileInfo.styleNote, /猜测/u);
  assert.equal(retained.profileInfo.styleNote, retained.styleNote);
  assert.ok(
    retained.sources.some(
      (s) => s.label === "编辑风格参考" && s.url === styleUrl,
    ),
  );
  const displayLabel = "风格暂未判定（猜测）";
  const unknown = await fixture({
    ...old,
    editorialStyle: { epistemicStatus: "guess", displayLabel },
  });
  await unknown.save([patch]);
  const [undecided] = (await buildGroupCatalog(unknown.dir)).groups;
  assert.equal(undecided.styleState, "uncertain");
  assert.equal(undecided.profileInfo.styleBasis, "unknown");
  assert.equal(model.describeStyle(undecided), "风格待核实");
  for (const styleBasis of ["official", "editorial"]) {
    await save([{ ...fresh, styleBasis, direction: displayLabel }]);
    await assert.rejects(buildGroupCatalog(dir), /风格依据与展示不符/u);
  }
  await save([{ ...fresh, direction: "无固定风格（摇滚—王道轴外）" }]);
  assert.equal(
    (await buildGroupCatalog(dir)).groups[1].profileInfo.styleBasis,
    "official",
  );
});

test("旧成员号继续拒绝，已采纳的同团官号须由团方与独立团页再次印证", async () => {
  const uid = "9052165462";
  const profileUrl = "https://weibo.com/u/" + uid;
  const denied = "654321";
  const sourceUrl = "https://www.sina.cn/media/" + denied;
  const current = "https://www.sina.cn/media/" + uid;
  const adopted = {
    ...old,
    id: "g205",
    profileUrl,
    weiboUid: uid,
    uidSource: "editorial_profile_supplement",
    uidConfidence: "high",
    editorialProfileSupplement: {
      state: "accepted_candidate",
      uid,
      profileUrl,
      appliedFields: ["identity"],
      observedAt: old.profileObservedAt,
    },
    editorialStyle: { ...old.editorialStyle, sourceUrl },
    fieldEvidence: {
      profileIdentity: {
        state: "blocked",
        sourceType: "sina_public_misidentified_member_profile",
        sourceUrl,
      },
    },
    rejectedIdentityCandidates: [{ uid: denied }],
  };
  const references = [
    { url: current, note: "团方自介", observedAt: stamp },
    {
      url: "https://idol.schoid.cn/idols/chanming-zhouyu-zhihou",
      note: "已复核的独立团页",
      observedAt: stamp,
    },
  ];
  const row = {
    op: "update",
    id: adopted.id,
    handle: old.handle,
    profileUrl,
    observedAt: stamp,
    evidence: references,
    styleBasis: "official",
    styleLabel: "王道系",
    styleNote: "团方自介",
    styleUrl: current,
  };
  const { dir, save } = await fixture(adopted);
  assert.equal((await buildGroupCatalog(dir)).groups[0].officialUrl, null);
  await save([row]);
  const [group] = (await buildGroupCatalog(dir)).groups;
  assert.equal(group.officialUrl, profileUrl);
  assert.equal(group.followers.value, old.followersValue);
  assert.equal(group.followers.observedAt, old.profileObservedAt);
  assert.ok(!group.sources.some((item) => item.url === sourceUrl));
  assert.equal(group.profileInfo.styleUrl, current);
  assert.equal(
    (await readDisplayMap(dir, "archive")).groups[0].fieldEvidence
      .profileIdentity.state,
    "blocked",
  );
  for (const changes of [
    { handle: "@other" },
    { profileUrl: "https://weibo.com/u/" + denied },
    { evidence: references.slice(0, 1) },
    { evidence: [...references, { url: sourceUrl, note: "错号" }] },
    {
      evidence: [
        { ...references[0], observedAt: old.profileObservedAt },
        references[1],
      ],
    },
  ])
    assert.throws(() => project([{ ...row, ...changes }], [adopted]), /官号/u);
  for (const wrong of [
    { ...references[1], url: "https://idol.schoid.cn/idols/kaikinomad" },
    { ...references[1], observedAt: "2025-09-01T00:00:00.000Z" },
    { ...references[1], observedAt: old.profileObservedAt },
    { url: references[1].url, note: references[1].note },
  ])
    assert.throws(
      () => project([{ ...row, evidence: [references[0], wrong] }], [adopted]),
      /官号/u,
    );
  assert.throws(
    () => project([{ ...row, id: "g001" }], [{ ...adopted, id: "g001" }]),
    /官号/u,
  );
  const alternate = "https://weibo.com/u/123456";
  const other = "https://www.sina.cn/media/123456";
  assert.throws(
    () =>
      project(
        [
          {
            ...row,
            profileUrl: alternate,
            styleUrl: other,
            evidence: [{ ...references[0], url: other }, references[1]],
          },
        ],
        [
          {
            ...adopted,
            weiboUid: "123456",
            profileUrl: alternate,
            editorialProfileSupplement: {
              ...adopted.editorialProfileSupplement,
              uid: "123456",
              profileUrl: alternate,
            },
          },
        ],
      ),
    /官号/u,
  );
  for (const changes of [
    { uidSource: "other" },
    { uidConfidence: "low" },
    { rejectedIdentityCandidates: [{ uid: denied }, { uid }] },
    {
      editorialProfileSupplement: {
        ...adopted.editorialProfileSupplement,
        state: "pending",
      },
    },
    {
      editorialProfileSupplement: {
        ...adopted.editorialProfileSupplement,
        uid: denied,
      },
    },
    {
      editorialProfileSupplement: {
        ...adopted.editorialProfileSupplement,
        appliedFields: ["avatar"],
      },
    },
  ])
    assert.throws(() => project([row], [{ ...adopted, ...changes }]), /官号/u);
});

// 独立核对冻结输入的账号地址，不能凭正文、别名或演出日期认定已读。
function sameProfile(url, profile) {
  if (!profile) return false;
  if (url === profile) return true;
  const uid = /^https:\/\/weibo\.com\/u\/(\d+)$/u.exec(profile)?.[1];
  return !!uid && url === "https://www.sina.cn/media/" + uid;
}

test("账号主页区分目录转引、未注明时间的链接和同号实读，并保留旧观察", async () => {
  const { dir, save } = await fixture();
  const when = "2026-09-01T08:00:00.000Z";
  const profileUrl = "https://weibo.com/u/55118899";
  const mirror = {
    url: "https://www.sina.cn/media/55118899",
    note: "同号公开账号",
    observedAt: when,
  };
  const source = { url: profileUrl, note: "团体资料所列官方账号。" };
  const other = { ...mirror, url: "https://www.sina.cn/media/11111111" };
  const direct = { ...source, observedAt: stamp };
  for (const [links, expected] of [
    [[], null],
    [[other], null],
    [[source], null],
    [[source, mirror], when],
    [[mirror, direct], stamp],
  ]) {
    await save([
      patch,
      {
        ...fresh,
        profileUrl,
        handle: "@sample",
        evidence: [...evidence, ...links],
      },
    ]);
    const catalog = await buildGroupCatalog(dir);
    const [prior, added] = catalog.groups;
    assert.equal(
      prior.sources.find((s) => s.label === "已收录账号主页").observedAt,
      old.profileObservedAt,
    );
    const fields = added.sources.filter((s) => s.label.endsWith("账号主页"));
    assert.equal(fields.length, 1);
    assert.equal(fields[0].url, profileUrl);
    assert.equal(fields[0].observedAt, expected);
    assert.equal(
      fields[0].label,
      expected ? "已复核账号主页" : "已收录账号主页",
    );
    if (links.includes(source))
      assert.equal(
        added.sources.find((s) => s.note === source.note).observedAt,
        null,
      );
    if (!expected) {
      const html = renderGroup(
        added,
        catalog,
        { events: [] },
        { images: {} },
        "https://example.org/",
      );
      assert.match(html, /已收录账号主页/u);
      assert.doesNotMatch(html, /已复核账号主页/u);
    }
  }
});

// 原区域层按独立金标回归，全国层按真实记录逐项核对，保留目录顺序和未变更对象。
test("正式目录逐条保留区域基线且只应用已列出的全国补证", async () => {
  const previous = await buildGroupCatalog(root, { through: "regional" });
  const current = await buildGroupCatalog(root);
  const layers = await readCurrentReview(root);
  const records = layers?.nation?.records ?? [];
  // 直接用区域原件核对，不能由前后两次同一构造器互证。
  for (const row of layers?.regional?.newGroups ?? []) {
    if (!row.profileUrl) continue;
    const group = previous.groups.find((g) => g.id === row.id);
    const field = group.sources.filter((s) => s.label.endsWith("账号主页"));
    assert.equal(field.length, 1, row.id);
    assert.equal(field[0].url, row.profileUrl, row.id);
    assert.equal(
      field[0].observedAt,
      row.capturedAt ??
        (row.evidence.some((e) => sameProfile(e.url, row.profileUrl))
          ? layers.regional.reviewedAt
          : null),
      row.id,
    );
  }
  const observations = JSON.parse(
    await readFile(
      path.join(root, "data/follower-observations.v2.json"),
      "utf8",
    ),
  ).records;
  const byId = new Map(previous.groups.map((g) => [g.id, g]));
  const recordsById = new Map(records.map((r) => [r.id, r]));
  const expectedIds = [
    ...byId.keys(),
    ...records.filter((r) => !byId.has(r.id)).map((r) => r.id),
  ];
  assert.equal(previous.groups.length, 782);
  assert.equal(previous.groups.filter((g) => g.isActive).length, 562);
  assert.deepEqual(
    current.groups.map((g) => g.id),
    expectedIds,
  );
  assert.equal(model.validateCatalog(catalogPageData(current)).valid, true);
  assert.deepEqual(current, await buildGroupCatalog(root));
  // 原清单中的一个链接已经跳回门户，另一个误指同名剧集。移除补证后也不应从旧清单回流。
  for (const [id, invalid] of [
    ["g345", "https://www.sina.cn/news/detail/5323208208425079.html"],
    ["g379", "https://www.sina.cn/news/detail/5331516628666453.html"],
  ]) {
    const corrected = current.groups.find((g) => g.id === id);
    assert.ok(
      corrected.sources.every((s) => s.url !== invalid),
      id,
    );
    assert.ok(
      corrected.sources.some((s) => s.label === "资料补证"),
      id,
    );
  }
  // 旧档的误归属仍可回溯，只从真实在线目录、轻量详情和资料来源中排除。
  for (const id of [
    "g053",
    "g072",
    "g078",
    "g084",
    "g134",
    "g135",
    "g136",
    "g164",
    "g165",
    "g168",
    "g171",
    "g172",
    "g176",
    "g196",
    "g197",
    "g205",
    "g238",
    "g241",
    "g252",
    "g287",
    "g306",
    "g337",
    "g341",
    "g361",
    "g364",
    "g369",
    "g372",
  ]) {
    const original = byId.get(id);
    const row = current.groups.find((item) => item.id === id);
    const stale = original.sources.find(
      (item) => item.label === "编辑风格参考",
    );
    assert.ok(stale, id);
    assert.ok(
      row.sources.every((item) => item.url !== stale.url),
      id,
    );
    assert.notEqual(row.profileInfo.styleUrl, stale.url, id);
    if (id === "g205") {
      assert.equal(original.officialUrl, null);
      assert.equal(row.officialUrl, row.avatar.sourceUrl);
      assert.ok(row.officialUrl.endsWith("/9052165462"));
      assert.equal(row.profileInfo.styleBasis, "official");
    }
  }
  // 所属方与团体分开，核实后的所属方材料仍可按其身份查阅。
  for (const id of ["g229", "g302"]) {
    const source = byId
      .get(id)
      .sources.find((item) => item.label === "编辑风格参考");
    const row = current.groups.find((item) => item.id === id);
    assert.ok(source, id);
    assert.ok(
      row.sources.some(
        (item) => item.url === source.url && item.label === "资料补证",
      ),
      id,
    );
    assert.ok(
      !row.sources.some(
        (item) => item.url === source.url && item.label === "旧档风格参考",
      ),
      id,
    );
    assert.notEqual(row.officialUrl, source.url, id);
  }
  const cafe = current.groups.find((item) => item.id === "g135");
  assert.equal(cafe.styleLabel, "移动咖啡店（团体概念）");
  assert.equal(cafe.profileInfo.styleBasis, "editorial");
  assert.match(cafe.styleNote, /音乐风格待核/u);
  const hk = current.groups.find((item) => item.id === "g600");
  assert.equal(hk.profileInfo.styleBasis, "editorial");
  assert.equal(hk.profileInfo.styleUrl, "https://sukikyoku-hk-idol.web.app/");
  assert.match(hk.styleNote, /1819677286.*6769319023/u);
  for (const g of current.groups) {
    const old = byId.get(g.id);
    const row = recordsById.get(g.id);
    if (!row) {
      assert.deepEqual(g, old, g.id);
      continue;
    }
    assert.equal(g.name, row.name ?? old.name, g.id);
    assert.equal(g.profileInfo.observedAt, row.observedAt, g.id);
    assert.equal(g.profileInfo.intro, row.intro ?? "", g.id);
    assert.equal(
      g.officialUrl,
      row.profileUrl ?? old?.officialUrl ?? null,
      g.id,
    );
    assert.equal(
      g.avatar?.src,
      row.avatarPath ?? (row.accountMove ? undefined : old?.avatar?.src),
      g.id,
    );
    if (row.accountMove) {
      assert.equal(
        old.officialUrl,
        "https://weibo.com/u/" + row.accountMove.fromUid,
      );
      assert.equal(
        g.officialUrl,
        "https://weibo.com/u/" + row.accountMove.toUid,
      );
      assert.equal(g.visual, null, g.id);
      assert.equal(g.followers, null, g.id);
    }
    // 字段证据与补录时间分离，不能挪用其他链接或粉丝观察日期。
    const account = g.sources.filter((s) => s.label.endsWith("账号主页"));
    assert.equal(account.length, g.officialUrl ? 1 : 0, g.id);
    if (g.officialUrl) {
      const previousProfile = old?.sources.find(
        (s) => s.url === g.officialUrl && s.label.endsWith("账号主页"),
      );
      const direct =
        row.evidence.find((e) => e.url === g.officialUrl && e.observedAt) ??
        row.evidence.find(
          (e) => sameProfile(e.url, g.officialUrl) && e.observedAt,
        );
      const verified =
        (row.profileUrl && direct) ||
        previousProfile?.label === "已复核账号主页";
      assert.equal(
        account[0].label,
        verified ? "已复核账号主页" : "已收录账号主页",
        g.id,
      );
      assert.equal(account[0].url, g.officialUrl, g.id);
      assert.equal(
        account[0].observedAt,
        (row.profileUrl ? direct?.observedAt : undefined) ??
          previousProfile?.observedAt ??
          direct?.observedAt ??
          null,
        g.id,
      );
    }
    if (row.avatarSourceUrl) {
      const field = g.sources.filter(
        (s) => s.label === "资料头像来源" && s.url === row.avatarSourceUrl,
      );
      assert.equal(field.length, 1, g.id + "资料头像来源");
      const source = row.evidence.find((e) => e.url === row.avatarSourceUrl);
      assert.equal(
        field[0].observedAt,
        source?.observedAt ?? row.observedAt,
        g.id + "资料头像来源",
      );
    }
    assert.equal(
      g.activity.province,
      row.province === undefined ? old.activity.province : row.province,
      g.id,
    );
    assert.equal(
      g.activity.city,
      row.city === undefined ? old.activity.city : row.city,
      g.id,
    );
    assert.deepEqual(
      g.founding,
      old?.founding ?? { province: null, city: null },
      g.id,
    );
    assert.equal(
      g.isActive,
      row.state
        ? ["active", "return", "ending", "transition"].includes(row.state)
        : old.isActive,
      g.id,
    );
    // 以已签收观察与补证的真实时间独立判定，保留精确零值。
    const observed = observations.find(
      (item) => item.groupId === g.id && item.sourceUrl === g.officialUrl,
    );
    const newer =
      observed &&
      (!row.capturedAt ||
        Date.parse(observed.followersObservedAt) >= Date.parse(row.capturedAt));
    assert.equal(
      g.followers?.value,
      newer
        ? observed.followersValue
        : (row.followers ??
            (row.accountMove ? undefined : old?.followers?.value)),
      g.id,
    );
    assert.equal(
      g.followers?.observedAt,
      newer
        ? observed.followersObservedAt
        : (row.capturedAt ??
            (row.accountMove ? undefined : old?.followers?.observedAt)),
      g.id,
    );
    if (!row.styleUrl) {
      assert.equal(g.styleLabel, old?.styleLabel ?? "风格暂未判定", g.id);
      assert.equal(
        g.profileInfo.styleBasis,
        old?.styleState === "editorial" ? "editorial" : "unknown",
        g.id,
      );
    } else {
      assert.equal(g.profileInfo.styleBasis, row.styleBasis, g.id);
      assert.equal(g.styleLabel, row.styleLabel ?? row.direction, g.id);
      assert.equal(g.profileInfo.styleUrl, row.styleUrl, g.id);
    }
    for (const e of row.evidence)
      assert.ok(
        g.sources.some(
          (s) =>
            s.url === e.url &&
            s.note === e.note &&
            s.observedAt ===
              (e.observedAt ??
                (sameProfile(e.url, g.officialUrl) ? null : row.observedAt)),
        ),
        g.id,
      );
    for (const alias of [...(old?.aliases ?? []), ...(row.aliases ?? [])])
      assert.ok([g.name, g.handle, ...g.aliases].includes(alias), g.id);
  }
});

// 复用真实的历史主体和冻结修订。新档只在本用例附加，不依赖当期名录是否已签发。
test("全国同号换代按原档、原告知与独立来源复核，旧观察和粤港澳归属不动", async () => {
  const raw = await readFile(path.join(root, "data.js"), "utf8");
  const base = JSON.parse(
    raw
      .slice(raw.indexOf("=") + 1)
      .trim()
      .replace(/;$/u, ""),
  ).groups;
  const previous = await readCurrentReview(root, "regional");
  const pair = [
    [
      "g1067",
      "g330",
      "银河Lovely",
      "@-银河Lovely-",
      "河南省",
      "郑州市",
      "7965852533",
      "5361249344819099",
      "yinhe-lovely",
    ],
    [
      "g1156",
      "g391",
      "NOISE0",
      "@NOISE0_official",
      "吉林省",
      "长春市",
      "8411080688",
      "5362939231734209",
      "crushfeiyin",
    ],
  ].map(([id, previousId, name, handle, province, city, uid, post, page]) => ({
    op: "new",
    id,
    previousId,
    name,
    handle,
    province,
    city,
    state: previousId === "g330" ? "active" : "announced",
    profileUrl: "https://weibo.com/u/" + uid,
    observedAt: "2026-12-31T22:31:19.158Z",
    evidence: [
      {
        url: "https://m.weibo.cn/2/detail/" + post,
        note: name + " 的账号公告",
      },
      {
        url: "https://www.sina.cn/media/" + uid,
        note: handle.slice(1) + " 的现用主页",
        observedAt:
          id === "g1067"
            ? "2026-12-31T21:36:56.231Z"
            : "2026-12-31T21:37:26.658Z",
      },
      {
        url: "https://idol.schoid.cn/idols/" + page,
        note: "团体资料列明 " + name + "。",
      },
    ],
  }));
  const layer = (rows) => ({ ...previous, geography, nation: nation(rows) });
  const apply = (rows) =>
    reviewedDirectory(base, layer(rows), "current").groups;
  const original = reviewedDirectory(base, previous, "current").groups;
  // 公告和整行资料比账号变更新，仍不能替代对现用主页的独立观察。
  for (const item of pair) {
    const undated = {
      ...item,
      evidence: item.evidence.map((source) => ({ ...source })),
    };
    delete undated.evidence[1].observedAt;
    assert.throws(
      () => apply([undated]),
      (error) => error.message.includes(item.id + " 换代依据"),
    );
  }
  const current = apply(pair);
  assert.deepEqual(current.slice(0, original.length), original);
  assert.deepEqual(
    reviewedDirectory(base, layer(pair), "archive"),
    reviewedDirectory(base, previous, "archive"),
  );
  assert.deepEqual(
    eventGroupIds(raw, layer(pair)),
    current.map((g) => g.id),
  );
  const { directoryFollowerUid, overlayCombinedFollowerObservations } =
    await import("../src/catalog/scopedFollowerObservations.ts");
  const records = JSON.parse(
    await readFile(
      path.join(root, "data/follower-observations.v2.json"),
      "utf8",
    ),
  ).records.filter((r) => pair.some((item) => item.previousId === r.groupId));
  assert.equal(records.length, 2);
  const projected = overlayCombinedFollowerObservations(
    current,
    undefined,
    {
      schemaVersion: "idol-follower-observations-v2",
      records,
      updatedAt: records
        .map((r) => r.followersObservedAt)
        .sort()
        .at(-1),
    },
    new Date(),
    "current",
    base,
  );
  for (const row of pair) {
    const newer = projected.find((g) => g.id === row.id);
    const owner = projected.find((g) => g.id === row.previousId);
    assert.equal(owner.retiredAccount, true);
    assert.equal(owner.profileUrl, null);
    assert.equal(newer.nationReview.previousId, owner.id);
    assert.equal(directoryFollowerUid(newer), String(owner.weiboUid));
    assert.equal(newer.followersValue, undefined);
    assert.equal(newer.followerObservation, undefined);
    assert.equal(
      projected.filter((g) => g.profileUrl === row.profileUrl).length,
      1,
    );
  }
  const [row, other] = pair;
  const reject = (...rows) =>
    assert.throws(() => apply(rows), /团体增量复核失败/u);
  const implicit = { ...row };
  delete implicit.previousId;
  reject(implicit);
  for (const fields of [
    { op: undefined },
    { previousId: null },
    { previousId: other.previousId },
    { previousId: "g001", profileUrl: "https://weibo.com/u/6596154111" },
    { previousId: "g300", profileUrl: "https://weibo.com/u/7968050700" },
    { previousId: "g169", profileUrl: "https://weibo.com/u/7900435368" },
    { profileUrl: "https://weibo.com/u/7965852534" },
    { profileUrl: null, handle: null },
    { followers: 0, capturedAt: row.observedAt },
    { name: "其他名义" },
    { handle: "@other" },
    { handle: other.handle, profileUrl: other.profileUrl },
    { evidence: row.evidence.slice(1) },
    { evidence: [row.evidence[0], row.evidence[2]] },
    {
      evidence: [
        { ...row.evidence[0], url: other.evidence[0].url },
        ...row.evidence.slice(1),
      ],
    },
    {
      evidence: [
        ...row.evidence.slice(0, 2),
        {
          ...row.evidence[2],
          url: "https://weibo.com/detail/5361249344819099?mirror=1",
        },
      ],
    },
    {
      evidence: [
        row.evidence[0],
        { ...row.evidence[1], observedAt: "2026-09-01T00:00:00.000Z" },
        row.evidence[2],
      ],
    },
  ])
    reject({ ...row, ...fields });
  reject({
    op: "update",
    id: row.previousId,
    previousId: row.previousId,
    observedAt: row.observedAt,
    evidence: row.evidence,
  });
  assert.throws(
    () =>
      apply([
        row,
        {
          ...row,
          id: "g990099",
          province: "上海市",
          city: "上海市",
          handle: "@second",
          evidence: [
            row.evidence[0],
            { ...row.evidence[1], note: row.name + " @second" },
            row.evidence[2],
          ],
        },
      ]),
    /官号重复|换代归属/u,
  );
  // 粤港澳层的 g491 已承接 g169。即使再提供同一公告，也不得另起新档占用。
  assert.throws(
    () =>
      apply([
        {
          ...row,
          previousId: "g169",
          name: "永续心跳",
          province: "上海市",
          city: "上海市",
          handle: "@second",
          profileUrl: "https://weibo.com/u/7900435368",
          evidence: [
            {
              url: "https://weibo.com/detail/5372157515533975",
              note: "永续心跳 的账号公告",
            },
            {
              url: "https://www.sina.cn/media/7900435368",
              note: "永续心跳 @second",
            },
            { url: "https://example.org/record", note: "永续心跳 的测试材料" },
          ],
        },
      ]),
    /换代归属/u,
  );
  reject(row, {
    ...implicit,
    id: "g990098",
    name: "另一个团",
    handle: "@another",
  });
  // 就算伪装冻结标记，也不能替代公开补充层的 UID 核准。
  assert.throws(
    () =>
      reviewedDirectory(
        original,
        { geography, nation: nation(pair) },
        "current",
      ),
    /换代归属/u,
  );
});

// 真实 399 原档只取一项，不依赖本次换号数据是否已并入目录。
test("同团换号保留稳定编号及历史图，旧号与新号均不可由其他档重复认领", async () => {
  const raw = await readFile(path.join(root, "data.js"), "utf8");
  const original = JSON.parse(
    raw
      .slice(raw.indexOf("=") + 1)
      .trim()
      .replace(/;$/u, ""),
  ).groups.find((g) => g.id === "g300");
  const name = "抹茶核Macha_c0re";
  const profileUrl = "https://weibo.com/u/8373471470";
  const move = {
    fromUid: "7968050700",
    toUid: "8373471470",
    effectiveDate: "2026-08-11",
    post: "5330803254102815",
    confirmationUrl: "https://idol.schoid.cn/idols/macha-core",
  };
  const observedAt = "2026-12-31T22:27:36.024Z";
  const row = {
    op: "update",
    id: original.id,
    name,
    handle: "@" + name,
    profileUrl,
    aliases: [original.name],
    state: "active",
    province: "福建省",
    city: "厦门市",
    observedAt,
    accountMove: move,
    evidence: [
      {
        url: profileUrl,
        note: name + " 新账号。",
        observedAt: "2026-12-31T21:56:47.857Z",
      },
      {
        url: "https://m.weibo.cn/2/detail/" + move.post,
        note: "2026-08-11，原档 Mocha c0re抹茶核 更名为抹茶核Macha_c0re，原号由厂牌收回。",
        observedAt: "2026-12-31T21:58:44.682Z",
      },
      {
        url: move.confirmationUrl,
        note: name + " 团体页指向 8373471470。",
        observedAt: "2026-12-31T22:01:25.694Z",
      },
      {
        url: "https://www.sina.cn/news/detail/5380132332112620.html",
        note: "团方发布了厦门场歌单和演后感谢。",
        observedAt,
      },
    ],
  };
  const { dir, save } = await fixture(original);
  const baseline = await readDisplayMap(dir, "archive");
  await save([row]);
  const g = (await buildGroupCatalog(dir)).groups[0];
  assert.deepEqual(await readDisplayMap(dir, "archive"), baseline);
  assert.equal(g.officialUrl, profileUrl);
  assert.equal(g.name, name);
  assert.equal(g.id, original.id);
  assert.deepEqual([g.followers, g.avatar, g.visual], [null, null, null]);
  assert.ok(!g.tags.includes("截止日后无有效存续证据"));
  assert.ok(!JSON.stringify(g).includes(move.fromUid));
  for (const q of [name, original.name, original.handle, "抹茶核"]) {
    const filters = { ...model.defaultCatalogFilters(), q, city: ["厦门市"] };
    assert.deepEqual(model.filterCatalogGroups([g], filters), [g]);
    assert.deepEqual(
      model.filterCatalogGroups([g], { ...filters, regionRole: "founding" }),
      [],
    );
  }
  const reject = (change, base = original) =>
    assert.throws(() => project([{ ...row, ...change }], [base]), /复核失败/u);
  for (const fields of [
    { op: "new" },
    { previousId: "g330" },
    { accountMove: null },
    { accountMove: { ...move, extra: 1 } },
    {
      accountMove: { ...move, fromUid: move.toUid, toUid: move.fromUid },
      profileUrl: original.profileUrl,
    },
    {
      accountMove: { ...move, toUid: move.fromUid },
      profileUrl: original.profileUrl,
    },
    { accountMove: { ...move, toUid: Number(move.toUid) } },
    { accountMove: { ...move, effectiveDate: "2026-08-12" } },
    { accountMove: { ...move, post: "5332257084541885" } },
    { profileUrl: original.profileUrl },
    { handle: "@他团" },
    { aliases: [] },
    { followers: 0, capturedAt: observedAt },
    {
      avatarPath: "assets/avatars/g300-profile.jpg",
      avatarSourceUrl: original.profileUrl,
    },
    {
      avatarPath: "assets/avatars/g301-profile.jpg",
      avatarSourceUrl: profileUrl,
    },
    { website: original.profileUrl },
  ])
    reject(fields);
  for (const change of [
    { retiredAccount: true },
    { directoryOnly: true },
    { uidConfidence: null },
    { weiboUid: move.toUid },
    { fieldEvidence: { profileIdentity: { state: "blocked" } } },
  ])
    reject({}, { ...original, ...change });
  for (const i of [0, 1, 2]) {
    reject({ evidence: row.evidence.filter((_, j) => i !== j) });
    const copy = row.evidence.map((e) => ({ ...e }));
    copy[i].observedAt = "2026-08-10T15:59:59.999Z";
    reject({ evidence: copy });
  }
  const mirror = "https://www.sina.cn/media/" + move.toUid;
  reject({
    accountMove: { ...move, confirmationUrl: mirror },
    evidence: row.evidence.map((e) =>
      e.url === move.confirmationUrl ? { ...e, url: mirror } : e,
    ),
  });
  const implicit = { ...row };
  delete implicit.accountMove;
  assert.throws(() => project([implicit], [original]), /官号/u);
  assert.throws(() => project([row, row], [original]), /全国编号/u);
  for (const url of [original.profileUrl, profileUrl]) {
    const other = { ...fresh, profileUrl: url };
    for (const pair of [
      [row, other],
      [other, row],
    ])
      assert.throws(() => project(pair, [original]), /官号重复|换号归属/u);
  }
});
