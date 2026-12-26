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

export function packagePlan(records, compressed) {
  const manifest = records
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path, "en"))
    .map((item) => `${item.sha256}  ${item.path}\n`)
    .join("");
  const budget = releaseBudget(
    records.reduce((sum, item) => sum + item.bytes, 0),
  );
  return { records, compressed, manifest, budget };
}
