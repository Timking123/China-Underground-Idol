import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import {
  compactGeography,
  compactGeographyPlugin,
  expandGeography,
} from "../scripts/compactGeography.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const options = {
  absWorkingDir: root,
  bundle: true,
  platform: "browser",
  target: "es2022",
  charset: "utf8",
  legalComments: "none",
  minify: true,
  write: false,
};

function fixture(points) {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { name: "共用边界" },
        geometry: {
          type: "MultiLineString",
          coordinates: [points, [...points].reverse()],
        },
      },
    ],
  };
}

test("保留正反向共边、重复点、微小差值和最大跨度，解码点不共享引用", () => {
  const source = fixture([
    [-180, -90],
    [180, 90],
    [0.000001, -0.000001],
    [0, 0],
    [0, 0],
    [-180, -90],
  ]);
  const restored = expandGeography(compactGeography(source));
  assert.deepEqual(restored, source);
  const [line, reverse] = restored.features[0].geometry.coordinates;
  assert.notEqual(line[0], reverse.at(-1));
  assert.notEqual(line[3], line[4]);
});

test("坐标不能精确回解时拒绝构建，绝不截位或丢弃维度", () => {
  for (const point of [
    [1.0000001, 0],
    [180.000001, 0],
    [0, NaN],
    [0, -0],
    [1, 2, 3],
  ])
    assert.throws(() => compactGeography(fixture([point, [0, 0]])), /坐标/u);
});

test("最小化脚本经真实模型读取的全部几何、顺序、离岛及元数据与源文件逐点相同", async () => {
  const original = JSON.parse(
    await readFile(
      new URL("../data/geography/basemap.cn.v1.json", import.meta.url),
      "utf8",
    ),
  );
  const out = await build({
    ...options,
    stdin: {
      contents:
        'import { GEOGRAPHY_DATA } from "./src/geography/model"; export default GEOGRAPHY_DATA.basemap;',
      resolveDir: root,
    },
    plugins: [compactGeographyPlugin()],
    format: "esm",
  });
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString("base64")}`
  );
  assert.deepEqual(module.default, original);
});

test("全国地图入口的脚本与 gzip 传输字节均减少，比较过程不写入制品", async () => {
  async function measure(plugins) {
    const out = await build({
      ...options,
      entryPoints: ["src/geography/page.ts"],
      format: "iife",
      plugins,
    });
    const bytes = out.outputFiles[0].contents;
    return { raw: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
  }
  const before = await measure([]);
  const after = await measure([compactGeographyPlugin()]);
  assert.ok(after.raw < before.raw);
  assert.ok(after.gzip < before.gzip);
});
