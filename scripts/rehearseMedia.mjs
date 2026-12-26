import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { releaseBudget, packagePlan } from "./siteBudget.mjs";
import { validateMedia, MEDIA_MANIFEST, sha256 } from "./validateMedia.mjs";
import { readAtlas } from "./mapAtlas.mjs";
import { isPublicImage, originalsManifestPath } from "./siteManifest.mjs";
import { buildGroupCatalog } from "./groupCatalog.mjs";
import { readEventAssets, isLocalEventPosterPath } from "./eventAssets.mjs";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const optimized = "assets/media-optimized/";
export const isOriginalMediaPath = (name) =>
  isPublicImage(name) || isLocalEventPosterPath(name);
const sum = (records) =>
  records.reduce((total, record) => total + record.bytes, 0);

function volume(records) {
  const hashes = new Map();
  for (const record of records) {
    const matching = hashes.get(record.sha256) ?? [];
    matching.push(record);
    hashes.set(record.sha256, matching);
  }
  const bytes = sum(records);
  const uniqueBytes = sum(Array.from(hashes.values(), (items) => items[0]));
  return {
    files: records.length,
    bytes,
    uniqueBytes,
    duplicateBytes: bytes - uniqueBytes,
  };
}

// 只认可原地址上的同一份内容。相同哈希可提示复核，绝不能据此丢弃另一个 URL。
export function splitProjection(records) {
  const originals = records.filter((item) =>
    isOriginalMediaPath(item.path.replace(/\.gz$/u, "")),
  );
  const optimizedFiles = records.filter((item) =>
    item.path.startsWith(optimized),
  );
  const media = [...originals, ...optimizedFiles];
  const formal = releaseBudget(sum(records));
  const scenario = (items) => ({
    media: volume(items),
    staticPackage: releaseBudget(formal.totalBytes - sum(items)),
  });
  return {
    formal,
    originals: volume(originals),
    optimized: volume(optimizedFiles),
    originalsOnly: scenario(originals),
    allMedia: scenario(media),
  };
}

export function verifyOriginalLink(html, name, src, variants) {
  const links = [...html.matchAll(/<a\s+href="([^"]+)"[^>]*>查看原图<\/a>/gu)];
  if (links.length !== 1 || links[0][1] !== `../${src}`)
    throw new Error(`原图链接缺失或错配：${name} → ${src}`);
  if (variants) {
    const expected = variants
      .map((item) => `../${item.src} ${item.width}w`)
      .join(", ");
    const preview = html.match(/<img\s+src="([^"]+)"\s+srcset="([^"]+)"/u);
    if (
      !preview ||
      !variants.some((item) => preview[1] === `../${item.src}`) ||
      preview[2] !== expected
    )
      throw new Error(`缩略图与原图错配：${name} → ${src}`);
  }
}

// 字面路径用于定位影响文件。内容指纹拼接的运行时 URL 另外由原图与变体关系补齐。
export function mediaInventory(
  records,
  manifest,
  atlas,
  textFiles,
  expectedLinks,
) {
  const inventory = new Map();
  for (const item of records) {
    const name = item.path.replace(/\.gz$/u, "");
    if (!isOriginalMediaPath(name) && !name.startsWith(optimized)) continue;
    if (inventory.has(item.path)) throw new Error(`重复媒体路径：${item.path}`);
    inventory.set(item.path, {
      ...item,
      role: isOriginalMediaPath(name)
        ? "original"
        : name === MEDIA_MANIFEST
          ? "manifest"
          : name === atlas?.file
            ? "atlas"
            : "variant",
      references: new Set(),
      derivedFrom: new Set(),
      originalLinks: [],
    });
  }
  const requireItem = (name, from, expected) => {
    const item = inventory.get(name);
    if (!item) throw new Error(`媒体引用缺失：${from} → ${name}`);
    if (
      expected &&
      (item.sha256 !== expected.sha256 || item.bytes !== expected.bytes)
    )
      throw new Error(`媒体指纹或字节不符：${name}`);
    return item;
  };
  for (const [src, image] of Object.entries(manifest.images)) {
    requireItem(src, MEDIA_MANIFEST, image);
    for (const variant of image.variants)
      requireItem(variant.src, src, variant).derivedFrom.add(src);
  }
  if (atlas) requireItem(atlas.file, "头像图集");
  for (const [file, body] of textFiles) {
    if (file === "assets/public-artifacts.v1.json" || file === MEDIA_MANIFEST)
      continue;
    for (const [token] of body.matchAll(
      /assets\/[a-z-]+\/[a-z0-9_.-]+\.(?:png|jpe?g|webp|svg)\b/giu,
    )) {
      if (isOriginalMediaPath(token) || token.startsWith(optimized))
        requireItem(token, file).references.add(file);
    }
  }
  for (const [name, src] of expectedLinks) {
    const image = requireItem(src, name);
    const variants = manifest.images[src]?.variants;
    if (!variants?.length) throw new Error(`缺少原图变体：${src}`);
    verifyOriginalLink(textFiles.get(name) ?? "", name, src, variants);
    image.originalLinks.push(name);
  }
  const byHash = new Map();
  for (const item of inventory.values()) {
    if (item.role === "variant" && !item.derivedFrom.size)
      throw new Error(`清单外变体：${item.path}`);
    const paths = byHash.get(item.sha256) ?? [];
    paths.push(item.path);
    byHash.set(item.sha256, paths);
  }
  return [...inventory.values()].map((item) => ({
    ...item,
    derivedFrom: [...item.derivedFrom].sort(),
    references: [...item.references].sort(),
    sameContent: byHash.get(item.sha256).filter((name) => name !== item.path),
  }));
}

