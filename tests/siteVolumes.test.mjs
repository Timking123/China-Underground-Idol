import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";
import { compactArchive } from "../scripts/compactArchive.mjs";
import { packageSite, planSite, needsGzip } from "../scripts/packageSite.mjs";
import { fileURLToPath } from "node:url";
import { readAtlas } from "../scripts/mapAtlas.mjs";
import {
  packagePlan,
  releaseGzip,
  checkVaultSize,
} from "../scripts/siteBudget.mjs";
import { createParts } from "../scripts/siteVolumes.mjs";
import { restoreVolumes } from "../scripts/restoreVolumes.mjs";
import { originalsManifestPath } from "../scripts/siteManifest.mjs";
import { sha256 } from "../scripts/validateMedia.mjs";
import { withTinySite } from "./packageSiteFixture.mjs";

test("只省去新档案的短空日历预压缩副本，旧地址、城市和有场次日历仍处理", () => {
  const calendar = (name) =>
    Buffer.from(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//China Underground Idol//Subscriptions v1//ZH-CN",
        "CALSCALE:GREGORIAN",
        "X-WR-CALNAME:" + name + " · 地偶演出",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
  const empty = calendar("测试");
  const feed = "feeds/v1/groups/g786.ics";
  assert.equal(needsGzip(feed, empty), false);
  assert.equal(needsGzip("feeds/v1/groups/g1000.ics", empty), false);
  assert.equal(needsGzip("feeds/v1/groups/g785.ics", empty), true);
  assert.equal(needsGzip("feeds/v1/cities/g786.ics", empty), true);
  assert.equal(needsGzip("groups/g786.html", empty), true);
  assert.equal(needsGzip("assets/avatars/g786.jpg", empty), false);
  assert.equal(
    needsGzip(feed, calendar("A".repeat(256 - calendar("").length))),
    true,
  );
  assert.equal(
    needsGzip(feed, calendar("A".repeat(255 - calendar("").length))),
    false,
  );
  for (const extra of ["BEGIN:VEVENT\r\nEND:VEVENT", "X-CUSTOM:fixture"]) {
    const changed = Buffer.from(
      empty.toString().replace("END:VCALENDAR", extra + "\r\nEND:VCALENDAR"),
    );
    assert.ok(changed.length < 256);
    assert.equal(needsGzip(feed, changed), true);
  }
});

function runArchive(bytes) {
  const context = { window: {} };
  vm.runInNewContext(bytes.toString(), context, {
    timeout: 5000,
    contextCodeGeneration: { strings: false, wasm: false },
  });
  return JSON.stringify(context.window.IDOL_MAP_DATA);
}

test("离线脚本同步还原原档，跨窗口、连续回引、转义、特殊字符和极端重复均无损", async () => {
  const boundary = '~_~中文🇨🇳\u2028\u2029</script>\\"'.repeat(18000);
  const input = Buffer.from(
    "window.IDOL_MAP_DATA=" +
      JSON.stringify({
        groups: [{ text: boundary }, { text: boundary.slice(1) }],
      }) +
      ";\r\n",
  );
  for (const original of [
    input,
    await fs.readFile(new URL("../data.js", import.meta.url)),
  ]) {
    const packed = compactArchive(original);
    assert.ok(packed.length < original.length);
    assert.equal(sha256(runArchive(packed)), sha256(runArchive(original)));
    assert.equal(sha256(compactArchive(original)), sha256(packed));
    assert.doesNotMatch(packed.toString(), /<\/script>|\u2028|\u2029/iu);
    assert.ok(
      packed.length + releaseGzip(packed).length <
        original.length + releaseGzip(original).length,
    );
  }
  const tiny = Buffer.from("window.IDOL_MAP_DATA={};");
  assert.equal(compactArchive(tiny), tiny);
  assert.throws(() =>
    compactArchive(Buffer.from("window.IDOL_MAP_DATA={};window.x=1;")),
  );
  assert.throws(() => compactArchive(Buffer.from("foo={}")), /格式无效/);
  assert.throws(
    () => compactArchive(Buffer.concat([tiny, Buffer.from([255])])),
    /格式无效/,
  );
});

test("逐路径条数、单文件及清单硬限不因内容重复或分卷改变", () => {
  checkVaultSize(59_999_999);
  assert.throws(() => checkVaultSize(60_000_000), /小于 60 MB/);
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    path: "groups/g" + i + ".html",
    bytes: 1,
    sha256: "a".repeat(64),
  }));
  assert.equal(packagePlan(rows).budget.totalBytes, 10000);
  assert.throws(
    () => packagePlan([...rows, { ...rows[0], path: "data.js.gz" }]),
    /10000/,
  );
  assert.throws(() => packagePlan([{ ...rows[0], bytes: 20000001 }]), /单文件/);
  assert.throws(
    () =>
      packagePlan(rows.map((x) => ({ ...x, path: "x".repeat(150) + x.path }))),
    /清单过大/,
  );
});

