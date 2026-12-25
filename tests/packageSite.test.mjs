import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { buildSite } from "../scripts/build.mjs";
import { packageSite, planSite } from "../scripts/packageSite.mjs";
import { readEventAssets } from "../scripts/eventAssets.mjs";
import {
  artifactManifestPath,
  writePublicArtifactManifest,
} from "../scripts/publicArtifacts.mjs";
import { runSiteBuild, withSiteLock } from "../scripts/siteBuildProof.mjs";
import { sha256 } from "../scripts/validateMedia.mjs";
import { failSwitch, withTinySite } from "./packageSiteFixture.mjs";

const receipt = ".build/site-build.v1.json";
const site = ".build/site/";
const checksum = "manifest.sha256";
const events = "data/events.v1.json";
const bundle = "assets/events.js";

// 独立回读磁盘中每个字节，防止只恢复校验清单却遗漏半写的内容。
async function snapshot(at, dir = site) {
  const files = {};
  async function visit(folder) {
    for (const entry of await fs.readdir(at(dir + folder), {
      withFileTypes: true,
    })) {
      const name = folder + entry.name;
      assert.ok(!entry.isSymbolicLink());
      if (entry.isDirectory()) await visit(name + "/");
      else files[name] = sha256(await fs.readFile(at(dir + name)));
    }
  }
  await visit("");
  return files;
}

async function clean(at) {
  for (const name of ["site.next", "site.previous", "site-operation.lock"])
    await assert.rejects(fs.lstat(at(".build/" + name)), { code: "ENOENT" });
}

test("构建依据不公开，同版重建与重包保持字节稳定，七源、工程和普通脚本跨版均拒绝", async () => {
  await withTinySite(async ({ at, root, put, read, build }) => {
    const first = await packageSite(root);
    const before = await snapshot(at);
    const proof = await read(receipt);
    assert.deepEqual(Object.keys(JSON.parse(proof)).sort(), [
      "inputs",
      "outputs",
      "schemaVersion",
    ]);
    assert.deepEqual(Object.keys(before).sort(), [...first, checksum].sort());
    assert.ok(
      !first.some(
        (file) => file.includes("site-build") || file.startsWith(".build/"),
      ),
    );
    assert.doesNotMatch(
      await read(site + artifactManifestPath),
      /summaries|site-build/,
    );
    const manifest = await read(site + checksum);
    for (const file of first) {
      assert.ok(manifest.includes(`${before[file]}  ${file}\n`));
      if (file.endsWith(".gz"))
        assert.equal(
          sha256(gunzipSync(await fs.readFile(at(site + file)))),
          before[file.slice(0, -3)],
        );
    }
    const inode = (await fs.lstat(at(site))).ino;
    await build("甲版");
    assert.equal(await read(receipt), proof);
    assert.deepEqual(await packageSite(root), first);
    assert.equal((await fs.lstat(at(site))).ino, inode);
    for (const name of [
      events,
      "data/event-verifications.v1.json",
      "data/feed-state.v1.json",
      "data/updates.v1.json",
      "data.js",
      "data/公开补充复核.json",
      "data/群体分布数据.json",
      "data/follower-observations.v1.json",
      "data/follower-observations.v2.json",
      "scripts/prerenderVerification.mjs",
      "src/events/revisions.ts",
      "index.html",
      "styles/site.css",
      "assets/groups-data.js",
      bundle,
    ]) {
      const original = await read(name);
      await put(
        name,
        name === events
          ? original.replace("合成场次", "另一场次")
          : original + "\n",
      );
      if (name === events) {
        assert.equal(
          (await readEventAssets(root)).dataset.events[0].title,
          "另一场次",
        );
        await planSite(root);
      }
      await assert.rejects(
        packageSite(root),
        name.startsWith("assets/")
          ? /普通发布文件与构建版本不符/
          : /构建输入已变化/,
        name,
      );
      await put(name, original);
    }
    const original = await read(artifactManifestPath);
    await writePublicArtifactManifest(
      root,
      JSON.parse(original)
        .files.map((item) => item.path)
        .filter((name) => name !== "events/e-local-001.html"),
    );
    await assert.rejects(packageSite(root), /普通发布文件与构建版本不符/);
    await put(artifactManifestPath, original);
    await put("assets/avatars/g002.png", "新素材");
    await assert.rejects(packageSite(root), /普通发布文件与构建版本不符/);
    assert.deepEqual(await snapshot(at), before);
    await clean(at);
  });
});

test("部分构建、构建中输入变动、失败、损坏依据及重入均不能沿用上次授权", async () => {
  await withTinySite(async ({ root, at, read, put, build }) => {
    await withSiteLock(root, async () => {
      await assert.rejects(packageSite(root), /已有构建或打包锁/);
      await assert.rejects(buildSite(root), /已有构建或打包锁/);
    });
    await buildSite(root, { partial: true });
    await assert.rejects(packageSite(root), /缺少完整构建依据/);
    await build("甲版");
    await assert.rejects(
      runSiteBuild(root, false, async () => {
        await put("src/events/added.ts", "export {};");
        return [];
      }),
      /构建期间输入变化/,
    );
    await assert.rejects(packageSite(root), /缺少完整构建依据/);
    await build("甲版");
    await assert.rejects(
      runSiteBuild(root, false, async () => {
        throw new Error("模拟编译失败");
      }),
      /模拟编译失败/,
    );
    await assert.rejects(packageSite(root), /缺少完整构建依据/);
    await put(receipt, "{");
    await assert.rejects(packageSite(root), /构建依据格式异常/);
    await assert.rejects(buildSite(root), /构建依据格式异常/);
    assert.equal(await read(receipt), "{");
    await assert.rejects(fs.stat(at(site)), { code: "ENOENT" });
    await clean(at);
  });
});

