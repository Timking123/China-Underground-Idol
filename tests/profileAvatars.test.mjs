import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  checkProfileAvatar,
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
