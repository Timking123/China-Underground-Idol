import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { packageSite } from "../scripts/packageSite.mjs";
import { originalManifest, rehearseMedia } from "../scripts/rehearseMedia.mjs";
import { originalsManifestPath } from "../scripts/siteManifest.mjs";
import { sha256 } from "../scripts/validateMedia.mjs";
import { withTinySite } from "./packageSiteFixture.mjs";

const avatar = "assets/avatars/g001.webp";
const poster = "assets/event-posters/show-1.jpg";
const image = { path: avatar, sha256: "a".repeat(64), bytes: 1 };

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
    for (const name of names)
      total += (await readFile(at(prefix + name))).length;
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