test("末次写入失败、已复制的源变动与目录改名失败均保留旧版，重试可切换新版", async (t) => {
  await withTinySite(async ({ root, at, read, put, build }) => {
    await packageSite(root);
    const old = await snapshot(at);
    await build("乙版");
    const original = await read(bundle);
    const write = fs.writeFile;
    for (const fault of ["写入", "变动"]) {
      const hook = t.mock.method(fs, "writeFile", async (file, ...args) => {
        if (file === at(".build/site.next/" + checksum)) {
          if (fault === "写入") throw new Error("模拟清单写入失败");
          await write(at(bundle), "已改写");
        }
        return write(file, ...args);
      });
      try {
        await assert.rejects(
          packageSite(root),
          fault === "写入" ? /模拟清单写入失败/ : /普通发布文件与构建版本不符/,
        );
      } finally {
        hook.mock.restore();
      }
      await put(bundle, original);
      assert.deepEqual(await snapshot(at), old);
      await clean(at);
    }
    await assert.rejects(
      failSwitch(() => packageSite(root)),
      /模拟切换失败/,
    );
    assert.deepEqual(await snapshot(at), old);
    await clean(at);
    await packageSite(root);
    assert.match(await read(site + bundle), /乙版/);
    assert.equal(await read(site + checksum), (await planSite(root)).manifest);
    await clean(at);
  });
});

test("已撤下页面、未知目录、旧版手改、链接与遗留恢复目录保留原件", async () => {
  await withTinySite(async ({ root, at, read, put, build }) => {
    await packageSite(root);
    await build("乙版");
    const old = await read(site + bundle);
    await put(site + bundle, "手工修订");
    await assert.rejects(packageSite(root), /与清单不符/);
    assert.equal(await read(site + bundle), "手工修订");
    await put(site + bundle, old);
    await fs.link(at(site + bundle), at("copy.js"));
    await assert.rejects(packageSite(root), /受限普通文件/);
    assert.equal(await read("copy.js"), old);
    await fs.unlink(at("copy.js"));
    await fs.mkdir(at(site + "private"));
    await assert.rejects(packageSite(root), /非白名单目录/);
    await fs.rmdir(at(site + "private"));
    await fs.symlink(at("styles"), at(site + "link"), "junction");
    await assert.rejects(packageSite(root), /符号链接/);
    await fs.unlink(at(site + "link"));
    for (const name of ["site.next", "site.previous"]) {
      const dir = ".build/" + name;
      await put(dir + "/note", "待核");
      await assert.rejects(packageSite(root), /请先备份并复核/);
      assert.equal(await read(dir + "/note"), "待核");
      await fs.unlink(at(dir + "/note"));
      await fs.rmdir(at(dir));
    }
    const page = "events/e-retired.html";
    await put(site + page, "旧页");
    await fs.appendFile(at(site + checksum), `${sha256("旧页")}  ${page}\n`);
    await assert.rejects(packageSite(root), /已撤下/);
    assert.equal(await read(site + page), "旧页");
    assert.equal(await read(site + bundle), old);
    await clean(at);
  });
});

test("切换与回移同时失败保留完整备份和两条错误，禁止下次运行接管", async (t) => {
  await withTinySite(async ({ root, at, build }) => {
    await packageSite(root);
    const old = await snapshot(at);
    await build("乙版");
    const rename = fs.rename;
    const hook = t.mock.method(fs, "rename", async (from, to) => {
      if (to === at(".build/site"))
        throw new Error("改名失败 " + path.basename(from));
      return rename(from, to);
    });
    try {
      await assert.rejects(packageSite(root), (error) => {
        assert.match(error.message, /site.previous 改回 site/);
        assert.deepEqual(
          error.errors.map((item) => item.message),
          ["改名失败 site.next", "改名失败 site.previous"],
        );
        return true;
      });
    } finally {
      hook.mock.restore();
    }
    await assert.rejects(packageSite(root), /已有目录或未知文件/);
    assert.deepEqual(await snapshot(at, ".build/site.previous/"), old);
    await fs.rename(at(".build/site.previous"), at(".build/site"));
    assert.deepEqual(await snapshot(at), old);
    await clean(at);
  });
});

test("影子目录混入未知内容时不切换也不清空，锁被替换时保留首因和收口错误", async (t) => {
  await withTinySite(async ({ root, at, read, build }) => {
    await packageSite(root);
    const old = await snapshot(at);
    await build("乙版");
    const note = ".build/site.next/private.txt";
    const write = fs.writeFile;
    const hook = t.mock.method(fs, "writeFile", async (file, ...args) => {
      await write(file, ...args);
      if (file === at(".build/site.next/" + checksum))
        await write(at(note), "原件");
    });
    try {
      await assert.rejects(packageSite(root), (error) => {
        assert.match(error.message, /非白名单文件.*恢复或清理未完成/);
        assert.equal(error.cause, error.errors[0]);
        return true;
      });
    } finally {
      hook.mock.restore();
    }
    assert.equal(await read(note), "原件");
    assert.deepEqual(await snapshot(at), old);
    const lock = at(".build/site-operation.lock");
    const failure = new Error("模拟原始错误");
    await assert.rejects(
      withSiteLock(root, async () => {
        await fs.rename(lock, at(".build/retained"));
        await fs.mkdir(lock);
        throw failure;
      }),
      (error) => {
        assert.equal(error.cause, failure);
        assert.equal(error.errors[0], failure);
        assert.match(error.errors[1].message, /锁归属变化/);
        return true;
      },
    );
    assert.ok((await fs.lstat(lock)).isDirectory());
    assert.ok((await fs.lstat(at(".build/retained"))).isDirectory());
  });
});
