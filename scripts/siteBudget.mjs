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
