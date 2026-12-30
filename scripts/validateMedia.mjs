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

// 只校验本批静态 JPEG 与优化器的有损 WebP。生成时仍由 Pillow 完整解码。
// 摘要只能证明字节没变，不能证明清单里申报的像素尺寸。
function profileJpegMatches(bytes, side) {
  if (
    bytes.length < 4 ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return false;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    const code = bytes[offset + 1];
    const len = bytes.readUInt16BE(offset + 2);
    if (
      len < 2 ||
      offset + 2 + len > bytes.length ||
      code === 0xda ||
      code === 0xd9
    )
      return false;
    if (code === 0xc0 || code === 0xc2)
      return (
        len >= 8 &&
        bytes.readUInt16BE(offset + 5) === side &&
        bytes.readUInt16BE(offset + 7) === side
      );
    offset += 2 + len;
  }
  return false;
}

function profileWebpMatches(bytes, side) {
  return (
    bytes.length >= 30 &&
    bytes.toString("ascii", 12, 16) === "VP8 " &&
    bytes.readUIntBE(23, 3) === 0x9d012a &&
    (bytes.readUInt16LE(26) & 0x3fff) === side &&
    (bytes.readUInt16LE(28) & 0x3fff) === side
  );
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
        ![50, 180].includes(entry.width) ||
        entry.bytes > 64 * 1024 ||
        !profileJpegMatches(bytes, entry.width) ||
        entry.variants.length !== 1 ||
        entry.variants[0]?.width !== Math.min(160, entry.width))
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
        (profileAvatarId(src) && !profileWebpMatches(encoded, variant.width)) ||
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