test("实际双包和独立还原程序逐文件一致，拒绝损坏、缺卷、旧版与覆盖", async () => {
  await withTinySite(async ({ root, at, put, read, build }) => {
    const data = JSON.parse((await read("data.js")).split("=")[1].slice(0, -1));
    data.description = "历史原始证据~🌏".repeat(600);
    const original = "window.IDOL_MAP_DATA=" + JSON.stringify(data) + ";";
    await put("data.js", original);
    await put(
      "assets/avatars/g002.webp",
      await fs.readFile(at("assets/avatars/g001.webp")),
    );
    await build("分卷");
    const pack = () => packageSite(root, { mediaVolumes: true });
    const names = await packageSite(root);
    await assert.rejects(pack(), { code: "ENOENT" });
    await packageSite(root, { mediaVault: true });
    const info = await pack();
    const directory = ".build/site-volumes/";
    const compact = ".build/site-vault/";
    const output = at("还原 成品");
    const run = (target) =>
      spawnSync(process.execPath, [at(directory + "restore.mjs"), target], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 20000,
      });
    const verify = run("--verify");
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(JSON.parse(verify.stdout).fullSha256, info.fullSha256);
    assert.equal(
      sha256(await fs.readFile(at(directory + "restore.mjs"))),
      info.toolSha256,
    );
    const archive = await fs.readFile(at(compact + "data.js"));
    assert.ok(archive.length < Buffer.byteLength(original));
    assert.equal(runArchive(archive), JSON.stringify(data));
    assert.equal(await read("data.js"), original);
    assert.deepEqual(
      gunzipSync(await fs.readFile(at(compact + "data.js.gz"))),
      archive,
    );
    assert.equal(
      (await planSite(root)).manifest,
      await read(directory + "full.sha256"),
    );
    const result = run(output);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(info.originals, 2);
    for (const name of [...names, "manifest.sha256"]) {
      assert.deepEqual(
        await fs.readFile(path.join(output, name)),
        await fs.readFile(at(".build/site/" + name)),
        name,
      );
    }
    assert.match(run(output).stderr, /拒绝覆盖/);
    assert.match(run(at(compact + "inside")).stderr, /不能位于输入包内/);
    await assert.rejects(pack(), /拒绝覆盖/);
    const index = JSON.parse(await read(directory + "volumes.v1.json"));
    const piece = directory + index.parts[0].name;
    const bytes = await fs.readFile(at(piece));
    const fail = (pattern) => {
      const response = run(at("拒绝"));
      assert.ok(response.status > 0);
      assert.match(response.stderr, pattern);
    };
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    await put(piece, changed);
    fail(/损坏或版本不符/);
    await fs.unlink(at(piece));
    fail(/ENOENT|缺卷/);
    await put(piece, bytes);
    await put(compact + "unlisted.txt", "保留");
    fail(/清单外/);
    assert.equal(await read(compact + "unlisted.txt"), "保留");
    await fs.unlink(at(compact + "unlisted.txt"));
    const reference = await read(compact + "manifest.sha256");
    await put(
      compact + "manifest.sha256",
      reference.replace(/^[0-9a-f]/, (c) => (c === "a" ? "b" : "a")),
    );
    fail(/损坏或版本不符/);
    await put(compact + "manifest.sha256", reference);
    await put(directory + "volumes.v1.json", {
      ...index,
      version: "a".repeat(64),
    });
    fail(/损坏或版本不符/);
    await assert.rejects(fs.stat(at("拒绝")), { code: "ENOENT" });
    // 缩小分卷上限，覆盖原图跨卷、同内容多地址与重排后的版本头核验。
    const files = JSON.parse(await read(compact + originalsManifestPath)).files;
    await assert.rejects(
      createParts(root, at(directory), files, index.version, 128),
      { code: "EEXIST" },
    );
    await fs.unlink(at(piece));
    index.parts = await createParts(
      root,
      at(directory),
      files,
      index.version,
      128,
    );
    assert.ok(index.parts.length > 1);
    async function replay() {
      const raw = JSON.stringify(index) + "\n";
      await put(directory + "volumes.v1.json", raw);
      return restoreVolumes(at(directory), sha256(raw));
    }
    assert.equal((await replay()).fullSha256, info.fullSha256);
    index.parts.reverse();
    await assert.rejects(replay(), /卷序或版本/);
    assert.equal(
      await read("还原 成品/manifest.sha256"),
      await read(".build/site/manifest.sha256"),
    );
  });
});

test("全国目录增加头像不打散原图集，旧图换版或缺失仍回退", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifest = JSON.parse(
    await fs.readFile(
      path.join(root, "assets/media-optimized/manifest.v1.json"),
    ),
  );
  const baseline = await readAtlas(root, manifest);
  assert.ok(baseline);
  const avatar = Object.keys(baseline.positions)[0];
  const extra = "assets/avatars/g99999999.webp";
  manifest.images[extra] = JSON.parse(JSON.stringify(manifest.images[avatar]));
  assert.deepEqual(await readAtlas(root, manifest), baseline);
  manifest.images[avatar].variants[0].sha256 = "0".repeat(64);
  assert.equal(await readAtlas(root, manifest), null);
  delete manifest.images[avatar];
  assert.equal(await readAtlas(root, manifest), null);
});
