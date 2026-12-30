import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { geoContains, geoMercator, geoPath } from "d3-geo";
import { fileURLToPath } from "node:url";
import { buildGroupCatalog } from "../scripts/groupCatalog.mjs";

const compiled = await build({
  stdin: {
    contents: 'export * from "./page"; export * from "./model";',
    resolveDir: fileURLToPath(new URL("../src/geography/", import.meta.url)),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const page = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);
const rendererBundle = await build({
  entryPoints: [
    new URL("../src/geography/renderer.ts", import.meta.url).pathname.replace(
      /^\/([A-Za-z]:)/u,
      "$1",
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const renderer = await import(
  `data:text/javascript;base64,${Buffer.from(rendererBundle.outputFiles[0].text).toString("base64")}`
);
const data = {
  schemaVersion: "idol-geography-v1",
  coordinateSystem: "WGS84",
  attribution: [],
  basemap: null,
  provinces: [
    { id: "gd", name: "广东", aliases: ["广东省"] },
    { id: "qh", name: "青海", aliases: [] },
  ],
  cities: [
    {
      id: "sz",
      name: "深圳",
      aliases: ["深圳市"],
      provinceId: "gd",
      longitude: 114.06,
      latitude: 22.55,
      sourceId: "test",
    },
    {
      id: "gz",
      name: "广州",
      aliases: [],
      provinceId: "gd",
      longitude: 113.27,
      latitude: 23.13,
      sourceId: "test",
    },
  ],
};
const catalog = {
  schemaVersion: "idol-catalog-v1",
  archiveDate: "2026-09-16",
  groups: [],
};

test("默认全部，存续、待核及无坐标城市可分享，冲突条件不扩张结果", () => {
  const source = {
    ...catalog,
    groups: [
      {
        activity: { province: "广东", city: "甲城市" },
        founding: { province: null, city: null },
        tags: ["跨城活动 · 乙城市"],
      },
    ],
  };
  for (const query of [
    "",
    "?status=active&city=深圳",
    "?pending=province",
    "?pending=city&province=广东",
    "?city=甲城",
    "?city=乙城",
  ]) {
    const { state, ignored } = page.parseGeographySearch(query, source, data);
    assert.equal(ignored, false, query);
    assert.equal(
      state.filters.status,
      query.includes("active") ? "active" : "all",
    );
    assert.deepEqual(
      page.parseGeographySearch(
        page.serializeGeographyState(state),
        source,
        data,
      ).state,
      state,
    );
  }
  const extra = page
    .geographyCityChoices(source.groups, data)
    .filter((item) => item.id.startsWith("catalog:"));
  assert.equal(extra.length, 2);
  assert.ok(
    extra.every((item) => !("longitude" in item) && !("latitude" in item)),
  );
  for (const query of [
    "?pending=province&province=广东",
    "?pending=city&city=深圳",
    "?unknown=1&pending=city",
    "?pending=city&pending=city",
  ]) {
    const { state, ignored } = page.parseGeographySearch(query, source, data);
    assert.equal(ignored, true);
    assert.equal(state.pending, null);
  }
});

test("空地区按完整地理字典恢复，不能因无团体而退回全国", () => {
  const parsed = page.parseGeographySearch("?province=青海", catalog, data);
  assert.equal(parsed.ignored, false);
  assert.deepEqual(parsed.state.filters.province, ["青海"]);
  const restored = page.parseGeographySearch(
    page.serializeGeographyState(parsed.state),
    catalog,
    data,
  );
  assert.deepEqual(restored.state, parsed.state);
});

test("广东到深圳只保留城市条件，切回省份清城市，历史快照互不修改", () => {
  const initial = page.defaultGeographyState();
  const province = page.selectGeographyRegion(initial, "province", "广东");
  const provinceUrl = page.serializeGeographyState(province);
  const city = page.selectGeographyRegion(province, "city", "深圳");
  assert.deepEqual(city.filters.province, []);
  assert.deepEqual(city.filters.city, ["深圳"]);
  assert.deepEqual(province.filters.province, ["广东"]);
  assert.deepEqual(
    page.parseGeographySearch(provinceUrl, catalog, data).state.filters,
    province.filters,
  );
  const backToProvince = page.selectGeographyRegion(city, "province", "广东");
  assert.deepEqual(backToProvince.filters.city, []);
});

test("旧URL省市组合保留并集条件，不偷偷改成单城市", () => {
  const parsed = page.parseGeographySearch(
    "?province=广东&city=深圳",
    catalog,
    data,
  );
  assert.equal(parsed.ignored, false);
  assert.deepEqual(parsed.state.filters.province, ["广东"]);
  assert.deepEqual(parsed.state.filters.city, ["深圳"]);
});

test("城市入口计数与去掉父省后的名单一致，缺省份和省市冲突不显示假零", () => {
  const group = (id, province) => ({
    id,
    name: id,
    aliases: [],
    handle: "",
    isActive: true,
    activity: { province, city: "深圳" },
    founding: { province: null, city: null },
    styleLabel: "",
  });
  const groups = [group("g001", null), group("g002", "青海")];
  const provinceState = page.selectGeographyRegion(
    page.defaultGeographyState(),
    "province",
    "广东",
  );
  const province = page.buildGeographyModel(
    groups,
    provinceState.filters,
    data,
  );
  assert.equal(page.cityResultCount(province, "深圳"), 2);
  assert.equal(province.groups.length, 0);
  assert.equal(province.nationwideUnlocatedGroupCount, 1);
  assert.equal(province.unlocatedGroups.length, 0);
  const cityState = page.selectGeographyRegion(provinceState, "city", "深圳");
  for (const [filters, expected] of [
    [{}, 2],
    [{ q: "g002" }, 1],
    [{ regionRole: "founding" }, 0],
  ]) {
    const result = page.buildGeographyModel(
      [...groups, groups[0]],
      { ...cityState.filters, ...filters },
      data,
    );
    assert.equal(result.groups.length, expected);
    assert.equal(page.cityResultCount(result, "深圳市"), expected);
    assert.equal(page.cityResultCount(result, "广州"), 0);
  }
});

test("未定位入口与地区互斥，搜索和状态继续保留", () => {
  const state = page.parseGeographySearch(
    "?province=广东&q=测试&status=all",
    catalog,
    data,
  ).state;
  const unknown = page.selectGeographyRegion(state, "unknown");
  assert.equal(unknown.unknown, true);
  assert.deepEqual(unknown.filters.province, []);
  assert.deepEqual(unknown.filters.city, []);
  assert.equal(unknown.filters.q, "测试");
  assert.equal(unknown.filters.status, "all");
  const conflicting = page.parseGeographySearch(
    "?province=广东&unknown=1",
    catalog,
    data,
  );
  assert.equal(conflicting.ignored, true);
  assert.equal(conflicting.state.unknown, false);
  assert.deepEqual(conflicting.state.filters.province, ["广东"]);
});

test("URL完整保留检索、口径、状态与有效地图镜头", () => {
  const state = page.defaultGeographyState();
  state.filters.q = "<img src=x onerror=alert(1)>";
  state.filters.status = "all";
  state.filters.regionRole = "founding";
  state.camera = { longitude: 114.057, latitude: 22.543, zoom: 12.4 };
  const url = page.serializeGeographyState(state);
  assert.ok(!url.includes("<img"));
  const restored = page.parseGeographySearch(url, catalog, data);
  assert.equal(restored.ignored, false);
  assert.deepEqual(restored.state, state);
});

test("恶意或损坏镜头/重复参数不会进入投影，畸形链接明确忽略", () => {
  for (const search of [
    "?zoom=Infinity&lng=100&lat=30",
    "?zoom=2&lng=100&lat=",
    "?zoom=2&lng=100&lat=30&lat=31",
    "?q=%E0%A4%A",
    `?q=${"x".repeat(5000)}`,
    "?city=不存在的城",
  ]) {
    const parsed = page.parseGeographySearch(search, catalog, data);
    assert.equal(parsed.ignored, true, search.slice(0, 100));
    assert.equal(parsed.state.camera, null);
  }
});

const cityEntry = (id, ids) => ({
  city: { id },
  count: ids.length,
  groups: ids.map((id) => ({ id })),
});
test("邻近城市在全国聚合，跨城同团只计一次，放大后拆开", () => {
  const a = cityEntry("a", ["g001", "g002"]);
  const b = cityEntry("b", ["g001", "g003"]);
  const near = renderer.clusterScreenCities([
    { x: 100, y: 100, entry: a },
    { x: 120, y: 100, entry: b },
  ]);
  assert.equal(near.length, 1);
  assert.equal(near[0].count, 3);
  assert.equal(near[0].cities.length, 2);
  const far = renderer.clusterScreenCities([
    { x: 100, y: 100, entry: a },
    { x: 200, y: 100, entry: b },
  ]);
  assert.equal(far.length, 2);
  assert.deepEqual(
    far.map((entry) => entry.count),
    [2, 2],
  );
});

test("聚合点间距不重叠，保持单城列表，不修改输入", () => {
  const input = [0, 40, 80, 140].map((x, i) => ({
    x,
    y: 100,
    entry: cityEntry(String(i), [`g00${i}`]),
  }));
  const before = JSON.stringify(input);
  const clusters = renderer.clusterScreenCities(input);
  for (const a of clusters)
    for (const b of clusters)
      if (a !== b) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 56);
  assert.equal(JSON.stringify(input), before);
});

test("全国视角复用未舍入的投影边界，窄屏、横向切换后路径和中心不变", () => {
  const basemap = renderer.orientBasemap(page.GEOGRAPHY_DATA.basemap);
  const projection = geoMercator();
  const original = geoPath(projection);
  const children = basemap.features.map(() => ({
    setAttribute(key, value) {
      this[key] = value;
    },
  }));
  // 只替换画布与交互绘制，执行实际的尺寸处理、路径生成与视角选择。
  const map = Object.assign(Object.create(renderer.GeographyMap.prototype), {
    host: {},
    svg: { setAttribute() {} },
    land: { children },
    projection,
    basemap,
    path: original,
    fits: new Map(),
    centroids: new Map(),
    entries: [],
    draw() {},
  });
  for (const [width, height] of [
    [341, 378],
    [796, 618],
    [286, 378],
  ]) {
    Object.assign(map.host, { clientWidth: width, clientHeight: height });
    map.resize();
    const [[x0, y0], [x1, y1]] = original.bounds(basemap);
    const [longitude, latitude] = projection.invert([
      (x0 + x1) / 2,
      (y0 + y1) / 2,
    ]);
    const expected = { longitude, latitude, zoom: 1 };
    assert.deepEqual(map.fits.get(""), expected);
    map.fit();
    assert.deepEqual(map.getCamera(), expected);
    basemap.features.forEach((feature, i) => {
      assert.equal(children[i].d, original(feature) ?? "");
    });
  }
});

test("真实全国投影保留四大片区，各自可点，所有团体只计一次", async () => {
  const source = await buildGroupCatalog(
    fileURLToPath(new URL("../", import.meta.url)),
  );
  const model = page.buildGeographyModel(
    source.groups,
    page.defaultGeographyState().filters,
  );
  const map = renderer.orientBasemap(page.GEOGRAPHY_DATA.basemap);
  // 手机视口 320/375/390/480 扣掉左右留白和边框，另覆盖横向、桌面。
  for (const [width, height] of [
    [286, 378],
    [341, 378],
    [356, 378],
    [446, 378],
    [640, 470],
    [796, 618],
  ]) {
    const projection = geoMercator().fitExtent(
      [
        [24, 70],
        [width - 24, height - 42],
      ],
      map,
    );
    const points = model.cityGroups.map((entry) => {
      const [x, y] = projection([entry.city.longitude, entry.city.latitude]);
      return { x, y, entry };
    });
    const distance = renderer.clusterDistance(projection.scale(), 1);
    const clusters = renderer.clusterScreenCities(points, distance);
    // 聚合点按同簇已定位团数最多的城市定位，港澳补录后港深广仍应各自可查。
    const bay = ["广州市", "深圳市", "珠海市", "香港", "澳门"];
    const bayPoints = points.filter((p) => bay.includes(p.entry.city.name));
    assert.equal(bayPoints.length, bay.length);
    const anchor = bayPoints.reduce((best, p) =>
      p.entry.count > best.entry.count ? p : best,
    );
    const south = clusters.find((item) => item.cities.includes(anchor.entry));
    assert.ok(
      bayPoints.every((p) => south.cities.includes(p.entry)),
      String(width),
    );
    const regions = ["上海市", "北京市", anchor.entry.city.name, "成都市"];
    for (const name of regions) {
      const center = points.find((point) => point.entry.city.name === name);
      const cluster = clusters.find((item) =>
        item.cities.includes(center.entry),
      );
      assert.deepEqual(
        [cluster.x, cluster.y],
        [center.x, center.y],
        `${width} ${name}`,
      );
      assert.equal(
        cluster.cities.filter((e) => regions.includes(e.city.name)).length,
        1,
      );
    }
    for (const a of clusters)
      for (const b of clusters)
        if (a !== b) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 40);
    assert.equal(
      clusters.reduce((sum, c) => sum + c.count, 0),
      model.locatedUniqueGroupCount,
    );
    assert.equal(
      new Set(clusters.flatMap((c) => c.cities)).size,
      model.cityGroups.length,
    );
    if (width === 356) {
      assert.ok(distance < 56);
      const atMax = renderer.clusterDistance(projection.scale(), 32);
      const nearby = page.GEOGRAPHY_DATA.cities
        .filter((city) => ["香港", "深圳市"].includes(city.name))
        .map((city) => {
          const [x, y] = projection([city.longitude, city.latitude]);
          return { x: x * 32, y: y * 32, entry: cityEntry(city.id, [city.id]) };
        });
      assert.equal(
        renderer.clusterScreenCities(nearby, atMax)[0].cities.length,
        2,
      );
    }
  }
});

test("相邻小城归最近的可点城市，不能通过中间城市链合并大城市", () => {
  const points = [
    { x: 33, y: 0, entry: cityEntry("小城", ["4"]) },
    { x: 0, y: 0, entry: cityEntry("甲", ["1", "2", "3"]) },
    { x: 50, y: 0, entry: cityEntry("乙", ["4", "5"]) },
  ];
  const clusters = renderer.clusterScreenCities(points, 40);
  assert.deepEqual(
    clusters.map((c) => [c.x, c.count]),
    [
      [0, 3],
      [50, 2],
    ],
  );
  assert.deepEqual(
    clusters[1].cities.map((e) => e.city.id),
    ["乙", "小城"],
  );
});

test("球面环向适配不篡改来源几何，线状边界保持不变", () => {
  const polygon = {
    type: "Feature",
    properties: { name: "测试", provinceId: null },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          [0, 0],
        ],
      ],
    },
  };
  const basemap = { type: "FeatureCollection", features: [polygon] };
  const before = JSON.stringify(basemap);
  const oriented = renderer.orientBasemap(basemap);
  assert.equal(JSON.stringify(basemap), before);
  assert.deepEqual(oriented.features[0].geometry.coordinates[0][1], [0, 1]);
  assert.equal(geoContains(oriented, [0.5, 0.5]), true);
  assert.equal(geoContains(oriented, [114, 30]), false);
});
