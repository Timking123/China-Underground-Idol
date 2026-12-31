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

// 原区域层按独立金标回归，全国层按真实记录逐项核对，保留目录顺序和未变更对象。
test("正式目录逐条保留区域基线且只应用已列出的全国补证", async () => {
  const previous = await buildGroupCatalog(root, { through: "regional" });
  const current = await buildGroupCatalog(root);
  const records = (await readCurrentReview(root))?.nation?.records ?? [];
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
    assert.equal(g.avatar?.src, row.avatarPath ?? old?.avatar?.src, g.id);
    // 字段证据与补录时间分离，不能挪用其他链接或粉丝观察日期。
    for (const [label, url] of [
      ["已复核账号主页", row.profileUrl],
      ["资料头像来源", row.avatarSourceUrl],
    ]) {
      if (!url) continue;
      const field = g.sources.filter((s) => s.label === label && s.url === url);
      assert.equal(field.length, 1, g.id + label);
      const source = row.evidence.find((e) => e.url === url);
      const id =
        label === "已复核账号主页" &&
        /^https:\/\/weibo\.com\/u\/(\d+)$/u.exec(url)?.[1];
      const mirror = id
        ? row.evidence.find((e) => e.url === "https://www.sina.cn/media/" + id)
        : null;
      assert.equal(
        field[0].observedAt,
        source?.observedAt ?? mirror?.observedAt ?? row.observedAt,
        g.id + label,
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
        : (row.followers ?? old?.followers?.value),
      g.id,
    );
    assert.equal(
      g.followers?.observedAt,
      newer
        ? observed.followersObservedAt
        : (row.capturedAt ?? old?.followers?.observedAt),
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
            s.observedAt === (e.observedAt ?? row.observedAt),
        ),
        g.id,
      );
    for (const alias of [...(old?.aliases ?? []), ...(row.aliases ?? [])])
      assert.ok([g.name, g.handle, ...g.aliases].includes(alias), g.id);
  }
});
