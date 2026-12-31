import { gzipSync } from "node:zlib";

// RFC 1952 §2.3.1 的 OS=255 表示未知系统。只处理刚生成的无扩展头，
// 遇到任何 FLG（包括头校验 FHCRC）都停止，避免改坏校验或误改其他格式。
export function normalizeGzipOS(gzip) {
  if (
    gzip.length < 20 ||
    gzip[0] !== 0x1f ||
    gzip[1] !== 0x8b ||
    gzip[2] !== 8 ||
    gzip[3] !== 0
  )
    throw new Error("发布预压缩的 gzip 头异常或带有附加标记");
  gzip[9] = 255;
  return gzip;
}

export function releaseGzip(bytes) {
  return normalizeGzipOS(gzipSync(bytes, { level: 9 }));
}

// 与两级发布器一致，计入每个 gzip 副本，校验清单自身的磁盘占用另列。
export function releaseBudget(totalBytes) {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0)
    throw new Error("发布字节数无效");
  const limitBytes = 512_000_000;
  const targetBytes = (limitBytes * 9) / 10;
  return {
    totalBytes,
    limitBytes,
    targetBytes,
    remainingBytes: limitBytes - totalBytes,
    remainingPercent: ((limitBytes - totalBytes) / limitBytes) * 100,
    reduceForReserveBytes: Math.max(0, totalBytes - targetBytes),
    status:
      totalBytes > limitBytes
        ? "blocked"
        : totalBytes > targetBytes
          ? "warning"
          : "ok",
  };
}

export const maxEntries = 10_000;
export const vaultLimitBytes = 60_000_000;

// 与正式清单共用序列化及文件上限。投影只推迟条目数裁决，不豁免其他错误。
export function packageContents(records) {
  for (const { bytes } of records)
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 20_000_000)
      throw Error("发布单文件字节数无效或超限");
  const manifest = records
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path, "en"))
    .map((item) => `${item.sha256}  ${item.path}\n`)
    .join("");
  if (Buffer.byteLength(manifest) > 2_000_000) throw Error("发布清单过大");
  const budget = releaseBudget(
    records.reduce((sum, item) => sum + item.bytes, 0),
  );
  return { manifest, budget };
}

export function packagePlan(records, compressed) {
  // 与两级发布器逐路径计数，原图、变体和预压缩副本各占一项。
  if (records.length > maxEntries) throw Error("发布清单超过 10000 项");
  return { records, compressed, ...packageContents(records) };
}

export function checkVaultSize(totalBytes) {
  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < 0 ||
    totalBytes >= vaultLimitBytes
  )
    throw new Error("紧凑候选含清单必须小于 60 MB");
}
