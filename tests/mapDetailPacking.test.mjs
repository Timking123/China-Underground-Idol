import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { readDisplayMap } from "../scripts/groupCatalog.mjs";
import { mapDetailWriter } from "../scripts/mapDetailBuild.mjs";
import { dossier, projectMap } from "../scripts/mapProjection.mjs";
import { releaseGzip } from "../scripts/siteBudget.mjs";
import { packMapDetail, unpackMapDetail } from "../src/site/mapDetailCodec.ts";
import { withTinySite } from "./packageSiteFixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const stringify = JSON.stringify;
const pair = (bytes) => Buffer.byteLength(bytes) + releaseGzip(bytes).length;

test("分包回引支持 Unicode、原样波浪号、重叠与极值，损坏或过度展开立即失败", () => {
  const text = "~!💡中文\r\n\u2028".repeat(1000);
  const base = stringify({ a: text });
  const item = {
    a: text,
    b: "".padStart(30000, "~"),
    c: ["", 0, false, null, "💡"],
  };
  const packed = packMapDetail(item, base);
  assert.equal(typeof packed, "string");
  assert.equal(
    stringify(unpackMapDetail(JSON.parse(stringify(packed)), base)),
    stringify(item),
  );
  assert.equal(unpackMapDetail(item, base), item);
  assert.equal(packMapDetail(item, ""), item);
  const oversized = { v: "a".repeat(65537) };
  assert.equal(packMapDetail(oversized, base), oversized);
  for (const input of [
    "lz1:~",
    "lz1:~0007",
    "lz1:~___7",
    "lz1:~001!00",
    "lz1:~001?",
    "lz2:[]",
    "lz1:" + "~001!__".repeat(17),
    "lz1:" + "a".repeat(65537),
  ]) {
    assert.throws(() => unpackMapDetail(input, base), /地图分包/);
  }
});

test("原预渲染入口保留名录和活动的原始 JSON，整档与独立分包分别恢复", async () => {
  await withTinySite(async ({ read, put, build }) => {
    const original = JSON.parse(
      (await read("data.js")).split("=")[1].slice(0, -1),
    );
    const common = {
      ...original.groups[0],
      evidence: "保留全部证据~".repeat(400),
    };
    original.groups = [
      { ...common, sourceOrder: 0 },
      { ...common, id: "g002", name: "第二团", sourceOrder: 1 },
    ];
    original.meta.population.total = 2;
    await put("data.js", "window.IDOL_MAP_DATA=" + stringify(original) + ";");
    await put("data/群体分布数据.json", { groups: original.groups });
    await build("新版");
    const first = JSON.parse(await read("assets/page-data/groups/g001.json"));
    const second = JSON.parse(await read("assets/page-data/groups/g002.json"));
    assert.deepEqual(first.mapDetail, original.groups[0]);
    assert.equal(typeof second.mapDetail, "string");
    assert.deepEqual(
      unpackMapDetail(second.mapDetail, stringify(first.mapDetail)),
      original.groups[1],
    );
    assert.equal(second.schemaVersion, "idol-group-page-v1");
    assert.equal(second.catalog.groups[0].id, "g002");
    assert.equal(second.events.events.length, 0);
    assert.equal(first.events.events.length, 1);
  });
});

test("真实地图脚本逐团恢复同一原档并核验指纹，错团、坏码和旧对象复用原重试策略", async () => {
  const archive = await readDisplayMap(root, "archive");
  const encode = await mapDetailWriter(archive);
  const preview = projectMap(archive);
  const compiled = await build({
    entryPoints: ["src/site/map.ts"],
    bundle: true,
    format: "iife",
    platform: "browser",
    minify: true,
    write: false,
    define: { __MAP_PREVIEW__: stringify(stringify(preview)) },
  });
  const shards = new Map();
  let saved = 0;
  for (const group of archive.groups) {
    const page = JSON.parse(
      await readFile(
        new URL(
          "../assets/page-data/groups/" + group.id + ".json",
          import.meta.url,
        ),
      ),
    );
    const original = dossier(group);
    const packed = encode(group.id);
    const row = { ...page, mapDetail: packed };
    saved +=
      pair(stringify({ ...page, mapDetail: original })) - pair(stringify(row));
    shards.set(group.id, JSON.parse(stringify(row)));
  }
  assert.ok(saved > 3_000_000);
  assert.equal(encode("missing"), null);
  let intercepted;
  const requests = [];
  const window = { setTimeout };
  vm.runInNewContext(compiled.outputFiles[0].text, {
    window,
    location: { protocol: "https:" },
    crypto: globalThis.crypto,
    TextEncoder,
    AbortController,
    clearTimeout,
    fetch: async (url, { cache }) => {
      const id = /^assets\/page-data\/groups\/(g\d+)\.json$/u.exec(url)?.[1];
      requests.push([id, cache]);
      return { ok: true, json: async () => intercepted ?? shards.get(id) };
    },
  });
  const groups = window.IDOL_MAP_DATA.groups;
  const originals = new Map(archive.groups.map((g) => [g.id, dossier(g)]));
  for (const group of groups) {
    const detail = group.mapSummary
      ? await window.IDOL_SITE.mapDetail(group)
      : group;
    assert.ok(
      stringify(detail) === stringify(originals.get(group.id)),
      group.id,
    );
  }
  assert.equal(requests.length, groups.length - 1);
  const [one, other] = groups.filter((g) => g.mapSummary);
  const original = originals.get(one.id);
  const base = stringify(groups.find((g) => !g.mapSummary));
  for (const wrong of [
    "lz1:~",
    shards.get(other.id).mapDetail,
    packMapDetail({ ...original, notes: "改写" }, base),
  ]) {
    window.IDOL_SITE.forgetDetail(one.id);
    intercepted = { ...shards.get(one.id), mapDetail: wrong };
    await assert.rejects(window.IDOL_SITE.mapDetail(one), /资料已换版/);
    assert.deepEqual(requests.slice(-2), [
      [one.id, "default"],
      [one.id, "reload"],
    ]);
  }
  intercepted = { ...shards.get(one.id), mapDetail: original };
  assert.ok(
    stringify(await window.IDOL_SITE.mapDetail(one)) === stringify(original),
  );
});
