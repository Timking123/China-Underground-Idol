import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import {
  checkVaultSize,
  packagePlan,
  releaseGzip,
} from "../scripts/siteBudget.mjs";
import { fitSitePlan, projectMediaVault } from "../scripts/siteMediaPlan.mjs";
import { originalsManifestPath } from "../scripts/siteManifest.mjs";
import { sha256 } from "../scripts/validateMedia.mjs";

const avatar = "assets/avatars/g001.webp";
const json = "assets/page-data/groups/g001.json";
const html = "groups/g001.html";
const groups = [
  [json, "assets/page-data/groups/g99999999.json"],
  [html, "groups/g99999999.html"],
];
const protectedFiles = [
  "index.html",
  "groups.html",
  "groups/index.html",
  "group.html",
  "assets/page-data/catalog.json",
  "assets/groups-data.js",
  "feeds/v1/groups/g001.ics",
  "events/e-1.html",
  "assets/avatars/g001.svg",
  "groups/g01.html",
  "groups/g123456789.html",
  "groups/g001.HTML",
  "groups/g001.html.old",
  "other/groups/g001.html",
  "assets/page-data/groups/g001-x.json",
];
const row = (path, data) => ({
  path,
  bytes: data.length,
  sha256: sha256(data),
});

// 只用计划字节触发边界，不分配大文件。按清单行实际编码独立计算紧凑包。
function fixture(target = 59_999_999) {
  const records = [row(avatar, Buffer.from("合成原图"))];
  const compressed = new Map();
  for (const path of [...groups.flat(), ...protectedFiles]) {
    const body = Buffer.from("合成正文：" + path);
    const gz = releaseGzip(body);
    records.push(row(path, body), row(path + ".gz", gz));
    compressed.set(path + ".gz", gz);
  }
  const raw = Buffer.from(
    JSON.stringify({
      schemaVersion: "idol-media-originals-v1",
      files: [
        { path: avatar, sha256: records[0].sha256, bytes: records[0].bytes },
      ],
    }) + "\n",
  );
  const padding = Array.from({ length: 4 }, (_, i) =>
    row("test" + i, Buffer.alloc(0)),
  );
  const projected = [
    ...records.slice(1),
    ...padding,
    row(originalsManifestPath, raw),
    row(originalsManifestPath + ".gz", releaseGzip(raw)),
  ];
  const size = (item) => item.bytes + 67 + Buffer.byteLength(item.path);
  let rest = target - projected.reduce((sum, item) => sum + size(item), 0);
  for (const item of padding) {
    item.bytes = Math.min(rest, 20_000_000);
    rest -= item.bytes;
  }
  assert.equal(rest, 0);
  const savings = groups.map((paths) =>
    records
      .filter((x) => paths.some((path) => x.path === path + ".gz"))
      .reduce((sum, item) => sum + size(item), 0),
  );
  return { records: [...records, ...padding], compressed, savings };
}

test("L0 紧凑包严格小于 60 MB，先整类省单团 JSON，再省单团 HTML，其他字节不变", () => {
  const [j, h] = fixture().savings;
  for (const [target, level] of [
    [59_999_999, 0],
    [60_000_000, 1],
    [59_999_999 + j, 1],
    [60_000_000 + j, 2],
    [59_999_999 + j + h, 2],
    [60_000_000 + j + h, 2],
  ]) {
    const { records, compressed } = fixture(target);
    const original = packagePlan(records, compressed);
    const before = projectMediaVault(original);
    assert.equal(before.vault.totalBytes, target);
    const removed = new Set(
      groups
        .slice(0, level)
        .flat()
        .map((name) => name + ".gz"),
    );
    const full = fitSitePlan(records, compressed);
    const vault = projectMediaVault(full);
    for (const [a, b] of [
      [original, full],
      [before, vault],
    ]) {
      assert.deepEqual(b.omittedGzip ?? new Set(), removed);
      assert.deepEqual(
        b.records,
        a.records.filter((x) => !removed.has(x.path)),
      );
      assert.deepEqual(
        b.compressed,
        new Map([...a.compressed].filter(([name]) => !removed.has(name))),
      );
      assert.equal(
        b.manifest,
        a.manifest
          .split("\n")
          .filter((line) => !removed.has(line.slice(66)))
          .join("\n"),
      );
      if (!level) assert.deepEqual(b, a);
    }
    assert.equal(before.vault.version, vault.vault.version);
    const bytes = target - (level ? j : 0) - (level === 2 ? h : 0);
    assert.equal(vault.vault.totalBytes, bytes);
    if (bytes < 60_000_000) checkVaultSize(bytes);
    else assert.throws(() => checkVaultSize(bytes), /小于 60 MB/u);
  }
});

