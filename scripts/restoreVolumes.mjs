import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { readOrdinaryPublicFile } from "./publicArtifacts.mjs";
import { safePath } from "./mediaFiles.mjs";
import { originalsManifestPath } from "./siteManifest.mjs";

const digest = (data) => createHash("sha256").update(data).digest("hex");
export const partHeader = (version, number) =>
  Buffer.from("idol-originals-v1 " + version + " " + number + "\n");

export async function requireNew(target) {
  try {
    await fs.lstat(target);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw Error("目标已存在，拒绝覆盖：" + target);
}

function parseManifest(raw) {
  const files = new Map();
  if (raw.length > 2_000_000 || raw.at(-1) !== 10) throw Error("校验清单无效");
  for (const line of raw.toString().slice(0, -1).split("\n")) {
    const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9_./-]+)$/u.exec(line);
    if (!match || files.has(match[2]) || files.size >= 10_000)
      throw Error("清单路径重复、无效或超量");
    files.set(match[2], match[1]);
  }
  return files;
}

// 白名单核对独立于内容摘要，防止版本目录中混入额外文件、链接或空目录。
async function checkLayout(root, files) {
  const pending = new Set([...files.keys(), "manifest.sha256"]);
  const dirs = new Set();
  for (const file of pending) {
    for (let p = path.posix.dirname(file); p !== "."; p = path.posix.dirname(p))
      dirs.add(p);
  }
  async function visit(dir) {
    for (const entry of await fs.readdir(path.join(root, dir), {
      withFileTypes: true,
    })) {
      const name = path.posix.join(dir, entry.name);
      if (entry.isFile() && pending.delete(name)) continue;
      if (entry.isDirectory() && dirs.delete(name)) await visit(name);
      else throw Error("存在清单外文件或目录：" + name);
    }
  }
  await visit("");
  if (pending.size) throw Error("缺少清单中的文件");
}

async function checked(root, name, expected) {
  const bytes = await readOrdinaryPublicFile(root, name);
  if (digest(bytes) !== expected) throw Error("内容损坏或版本不符：" + name);
  return bytes;
}

// 独立工具由打包器写入索引摘要。只从同级精简包和当前版本原图卷重建，
// 文件路径来自已固定摘要的双清单，卷内只存按顺序拼接的原图字节。
export async function restoreVolumes(directory, indexHash, destination) {
  const vault = path.join(path.dirname(directory), "site-vault");
  const index = JSON.parse(
    await checked(directory, "volumes.v1.json", indexHash),
  );
  const { version, fullSha256, parts } = index;
  const compactRaw = await checked(vault, "manifest.sha256", version);
  const fullRaw = await checked(directory, "full.sha256", fullSha256);
  const compact = parseManifest(compactRaw);
  const full = parseManifest(fullRaw);
  await checkLayout(vault, compact);
  const expected = new Set([
    "volumes.v1.json",
    "restore.mjs",
    "full.sha256",
    ...parts.map((p) => p.name),
  ]);
  const actual = await fs.readdir(directory);
  if (actual.length < expected.size) throw Error("原图缺卷或缺少还原工具");
  if (actual.some((name) => !expected.has(name)))
    throw Error("原图卷目录混入清单外内容");
  const catalog = await checked(
    vault,
    originalsManifestPath,
    compact.get(originalsManifestPath),
  );
  const originals = JSON.parse(catalog).files;
  if (
    digest(catalog) !== index.originalsSha256 ||
    !originals.length ||
    !parts.length ||
    !compact.has(originalsManifestPath + ".gz")
  )
    throw Error("原图索引缺失或版本不符");

  // 对失败保留独立的未完成目录，不触碰既有文件，也不将半包暴露为成品。
  let staging, output;
  if (destination) {
    output = path.resolve(destination);
    await requireNew(output);
    const parent = await fs.realpath(path.dirname(output));
    for (const input of [directory, vault]) {
      const rel = path.relative(await fs.realpath(input), parent);
      if (
        !path.isAbsolute(rel) &&
        rel !== ".." &&
        !rel.startsWith(".." + path.sep)
      )
        throw Error("还原目录不能位于输入包内");
    }
    staging = await fs.mkdtemp(path.join(parent, ".restore-"));
  }
  const write = async (name, data) => {
    if (!staging) return;
    const file = await safePath(staging, name, { write: true });
    await fs.writeFile(file, data, { flag: "wx" });
    await checked(staging, name, digest(data));
  };
  let fullBytes = 0,
    compactBytes = compactRaw.length;
  const put = async (name, data) => {
    if (digest(data) !== full.get(name))
      throw Error("与完整清单不一致：" + name);
    full.delete(name);
    fullBytes += data.length;
    await write(name, data);
  };
  try {
    for (const [name, hash] of compact) {
      const data = await checked(vault, name, hash);
      compactBytes += data.length;
      if (
        name !== originalsManifestPath &&
        name !== originalsManifestPath + ".gz"
      )
        await put(name, data);
    }
    if (compactBytes >= 60_000_000 || compactBytes !== index.compactBytes)
      throw Error("精简包总量不符");
    let seq = 0,
      part = Buffer.alloc(0),
      offset = 0;
    for (const image of originals) {
      if (
        !Number.isSafeInteger(image.bytes) ||
        image.bytes < 1 ||
        image.bytes > 20_000_000 ||
        full.get(image.path) !== image.sha256
      )
        throw Error("原图清单不符");
      const data = Buffer.alloc(image.bytes);
      for (let pos = 0; pos < data.length;) {
        if (offset === part.length) {
          const record = parts[seq++];
          if (!record) throw Error("原图缺卷");
          part = await checked(directory, record.name, record.sha256);
          const header = partHeader(version, seq);
          if (
            part.length !== record.bytes ||
            part.length <= header.length ||
            !part.subarray(0, header.length).equals(header)
          )
            throw Error("卷序或版本不符");
          offset = header.length;
        }
        const written = part.copy(data, pos, offset);
        offset += written;
        pos += written;
      }
      await put(image.path, data);
    }
    if (
      seq !== parts.length ||
      offset !== part.length ||
      full.size ||
      fullBytes !== index.fullBytes
    )
      throw Error("原图卷未完整对应全量清单");
    if (staging) {
      await write("manifest.sha256", fullRaw);
      await checkLayout(staging, parseManifest(fullRaw));
      await requireNew(output);
      await fs.rename(staging, output);
    }
    return {
      version,
      fullSha256,
      fullBytes,
      compactBytes,
      originals: originals.length,
      volumes: parts.length,
      output,
    };
  } catch (error) {
    if (!staging) throw error;
    throw Error(error.message + "；未完成目录保留在 " + staging, {
      cause: error,
    });
  }
}
