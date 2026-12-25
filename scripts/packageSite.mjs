import { lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { readEventAssets, readLocalEventPoster } from "./eventAssets.mjs";
import { publicFiles } from "./siteManifest.mjs";
import {
  publicImageFiles,
  verifyBuildInputs,
  verifyBuildOutputs,
  withSiteLock,
} from "./siteBuildProof.mjs";
import { installCandidate } from "./siteCandidate.mjs";
import {
  artifactManifestPath,
  validateArtifactManifest,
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
  return planFiles(root, localPosters, inspect);
}

async function planFiles(root, localPosters, inspect = () => {}) {
  // 枚举、校验与入包复用同一份清单字节，防止第二次读取时混入另一代文件列表。
  const manifestBytes = await readOrdinaryPublicFile(
    root,
    artifactManifestPath,
  );
  const artifacts = validateArtifactManifest(JSON.parse(manifestBytes));
  const files = [...publicFiles, ...artifacts.files.map((item) => item.path)];
  if ((await lstat(path.join(root, "styles"))).isSymbolicLink())
    throw new Error("公开素材目录不能是符号链接：styles");
  files.push(...(await publicImageFiles(root)));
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
    const bytes =
      file === artifactManifestPath
        ? manifestBytes
        : await readOrdinaryPublicFile(root, file);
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
  return withSiteLock(root, async () => {
    // 先核对维护输入。缺失依据或跨版时，不做全站媒体读取和压缩。
    const { localPosters } = await readEventAssets(root);
    const proof = await verifyBuildInputs(root);
    const plan = await planFiles(root, localPosters);
    const { records, budget } = plan;
    checkReleaseBudget(budget.totalBytes);
    await verifyBuildOutputs(root, proof, localPosters, records);
    await installCandidate(root, plan, async () => {
      // 写入期间还可能发生站外编辑；清单、普通白名单和维护输入须仍属同版。
      await readPublicArtifactManifest(root);
      await verifyBuildOutputs(root, proof, localPosters);
      const current = await verifyBuildInputs(root);
      if (current.inputs !== proof.inputs || current.outputs !== proof.outputs)
        throw new Error("打包期间构建依据已变化，请重新构建");
    });
    console.log(
      `本地发布候选：.build/site，共 ${records.length} 个白名单文件（含 gzip）；未推送、未部署。`,
    );
    return records.map((item) => item.path).sort();
  });
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
)
  await packageSite();
