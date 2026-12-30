import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  checkProfileAvatar,
  validateMedia,
  sha256,
  MEDIA_MANIFEST,
  profileAvatarId,
} from "../scripts/validateMedia.mjs";
import { readAtlas } from "../scripts/mapAtlas.mjs";
import { projectMapMedia } from "../scripts/mapProjection.mjs";
import { isPublicImage } from "../scripts/siteManifest.mjs";

const load = async (file) => JSON.parse(await readFile(file, "utf8"));

test("公开档头头像限同一档号、同一官号和无签名的来源页", () => {
  const src = "assets/avatars/g1234-profile.jpg";
  const sourceUrl = "https://www.sina.cn/media/1234567890";
  const group = {
    id: "g1234",
    officialUrl: "https://weibo.com/u/1234567890",
    avatar: { src, sourceUrl },
  };
  assert.ok(isPublicImage(src));
  assert.equal(profileAvatarId(src), group.id);
  assert.doesNotThrow(() => checkProfileAvatar(src, [sourceUrl], group));
  assert.doesNotThrow(() =>
    checkProfileAvatar(src, [group.officialUrl], {
      ...group,
      avatar: { src, sourceUrl: group.officialUrl },
    }),
  );
  for (const sources of [
    [],
    [sourceUrl, sourceUrl],
    [sourceUrl + "?x=1"],
    ["https://www.sina.cn.evil/media/1234567890"],
    ["https://weibo.com/n/1234567890"],
    ["https://weibo.com/u/1234567890?x=1"],
    [sourceUrl + "/"],
    [null],
  ]) {
    assert.throws(
      () => checkProfileAvatar(src, sources, group),
      /官号或来源不符/,
    );
  }
  for (const patch of [
    { id: "g123" },
    { officialUrl: null },
    { officialUrl: "https://weibo.com/u/1234567891" },
    { avatar: null },
    { avatar: { src, sourceUrl: null } },
  ]) {
    assert.throws(
      () => checkProfileAvatar(src, [sourceUrl], { ...group, ...patch }),
      /官号或来源不符/,
    );
  }
  assert.equal(profileAvatarId("assets/avatars/g001.jpg"), undefined);
  assert.equal(profileAvatarId("assets/posters/g1234-profile.jpg"), undefined);
});

test("补录档头小图走独立缩略图，图集原输入变更时拒绝错配", async () => {
  const manifest = await load(MEDIA_MANIFEST);
  const atlas = await readAtlas(process.cwd(), manifest);
  assert.ok(atlas);
  const images = manifest.images;
  const [legacy] = Object.keys(atlas.positions);
  const src = "assets/avatars/g99999999-profile.jpg";
  const extra = { ...images, [src]: images[legacy] };
  const expanded = await readAtlas(process.cwd(), { images: extra });
  assert.deepEqual(expanded, atlas);
  assert.ok(!Object.hasOwn(expanded.positions, src));
  const paths = { [src]: extra[src].variants[0].src };
  const media = projectMapMedia(extra, paths, expanded);
  assert.equal(media.paths[src][1], extra[src].variants[0].width);
  extra[legacy] = globalThis.structuredClone(images[legacy]);
  extra[legacy].variants[0].sha256 = "0".repeat(64);
  assert.equal(await readAtlas(process.cwd(), { images: extra }), null);
  delete extra[legacy];
  assert.equal(await readAtlas(process.cwd(), { images: extra }), null);
});

test("公开头像保留原图，只生成一份匹配图位的同源 WebP，重算摘要也不能冒充尺寸", async (t) => {
  const manifest = await load(MEDIA_MANIFEST);
  const selected = Object.entries(manifest.images).filter(([src]) =>
    profileAvatarId(src),
  );
  const dir = await mkdtemp(path.join(tmpdir(), "profile-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = async (key, bytes) => {
    const target = path.join(dir, key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  };
  for (const [side, target] of [
    [50, 50],
    [180, 160],
  ]) {
    const pair = selected.find(([, entry]) => entry.width === side);
    // 后续补齐高清图后允许旧 50px 存量归零。
    if (!pair && side === 50) continue;
    assert.ok(pair);
    const [src, entry] = pair;
    const variant = entry.variants[0];
    assert.deepEqual(
      entry.variants.map((v) => v.width),
      [target],
    );
    const original = await readFile(src);
    const encoded = await readFile(variant.src);
    await put(src, original);
    await put(variant.src, encoded);
    const save = async (data) =>
      put(
        MEDIA_MANIFEST,
        JSON.stringify({
          schemaVersion: "idol-media-v1",
          images: { [src]: data },
        }),
      );
    await save(entry);
    assert.equal((await validateMedia(dir)).files.length, 2);
    await save({ ...entry, height: side - 1 });
    await assert.rejects(validateMedia(dir), /尺寸或格式不符/);
    await save({ ...entry, variants: [variant, variant] });
    await assert.rejects(validateMedia(dir), /尺寸或格式不符/);
    const other = Buffer.from(encoded);
    other.writeUInt16LE(target - 1, 26);
    await put(variant.src, other);
    await save({ ...entry, variants: [{ ...variant, sha256: sha256(other) }] });
    await assert.rejects(validateMedia(dir), /变体损坏/);
    await put(variant.src, encoded);
    const resized = Buffer.from(original);
    const offset = resized.indexOf(Buffer.from([0xff, 0xc0]));
    assert.ok(offset > 0);
    resized.writeUInt16BE(side + 1, offset + 7);
    await put(src, resized);
    await save({ ...entry, sha256: sha256(resized) });
    await assert.rejects(validateMedia(dir), /尺寸或格式不符/);
  }
});