test("L0 全包与精简包逐路径计数，10000 项不触发，超出两档仍失败", () => {
  const { records, compressed } = fixture();
  for (const item of records.filter((x) => x.path.startsWith("test")))
    item.bytes = 1;
  records.push(row("assets/avatars/g002.webp", Buffer.from("图2")));
  while (records.length < 10000)
    records.push(
      row("events/e-" + records.length + ".html", Buffer.from("页")),
    );
  const fit = () => fitSitePlan(records, compressed);
  assert.deepEqual(fit(), packagePlan(records, compressed));
  const second = records.splice(
    records.findIndex((x) => x.path === "assets/avatars/g002.webp"),
    1,
  )[0];
  records.push(row("events/e-compact.html", Buffer.from("页")));
  assert.equal(projectMediaVault(fit()).records.length, 9999);
  records.push(second, row("assets/avatars/g003.webp", Buffer.from("图3")));
  assert.equal(fit().records.length, 10000);
  records.push(row("events/e-both.html", Buffer.from("页")));
  assert.equal(fit().records.length, 9999);
  records.push(
    row("events/e-next.html", Buffer.from("页")),
    row("events/e-last.html", Buffer.from("页")),
  );
  assert.throws(fit, /超过 10000 项/u);
});

test("L0 投影保留原图、单文件、清单和副本异常的失败原因", () => {
  const run = (mutate) => {
    const { records, compressed } = fixture(60_000_000);
    mutate(records, compressed);
    return fitSitePlan(records, compressed);
  };
  assert.throws(() => run((r) => r.push(r[0])), /原图清单/u);
  assert.throws(() => run((r) => (r[2].bytes = 20_000_001)), /单文件/u);
  assert.throws(
    () => run((r) => (r[1].path = "x".repeat(2_000_001))),
    /清单过大/u,
  );
  assert.throws(
    () => run((r) => (r[1].sha256 = "0".repeat(64))),
    /副本与计划/u,
  );
  assert.throws(() => run((r, c) => c.delete(r[2].path)), /副本与计划/u);
});

test("L1 同目录从全副本切换至省略两类，旧包校验、双包、分卷还原与回切", async () => {
  const { withTinySite } = await import("./packageSiteFixture.mjs");
  const { installCandidate } = await import("../scripts/siteCandidate.mjs");
  const { packageSite, planSite } = await import("../scripts/packageSite.mjs");
  const { writeVolumes } = await import("../scripts/siteVolumes.mjs");
  const { restoreVolumes } = await import("../scripts/restoreVolumes.mjs");
  await withTinySite(async ({ root, at, put, read }) => {
    await packageSite(root);
    await packageSite(root, { mediaVault: true });
    const old = await planSite(root);
    const prefix = ".build/site/";
    const checksum = prefix + "manifest.sha256";
    const gz = json + ".gz";
    const zipped = old.compressed.get(gz);
    assert.ok(zipped && old.compressed.has(html + ".gz"));
    // 小样本仅在内存计划中加入占位条目，取得真实省略集后剔除占位。
    const padding = Array.from({ length: 3 }, (_, i) => ({
      path: "test" + i,
      bytes: 20_000_000,
      sha256: "a".repeat(64),
    }));
    const selected = fitSitePlan([...old.records, ...padding], old.compressed);
    const next = {
      ...packagePlan(
        selected.records.filter((file) => !padding.includes(file)),
        selected.compressed,
      ),
      omittedGzip: selected.omittedGzip,
    };
    assert.deepEqual(next.omittedGzip, new Set([gz, html + ".gz"]));
    const compact = projectMediaVault(next);
    const install = (plan) => installCandidate(root, plan, async () => {});
    await assert.rejects(
      install({ ...next, omittedGzip: undefined }),
      /非白名单/u,
    );
    await assert.rejects(
      install({
        ...next,
        records: next.records.filter((file) => file.path !== json),
      }),
      /非白名单/u,
    );
    const altered = releaseGzip(Buffer.from("其他版本"));
    await put(prefix + gz, altered);
    await assert.rejects(install(next), /副本与清单或原文不符/u);
    await put(
      checksum,
      old.manifest.replace(
        sha256(zipped) + "  " + gz,
        sha256(altered) + "  " + gz,
      ),
    );
    await assert.rejects(install(next), /副本与清单或原文不符/u);
    assert.deepEqual(await fs.readFile(at(prefix + gz)), altered);
    await put(prefix + gz, zipped);
    await put(checksum, old.manifest);
    const other = "groups/index.html.gz";
    assert.ok(old.compressed.has(other));
    await assert.rejects(
      install({
        ...next,
        records: next.records.filter((r) => r.path !== other),
        omittedGzip: new Set([...next.omittedGzip, other]),
      }),
      /副本与清单或原文不符/u,
    );
    assert.equal(await read(checksum), old.manifest);
    await install(next);
    await install(compact);
    assert.equal(await read(checksum), next.manifest);
    assert.equal(
      await read(".build/site-vault/manifest.sha256"),
      compact.manifest,
    );
    const { indexHash } = await writeVolumes(
      root,
      next,
      compact,
      async () => {},
    );
    await restoreVolumes(at(".build/site-volumes"), indexHash, at("restored"));
    assert.equal(await read("restored/manifest.sha256"), next.manifest);
    for (const name of [
      json,
      html,
      "index.html",
      "index.html.gz",
      avatar,
      other,
    ]) {
      assert.deepEqual(
        await fs.readFile(at("restored/" + name)),
        await fs.readFile(at(prefix + name)),
      );
    }
    for (const name of next.omittedGzip)
      await assert.rejects(fs.lstat(at("restored/" + name)), {
        code: "ENOENT",
      });
    await packageSite(root);
    await packageSite(root, { mediaVault: true });
    assert.equal(await read(checksum), old.manifest);
    assert.equal(
      await read(".build/site-vault/manifest.sha256"),
      projectMediaVault(old).manifest,
    );
  });
});
