import assert from "node:assert/strict";
import test from "node:test";
import {
  mediaInventory,
  splitProjection,
  verifyOriginalLink,
} from "../scripts/rehearseMedia.mjs";

const src = "assets/avatars/g001.jpg";
const duplicate = "assets/avatars/g002.jpg";
const variant = "assets/media-optimized/01234567890123456789-96.webp";
const page = "groups/g001.html";
const link = `<a href="../${src}">查看原图</a>`;
const preview = `<img src="../${variant}" srcset="../${variant} 96w">`;
const items = [
  { path: src, bytes: 30, sha256: "a".repeat(64) },
  { path: duplicate, bytes: 30, sha256: "a".repeat(64) },
  { path: variant, bytes: 4, sha256: "b".repeat(64) },
  {
    path: "assets/media-optimized/manifest.v1.json",
    bytes: 10,
    sha256: "c".repeat(64),
  },
  {
    path: "assets/media-optimized/manifest.v1.json.gz",
    bytes: 5,
    sha256: "d".repeat(64),
  },
  { path: page, bytes: 100, sha256: "e".repeat(64) },
  { path: page + ".gz", bytes: 23, sha256: "f".repeat(64) },
];
const manifest = {
  images: {
    [src]: {
      ...items[0],
      variants: [{ ...items[2], src: variant, width: 96 }],
    },
  },
};
const inspect = (records, text = preview + link) =>
  mediaInventory(
    records,
    manifest,
    null,
    new Map([[page, text]]),
    new Map([[page, src]]),
  );

test("按路径试算不扣重，含 gzip、旧地址、内容重复及变体引用", () => {
  const before = JSON.stringify(items);
  const stats = splitProjection(items);
  assert.equal(stats.formal.totalBytes, 202);
  assert.equal(stats.originals.bytes, 60);
  assert.equal(stats.originals.duplicateBytes, 30);
  assert.equal(stats.originalsOnly.staticPackage.totalBytes, 142);
  assert.equal(stats.allMedia.staticPackage.totalBytes, 123);
  assert.equal(stats.allMedia.media.bytes, 79);
  const files = inspect(items);
  assert.equal(files.length, 5);
  assert.deepEqual(files[0].sameContent, [duplicate]);
  assert.deepEqual(files[0].references, [page]);
  assert.deepEqual(files[0].originalLinks, [page]);
  assert.deepEqual(files[2].derivedFrom, [src]);
  assert.deepEqual(files[2].references, [page]);
  assert.equal(JSON.stringify(items), before);
});

test("旧链接缺失、同内容串图、站外同尾链、变体缺失和清单错配均拒绝", () => {
  for (const bad of [
    "",
    link + link,
    link.replace("href", "data-href"),
    link.replace(src, duplicate),
    link.replace("../", "https://example.org/"),
  ])
    assert.throws(() => verifyOriginalLink(bad, page, src), /原图链接/);
  assert.throws(() => inspect(items, link), /缩略图与原图错配/);
  assert.throws(
    () => inspect(items, preview.replace("96w", "320w") + link),
    /缩略图与原图错配/,
  );
  assert.throws(() => inspect(items.slice(1)), /引用缺失/);
  assert.throws(
    () => inspect(items.filter((item) => item.path !== variant)),
    /引用缺失/,
  );
  assert.throws(
    () => inspect([{ ...items[0], bytes: 31 }, ...items.slice(1)]),
    /指纹或字节/,
  );
  assert.throws(() => inspect([...items, items[0]]), /重复媒体/);
  assert.throws(
    () =>
      inspect([...items, { ...items[2], path: variant.replace("96", "320") }]),
    /清单外变体/,
  );
  assert.throws(
    () => inspect(items, link + '<img src="../assets/avatars/g003.jpg">'),
    /引用缺失/,
  );
});
