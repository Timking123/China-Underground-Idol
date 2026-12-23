import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { realpath, lstat } from "node:fs/promises";
import path from "node:path";

export function inside(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return (
    !relative ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** 对尚未创建的路径也解析已有父目录，避免软链接绕过隔离检查。 */
export function canonicalPath(filename: string): string {
  const absolute = path.resolve(filename);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(canonicalPath(parent), path.basename(absolute));
  }
}

export function privateFile(filename: string): void {
  const info = lstatSync(filename);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw new Error("私人文件必须为当前用户独占的普通文件");
}

/** root 迁移核验可读取服务账户私有文件，但不改变归属或权限。 */
export function privateReadFile(filename: string): void {
  const info = lstatSync(filename);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 ||
        (process.getuid?.() !== 0 && info.uid !== process.getuid?.())))
  )
    throw new Error("迁移核验只读私有普通文件");
}

export function privateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    (process.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw new Error("私人目录必须仅当前用户可访问");
}

function inRepository(filename: string): boolean {
  let current = path.dirname(filename);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function assertStorageIsolation(
  dataDirectory: string,
  keyFile: string,
  publicDirectories: string[],
): void {
  const data = canonicalPath(dataDirectory);
  const key = canonicalPath(keyFile);
  if (inside(data, key)) throw new Error("密钥须与数据库分开保存");
  if (inRepository(key) || inRepository(data))
    throw new Error("私人运行目录和密钥不得位于源码仓库");
  for (const publicDirectory of publicDirectories) {
    const directory = canonicalPath(publicDirectory);
    if (
      inside(directory, data) ||
      inside(data, directory) ||
      inside(directory, key)
    )
      throw new Error("私人存储不能与任何公开目录重叠");
  }
}

export function createSiteFileResolver(
  siteDirectory: string,
  protectedPaths: string[],
): (relativeFile: string) => Promise<string> {
  const pin = createSiteReleaseResolver(siteDirectory, protectedPaths);
  return async (relativeFile) => {
    const resolve = await pin();
    return (await resolve(relativeFile)).filename;
  };
}

export interface SiteFile {
  filename: string;
  size: number;
  revision: string;
}

/** 先固定具体发行目录，清单与成员文件都从同一版本解析。 */
export function createSiteReleaseResolver(
  siteDirectory: string,
  protectedPaths: string[],
) {
  const configured = path.resolve(siteDirectory);
  const initial = realpathSync(configured);
  const allowedRoot = path.dirname(initial);
  const isolated = protectedPaths.map(canonicalPath);
  const assertPublic = (resolved: string): void => {
    if (
      resolved === allowedRoot ||
      !inside(allowedRoot, resolved) ||
      isolated.some(
        (privatePath) =>
          inside(resolved, privatePath) || inside(privatePath, resolved),
      )
    )
      throw new Error("公开发行路径超出允许范围");
  };
  assertPublic(initial);
  return async () => {
    const release = await realpath(configured);
    assertPublic(release);
    return async (relativeFile: string): Promise<SiteFile> => {
      // 该参数仅由服务器固定路由/静态白名单提供，不接受任意 HTTP 文件路径。
      if (
        path.isAbsolute(relativeFile) ||
        relativeFile.split(/[\\/]/u).includes("..")
      )
        throw new Error("公开文件路径不正确");
      const filename = await realpath(path.join(release, relativeFile));
      if (!inside(release, filename) || filename === release)
        throw new Error("公开文件不得链接至发行目录之外");
      assertPublic(filename);
      const info = await lstat(filename, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n)
        throw new Error("公开文件必须是普通独占文件");
      const revision = [
        release,
        filename,
        info.dev,
        info.ino,
        info.size,
        info.mtimeNs,
        info.ctimeNs,
      ].join("\0");
      return { filename, size: Number(info.size), revision };
    };
  };
}
