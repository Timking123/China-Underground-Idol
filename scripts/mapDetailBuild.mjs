import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { dossier, mapPreview } from "./mapProjection.mjs";

// 复用真实首屏投影与浏览器解码器。只有历史图位有地图详情，新增名录仍为 null。
export async function mapDetailWriter(archive) {
  const compiled = await build({
    entryPoints: [
      fileURLToPath(new URL("../src/site/mapDetailCodec.ts", import.meta.url)),
    ],
    platform: "node",
    format: "esm",
    write: false,
  });
  const { packMapDetail } = await import(
    "data:text/javascript;base64," +
      Buffer.from(compiled.outputFiles[0].contents).toString("base64")
  );
  const first = mapPreview(archive).groups.find((g) => !g.mapSummary);
  const base = first ? JSON.stringify(first) : "";
  const byId = new Map(archive.groups.map((group) => [group.id, group]));
  return (id) => {
    const group = byId.get(id);
    if (!group) return null;
    const detail = dossier(group);
    return id === first?.id ? detail : packMapDetail(detail, base);
  };
}