export function collectMediaText(files, name, bytes) {
  if (/\.(?:html|js|css|json|svg|ics)$/u.test(name))
    files.set(name, bytes.toString("utf8"));
}

// 预演和紧凑候选均从完整白名单出发，核对每张变体与静态档案的“查看原图”。
export async function auditMedia(root, records, textFiles, dataset) {
  const { manifest } = await validateMedia(root);
  const atlas = await readAtlas(root, manifest);
  const catalog = await buildGroupCatalog(root);
  const links = new Map();
  for (const group of catalog.groups) {
    const src = (group.visual ?? group.avatar)?.src;
    if (src) links.set(`groups/${group.id}.html`, src);
  }
  for (const event of dataset.events) {
    const src = event.poster?.src;
    if (src?.startsWith("assets/")) links.set(`events/${event.id}.html`, src);
  }
  const files = mediaInventory(records, manifest, atlas, textFiles, links);
  return { files, links };
}

// SVG 保持现有普通文件与 gzip 配对。原图仓只接收逐项核准的位图，绝不按哈希合并 URL。
export function originalManifest(records) {
  const files = records
    .filter(
      ({ path: name }) => isOriginalMediaPath(name) && !name.endsWith(".svg"),
    )
    .map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sizes = new Map();
  const names = new Set();
  if (!files.length || files.length > 10000)
    throw new Error("原图清单条目数无效");
  for (const item of files) {
    const key = item.path.toLowerCase();
    if (
      names.has(key) ||
      path.basename(item.path).length > 255 ||
      !Number.isSafeInteger(item.bytes) ||
      item.bytes < 1 ||
      item.bytes > 20_000_000 ||
      typeof item.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(item.sha256) ||
      (sizes.has(item.sha256) && sizes.get(item.sha256) !== item.bytes)
    )
      throw new Error("原图清单条目无效");
    sizes.set(item.sha256, item.bytes);
    names.add(key);
  }
  const raw = Buffer.from(
    JSON.stringify({ schemaVersion: "idol-media-originals-v1", files }) + "\n",
  );
  if (raw.length > 2_000_000) throw new Error("原图清单过大");
  return raw;
}

// 两种候选独立保存。私有构建凭据始终核对完整输入和全部原图，拆包发生在验证之后。
export function projectMediaVault(full) {
  const raw = originalManifest(full.records);
  const files = JSON.parse(raw).files;
  const removed = new Set(files.map((file) => file.path));
  const records = full.records.filter((file) => !removed.has(file.path));
  const compressed = new Map(full.compressed);
  for (const [name, bytes] of [
    [originalsManifestPath, raw],
    [originalsManifestPath + ".gz", gzipSync(raw, { level: 9 })],
  ]) {
    compressed.set(name, bytes);
    records.push({ path: name, bytes: bytes.length, sha256: sha256(bytes) });
  }
  const plan = packagePlan(records, compressed);
  const totalBytes = plan.budget.totalBytes + Buffer.byteLength(plan.manifest);
  return {
    ...plan,
    vault: {
      version: sha256(raw),
      paths: files.length,
      files: records.length,
      totalBytes,
      limitBytes: 60_000_000,
      checksumSha256: sha256(plan.manifest),
    },
  };
}

export async function rehearseMedia(root = defaultRoot) {
  const { planSite } = await import("./packageSite.mjs");
  const textFiles = new Map();
  const full = await planSite(root, (name, bytes) =>
    collectMediaText(textFiles, name, bytes),
  );
  const { records, manifest: checksums } = full;
  const { dataset } = await readEventAssets(root);
  const { files, links } = await auditMedia(root, records, textFiles, dataset);
  const projection = splitProjection(records);
  const affected = new Set(files.flatMap((file) => file.references));
  const summary = {
    ...projection,
    vault: projectMediaVault(full).vault,
    formalFiles: records.length,
    checksumBytes: Buffer.byteLength(checksums),
    checksumSha256: sha256(checksums),
    originalLinks: links.size,
    affectedFiles: affected.size,
    originalsWithoutLiteralUse: files.filter(
      (file) => file.role === "original" && !file.references.length,
    ).length,
    variantsWithoutLiteralUse: files.filter(
      (file) => file.role === "variant" && !file.references.length,
    ).length,
  };
  return {
    schemaVersion: "idol-media-rehearsal-v1",
    summary,
    scope:
      "只读预演。旧地址全部保留，独立媒体按各路径首次完整传输计；指纹去重仅作参考。字面引用不含两份登记清单，未命中字面引用不代表未使用。未模拟缓存、路由切换或权限。",
    affectedFiles: [...affected].sort(),
    files,
  };
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const report = await rehearseMedia();
  console.log(
    JSON.stringify(
      process.argv.includes("--json")
        ? report
        : { ...report.summary, scope: report.scope },
      null,
      2,
    ),
  );
  if (report.summary.formal.status === "blocked") process.exitCode = 1;
}
