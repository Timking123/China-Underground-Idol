import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { buildGroupCatalog } from "../scripts/groupCatalog.mjs";
import { directoryOptions } from "../scripts/directoryBuild.mjs";
import { entryPoints } from "../scripts/siteManifest.mjs";
import { normalizeRegionName } from "../src/catalog/model.ts";
import { favoriteGroupFromRow } from "../src/favorites/model.ts";
import {
  discoveryCities,
  groupsForCity,
  readQuickCity,
} from "../src/discover/model.ts";
const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFile(path.join(root, file), "utf8");
const catalog = await buildGroupCatalog(root);
const groups = catalog.groups;
const { events } = JSON.parse(await read("data/events.v1.json"));
const images = Object.fromEntries(
  Object.entries(
    JSON.parse(await read("assets/media-optimized/manifest.v1.json")).images,
  ).map(([key, v]) => [
    key,
    [
      v.width,
      v.height,
      v.sha256.slice(0, 20),
      ...v.variants.map((i) => i.width),
    ],
  ]),
);
const prefs = {
  group: groups.map((g) => g.id),
  city: [
    ...new Set(
      [
        ...groups.map((g) => g.activity.city),
        ...events.map((e) => e.city),
      ].filter(Boolean),
    ),
  ],
  event: events.map((e) => e.id),
};
const options = {
  absWorkingDir: root,
  entryPoints,
  write: false,
  outdir: "assets",
  bundle: true,
  platform: "browser",
  format: "iife",
  charset: "utf8",
  minify: true,
  target: "es2022",
  logLevel: "silent",
  define: {
    __PUBLISHED_PREFERENCES__: "true",
    __PREFERENCE_INDEX__: JSON.stringify(prefs),
    __IMAGE_INDEX__: JSON.stringify(images),
  },
  plugins: [
    {
      name: "variants",
      setup(b) {
        b.onLoad({ filter: /variants\.json$/ }, () => ({
          loader: "json",
          contents: "{}",
        }));
      },
    },
  ],
};
const [program, discover, ...avatarPages] = await directoryOptions(
  options,
  catalog,
);
const favorites = avatarPages.find((page) => page.entryPoints.favorites);
// 用真实页面的解码器复原索引，避免测试和构建同时写错字段顺序仍然通过。
const consumer = await build({ ...discover, format: "esm", platform: "node" });
const { discoveryGroupFromRow } = await import(
  "data:text/javascript;base64," +
    Buffer.from(consumer.outputFiles[0].contents).toString("base64")
);
const packed = JSON.parse(discover.define.__DIRECTORY_ROWS__);
const rows = packed.map(discoveryGroupFromRow);
test("速查索引逐项保留团号、名称、主要活动地与完整关注范围，首页入口不再取整表", async () => {
  assert.deepEqual(
    JSON.parse(program.define.__DIRECTORY_ROWS__),
    groups.map((g) => [g.id, g.name, g.activity.city]),
  );
  assert.deepEqual(
    rows.map((g) => [g.id, g.name, g.activity.city, g.isActive, g.status]),
    groups.map((g) => [g.id, g.name, g.activity.city, g.isActive, g.status]),
  );
  for (const opt of [program, discover]) {
    assert.equal(
      opt.define.__PREFERENCE_INDEX__,
      options.define.__PREFERENCE_INDEX__,
    );
    const key = Object.keys(opt.entryPoints)[0];
    const html = await read(key + ".html");
    assert.ok(html.includes('src="assets/' + key + '.js?dir=2"'));
    assert.ok(!html.includes('src="assets/groups-data.js"'));
    const direct = html.replace(
      /<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/giu,
      "",
    );
    assert.ok(direct.includes('id="' + key + '-loading-help"'));
    assert.ok(direct.includes('href="events/index.html"'));
    if (key === "discover")
      assert.ok(direct.includes('href="groups/index.html"'));
  }
  assert.ok(
    (await read("groups.html")).includes('src="assets/groups-data.js"'),
  );
  assert.equal(options.define.__INLINE_DIRECTORY__, undefined);
  assert.equal(options.define.__IMAGE_INDEX__, JSON.stringify(images));
});
function checkCards(original, projected, cities, index, variants) {
  const visible = new Set(),
    leads = new Set(),
    compact = new Set();
  const display = (g, i) => [
    g.id,
    g.name,
    g.activity.city,
    g.isActive,
    ...(i === 0
      ? [g.visual ?? g.avatar, g.styleLabel, g.styleState]
      : [g.avatar]),
  ];
  const selected = JSON.parse(index.define.__IMAGE_INDEX__);
  for (const key of cities)
    for (const city of [
      readQuickCity(
        new URLSearchParams({ city: key ?? "" }),
        null,
        normalizeRegionName,
      ),
      readQuickCity(new URLSearchParams(), key, normalizeRegionName),
    ]) {
      const expected = groupsForCity(original, city);
      assert.deepEqual(
        groupsForCity(projected, city).map(display),
        expected.map(display),
      );
      expected.forEach((item, i) => {
        (i === 0 ? leads : compact).add(item.id);
        const asset = i === 0 ? (item.visual ?? item.avatar) : item.avatar;
        if (asset) visible.add(asset.src);
      });
    }
  const encoded = JSON.parse(index.define.__DIRECTORY_ROWS__);
  original.forEach((g, i) => {
    const lead = leads.has(g.id),
      small = compact.has(g.id);
    assert.equal(encoded[i].length, lead ? 8 : small ? 5 : 4);
    assert.deepEqual(
      projected[i].avatar,
      small || (lead && !g.visual) ? g.avatar : null,
    );
    assert.deepEqual(projected[i].visual, lead ? g.visual : null);
  });
  assert.deepEqual(Object.keys(selected).sort(), [...visible].sort());
  for (const key of visible) assert.deepEqual(selected[key], variants[key]);
}
test("全国及各城市两种来源、异常城市与跨日：可入选卡片和原图、出处及计数不变", () => {
  checkCards(
    groups,
    rows,
    [
      null,
      ...new Set(prefs.city.map(normalizeRegionName)),
      "不存在的城市",
      "<无效>",
    ],
    discover,
    images,
  );
  for (const now of [
    new Date("2026-12-26T15:59:59.999Z"),
    new Date("2026-12-26T16:00:00Z"),
  ]) {
    assert.deepEqual(
      discoveryCities(rows, events, now, normalizeRegionName),
      discoveryCities(groups, events, now, normalizeRegionName),
    );
  }
});
test("全国次卡兼任城市主卡时保留双图，缺图回退、重用与第七位按实际展示处理", async () => {
  const variants = {};
  const photo = (key) => {
    const src = "assets/group-visuals/" + key + ".webp";
    variants[src] = [640, 480, "abc", 160, 320];
    return {
      src,
      alt: key,
      label: "资料图 " + key,
      sourceUrl: "https://example.invalid/" + key,
    };
  };
  const cities = [
    "甲城",
    "乙城市",
    "乙城",
    "乙城",
    "丙城",
    "丁城",
    "乙城",
    "乙城",
    "乙城",
    "乙城",
    "戊城",
    null,
    "己城",
  ];
  const sample = cities.map((city, i) => ({
    id: "g" + (100 + i),
    name: "示例" + i,
    activity: { city },
    isActive: i !== 10,
    avatar: i === 3 || i === 5 ? null : photo("a" + i),
    visual: i === 4 || i === 5 || i === 12 ? null : photo("v" + i),
    styleLabel: "分类" + i,
    styleState: i % 2 === 0 ? "editorial" : "uncertain",
  }));
  sample[0].profileInfo = { styleBasis: "official" };
  sample[6].avatar = sample[0].visual;
  const project = (images) =>
    directoryOptions(
      {
        ...options,
        define: {
          ...options.define,
          __IMAGE_INDEX__: JSON.stringify(images),
          __PREFERENCE_INDEX__: JSON.stringify({
            group: sample.map((g) => g.id),
            city: cities.filter(Boolean),
            event: [],
          }),
        },
      },
      { groups: sample },
    );
  const [, index] = await project(variants);
  const encoded = JSON.parse(index.define.__DIRECTORY_ROWS__);
  const restored = encoded.map(discoveryGroupFromRow);
  checkCards(
    sample,
    restored,
    [null, "甲城", "乙城", "丙城", "丁城", "戊城", "己城"],
    index,
    variants,
  );
  assert.deepEqual(
    encoded.map((row) => row.length),
    [8, 8, 5, 5, 8, 8, 5, 5, 5, 4, 4, 4, 8],
  );
  assert.equal(restored[0].profileInfo.styleBasis, "official");
  assert.deepEqual(restored[1].avatar, sample[1].avatar);
  assert.deepEqual(restored[1].visual, sample[1].visual);
  assert.deepEqual(restored[12].avatar, sample[12].avatar);
  // 即使不随次卡下发资料图，也不得降低原有缺图构建门。
  const missing = { ...variants };
  delete missing[sample[2].visual.src];
  await assert.rejects(project(missing), /变体/);
  await assert.rejects(
    build({ ...index, define: { ...index.define, __IMAGE_INDEX__: "{}" } }),
    /打包时速查索引已被替换/,
  );
});
test("拒绝错版目录、缺少变体和校验后替换投影。新城市不必手工维护名单", async () => {
  await assert.rejects(
    directoryOptions(options, { ...catalog, groups: [...groups].reverse() }),
    /不一致/,
  );
  await assert.rejects(
    directoryOptions(
      { ...options, define: { ...options.define, __IMAGE_INDEX__: "{}" } },
      catalog,
    ),
    /变体/,
  );
  await assert.rejects(
    build({
      ...program,
      define: { ...program.define, __DIRECTORY_ROWS__: "[]" },
    }),
    /打包时速查索引已被替换/,
  );
  const future = groups.find((g) => g.visual);
  assert.ok(future);
  const item = {
    ...future,
    id: "g999999",
    isActive: true,
    activity: { city: "新测市" },
  };
  const extra = {
    ...options,
    define: {
      ...options.define,
      __PREFERENCE_INDEX__: JSON.stringify({
        ...prefs,
        group: [...prefs.group, item.id],
        city: [...prefs.city, "新测市"],
      }),
    },
  };
  const [, added] = await directoryOptions(extra, {
    groups: [...groups, item],
  });
  assert.deepEqual(
    JSON.parse(added.define.__DIRECTORY_ROWS__).at(-1).at(-1),
    future.visual,
  );
});
test("正式脚本消除整表请求，独立编译仍使用受校验的原始索引", async () => {
  const gzip = (bytes) => gzipSync(bytes, { level: 9 }).length;
  for (const entry of [program, discover, favorites]) {
    const page = (await build(entry)).outputFiles[0];
    assert.ok(!page.text.includes("assets/groups-data.js"));
    const dev = (await build({ ...options, entryPoints: entry.entryPoints }))
      .outputFiles[0];
    assert.ok(dev.text.includes("assets/groups-data.js"));
    assert.ok(
      gzip(page.contents) <
        gzip(dev.contents) +
          gzip("window.IDOL_GROUPS_DATA=" + JSON.stringify(catalog) + ";\n"),
    );
  }
});

