import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { normalizeGzipOS, releaseGzip } from "../scripts/siteBudget.mjs";
import { packageSite } from "../scripts/packageSite.mjs";
import { originalManifest, rehearseMedia } from "../scripts/rehearseMedia.mjs";
import { originalsManifestPath } from "../scripts/siteManifest.mjs";
import { MEDIA_MANIFEST, sha256 } from "../scripts/validateMedia.mjs";
import { withTinySite } from "./packageSiteFixture.mjs";

const avatar = "assets/avatars/g001.webp";
const poster = "assets/event-posters/show-1.jpg";
const image = { path: avatar, sha256: "a".repeat(64), bytes: 1 };

test("发布 gzip 只统一 OS 字节，保留九级压缩、正文和尾部校验", () => {
  for (const raw of [
    Buffer.alloc(0),
    Buffer.from("合成场次\r\n日历与原图\n"),
    Buffer.alloc(16385, 0xff),
  ]) {
    const expected = gzipSync(raw, { level: 9 });
    expected[9] = 255;
    const actual = releaseGzip(raw);
    assert.deepEqual(actual, expected);
    assert.deepEqual(gunzipSync(actual), raw);
    for (const os of [3, 10, 255]) {
      const variant = Buffer.from(expected);
      variant[9] = os;
      assert.deepEqual(normalizeGzipOS(variant), expected);
    }
  }
});

test("发布 gzip 对截断、错误格式、头校验和扩展标记在改写前拒绝", () => {
  const raw = gzipSync("", { level: 9 });
  raw[9] = 3;
  assert.throws(() => normalizeGzipOS(raw.subarray(0, 19)), /gzip 头/u);
  for (const [index, mask] of [
    [0, 1],
    [1, 1],
    [2, 1],
    ...[1, 2, 4, 8, 16, 32, 64, 128].map((flag) => [3, flag]),
  ]) {
    const invalid = Buffer.from(raw);
    invalid[index] ^= mask;
    const before = Buffer.from(invalid);
    assert.throws(() => normalizeGzipOS(invalid), /gzip 头/u);
    assert.deepEqual(invalid, before);
  }
});

test("清单按 URL 排序，保留同内容不同路径，只转交原始位图", () => {
  const other = { ...image, path: poster };
  const raw = originalManifest([
    other,
    ...[
      "assets/avatars/g001.svg",
      "assets/avatars/g001.svg.gz",
      "assets/media-optimized/123456789abcdef12345-1.webp",
      "assets/event-posters/../show.jpg",
      "assets/event-posters/test.jpg.gz",
    ].map((path) => ({ ...image, path })),
    image,
  ]);
  assert.equal(
    raw.toString(),
    JSON.stringify({
      schemaVersion: "idol-media-originals-v1",
      files: [image, other],
    }) + "\n",
  );
  for (const rows of [
    [],
    [image, image],
    [image, { ...other, bytes: 2 }],
    ...[0, 1.5, 20_000_001].map((bytes) => [{ ...image, bytes }]),
    [{ ...image, sha256: "A".repeat(64) }],
    ["g001A", "g001a"].map((id) => ({
      ...image,
      path: "assets/avatars/" + id + ".jpg",
    })),
  ])
    assert.throws(() => originalManifest(rows), /原图清单/);
});

