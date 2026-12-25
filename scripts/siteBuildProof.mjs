import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { publicFiles, imageFolders, isPublicImage } from "./siteManifest.mjs";

const receipt = ".build/site-build.v1.json";
const version = "idol-site-build-v1";
const rebuild = "请先运行完整构建 node scripts/build.mjs";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function stateOf(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export async function directory(target) {
  const info = await fs.lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error(`目录必须为非链接普通目录：${path.basename(target)}`);
  return info;
}

// 串行化本地写者。进程异常留下的锁不按超时接管，避免覆盖仍在运行的任务。
export async function withSiteLock(root, work) {
  await directory(root);
  const base = path.join(root, ".build");
  if (!(await stateOf(base))) await fs.mkdir(base, { recursive: true });
  await directory(base);
  const lock = path.join(base, "site-operation.lock");
  try {
    await fs.mkdir(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      "已有构建或打包锁 .build/site-operation.lock。确认任务已退出并核对 site、site.previous、site.next 后，只移走已确认的残留锁。",
      { cause: error },
    );
  }
  const owner = await directory(lock);
  const errors = [];
  let result;
  try {
    result = await work();
  } catch (error) {
    errors.push(error);
  }
  try {
    const current = await directory(lock);
    if (current.ino !== owner.ino || current.dev !== owner.dev)
      throw new Error("构建锁归属变化");
    await fs.rmdir(lock);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 1)
    throw new AggregateError(errors, `${errors[0].message}；另有构建锁未释放`, {
      cause: errors[0],
    });
  if (errors.length) throw errors[0];
  return result;
}

// 只从原有发布白名单枚举。登记清单自身的摘要同时固定全部动态资源的路径和指纹。
export async function publicImageFiles(root) {
  const files = [];
  await directory(path.join(root, "assets"));
  for (const folder of imageFolders) {
    const parent = path.join(root, "assets", folder);
    await directory(parent);
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      const name = `assets/${folder}/${entry.name}`;
      if (!entry.isFile() || !isPublicImage(name))
        throw new Error(`非白名单素材：${folder}/${entry.name}`);
      files.push(name);
    }
  }
  return files;
}

async function fingerprint(root, names, planned) {
  const hash = createHash("sha256");
  for (const name of [...new Set(names)].sort()) {
    let checksum;
    if (planned) {
      checksum = planned.get(name);
      if (!checksum) throw new Error(`发布预检缺失：${name}`);
    } else {
      const file = path.join(root, name);
      const info = await fs.lstat(file);
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1)
        throw new Error(`构建依据拒绝链接与特殊文件：${name}`);
      checksum = digest(await fs.readFile(file));
    }
    hash.update(JSON.stringify([name, checksum]) + "\n");
  }
  return hash.digest("hex");
}

// 私有输入只存摘要。覆盖维护七源、两个观察层、预渲染与订阅脚本、前端源码和地理数据。
// 扫描确定的源码目录，新增和撤下的同类输入也会改变摘要；不遍历依赖、报告或候选目录。
async function inputs(root) {
  const names = publicFiles.filter((name) => !name.startsWith("assets/"));
  async function visit(folder) {
    const parent = path.join(root, folder);
    await directory(parent);
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      const name = folder + "/" + entry.name;
      if (entry.isSymbolicLink())
        throw new Error(`构建输入目录含链接：${name}`);
      if (entry.isDirectory()) await visit(name);
      else if (/\.(?:[cm]?[jt]s|json|css)$/u.test(name)) names.push(name);
    }
  }
  for (const folder of ["src", "scripts", "data", "styles"])
    if (await stateOf(path.join(root, folder))) await visit(folder);
  for (const name of ["package.json", "package-lock.json", "tsconfig.json"])
    if (await stateOf(path.join(root, name))) names.push(name);
  await directory(path.join(root, "assets"));
  const media = path.join(root, "assets/media-optimized");
  if (await stateOf(media)) {
    await directory(media);
    names.push("assets/media-optimized/manifest.v1.json");
  }
  return fingerprint(root, names);
}

async function outputs(root, posters, planned) {
  const images = planned
    ? [...planned.keys()].filter(isPublicImage)
    : await publicImageFiles(root);
  const files = [...publicFiles, ...images, ...posters];
  if (posters.length) await directory(path.join(root, "assets/event-posters"));
  return fingerprint(root, files, planned);
}

async function existingProof(root) {
  const file = path.join(root, receipt);
  const info = await stateOf(file);
  if (!info) return null;
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > 512
  )
    throw new Error(`构建依据文件异常，保留待核：${receipt}`);
  const raw = await fs.readFile(file, "utf8");
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`构建依据格式异常，保留待核：${receipt}`);
  }
  if (
    !value ||
    value.schemaVersion !== version ||
    Object.keys(value).sort().join(",") !== "inputs,outputs,schemaVersion" ||
    ![value.inputs, value.outputs].every(
      (item) => typeof item === "string" && /^[a-f0-9]{64}$/u.test(item),
    )
  )
    throw new Error(`构建依据格式异常，保留待核：${receipt}`);
  return value;
}

export async function runSiteBuild(root, partial, generate) {
  return withSiteLock(root, async () => {
    const file = path.join(root, receipt);
    // 失败或部分构建永远不沿用上次凭据。只移除已识别的私有记录。
    if (await existingProof(root)) await fs.unlink(file);
    const before = partial ? null : await inputs(root);
    const posters = await generate();
    if (partial) return;
    const produced = await outputs(root, posters);
    if ((await inputs(root)) !== before)
      throw new Error(`构建期间输入变化，${rebuild}`);
    const data = { schemaVersion: version, inputs: before, outputs: produced };
    await fs.writeFile(file, JSON.stringify(data) + "\n", { flag: "wx" });
  });
}

export async function verifyBuildInputs(root) {
  const proof = await existingProof(root);
  if (!proof) throw new Error(`缺少完整构建依据，${rebuild}`);
  if ((await inputs(root)) !== proof.inputs)
    throw new Error(`构建输入已变化，${rebuild}`);
  return proof;
}

export async function verifyBuildOutputs(root, proof, posters, records) {
  const planned =
    records && new Map(records.map((item) => [item.path, item.sha256]));
  if ((await outputs(root, posters, planned)) !== proof.outputs)
    throw new Error(`普通发布文件与构建版本不符，${rebuild}`);
}