test("我的随包保留所有团号、状态、活动城市和头像替代文本，不依赖旧网页目录", async () => {
  const html = await read("favorites.html");
  assert.ok(html.includes('src="assets/favorites.js?dir=2"'));
  assert.ok(!html.includes("assets/groups-data.js"));
  assert.equal(favorites.define.__INLINE_DIRECTORY__, "true");
  const packed = JSON.parse(favorites.define.__DIRECTORY_ROWS__);
  assert.deepEqual(
    packed.map(favoriteGroupFromRow),
    groups.map(({ id, name, activity, status, avatar }) => ({
      id,
      name,
      activity: { city: activity.city },
      status,
      avatar: avatar && { src: avatar.src, alt: avatar.alt },
    })),
  );
  assert.ok(
    packed.every((row) => row.length === 5 && (!row[4] || row[4].length === 2)),
  );
  await assert.rejects(
    build({
      ...favorites,
      define: { ...favorites.define, __DIRECTORY_ROWS__: "[]" },
    }),
    /打包时速查索引已被替换/,
  );
});

test("目录、城市与我的只带所有头像的完整变体，目录和城市仍沿用整表", async () => {
  const sources = new Set(
    groups.map((group) => group.avatar?.src).filter(Boolean),
  );
  const expected = Object.fromEntries(
    Object.entries(images).filter(([key]) => sources.has(key)),
  );
  assert.equal(Object.keys(expected).length, sources.size);
  assert.ok(sources.size < Object.keys(images).length);
  assert.deepEqual(
    avatarPages.map((item) => Object.keys(item.entryPoints)),
    [["groups"], ["favorites"], ["city"]],
  );
  for (const page of avatarPages) {
    const [name] = Object.keys(page.entryPoints);
    assert.equal(page.entryPoints[name], options.entryPoints[name]);
    assert.deepEqual(JSON.parse(page.define.__IMAGE_INDEX__), expected);
    assert.equal(
      page.define.__PREFERENCE_INDEX__,
      options.define.__PREFERENCE_INDEX__,
    );
    if (name !== "favorites") {
      assert.equal(page.define.__INLINE_DIRECTORY__, undefined);
      assert.equal(page.define.__DIRECTORY_ROWS__, undefined);
      assert.ok(
        (await read(name + ".html")).includes('src="assets/groups-data.js"'),
      );
    }
    const smaller = (await build(page)).outputFiles[0];
    const complete = (
      await build({
        ...options,
        entryPoints: page.entryPoints,
        define: {
          ...page.define,
          __IMAGE_INDEX__: options.define.__IMAGE_INDEX__,
        },
      })
    ).outputFiles[0];
    assert.ok(
      gzipSync(smaller.contents).length < gzipSync(complete.contents).length,
    );
    await assert.rejects(
      build({ ...page, define: { ...page.define, __IMAGE_INDEX__: "{}" } }),
      /打包时速查索引已被替换/,
    );
  }
  assert.equal(options.define.__IMAGE_INDEX__, JSON.stringify(images));
});

test("只有历史团使用的头像也必须经过变体校验", async () => {
  const absent = { ...groups[0].avatar, src: "assets/avatars/g-absent.webp" };
  const one = { ...groups[0], avatar: absent, isActive: false };
  await assert.rejects(
    directoryOptions(options, {
      ...catalog,
      groups: [one, ...groups.slice(1)],
    }),
    /头像缺少对应图片/,
  );
});