test("同名换图时旧缩略图阻止复用候选，完整留存旧候选后才生成新版", async () => {
  await withTinySite(async ({ root, at, put, read, build }) => {
    const pack = () => packageSite(root, { mediaVault: true });
    const current = ".build/site-vault";
    const saved = ".build/reviewed-old";
    await pack();
    const old = await read(current + "/manifest.sha256");
    const media = JSON.parse(await read(MEDIA_MANIFEST));
    const entry = media.images[avatar];
    const previous = entry.variants[0].src;
    const pixel = await readFile(at(avatar));
    // 合成像素添加合法的空 RIFF 区块，原图指纹改变，像素与优化图内容可以相同。
    const changed = Buffer.concat([
      pixel,
      Buffer.from("JUNK"),
      Buffer.alloc(4),
    ]);
    changed.writeUInt32LE(changed.length - 8, 4);
    entry.sha256 = sha256(changed);
    entry.bytes = changed.length;
    const next = `assets/media-optimized/${entry.sha256.slice(0, 20)}-1.webp`;
    entry.variants[0].src = next;
    await put(avatar, changed);
    await rename(at(previous), at(next));
    await put(MEDIA_MANIFEST, media);
    await build("换图版");
    await assert.rejects(pack(), /已撤下或非白名单文件/);
    assert.equal(await read(current + "/manifest.sha256"), old);
    await rename(at(current), at(saved));
    const names = await pack();
    assert.ok(names.includes(next) && !names.includes(previous));
    assert.equal(await read(saved + "/manifest.sha256"), old);
    assert.deepEqual(await readFile(at(saved + "/" + previous)), pixel);
    assert.deepEqual(await readFile(at(current + "/" + next)), pixel);
    const inventory = JSON.parse(
      await read(current + "/" + originalsManifestPath),
    );
    assert.equal(inventory.files[0].sha256, sha256(changed));
  });
});

test("紧凑包显式启用，两份清单及 gzip 同版，原图留在完整包，异常保留既有候选", async () => {
  await withTinySite(async ({ root, at, read, put }) => {
    const full = await packageSite(root);
    const old = await read(".build/site/manifest.sha256");
    const prefix = ".build/site-vault/";
    const compact = () => packageSite(root, { mediaVault: true });
    const names = await compact();
    assert.deepEqual(
      names,
      [
        ...full.filter((name) => name !== avatar),
        originalsManifestPath,
        originalsManifestPath + ".gz",
      ].sort(),
    );
    const pixel = await readFile(at(avatar));
    const manifest = await read(prefix + "manifest.sha256");
    const raw = await readFile(at(prefix + originalsManifestPath));
    const {
      summary: { vault },
    } = await rehearseMedia(root);
    assert.equal(vault.version, sha256(raw));
    assert.equal(vault.checksumSha256, sha256(manifest));
    assert.equal(vault.files, names.length);
    let total = Buffer.byteLength(manifest);
    for (const name of names) {
      const bytes = await readFile(at(prefix + name));
      total += bytes.length;
      if (!name.endsWith(".gz")) continue;
      assert.equal(bytes[9], 255, name);
      assert.deepEqual(
        gunzipSync(bytes),
        await readFile(at(prefix + name.slice(0, -3))),
        name,
      );
      if (name !== originalsManifestPath + ".gz")
        assert.deepEqual(
          bytes,
          await readFile(at(".build/site/" + name)),
          name,
        );
    }
    assert.equal(vault.totalBytes, total);
    assert.deepEqual(
      raw,
      originalManifest([
        { path: avatar, bytes: pixel.length, sha256: sha256(pixel) },
      ]),
    );
    const gz = await readFile(at(prefix + originalsManifestPath + ".gz"));
    assert.deepEqual(gunzipSync(gz), raw);
    assert.ok(
      manifest.includes(sha256(raw) + "  " + originalsManifestPath + "\n"),
    );
    assert.ok(
      manifest.includes(sha256(gz) + "  " + originalsManifestPath + ".gz\n"),
    );
    assert.ok(!manifest.includes(avatar));
    assert.deepEqual(await compact(), names);
    assert.equal(await read(prefix + "manifest.sha256"), manifest);
    assert.equal(await read(".build/site/manifest.sha256"), old);
    assert.deepEqual(await readFile(at(".build/site/" + avatar)), pixel);
    await put(prefix + "unknown", "保留");
    await assert.rejects(compact(), /非白名单/);
    await put(avatar, "变化");
    await assert.rejects(compact(), /构建版本不符/);
    assert.equal(await read(prefix + "unknown"), "保留");
    assert.equal(await read(prefix + "manifest.sha256"), manifest);
  });
});
