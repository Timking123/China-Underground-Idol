import { existsSync, openSync, closeSync, fstatSync } from "node:fs";
import path from "node:path";
import { isIP } from "node:net";
import {
  IPv4,
  IPv6,
  HeaderInfoLength,
  VectorIndexRows,
  VectorIndexCols,
  VectorIndexSize,
  loadContent,
  loadHeader,
  loadVectorIndex,
  newWithBuffer,
  newWithVectorIndex,
  versionFromHeader,
  verify,
} from "ip2region.js";
import type { Region } from "../../src/admin/contracts.ts";

export interface GeoLocator {
  ready: boolean;
  locate(ip: string): Promise<Region>;
  close(): void;
}
const unknown: Region = { country: "未知", province: "未知", city: "未知" };
export function createGeoLocator(directory?: string): GeoLocator {
  const files = directory
    ? [
        path.join(directory, "ip2region_v4.xdb"),
        path.join(directory, "ip2region_v6.xdb"),
      ]
    : [];
  if (files.length !== 2 || !files.every(existsSync))
    return { ready: false, locate: async () => ({ ...unknown }), close() {} };
  const searchers: ReturnType<typeof newWithVectorIndex>[] = [];
  try {
    for (const [index, file] of files.entries()) {
      const version = index === 0 ? IPv4 : IPv6;
      // 官方 verifyFromFile 在抛错时不会关闭 fd，这里显式保证失败释放。
      const fd = openSync(file, "r");
      try {
        verify(fd);
        const size = fstatSync(fd).size;
        if (
          size <
            HeaderInfoLength +
              VectorIndexRows * VectorIndexCols * VectorIndexSize ||
          versionFromHeader(loadHeader(fd)) !== version
        )
          throw new Error("IP 地区库索引不完整或版本不匹配");
        // 正常库直接从已验证的描述符载入。超大库沿用向量索引，避免挤占后台内存。
        searchers.push(
          size <= 64 * 1024 * 1024
            ? newWithBuffer(version, loadContent(fd))
            : newWithVectorIndex(version, file, loadVectorIndex(fd)),
        );
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    for (const searcher of searchers) searcher.close();
    console.error("IP 地区库不可用，访问地区将显示未知");
    return { ready: false, locate: async () => ({ ...unknown }), close() {} };
  }
  let closed = false;
  return {
    ready: true,
    async locate(ip) {
      try {
        if (closed) return { ...unknown };
        if (
          /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(
            ip,
          ) ||
          ip === "::1" ||
          /^(?:fc|fd|fe80:)/iu.test(ip)
        )
          return { country: "本地网络", province: "未知", city: "未知" };
        const result = await searchers[isIP(ip) === 6 ? 1 : 0].search(ip);
        const parts = result.split("|");
        const clean = (value: string | undefined): string =>
          value && value !== "0" && value.length <= 80 ? value : "未知";
        return {
          country: clean(parts[0]),
          province: clean(parts[1]),
          city: clean(parts[2]),
        };
      } catch {
        return { ...unknown };
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const searcher of searchers) searcher.close();
      searchers.length = 0;
    },
  };
}
