import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildGroupCatalog } from "../scripts/groupCatalog.mjs";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const root = new URL("../", import.meta.url);
const output = await build({
  entryPoints: [fileURLToPath(new URL("src/geography/model.ts", root))],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const model = await import(
  `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const catalog = await buildGroupCatalog(fileURLToPath(root));
// 期望值直接按公开状态判定，不与被测选择器共用身份函数。
const isSingleGroup = (g) => !["事务所账号", "企划账号"].includes(g.status);
const singleGroups = catalog.groups.filter(isSingleGroup);
const clone = (value) => JSON.parse(JSON.stringify(value));
const filters = (overrides = {}) => ({
  q: "",
  status: "active",
  regionRole: "activity",
  province: [],
  city: [],
  style: "",
  ...overrides,
});
const group = (id, overrides = {}) => ({
  ...clone(catalog.groups[0]),
  id,
  ...overrides,
});
const city = (name) =>
  model.GEOGRAPHY_DATA.cities.find((item) => item.name === name);

test("事务所和企划账号保留原档，单团总数、地域、跨城及待核列表均排除", () => {
  for (const [id, status] of [
    ["g060", "事务所账号"],
    ["g360", "企划账号"],
  ]) {
    assert.equal(catalog.groups.find((g) => g.id === id)?.status, status);
  }
  const account = group("g901", {
    status: "事务所账号",
    isActive: true,
    activity: { province: "广东省", city: "广州市" },
    founding: { province: "广东省", city: "深圳市" },
    tags: ["跨城活动 · 深圳市"],
  });
  const project = group("g902", {
    status: "企划账号",
    isActive: false,
    activity: { province: "青海省", city: null },
    founding: { province: null, city: null },
    tags: [],
  });
  const historical = group("g903", {
    status: "已解散",
    isActive: false,
    activity: { province: "广东省", city: "深圳市" },
    founding: { province: "广东省", city: "广州市" },
    tags: ["跨城活动 · 广州市"],
  });
  const rows = [account, project, historical];
  for (const regionRole of ["activity", "founding"]) {
    const result = model.buildGeographyModel(
      rows,
      filters({ status: "all", regionRole }),
    );
    assert.deepEqual(result.groups, [historical]);
    assert.equal(result.nationwideUniqueGroupCount, 1);
    assert.equal(result.nationwideUnlocatedGroupCount, 0);
    assert.equal(result.locationOccurrenceCount, 1);
    assert.deepEqual([...result.provinceResultCounts], [["广东", 1]]);
    assert.deepEqual(result.pendingProvinceGroups, []);
    assert.deepEqual(result.pendingCityGroups, []);
    assert.deepEqual(
      [...result.crossCityGroups],
      regionRole === "activity" ? [["广州", [historical]]] : [],
    );
    assert.deepEqual(
      model.buildGeographyModel(rows, filters({ regionRole })).groups,
      [],
    );
  }
  assert.deepEqual(
    model.aggregateCityGroups([{ group: account, city: city("广州市") }]),
    [],
  );
  const extra = group("g904", {
    status: "企划账号",
    activity: { province: "广东省", city: "甲城市" },
    tags: ["跨城活动 · 乙城市"],
  });
  assert.equal(
    model
      .geographyCityChoices([extra], model.GEOGRAPHY_DATA)
      .some((item) => ["甲城市", "乙城市", "乙城"].includes(item.name)),
    false,
  );
});

test("最新名录逐团对账，全部与存续、活动地与建团地互不代填", () => {
  const points = model.GEOGRAPHY_DATA.cities;
  const names = new Set(
    points.flatMap((point) => [point.name, ...point.aliases]),
  );
  for (const status of ["all", "active"])
    for (const regionRole of ["activity", "founding"]) {
      const rows = singleGroups.filter((g) => status === "all" || g.isActive);
      const result = model.buildGeographyModel(
        catalog.groups,
        filters({ status, regionRole }),
      );
      const placed = rows.filter((g) => names.has(g[regionRole].city));
      const missing = rows.filter((g) => !names.has(g[regionRole].city));
      assert.equal(result.groups.length, rows.length);
      assert.equal(result.nationwideUniqueGroupCount, rows.length);
      assert.equal(result.locatedUniqueGroupCount, placed.length);
      assert.equal(result.locationOccurrenceCount, placed.length);
      assert.deepEqual(
        result.unlocatedGroups.map((item) => item.group.id),
        missing.map((g) => g.id),
      );
      assert.deepEqual(
        new Set(
          result.cityGroups.flatMap((item) => item.groups.map((g) => g.id)),
        ),
        new Set(placed.map((g) => g.id)),
      );
      for (const entry of result.cityGroups) {
        const labels = [entry.city.name, ...entry.city.aliases];
        assert.deepEqual(
          entry.groups.map((g) => g.id),
          rows
            .filter((g) => labels.includes(g[regionRole].city))
            .map((g) => g.id),
        );
      }
      assert.deepEqual(
        result.pendingProvinceGroups,
        rows.filter((g) => !g[regionRole].province),
      );
      assert.deepEqual(
        result.pendingCityGroups,
        rows.filter((g) => g[regionRole].province && !g[regionRole].city),
      );
      if (regionRole === "founding")
        assert.equal(result.crossCityGroups.size, 0);
    }
});

function checkCityIds(archives, name, status) {
  // 直接取公开活动地和跨城标签，两份期望名单互不推算，也不调用页面过滤器。
  const rows = archives.filter(
    (g) => isSingleGroup(g) && (status === "all" || g.isActive),
  );
  const names = [name, name + "市"];
  const expectedLocal = rows
    .filter((g) => names.includes(g.activity.city))
    .map((g) => g.id);
  const expectedCross = rows
    .filter((g) => names.some((city) => g.tags.includes("跨城活动 · " + city)))
    .map((g) => g.id);
  const result = model.buildGeographyModel(
    archives,
    filters({ city: [name], status }),
  );
  const local = result.groups.map((g) => g.id);
  const cross = (result.crossCityGroups.get(name) ?? []).map((g) => g.id);
  assert.deepEqual(local, expectedLocal, `${name} ${status} 本地`);
  assert.deepEqual(cross, expectedCross, `${name} ${status} 跨城`);
  const ids = new Set([...local, ...cross]);
  assert.equal(ids.size, local.length + cross.length);
  for (const id of ["g060", "g360"]) assert.ok(!ids.has(id), id);
  assert.equal(result.locationOccurrenceCount, local.length);
  return { local, cross };
}

test("区域版 782 条档案固定回归深圳本地与跨城的全部、存续名单", async () => {
  const regional = await buildGroupCatalog(fileURLToPath(root), {
    through: "regional",
  });
  assert.equal(regional.groups.length, 782);
  for (const [status, counts] of [
    ["all", [26, 31]],
    ["active", [12, 13]],
  ]) {
    const { local, cross } = checkCityIds(regional.groups, "深圳", status);
    assert.deepEqual([local.length, cross.length], counts);
  }
});

test("现行深圳六团固定归入本地，六城本地与跨城逐团比对最新公开名录", () => {
  const six = ["g153", "g487", "g488", "g489", "g490", "g491"];
  assert.equal(
    catalog.groups.find((g) => g.id === "g490")?.status,
    "已公布初披露",
  );
  for (const status of ["all", "active"]) {
    const { local, cross } = checkCityIds(catalog.groups, "深圳", status);
    assert.deepEqual(
      local.filter((id) => six.includes(id)),
      status === "all" ? six : six.filter((id) => id !== "g490"),
    );
    assert.deepEqual(
      cross.filter((id) => six.includes(id)),
      [],
    );
    for (const name of ["广州", "上海", "武汉", "揭阳", "临沂"])
      checkCityIds(catalog.groups, name, status);
  }
});

test("省级待核、无坐标新城市和跨城标签互不代填，搜索与存续同时生效", () => {
  const rows = [
    group("g001", {
      isActive: true,
      activity: { province: "广东省", city: null },
      tags: [],
    }),
    group("g002", {
      isActive: true,
      activity: { province: null, city: null },
      tags: [],
    }),
    group("g003", {
      name: "甲城档案",
      isActive: true,
      activity: { province: "广东省", city: "甲城市" },
      tags: ["跨城活动 · 乙城市", "跨城活动 · 甲城市"],
    }),
    group("g004", {
      name: "乙城档案",
      isActive: false,
      activity: { province: "广东省", city: "丙城市" },
      tags: ["跨城活动 · 乙城市"],
    }),
  ];
  const province = model.buildGeographyModel(
    rows,
    filters({ province: ["广东"] }),
  );
  assert.deepEqual(province.pendingCityGroups, [rows[0]]);
  assert.equal(province.provinceResultCounts.get("广东"), 2);
  assert.deepEqual(province.cityGroups, []);
  assert.equal(province.unlocatedGroups[1].reason, "unknown-city");
  const active = model.buildGeographyModel(
    [...rows, rows[2]],
    filters({ city: ["乙城"] }),
  );
  assert.deepEqual(active.crossCityGroups.get("乙城"), [rows[2]]);
  assert.equal(active.crossCityGroups.has("甲城"), false);
  assert.deepEqual(active.groups, []);
  const search = model.buildGeographyModel(
    rows,
    filters({ q: "乙城档案", status: "all" }),
  );
  assert.deepEqual(search.crossCityGroups.get("乙城"), [rows[3]]);
});

test("省份、城市并集筛选与全国条件计数分开计算", () => {
  const rows = [
    group("g001", { activity: { province: "广东省", city: "深圳市" } }),
    group("g002", { activity: { province: "上海市", city: "上海市" } }),
    group("g003", { activity: { province: "四川省", city: "成都市" } }),
  ];
  const result = model.buildGeographyModel(
    rows,
    filters({ province: ["广东"], city: ["上海"] }),
  );
  assert.deepEqual(
    result.groups.map((g) => g.id),
    ["g001", "g002"],
  );
  assert.equal(result.nationwideUniqueGroupCount, 3);
  assert.equal(result.locatedUniqueGroupCount, 2);
});

test("搜索、存续状态和别名沿用公共索引，全国计数也保留这些条件", () => {
  const rows = [
    group("g001", {
      name: "ALPHA",
      aliases: ["阿尔法"],
      activity: { province: "上海市", city: "上海市" },
    }),
    group("g002", { name: "ALPHA", isActive: false }),
  ];
  assert.equal(
    model.buildGeographyModel(rows, filters({ q: "alpha", city: ["成都"] }))
      .nationwideUniqueGroupCount,
    1,
  );
  assert.equal(
    model.buildGeographyModel(rows, filters({ q: "阿尔法" })).groups.length,
    1,
  );
  assert.equal(
    model.buildGeographyModel(rows, filters({ q: "ALPHA", status: "all" }))
      .groups.length,
    2,
  );
});

test("烟台全称和简称指向山东同一城市，不将同省青岛算作本地", () => {
  const rows = [
    group("g001", {
      activity: { province: "山东省", city: "烟台市" },
      tags: [],
    }),
    group("g002", {
      activity: { province: "山东省", city: "青岛市" },
      tags: [],
    }),
  ];
  for (const name of ["烟台", "烟台市"]) {
    const result = model.buildGeographyModel(
      rows,
      filters({ status: "all", city: [name] }),
    );
    assert.deepEqual(
      result.groups.map((g) => g.id),
      ["g001"],
    );
    assert.equal(result.locatedUniqueGroupCount, 1);
  }
});

test("零项、未收录省市和无匹配搜索保留全量省市选择字典", () => {
  for (const [rows, options] of [
    [[], filters()],
    [
      [group("g001", { activity: { province: "广东省", city: "广州市" } })],
      filters({ province: ["西藏"] }),
    ],
    [
      [group("g001", { activity: { province: "广东省", city: "广州市" } })],
      filters({ city: ["拉萨"] }),
    ],
    [catalog.groups, filters({ q: "没有此团体的查询xyz" })],
  ]) {
    const result = model.buildGeographyModel(rows, options);
    assert.equal(result.groups.length, 0);
    assert.deepEqual(result.cityGroups, []);
    assert.deepEqual(result.unlocatedGroups, []);
    assert.equal(result.provinces.length, 34);
    assert.equal(result.cities.length, 78);
  }
});

test("只以省市明确名称及后缀别名定位，拒绝省会补点与地域冲突", () => {
  for (const name of ["广州市", "广州", "  广州  "])
    assert.equal(
      model.resolveCatalogRegion({ province: "广东", city: name }).city.id,
      city("广州市").id,
    );
  assert.equal(
    model.resolveCatalogRegion({ province: "广西", city: "南宁" }).city
      .provinceId,
    "cn-guangxi",
  );
  assert.equal(
    model.resolveCatalogRegion({ province: "吉林省", city: "吉林市" }).city.id,
    "geonames-2036502",
  );
  assert.equal(
    model.resolveCatalogRegion({ province: "湖南省", city: "长沙市" }).city.id,
    "geonames-1815577",
  );
  assert.equal(
    model.resolveCatalogRegion({ province: "海南省", city: "海口市" }).city.id,
    "geonames-1809078",
  );
  assert.deepEqual(
    model.resolveCatalogRegion({ province: "广东省", city: null }),
    { city: null, reason: "missing-city" },
  );
  assert.equal(
    model.resolveCatalogRegion({ province: "河北省", city: "广州市" }).reason,
    "province-mismatch",
  );
  for (const name of ["未知", "华南", "广", "广州/深圳"])
    assert.equal(
      model.resolveCatalogRegion({ province: null, city: name }).reason,
      "unknown-city",
    );
});

test("同名城市缺省份时不猜测，给定省份后消歧", () => {
  const data = clone(model.GEOGRAPHY_DATA);
  data.cities.push({
    ...city("广州市"),
    id: "alias-fixture",
    name: "同名市",
    aliases: [],
    provinceId: "cn-guangdong",
  });
  data.cities.push({
    ...city("上海市"),
    id: "alias-fixture-2",
    name: "同名市",
    aliases: [],
    provinceId: "cn-shanghai",
  });
  assert.equal(
    model.resolveCatalogRegion({ province: null, city: "同名市" }, data).reason,
    "unknown-city",
  );
  assert.equal(
    model.resolveCatalogRegion({ province: "广东省", city: "同名市" }, data)
      .city.id,
    "alias-fixture",
  );
});

test("同团多城市的聚合出现次数与唯一团体数不同，同城重复只计一次", () => {
  const first = group("g001");
  const second = group("g002");
  const result = model.aggregateCityGroups([
    { group: first, city: city("广州市") },
    { group: first, city: city("广州市") },
    { group: second, city: city("广州市") },
    { group: first, city: city("上海市") },
  ]);
  assert.equal(result.length, 2);
  assert.equal(
    result.reduce((sum, entry) => sum + entry.count, 0),
    3,
  );
  assert.equal(
    new Set(result.flatMap((entry) => entry.groups.map((g) => g.id))).size,
    2,
  );
  assert.equal(result.find((entry) => entry.city.name === "广州市").count, 2);
  assert.equal(
    result.find((entry) => entry.city.name === "上海市").groups[0],
    first,
  );
});

test("模型按团体ID去重，输入记录及静态字典不被修改", () => {
  const input = [catalog.groups[0], catalog.groups[0]];
  const before = JSON.stringify([input, model.GEOGRAPHY_DATA]);
  const result = model.buildGeographyModel(input, filters({ status: "all" }));
  assert.equal(result.groups.length, 1);
  assert.equal(result.locatedUniqueGroupCount, 1);
  assert.equal(JSON.stringify([input, model.GEOGRAPHY_DATA]), before);
});

test("非法、非有限或颠倒越界坐标不生成聚合点", () => {
  for (const [longitude, latitude] of [
    [NaN, 30],
    [Infinity, 30],
    [190, 30],
    [120, 91],
    [30, 120],
  ]) {
    assert.equal(model.isValidCoordinate(longitude, latitude), false);
    assert.deepEqual(
      model.aggregateCityGroups([
        {
          group: catalog.groups[0],
          city: { ...city("上海市"), longitude, latitude },
        },
      ]),
      [],
    );
  }
  assert.equal(model.isValidCoordinate(0, 0), true);
});

test("离线字典通过验证，关键数据错误有明确失败结果", () => {
  assert.equal(model.validateGeographyData(model.GEOGRAPHY_DATA).valid, true);
  for (const mutate of [
    (d) => {
      d.cities[0].latitude = 130;
    },
    (d) => {
      d.cities[0].sourceId = "";
    },
    (d) => {
      d.cities[0].provinceId = "missing";
    },
    (d) => {
      d.cities.push(d.cities[0]);
    },
    (d) => {
      d.coordinateSystem = "GCJ-02";
    },
    (d) => {
      d.attribution = [];
    },
    (d) => {
      d.basemap = { type: "FeatureCollection", features: [] };
    },
  ]) {
    const data = clone(model.GEOGRAPHY_DATA);
    mutate(data);
    assert.equal(model.validateGeographyData(data).valid, false);
  }
  assert.equal(model.validateGeographyData(null).valid, false);
});

test("78座城市坐标逐项对应保存的GeoNames原始记录，无坐标城市也有查询入口", async () => {
  const rows = (
    await readFile(
      new URL("data/geography/geonames-selected.tsv", root),
      "utf8",
    )
  )
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  assert.equal(rows.length, 78);
  const byId = new Map(rows.map((row) => [row[0], row]));
  for (const point of model.GEOGRAPHY_DATA.cities) {
    const row = byId.get(point.sourceId.replace("geonames:", ""));
    assert.ok(row);
    assert.equal(point.longitude, Number(row[5]));
    assert.equal(point.latitude, Number(row[4]));
    assert.equal(point.id, `geonames-${row[0]}`);
    assert.ok(
      model.GEOGRAPHY_DATA.provinces.some((p) => p.id === point.provinceId),
    );
  }
  const choices = model.geographyCityChoices(
    catalog.groups,
    model.GEOGRAPHY_DATA,
  );
  for (const g of singleGroups)
    for (const role of ["activity", "founding"])
      if (g[role].city)
        assert.ok(
          choices.some((c) => [c.name, ...c.aliases].includes(g[role].city)),
          `${g.id} ${role}`,
        );
});

test("底图拒绝未闭合面、非法坐标和未知省份，接受规范的面与线", () => {
  const validGeometries = [
    {
      type: "Polygon",
      coordinates: [
        [
          [100, 20],
          [101, 20],
          [101, 21],
          [100, 20],
        ],
      ],
    },
    {
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [100, 20],
            [101, 20],
            [101, 21],
            [100, 20],
          ],
        ],
      ],
    },
    {
      type: "LineString",
      coordinates: [
        [100, 20],
        [101, 20],
      ],
    },
    {
      type: "MultiLineString",
      coordinates: [
        [
          [100, 20],
          [101, 20],
        ],
      ],
    },
  ];
  const data = clone(model.GEOGRAPHY_DATA);
  const feature = (geometry) => ({
    type: "Feature",
    properties: { name: "测试几何", provinceId: "cn-shanghai" },
    geometry,
  });
  data.basemap = {
    type: "FeatureCollection",
    features: validGeometries.map(feature),
  };
  assert.equal(model.validateGeographyData(data).valid, true);
  for (const geometry of [
    { type: "Point", coordinates: [100, 20] },
    { type: "LineString", coordinates: [[100, 20]] },
    {
      type: "LineString",
      coordinates: [
        [100, NaN],
        [101, 20],
      ],
    },
    {
      type: "LineString",
      coordinates: [
        [100, 20, 3],
        [101, 20, 3],
      ],
    },
    {
      type: "Polygon",
      coordinates: [
        [
          [100, 20],
          [101, 20],
          [101, 21],
          [100, 21],
        ],
      ],
    },
    { type: "MultiPolygon", coordinates: [[]] },
    { type: "MultiLineString", coordinates: [] },
  ]) {
    data.basemap.features = [feature(geometry)];
    assert.equal(model.validateGeographyData(data).valid, false);
  }
  data.basemap.features = [feature(validGeometries[0])];
  data.basemap.features[0].properties.provinceId = "missing";
  assert.equal(model.validateGeographyData(data).valid, false);
  data.basemap.features = [
    {
      type: "Feature",
      properties: {
        name: "东沙岛",
        provinceId: null,
        role: "geographic-symbol",
        sourceId: "geonames:1821061",
      },
      geometry: { type: "Point", coordinates: [116.73162, 20.69992] },
    },
  ];
  assert.equal(model.validateGeographyData(data).valid, true);
  data.basemap.features[0].geometry.coordinates[1] = 120;
  assert.equal(model.validateGeographyData(data).valid, false);
});
