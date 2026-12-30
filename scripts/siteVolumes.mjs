import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { safePath } from "./mediaFiles.mjs";
import { sha256 } from "./validateMedia.mjs";
import { readOrdinaryPublicFile } from "./publicArtifacts.mjs";
import { originalsManifestPath } from "./siteManifest.mjs";
import { partHeader, requireNew, restoreVolumes } from "./restoreVolumes.mjs";

// 每卷含版本头也不超过普通单文件上限。允许一张接近上限的原图跨卷。
export async function createParts(
  root,
  directory,
  files,
  version,
  limit = 20_000_000,
) {
  if (!Number.isSafeInteger(limit) || limit < 128 || limit > 20_000_000)
    throw Error("卷大小无效");
  if (!/^[0-9a-f]{64}$/u.test(version)) throw Error("版本无效");
  const parts = [];
  const buffer = Buffer.alloc(limit);
  let offset = 0;
  async function flush() {
    const name =
      "originals-" + String(parts.length + 1).padStart(4, "0") + ".bin";
    const bytes = buffer.subarray(0, offset);
    await fs.writeFile(
      await safePath(directory, name, { write: true }),
      bytes,
      { flag: "wx" },
    );
    parts.push({ name, bytes: offset, sha256: sha256(bytes) });
    offset = 0;
  }
  for (const image of files) {
    const data = await readOrdinaryPublicFile(root, image.path);
    if (data.length !== image.bytes || sha256(data) !== image.sha256)
      throw Error("分卷期间原图变化：" + image.path);
    for (let pos = 0; pos < data.length;) {
      if (!offset) offset = partHeader(version, parts.length + 1).copy(buffer);
      const count = data.copy(buffer, offset, pos);
      pos += count;
      offset += count;
      if (offset === limit) await flush();
    }
  }
  if (offset) await flush();
  return parts;
}

// 只捆绑本地审核过的校验逻辑和 Node 内置模块，还原端不需要仓库、npm 或联网。
async function restoreTool(hash) {
  const built = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      contents: [
        'import {fileURLToPath} from "node:url";',
        'import {restoreVolumes} from "./restoreVolumes.mjs";',
        "const [target,...extra]=process.argv.slice(2);",
        'if (!target || extra.length) throw Error("用法：node restore.mjs <新目录> 或 --verify");',
        'const directory=fileURLToPath(new URL(".",import.meta.url));',
        'const verified=await restoreVolumes(directory,"' +
          hash +
          '",target==="--verify"?undefined:target);',
        "console.log(JSON.stringify(verified));",
      ].join("\n"),
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22.14",
    charset: "utf8",
    write: false,
  });
  return built.outputFiles[0].contents;
}

export async function writeVolumes(root, full, compact, checkSources) {
  const buildDir = path.join(root, ".build");
  const final = path.join(buildDir, "site-volumes");
  const temp = final + ".next";
  const version = sha256(compact.manifest);
  const current = await readOrdinaryPublicFile(
    path.join(buildDir, "site-vault"),
    "manifest.sha256",
  );
  if (sha256(current) !== version)
    throw Error("请先建立同版精简包 --media-vault");
  await requireNew(final);
  await fs.mkdir(temp);
  const put = async (name, data) =>
    fs.writeFile(await safePath(temp, name, { write: true }), data, {
      flag: "wx",
    });
  const files = JSON.parse(compact.compressed.get(originalsManifestPath)).files;
  const parts = await createParts(root, temp, files, version);
  const index =
    JSON.stringify({
      schemaVersion: "idol-offline-volumes-v1",
      version,
      originalsSha256: compact.vault.version,
      fullSha256: sha256(full.manifest),
      fullBytes: full.budget.totalBytes,
      compactBytes: compact.vault.totalBytes,
      parts,
    }) + "\n";
  const indexHash = sha256(index);
  const program = await restoreTool(indexHash);
  await put("volumes.v1.json", index);
  await put("full.sha256", full.manifest);
  await put("restore.mjs", program);
  const verified = await restoreVolumes(temp, indexHash);
  const toolSha256 = sha256(program);
  if (sha256(await readOrdinaryPublicFile(temp, "restore.mjs")) !== toolSha256)
    throw Error("还原程序写入校验失败");
  await checkSources();
  await requireNew(final);
  await fs.rename(temp, final);
  console.log("离线原图分卷已核对，不作为全量发布候选。", {
    ...verified,
    indexHash,
    toolSha256,
  });
  return { ...verified, indexHash, toolSha256 };
}
