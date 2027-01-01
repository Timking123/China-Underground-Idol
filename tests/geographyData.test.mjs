import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../data/geography/", import.meta.url);
const read = async (name) =>
  (await readFile(new URL(name, root), "utf8")).replace(/\r\n/gu, "\n");
const basemapText = await read("basemap.cn.v1.json");
const basemap = JSON.parse(basemapText);
const provenance = JSON.parse(await read("basemap.provenance.json"));
const cities = JSON.parse(await read("cities.v1.json"));
const digest = (text) => createHash("sha256").update(text).digest("hex");

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}

function polygons(feature) {
  return feature.geometry.type === "Polygon"
    ? [feature.geometry.coordinates]
    : feature.geometry.type === "MultiPolygon"
      ? feature.geometry.coordinates
      : [];
}

function contains(feature, position) {
  return polygons(feature).some(
    ([outer, ...holes]) =>
      inRing(position, outer) && !holes.some((hole) => inRing(position, hole)),
  );
}

test("全国底图覆盖34个省级地区，来源哈希与实际提交字节一致", () => {
  const provinceIds = basemap.features
    .map((f) => f.properties.provinceId)
    .filter(Boolean);
  assert.deepEqual(
    [...new Set(provinceIds)].sort(),
    cities.provinces.map((p) => p.id).sort(),
  );
  assert.equal(digest(basemapText), provenance.basemapSha256);
  assert.equal(Buffer.byteLength(basemapText), provenance.basemapBytes);
  assert.equal(basemap.features.length, provenance.featureCount);
  assert.ok(Buffer.byteLength(JSON.stringify(basemap)) < 2 * 1024 * 1024);
  assert.equal(provenance.worldview, "CN");
  assert.equal(provenance.coordinateSystem, "WGS84");
  assert.equal(provenance.sources.length, 5);
  assert.ok(
    provenance.sources.every((source) => /^[a-f0-9]{64}$/u.test(source.sha256)),
  );
});

test("边缘地区及离岛真实面保留，行政归属不会回到来源默认分类", () => {
  for (const [provinceId, longitude, latitude] of [
    ["cn-xinjiang", 79, 35],
    ["cn-tibet", 94, 28],
    ["cn-taiwan", 121.52639, 25.05306],
    ["cn-taiwan", 123.526, 25.766],
    ["cn-fujian", 118.32, 24.45],
    ["cn-fujian", 119.94, 26.155],
    ["cn-hainan", 117.754, 15.152],
    ["cn-hong-kong", 114.17469, 22.27832],
    ["cn-macao", 113.54611, 22.20056],
  ]) {
    assert.ok(
      basemap.features.some(
        (feature) =>
          feature.properties.provinceId === provinceId &&
          contains(feature, [longitude, latitude]),
      ),
      provinceId,
    );
  }
  const retained = provenance.retainedMinorIslandRecords;
  assert.equal(retained.length, 248);
  for (const record of retained)
    assert.ok(
      basemap.features.some((feature) =>
        contains(feature, record.referencePoint),
      ),
      `源小岛/陆地记录 ${record.index} 未保留`,
    );
  for (const [code, count] of [
    ["B18", 9],
    ["B46", 21],
    ["B47", 18],
    ["B70", 1],
  ])
    assert.equal(
      retained.filter((record) => record.sr_brk_a3 === code).length,
      count,
    );
  const maritime = basemap.features.filter(
    (feature) => feature.geometry.type === "LineString",
  );
  assert.equal(maritime.length, 9);
  assert.ok(
    Math.min(
      ...maritime.flatMap((f) => f.geometry.coordinates.map((p) => p[1])),
    ) < 3.5,
  );
});

