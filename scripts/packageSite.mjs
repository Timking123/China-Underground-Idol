import { readdir, mkdir, writeFile, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { readEventAssets, readLocalEventPoster } from "./eventAssets.mjs";
import { publicFiles, imageFolders, isPublicImage } from "./siteManifest.mjs";
import {
  readPublicArtifactManifest,
  readOrdinaryPublicFile,
} from "./publicArtifacts.mjs";
import { gzipSync } from "node:zlib";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compressible = /\.(?:html|css|js|json|ics|svg)$/u;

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

export function checkReleaseBudget(totalBytes) {
  const budget = releaseBudget(totalBytes);
  const message = `发布包 ${totalBytes} / ${budget.limitBytes} 字节（含 gzip），余量 ${budget.remainingBytes} 字节（${budget.remainingPercent.toFixed(2)}%），恢复 10% 余量需减少 ${budget.reduceForReserveBytes} 字节。`;
  if (budget.status === "blocked")
    throw new Error(`发布容量超限，停止写入。${message}`);
  if (budget.status === "warning") console.warn(`容量预警：${message}`);
  else console.log(message);
}

// 预演和正式候选共用白名单、读取校验、压缩级别、指纹和排序。预演只读。
export async function planSite(root = defaultRoot, inspect = () => {}) {
  const { localPosters } = await readEventAssets(root);
  const artifacts = await readPublicArtifactManifest(root);
  const files = [...publicFiles, ...artifacts.files.map((item) => item.path)];
  for (const directory of [
    "assets",
    "styles",
    ...imageFolders.map((folder) => `assets/${folder}`),
  ]) {
    if ((await lstat(path.join(root, directory))).isSymbolicLink())
      throw new Error(`公开素材目录不能是符号链接：${directory}`);
  }
  for (const folder of imageFolders) {
    for (const entry of await readdir(path.join(root, "assets", folder), {
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !isPublicImage(`assets/${folder}/${entry.name}`))
        throw new Error(`非白名单素材：${folder}/${entry.name}`);
      files.push(`assets/${folder}/${entry.name}`);
    }
  }
  files.push(...localPosters);
  files.sort();
  const registered = new Map(artifacts.files.map((item) => [item.path, item]));
  const records = [];
  const compressed = new Map();
  const include = (name, bytes) => {
    const sha256 = digest(bytes);
    const item = registered.get(name);
    if (item && (item.bytes !== bytes.length || item.sha256 !== sha256))
      throw new Error(`生成资源已变化，请重新构建：${name}`);
    records.push({ path: name, bytes: bytes.length, sha256 });
  };
  for (const file of files) {
    const bytes = await readOrdinaryPublicFile(root, file);
    include(file, bytes);
    if (
      localPosters.includes(file) &&
      !(await readLocalEventPoster(root, file)).equals(bytes)
    )
      throw new Error(`活动海报在预检期间变化：${file}`);
    inspect(file, bytes);
    if (compressible.test(file)) {
      const gzip = gzipSync(bytes, { level: 9 });
      compressed.set(`${file}.gz`, gzip);
      include(`${file}.gz`, gzip);
    }
  }
  if (
    new Set(records.map((item) => item.path.toLowerCase())).size !==
    records.length
  )
    throw new Error("候选包路径重复");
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

export async function packageSite(root = defaultRoot) {
  const { records, compressed, manifest, budget } = await planSite(root);
  checkReleaseBudget(budget.totalBytes);
  const output = path.join(root, ".build", "site");

  async function existingFiles(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const found = [];
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("发布目录不能包含符号链接");
      if (entry.isDirectory()) found.push(...(await existingFiles(target)));
      else {
        if (!entry.isFile() || (await lstat(target)).nlink !== 1)
          throw new Error("发布目标必须为独立普通文件");
        found.push(path.relative(output, target).split(path.sep).join("/"));
      }
    }
    return found;
  }

  // 重建仅覆盖白名单文件；发现其他文件即停止，不自动清空目录。
  for (const directory of [path.join(root, ".build"), output]) {
    try {
      if ((await lstat(directory)).isSymbolicLink())
        throw new Error("发布目录不能是符号链接");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const files = records.map((item) => item.path);
  const allowed = new Set([...files, "manifest.sha256"]);
  for (const file of await existingFiles(output)) {
    if (!allowed.has(file))
      throw new Error(`发布目录存在非白名单文件：${file}`);
  }
  for (const { path: file, sha256 } of records) {
    const bytes =
      compressed.get(file) ?? (await readOrdinaryPublicFile(root, file));
    if (digest(bytes) !== sha256)
      throw new Error(`发布源在预检后变化：${file}`);
    const target = path.join(output, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  await writeFile(path.join(output, "manifest.sha256"), manifest, "utf8");
  console.log(
    `本地发布候选：.build/site，共 ${files.length} 个白名单文件（含 gzip）；未推送、未部署。`,
  );
  return files.sort();
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
)
  await packageSite();
