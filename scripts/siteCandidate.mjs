import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { readOrdinaryPublicFile } from "./publicArtifacts.mjs";
import { publicFiles } from "./siteManifest.mjs";
import { matchesGroupGzip } from "./siteMediaPlan.mjs";
import { safePath } from "./mediaFiles.mjs";
import { directory, stateOf } from "./siteBuildProof.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const checksum = "manifest.sha256";
const recovery =
  "请先备份并复核 .build 下的 site、site.previous 和 site.next。若 site 缺失，将已验证的 site.previous 改回 site；其余残留请单独移走，不要合并。";

function parents(files) {
  const names = new Set();
  for (const file of files.keys()) {
    for (
      let parent = path.posix.dirname(file);
      parent !== ".";
      parent = path.posix.dirname(parent)
    )
      names.add(parent);
  }
  return names;
}

// 旧候选必须既符合当前允许范围，也与自己的清单完全一致，含目录、链接和文件内容。
async function inspect(root, files, dirs = parents(files)) {
  const seen = new Set();
  async function visit(relative) {
    const parent = path.join(root, relative);
    await directory(parent);
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink())
        throw new Error(`候选目录不能包含符号链接：${name}`);
      if (entry.isDirectory()) {
        if (!dirs.has(name)) throw new Error(`候选存在非白名单目录：${name}`);
        await visit(name);
        continue;
      }
      if (!entry.isFile() || !files.has(name))
        throw new Error(`候选存在非白名单文件：${name}`);
      const bytes = await readOrdinaryPublicFile(root, name);
      if (digest(bytes) !== files.get(name))
        throw new Error(`候选内容与清单不符，保留待核：${name}`);
      seen.add(name);
    }
  }
  await visit("");
  if (seen.size !== files.size) throw new Error("候选存在缺失文件，保留待核");
}

async function previousCandidate(root, allowed, recovery, omitted) {
  if (!(await stateOf(root))) return null;
  const owner = await directory(root);
  if (!(await stateOf(path.join(root, checksum))))
    throw new Error(`旧候选缺少清单，保留待核。${recovery}`);
  const raw = await readOrdinaryPublicFile(root, checksum);
  if (raw.length > 2_000_000 || raw.at(-1) !== 10)
    throw new Error("旧候选清单无效，保留待核");
  const files = new Map();
  for (const line of raw.toString("utf8").slice(0, -1).split("\n")) {
    const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9_./-]+)$/u.exec(line);
    if (!match || files.has(match[2]))
      throw new Error("旧候选清单行无效或重复，保留待核");
    if (!allowed.has(match[2]) && !omitted?.has(match[2]))
      throw new Error(`旧候选存在已撤下或非白名单文件：${match[2]}`);
    files.set(match[2], match[1]);
  }
  if (!publicFiles.every((name) => files.has(name)))
    throw new Error("旧候选清单缺少必要文件，保留待核");
  // 仅允许本轮容量计划明确省略的单团副本。先核旧副本与旧原文同版，
  // 新包仍要包含原文；后续 inspect 继续逐项核旧清单、文件、目录与链接。
  for (const name of files.keys()) {
    if (allowed.has(name)) continue;
    const original = name.slice(0, -3);
    if (!allowed.has(original) || !files.has(original))
      throw new Error(`旧候选预压缩副本缺少原文：${name}`);
    const bytes = await readOrdinaryPublicFile(root, name);
    if (
      digest(bytes) !== files.get(name) ||
      !matchesGroupGzip(name, bytes, files.get(original))
    )
      throw new Error(`旧候选预压缩副本与清单或原文不符：${name}`);
  }
  files.set(checksum, digest(raw));
  return { owner, files };
}

async function verifyOwner(root, owner) {
  const info = await directory(root);
  if (info.dev !== owner.dev || info.ino !== owner.ino)
    throw new Error("候选目录归属变化");
}

// 仅逐个清理已验证的自有文件。目录被调换、有人增删内容或链接时保留现场。
async function discard(root, owner, files, dirs = parents(files)) {
  await verifyOwner(root, owner);
  await inspect(root, files, dirs);
  await verifyOwner(root, owner);
  for (const name of files.keys()) await fs.unlink(await safePath(root, name));
  for (const name of [...dirs].sort().reverse()) {
    const target = path.join(root, name);
    if (await stateOf(target)) await fs.rmdir(target);
  }
  await fs.rmdir(root);
}

async function requireAbsent(target, instructions) {
  if (await stateOf(target))
    throw new Error(
      `已有目录或未知文件：${path.basename(target)}。${instructions}`,
    );
}

export async function installCandidate(root, plan, checkSources) {
  const base = path.join(root, ".build");
  const name = plan.vault ? "site-vault" : "site";
  const output = path.join(base, name);
  const shadow = path.join(base, name + ".next");
  const backup = path.join(base, name + ".previous");
  const instructions = recovery.replaceAll("site", name);
  const parent = await directory(base);
  await requireAbsent(shadow, instructions);
  await requireAbsent(backup, instructions);
  const { records, compressed, manifest } = plan;
  const expected = new Map(records.map((item) => [item.path, item.sha256]));
  const old = await previousCandidate(
    output,
    expected,
    instructions,
    plan.omittedGzip,
  );
  if (old?.files.get(checksum) === digest(manifest)) {
    await checkSources();
    await inspect(output, old.files);
    await verifyOwner(output, old.owner);
    return;
  }
  if (old) await inspect(output, old.files);
  const written = new Map();
  const dirs = parents(expected);
  await fs.mkdir(shadow);
  const fresh = await directory(shadow);
  let moved = false;
  try {
    const put = async (name, bytes, hash) => {
      if (digest(bytes) !== hash)
        throw new Error(`发布源在预检后变化：${name}`);
      const file = await safePath(shadow, name, { write: true });
      await fs.writeFile(file, bytes, { flag: "wx" });
      written.set(name, hash);
    };
    for (const [name, hash] of expected) {
      const bytes =
        compressed.get(name) ?? (await readOrdinaryPublicFile(root, name));
      await put(name, bytes, hash);
    }
    await put(checksum, manifest, digest(manifest));
    await checkSources();
    await inspect(shadow, written);
    if (old) await inspect(output, old.files);
    await verifyOwner(base, parent);
    await verifyOwner(shadow, fresh);
    await requireAbsent(backup, instructions);
    if (old) {
      await verifyOwner(output, old.owner);
      await fs.rename(output, backup);
      moved = true;
    }
    // Windows 不能用一次 rename 替换非空目录。两次同卷改名之间不进行耗时工作。
    await requireAbsent(output, instructions);
    await fs.rename(shadow, output);
  } catch (error) {
    const errors = [error];
    if (moved) {
      try {
        await verifyOwner(base, parent);
        await verifyOwner(backup, old.owner);
        await requireAbsent(output, instructions);
        await fs.rename(backup, output);
      } catch (restoreError) {
        errors.push(restoreError);
      }
    }
    try {
      await discard(shadow, fresh, written, dirs);
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    if (errors.length > 1)
      throw new AggregateError(
        errors,
        `${error.message}；恢复或清理未完成。${instructions}`,
        { cause: error },
      );
    throw error;
  }
  if (old) {
    try {
      await discard(backup, old.owner, old.files);
    } catch (error) {
      throw new Error(`新候选已切换，旧候选清理未完成。${instructions}`, {
        cause: error,
      });
    }
  }
}
