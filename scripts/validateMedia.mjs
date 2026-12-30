import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readJson, safePath } from "./mediaFiles.mjs";

export const MEDIA_MANIFEST = "assets/media-optimized/manifest.v1.json";
export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

// 全国补录的小图按档号、正式主页与观察出处联合核对，旧图路径继续沿用原契约。
export function profileAvatarId(src) {
  return /^assets\/avatars\/(g\d{3,8})-profile\.jpg$/u.exec(src)?.[1];
}

export function checkProfileAvatar(src, sources, group) {
  const id = profileAvatarId(src);
  if (!id) return;
  const uid =
    Array.isArray(sources) &&
    sources.length === 1 &&
    typeof sources[0] === "string" &&
    /^https:\/\/(?:www\.sina\.cn\/media|weibo\.com\/u)\/([1-9]\d{5,19})$/u.exec(
      sources[0],
    )?.[1];
  if (
    !uid ||
    (group &&
      (id !== group.id ||
        group.officialUrl !== "https://weibo.com/u/" + uid ||
        group.avatar?.src !== src ||
        group.avatar.sourceUrl !== sources[0]))
  )
    throw new Error("公开档头头像的档号、官号或来源不符：" + id);
}

/** 无 Python 的发布校验；来源或任一变体改变均须重建，不能静默退回错误素材。 */
export async function validateMedia(root) {
  const manifest = await readJson(root, MEDIA_MANIFEST);
  if (
    manifest.schemaVersion !== "idol-media-v1" ||
    !manifest.images ||
    Array.isArray(manifest.images) ||
    !Object.keys(manifest.images).length
  )
    throw new Error("图片清单无效或为空");
  const files = new Set([MEDIA_MANIFEST]);
  for (const [src, entry] of Object.entries(manifest.images)) {
    if (
      !/^assets\/(?:avatars|weibo-avatars|weibo-api-avatar-candidates|group-visuals|posters|profile-covers|weibo-cached-visuals|event-posters)\/[a-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/.test(
        src,
      )
    )
      throw new Error(`非白名单图片：${src}`);
    const bytes = await readFile(await safePath(root, src));
    if (sha256(bytes) !== entry.sha256 || bytes.length !== entry.bytes)
      throw new Error(`原图已变更：${src}`);
    if (
      ![entry.width, entry.height].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      ) ||
      !Array.isArray(entry.variants) ||
      !entry.variants.length ||
      !Array.isArray(entry.sources)
    )
      throw new Error(`图片尺寸或来源无效：${src}`);
    checkProfileAvatar(src, entry.sources);
    if (
      profileAvatarId(src) &&
      (entry.width !== entry.height ||
        entry.width > 320 ||
        entry.width < 40 ||
        entry.bytes > 64 * 1024 ||
        bytes.length < 4 ||
        bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9 ||
        entry.variants[0]?.width !== Math.min(96, entry.width))
    )
      throw new Error("公开档头头像尺寸或格式不符：" + src);
    let previous = 0;
    for (const variant of entry.variants) {
      if (
        !Number.isSafeInteger(variant.width) ||
        variant.width <= previous ||
        variant.width > 640 ||
        variant.width > entry.width ||
        variant.height !==
          Math.max(
            1,
            Math.round((entry.height * variant.width) / entry.width),
          ) ||
        variant.src !==
          `assets/media-optimized/${entry.sha256.slice(0, 20)}-${variant.width}.webp`
      )
        throw new Error(`变体尺寸或路径错误：${src}`);
      const encoded = await readFile(await safePath(root, variant.src));
      if (
        sha256(encoded) !== variant.sha256 ||
        encoded.length !== variant.bytes ||
        encoded.toString("ascii", 0, 4) !== "RIFF" ||
        encoded.toString("ascii", 8, 12) !== "WEBP" ||
        encoded.readUInt32LE(4) !== encoded.length - 8
      )
        throw new Error(`变体损坏：${variant.src}`);
      previous = variant.width;
      files.add(variant.src);
    }
  }
  return { files: [...files].sort(), manifest };
}
