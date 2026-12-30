import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safePath, writePublicFile } from "./mediaFiles.mjs";
import { sha256, validateMedia } from "./validateMedia.mjs";
import { archiveJson } from "./compactArchive.mjs";
import { readOrdinaryPublicFile } from "./publicArtifacts.mjs";

// 图集是和原缩略图一起维护的可选派生物。来源变动立即回退独立缩略图，禁止错配头像。
const pinned = {
  count: 398,
  source: "0dce1a573a2ece060db23aa7c7f2bcf29fa99a016ea009be6614fd53bc3bc697",
  digest: "67f6a411a7e004548a1e9371e08edb8c2e06048ffd999e17c565ba7dc113c324",
};
const side = 640;
function atlasInputs(manifest) {
  const tiles = Object.entries(manifest.images)
    .filter(
      ([src, image]) =>
        /^assets\/(?:avatars|weibo-avatars|weibo-api-avatar-candidates)\//u.test(
          src,
        ) && image.variants[0].width <= 96,
    )
    .map(([src, image]) => [src, image.variants[0]])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return identify(tiles);
}
function identify(tiles) {
  const source = sha256(
    JSON.stringify(tiles.map(([key, variant]) => [key, variant.sha256])),
  );
  return { source, tiles };
}
const filename = (digest) =>
  `assets/media-optimized/${digest.slice(0, 20)}-${side}.webp`;

export async function readAtlas(root, manifest) {
  let { source, tiles } = atlasInputs(manifest);
  // 全国目录新增的头像不在历史风格图上。旧图集中每个位置和缩略图摘要
  // 仍须整体匹配原固定指纹；缺图、换图均回退，新增的头像沿用独立变体。
  if (source !== pinned.source && tiles.length > pinned.count) {
    const bytes = await readOrdinaryPublicFile(root, "data.js");
    const archived = JSON.parse(archiveJson(bytes)).groups;
    const paths = new Set(
      archived.map((g) => g.weiboAvatarPath || g.avatarPath),
    );
    ({ source, tiles } = identify(tiles.filter(([src]) => paths.has(src))));
  }
  if (source !== pinned.source) return null;
  const file = filename(pinned.digest);
  const content = await readFile(await safePath(root, file));
  if (sha256(content) !== pinned.digest) throw Error("头像图集校验失败");
  return {
    file,
    side,
    columns: Math.ceil(Math.sqrt(tiles.length)),
    positions: Object.fromEntries(tiles.map(([src], i) => [src, i])),
  };
}

// 只在维护媒体时运行。使用本地浏览器的 WebP 编码器，构建和服务器无需浏览器。
// node scripts/mapAtlas.mjs <本机 playwright 的 index.mjs 路径>，核图后更新 pinned。
export async function generateAtlas(root, page) {
  const { manifest } = await validateMedia(root);
  const { source, tiles } = atlasInputs(manifest);
  const pictures = await Promise.all(
    tiles.map(async ([, v]) => {
      const bytes = await readFile(await safePath(root, v.src));
      if (sha256(bytes) !== v.sha256) throw Error("缩略图在打包期间变更");
      return "data:image/webp;base64," + bytes.toString("base64");
    }),
  );
  const output = await page.evaluate(
    async ({ pictures, side }) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = side;
      const c = canvas.getContext("2d");
      c.imageSmoothingQuality = "high";
      const columns = Math.ceil(Math.sqrt(pictures.length)),
        tile = Math.floor(side / columns);
      for (let i = 0; i < pictures.length; i++) {
        const img = document.createElement("img");
        img.src = pictures[i];
        await img.decode();
        const w = img.naturalWidth,
          h = img.naturalHeight,
          m = Math.min(w, h);
        c.drawImage(
          img,
          (w - m) / 2,
          (h - m) / 2,
          m,
          m,
          (i % columns) * tile,
          Math.floor(i / columns) * tile,
          tile,
          tile,
        );
      }
      return canvas.toDataURL("image/webp", 0.88);
    },
    { pictures, side },
  );
  if (!output.startsWith("data:image/webp;base64,"))
    throw Error("浏览器没有 WebP 编码器");
  const content = Buffer.from(output.split(",")[1], "base64"),
    digest = sha256(content);
  await writePublicFile(root, filename(digest), content);
  console.log({ source, digest, count: tiles.length, bytes: content.length });
}
if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const { chromium } = await import(
    pathToFileURL(path.resolve(process.argv[2])).href
  );
  const browser = await chromium.launch();
  try {
    await generateAtlas(
      fileURLToPath(new URL("../", import.meta.url)),
      await browser.newPage(),
    );
  } finally {
    await browser.close();
  }
}