test("新增城市保留原始出处与省份，不以相邻地市、同音地名或行政区中心代替", async () => {
  const source = (await read("geonames-selected.tsv")).trimEnd().split("\n");
  assert.equal(
    digest(source.slice(0, 62).join("\n") + "\n"),
    "a3e47d6e39244fe4a1fe0d943a71f55f17a1f15c475b3e09a0e68f153ede9344",
  );
  assert.equal(
    digest(source.slice(0, 73).join("\n") + "\n"),
    "13c493680a33c9787c74942cc08d856c0e2d19c67f62f4986e80d870d0725097",
  );
  assert.equal(
    digest(source.slice(0, 76).join("\n") + "\n"),
    "aeabfc69f9605e499989ab4c8cf359dc67f738bbd8c3214b27c30262fec703c0",
  );
  assert.equal(
    digest(source.slice(0, 77).join("\n") + "\n"),
    "bc2b873d75990705907017682b2cc9b799fdb7fc720bfe676eea8f9496452e69",
  );
  const byId = new Map(
    source.map((row) => [row.split("\t", 1)[0], row.split("\t")]),
  );
  for (const [name, id, province, admin2, feature] of [
    ["库尔勒", "1529376", "xinjiang", "6528", "PPLA2"],
    ["柳州", "1803300", "guangxi", "4502", "PPLA2"],
    ["钦州", "1797551", "guangxi", "4507", "PPLA2"],
    ["桂林", "1809498", "guangxi", "4503", "PPLA2"],
    ["宁波", "1799397", "zhejiang", "3302", "PPLA2"],
    ["温州", "1791388", "zhejiang", "3303", "PPLA3"],
    ["台州", "8400694", "zhejiang", "3310", "PPLA2"],
    ["江阴", "1815251", "jiangsu", "3202", "PPLA3"],
    ["常州", "1815456", "jiangsu", "3204", "PPLA2"],
    ["南通", "1799722", "jiangsu", "3206", "PPLA2"],
    ["新北", "12908892", "taiwan", "TPQ", "PPL"],
    ["锦州", "2036427", "liaoning", "2107", "PPL"],
    ["大同", "2037799", "shanxi", "1402", "PPL"],
    ["博乐", "8521718", "xinjiang", "6527", "PPL"],
    ["临沂", "1803318", "shandong", "3713", "PPLA2"],
    ["烟台", "1787093", "shandong", "3706", "PPL"],
  ]) {
    const records = cities.cities.filter((c) => c.aliases.includes(name));
    assert.equal(records.length, 1, name);
    const [city] = records;
    assert.equal(city.name, name + "市");
    assert.equal(city.provinceId, "cn-" + province);
    assert.equal(city.sourceId, "geonames:" + id);
    const row = byId.get(id);
    // 博乐的原始中文别名是简称，保留来源写法，不在摘录中补字。
    assert.ok(row[3].split(",").includes(name === "博乐" ? name : name + "市"));
    assert.deepEqual([row[6], row[7], row[11]], ["P", feature, admin2]);
    if (id === "1787093") {
      assert.ok(row[3].split(",").includes("烟台"));
      assert.deepEqual([row[8], row[10]], ["CN", "25"]);
      assert.equal(source[77], row.join("\t"));
    }
    assert.deepEqual(
      [city.longitude, city.latitude],
      [Number(row[5]), Number(row[4])],
    );
  }
});

test("城市坐标对应各自省级面，沿海概化误差不通过挪点掩盖", () => {
  for (const city of cities.cities) {
    const province = basemap.features.find(
      (feature) => feature.properties.provinceId === city.provinceId,
    );
    const position = [city.longitude, city.latitude];
    if (city.id === "geonames-1795940") {
      // 汕头原始点距概化海岸约 0.00188 度。只核对北向 0.002 度以内的省面，不修改展示坐标。
      assert.equal(city.provinceId, "cn-guangdong");
      assert.deepEqual(position, [116.67876, 23.35489]);
      assert.ok(contains(province, [position[0], position[1] + 0.002]));
    } else if (city.id === "geonames-1790645") {
      // 厦门示意中心距源海岸约0.00257度；保留来源原值，验证约500米概化范围。
      assert.ok(
        [
          [-0.005, 0],
          [0.005, 0],
          [0, -0.005],
          [0, 0.005],
        ].some(([dx, dy]) =>
          contains(province, [position[0] + dx, position[1] + dy]),
        ),
      );
    } else assert.ok(contains(province, position), city.name);
  }
});

test("东沙岛与曾母暗沙取自原始WGS84 RDF，地理符号不混入城市或团体点", async () => {
  const points = basemap.features.filter(
    (feature) => feature.geometry.type === "Point",
  );
  assert.equal(points.length, 2);
  assert.deepEqual(
    points.map((p) => p.properties.name),
    ["东沙岛", "曾母暗沙"],
  );
  for (const point of points) {
    const source = provenance.geographicSymbols.find(
      (record) => record.sourceId === point.properties.sourceId,
    );
    const rdf = await read(source.sourceFile);
    assert.equal(digest(rdf), source.sourceSha256Lf);
    assert.match(rdf, /https:\/\/creativecommons.org\/licenses\/by\/4.0\//u);
    assert.deepEqual(point.geometry.coordinates, [
      Number(rdf.match(/<wgs84_pos:long>([^<]+)</u)[1]),
      Number(rdf.match(/<wgs84_pos:lat>([^<]+)</u)[1]),
    ]);
    assert.equal(point.properties.provinceId, null);
    assert.equal(point.properties.role, "geographic-symbol");
    assert.ok(
      !cities.cities.some(
        (city) => city.sourceId === point.properties.sourceId,
      ),
    );
  }
});
