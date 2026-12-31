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
import { releaseBudget, releaseGzip, checkVaultSize } from "./siteBudget.mjs";
import { fitSitePlan } from "./siteMediaPlan.mjs";
import { compactArchive } from "./compactArchive.mjs";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compressible = /\.(?:html|css|js|json|ics|svg)$/u;

// 旧日历已有独立的 .gz 地址，完整保留。新团尚无场次时，六行日历通常比其 gzip 还小。
// 仅识别生成器的空日历格式。出现事件、附加字段、其他类型或长内容即恢复预压缩。
export function needsGzip(file, bytes) {
  if (!compressible.test(file)) return false;
  const id = /^feeds\/v1\/groups\/g([1-9]\d{2,7})\.ics$/u.exec(file);
  if (!id || Number(id[1]) < 786 || bytes.length >= 256) return true;
  const lines = bytes.toString("utf8").split("\r\n");
  return !(
    lines.length === 7 &&
    lines[0] === "BEGIN:VCALENDAR" &&
    lines[1] === "VERSION:2.0" &&
    lines[2] === "PRODID:-//China Underground Idol//Subscriptions v1//ZH-CN" &&
    lines[3] === "CALSCALE:GREGORIAN" &&
    /^X-WR-CALNAME:[^\r\n]+ · 地偶演出$/u.test(lines[4]) &&
    lines[5] === "END:VCALENDAR" &&
    lines[6] === ""
  );
}

export { releaseBudget };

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

async function planFiles(root, localPosters, inspect, proof) {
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
  const sourceRecords = [];
  const include = (name, bytes) => {
    const sha256 = digest(bytes);
    const item = registered.get(name);
    if (item && (item.bytes !== bytes.length || item.sha256 !== sha256))
      throw new Error(`生成资源已变化，请重新构建：${name}`);
    records.push({ path: name, bytes: bytes.length, sha256 });
  };
  for (const file of files) {
    const original =
      file === artifactManifestPath
        ? manifestBytes
        : await readOrdinaryPublicFile(root, file);
    // 构建凭据与媒体引用核验仍取原文件。两包清单、gzip 和落盘均取同一发布副本。
    const bytes = file === "data.js" ? compactArchive(original) : original;
    if (bytes !== original) compressed.set(file, bytes);
    include(file, bytes);
    sourceRecords.push(
      bytes === original
        ? records.at(-1)
        : { path: file, sha256: digest(original) },
    );
    if (
      localPosters.includes(file) &&
      !(await readLocalEventPoster(root, file)).equals(bytes)
    )
      throw new Error(`活动海报在预检期间变化：${file}`);
    inspect(file, original);
    if (needsGzip(file, bytes)) {
      const gzip = releaseGzip(bytes);
      compressed.set(`${file}.gz`, gzip);
      include(`${file}.gz`, gzip);
    }
  }
  if (
    new Set(records.map((item) => item.path.toLowerCase())).size !==
    records.length
  )
    throw new Error("候选包路径重复");
  if (proof) await verifyBuildOutputs(root, proof, localPosters, sourceRecords);
  return fitSitePlan(records, compressed);
}

export async function packageSite(
  root = defaultRoot,
  { mediaVault = false, mediaVolumes = false } = {},
) {
  return withSiteLock(root, async () => {
    // 先核对维护输入。缺失依据或跨版时，不做全站媒体读取和压缩。
    const { localPosters, dataset } = await readEventAssets(root);
    const proof = await verifyBuildInputs(root);
    const media =
      mediaVault || mediaVolumes ? await import("./rehearseMedia.mjs") : null;
    const textFiles = new Map();
    const full = await planFiles(
      root,
      localPosters,
      (name, bytes) => media?.collectMediaText(textFiles, name, bytes),
      proof,
    );
    let plan = full;
    if (media) {
      const { links } = await media.auditMedia(
        root,
        full.records,
        textFiles,
        dataset,
      );
      plan = media.projectMediaVault(full);
      const { version, paths, totalBytes } = plan.vault;
      checkVaultSize(totalBytes);
      console.log(
        `原图仓版本 ${version}，保留 ${paths} 个原图地址，已核对 ${links.size} 个原图入口。含校验清单共 ${totalBytes} 字节。`,
      );
    }
    const { records, budget } = plan;
    checkReleaseBudget(budget.totalBytes);
    const checkSources = async () => {
      // 写入期间还可能发生站外编辑；清单、普通白名单和维护输入须仍属同版。
      await readPublicArtifactManifest(root);
      await verifyBuildOutputs(root, proof, localPosters);
      const current = await verifyBuildInputs(root);
      if (current.inputs !== proof.inputs || current.outputs !== proof.outputs)
        throw new Error("打包期间构建依据已变化，请重新构建");
    };
    if (mediaVolumes) {
      const { writeVolumes } = await import("./siteVolumes.mjs");
      return writeVolumes(root, full, plan, checkSources);
    }
    await installCandidate(root, plan, checkSources);
    console.log(
      `本地发布候选：.build/${media ? "site-vault" : "site"}，共 ${records.length} 个白名单文件（含 gzip）；未推送、未部署。`,
    );
    return records.map((item) => item.path).sort();
  });
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const args = process.argv.slice(2);
  if (
    args.length &&
    (args.length !== 1 ||
      !["--media-vault", "--media-volumes"].includes(args[0]))
  )
    throw new Error(
      "用法：node scripts/packageSite.mjs [--media-vault|--media-volumes]",
    );
  await packageSite(defaultRoot, {
    mediaVault: args[0] === "--media-vault",
    mediaVolumes: args[0] === "--media-volumes",
  });
}
