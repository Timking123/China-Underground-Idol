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
const [program, discover] = await directoryOptions(options, catalog);
const rows = JSON.parse(discover.define.__DIRECTORY_ROWS__).map(
  ([id, name, city, isActive, styleLabel, styleState, avatar, visual]) => ({
    id,
    name,
    activity: { city },
    isActive,
    styleLabel,
    styleState,
    avatar,
    visual,
  }),
);
test("速查索引逐项保留团号、名称、主要活动地与完整关注范围，首页入口不再取整表", async () => {
  assert.deepEqual(
    JSON.parse(program.define.__DIRECTORY_ROWS__),
    groups.map((g) => [g.id, g.name, g.activity.city]),
  );
  assert.deepEqual(
    rows.map((g) => [g.id, g.name, g.activity.city, g.isActive]),
    groups.map((g) => [g.id, g.name, g.activity.city, g.isActive]),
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
test("全国及各城市两种来源、异常城市与跨日：可入选卡片和原图、出处及计数不变", () => {
  const visible = new Set();
  const display = (g) => [
    g.id,
    g.name,
    g.activity.city,
    g.avatar,
    g.visual,
    g.styleLabel,
    g.styleState,
  ];
  const cities = [
    null,
    ...new Set(prefs.city.map(normalizeRegionName)),
    "不存在的城市",
    "<无效>",
  ];
  const selected = JSON.parse(discover.define.__IMAGE_INDEX__);
  for (const key of cities)
    for (const city of [
      readQuickCity(
        new URLSearchParams({ city: key ?? "" }),
        null,
        normalizeRegionName,
      ),
      readQuickCity(new URLSearchParams(), key, normalizeRegionName),
    ]) {
      const expected = groupsForCity(groups, city);
      assert.deepEqual(
        groupsForCity(rows, city).map(display),
        expected.map(display),
      );
      for (const item of expected)
        for (const asset of [item.avatar, item.visual])
          if (asset) visible.add(asset.src);
    }
  assert.deepEqual(Object.keys(selected).sort(), [...visible].sort());
  for (const key of visible) assert.deepEqual(selected[key], images[key]);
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
  for (const entry of [program, discover]) {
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
