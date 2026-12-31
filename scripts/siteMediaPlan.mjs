import path from "node:path";
import { gunzipSync } from "node:zlib";
import { isLocalEventPosterPath } from "./eventAssets.mjs";
import { isPublicImage, originalsManifestPath } from "./siteManifest.mjs";
import { sha256 } from "./validateMedia.mjs";
import {
  maxEntries,
  packageContents,
  packagePlan,
  releaseGzip,
  vaultLimitBytes,
} from "./siteBudget.mjs";

export const isOriginalMediaPath = (name) =>
  isPublicImage(name) || isLocalEventPosterPath(name);
const bitmap = ({ path: name }) =>
  isOriginalMediaPath(name) && !name.endsWith(".svg");

// SVG 保持现有普通文件与 gzip 配对。原图仓只接收逐项核准的位图，绝不按哈希合并 URL。
export function originalManifest(records) {
  const files = records
    .filter(bitmap)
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

// 原图索引及其 gzip 的实际字节同时用于容量预判和正式精简包。
function vaultInputs(full) {
  const raw = originalManifest(full.records);
  const files = JSON.parse(raw).files;
  const removed = new Set(files.map((file) => file.path));
  const records = full.records.filter((file) => !removed.has(file.path));
  const compressed = new Map(full.compressed);
  for (const [name, bytes] of [
    [originalsManifestPath, raw],
    [originalsManifestPath + ".gz", releaseGzip(raw)],
  ]) {
    compressed.set(name, bytes);
    records.push({ path: name, bytes: bytes.length, sha256: sha256(bytes) });
  }
  return { records, compressed, raw, paths: files.length };
}

const groupGzip = [
  /^assets\/page-data\/groups\/g\d{3,8}\.json\.gz$/u,
  /^groups\/g\d{3,8}\.html\.gz$/u,
];

export function matchesGroupGzip(name, bytes, originalHash) {
  return (
    groupGzip.some((pattern) => pattern.test(name)) &&
    originalHash !== undefined &&
    sha256(gunzipSync(bytes, { maxOutputLength: 20_000_000 })) === originalHash
  );
}

// 先按未删减的两份计划核算。只在硬限已触发时逐类省去预压缩副本。
// 普通包可以没有位图，显式请求精简包仍须通过原图清单校验。
export function fitSitePlan(records, compressed) {
  let compact = records.some(bitmap)
    ? vaultInputs({ records, compressed }).records
    : null;
  const omitted = new Set();
  for (const pattern of groupGzip) {
    const usage = compact && packageContents(compact);
    if (
      records.length <= maxEntries &&
      (!compact ||
        (compact.length <= maxEntries &&
          usage.budget.totalBytes + Buffer.byteLength(usage.manifest) <
            vaultLimitBytes))
    )
      break;
    // 副本在内存中由打包器生成，原文件与其余路径不能随降档消失。
    if (!omitted.size) packageContents(records);
    const hashes = new Map(records.map((file) => [file.path, file.sha256]));
    for (const { path: name, bytes, sha256: hash } of records) {
      if (!pattern.test(name)) continue;
      const data = compressed.get(name);
      if (
        !data ||
        data.length !== bytes ||
        sha256(data) !== hash ||
        !matchesGroupGzip(name, data, hashes.get(name.slice(0, -3)))
      )
        throw Error("单团预压缩副本与计划不符：" + name);
      omitted.add(name);
    }
    records = records.filter((file) => !omitted.has(file.path));
    compact = compact?.filter((file) => !omitted.has(file.path));
  }
  if (!omitted.size) return packagePlan(records, compressed);
  const selected = new Map(compressed);
  for (const name of omitted) selected.delete(name);
  return { ...packagePlan(records, selected), omittedGzip: omitted };
}

// 两种候选独立保存。私有构建凭据始终核对完整输入和全部原图，拆包发生在验证之后。
export function projectMediaVault(full) {
  const { records, compressed, raw, paths } = vaultInputs(full);
  const plan = packagePlan(records, compressed);
  const totalBytes = plan.budget.totalBytes + Buffer.byteLength(plan.manifest);
  return {
    ...plan,
    ...(full.omittedGzip && { omittedGzip: full.omittedGzip }),
    vault: {
      version: sha256(raw),
      paths,
      files: records.length,
      totalBytes,
      limitBytes: vaultLimitBytes,
      checksumSha256: sha256(plan.manifest),
    },
  };
}
