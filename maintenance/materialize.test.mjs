import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
  SOURCE_PROVENANCE,
  STAGE,
  ARCHIVE,
  materialize,
} from "./materialize.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const productionCode = await readFile(
  new URL("./materialize.mjs", import.meta.url),
  "utf8",
);
const originals = {
  "maintenance/runtime/private/src/core.ts": "export const synthetic = true;\n",
  "maintenance/legacy/tools/weekly_profile_refresh.mjs":
    "export const synthetic = true;\n",
};
const fakeProvenance = Object.entries(originals).map(([name, bytes]) => ({
  path: name,
  source: name,
  origin: "synthetic",
  sha256: hash(bytes),
  packagedSha256: hash(bytes),
  bytes: Buffer.byteLength(bytes),
}));
async function put(root, name, value = "合成文件\n") {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, value);
  return target;
}
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "idol-materialize-"));
  // 删除范围固定为本测试创建的临时根；不访问实际工作区或旧档案。
  t.after(async () => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith("idol-materialize-"));
    await rm(root, { recursive: true, force: true });
  });
  const options = {
    repoRoot: path.join(root, "repo"),
    workspaceRoot: path.join(root, "workspace"),
    privateSeedRoot: path.join(root, "seed"),
  };
  await mkdir(options.privateSeedRoot);
  for (const [name, bytes] of Object.entries(originals))
    await put(options.repoRoot, name, bytes);
  await put(
    options.repoRoot,
    "index.html",
    "<!doctype html><title>合成站点</title>\n",
  );
  await put(options.repoRoot, "package.json", '{"private":true}\n');
  await put(options.repoRoot, "data/events.v1.json", '{"events":[]}\n');
  await put(options.repoRoot, "src/site.ts", "export {};\n");
  await put(
    options.repoRoot,
    "maintenance/runtime/private/server/runner.ts",
    "export {};\n",
  );
  await put(
    options.repoRoot,
    "maintenance/runtime/private/tests/serverRunner.test.mjs",
    "export {};\n",
  );
  await put(options.repoRoot, ".git/config", "不应复制\n");
  await put(options.repoRoot, "node_modules/private.txt", "不应复制\n");
  await put(options.repoRoot, ".build/private.txt", "不应复制\n");
  await put(options.repoRoot, "maintenance/README.md", "不应复制为 site\n");
  await put(
    options.privateSeedRoot,
    "ledger/private.json",
    '{"secret":"测试专用，不应读取或复制"}\n',
  );
  // 只在临时模块中替换固定来源表，生产 API 不提供绕过来源 SHA 的入口。
  const fakeCode = productionCode.replace(
    /export const SOURCE_PROVENANCE = Object\.freeze\(\[[\s\S]*?\]\);/u,
    `export const SOURCE_PROVENANCE = Object.freeze(${JSON.stringify(fakeProvenance)});`,
  );
  assert.notEqual(fakeCode, productionCode);
  const modulePath = await put(root, `fixture-${randomUUID()}.mjs`, fakeCode);
  const { materialize } = await import(pathToFileURL(modulePath).href);
  return { root, options, materialize, modulePath };
}

test("仓库真实维护源码逐份通过打包摘要，计划模式不创建目标目录", async (t) => {
  const { options } = await fixture(t);
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const result = await materialize({ ...options, repoRoot, planOnly: true });
  assert.equal(result.mode, "plan");
  const audited = result.files.filter((file) => file.originalSha256);
  assert.equal(audited.length, SOURCE_PROVENANCE.length);
  const entries = new Map(audited.map((file) => [file.source, file]));
  for (const item of SOURCE_PROVENANCE) {
    const source = entries.get(item.path);
    assert.equal(source?.sha256, item.packagedSha256, item.path);
    assert.equal(source.originalSha256, item.sha256, item.path);
  }
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
});

test("来源清单覆盖43个原文件，原始 SHA 与当前打包 SHA 分开保存", () => {
  assert.equal(SOURCE_PROVENANCE.length, 43);
  assert.equal(
    SOURCE_PROVENANCE.filter((entry) =>
      entry.path.startsWith("maintenance/legacy/"),
    ).length,
    8,
  );
  // 已更新的发行文件保留首次迁移指纹，同时固定实际打包内容。
  const packagedChanges = new Map(
    Object.entries({
      "maintenance/runtime/private/src/weeklyContract.ts": [
        "8e1a7446bd00a275e3b70f80a69b7800dec94da7095a5f7db86444c593b39da7",
        "08ed78dc0aee3f96c1b365ea1afd31b07bc35f1408078b43ff1abc20ce659423",
      ],
      "maintenance/runtime/private/src/eventApplication.ts": [
        "e3ba7fe9042e307a3ac69e5037df2d23a06e8c3c375138503aa3ab3b7959c68d",
        "b908f45568aa0e94fde9e1e990e5f970dcd6a9a17dad45fe806c537c0df24278",
      ],
      "maintenance/runtime/private/sources.v1.json": [
        "3813cbb452f709f048f2b0b8ab7e3adc99630d0e64c780a1653f4d9be8c0d4ff",
        "0318e16385877312eb39373dc9baea8d33d74b69da44a9be439b62c4a7b1ada9",
      ],
      "maintenance/runtime/private/src/sourceRegistry.ts": [
        "3f52e9e00a647df8394c3396af89062be639373e67391e0402b72568c05e0cd9",
        "9b8d6eaee24846cf22def0f3987d60220b1bd0dc155404c026377a58d2c66471",
      ],
      "maintenance/runtime/private/src/sourceCapture.ts": [
        "85ef3436140700d3d7b2a028753f62dd5a1f8948fb2fae3c54e6a5419d07f9fc",
        "56b566f26b569082b91e56e3ffd76d99f6c23ac5c9174fdbbdd898f9ce99b9fc",
      ],
      "maintenance/runtime/private/src/pipeline.ts": [
        "f06df34c3a4c428351bc1a7b6da7382f2908b77418c91625efdbdabf8106c887",
        "d18b47d26af3c575f291b4b043089896299e8dc798e1c25a4f64ae525efb7727",
      ],
      "maintenance/runtime/private/src/weeklyProviderCapability.ts": [
        "3a2989f5d91dff0834e94a03bc6a315d67edb22fa81ede6fb3948fb2af55be2b",
        "02534d81d8ee7966c5c4a8bd6f2572d01b2d3882c60daa439fe28ca92a9b68e2",
      ],
      "maintenance/runtime/private/src/weeklyScope.ts": [
        "e60c51e6a067d68b360e104a923724309ebc9a97923844b8121243c6411344ae",
        "5cc416379383a7e6084b973b71d264fc8eed28c25f25889ee20511346928a9db",
      ],
      "maintenance/runtime/private/tests/weeklyProviderCapability.test.mjs": [
        "0cc65a8c91b192e817f2a9f8be1c88048e9104d64fdfe96173c9fec108f0d709",
        "f494648962b6be67021e432cdeefdf5ae4fffa8b75524a28ebf50aac408a2c9c",
      ],
    }),
  );
  for (const entry of SOURCE_PROVENANCE) {
    if (packagedChanges.has(entry.path)) {
      assert.deepEqual(
        [entry.sha256, entry.packagedSha256],
        packagedChanges.get(entry.path),
      );
      continue;
    }
    assert.match(entry.sha256, /^[a-f0-9]{64}$/u);
    assert.match(entry.packagedSha256, /^[a-f0-9]{64}$/u);
    if (entry.path === "maintenance/runtime/private/tests/pipeline.test.mjs") {
      assert.equal(
        entry.sha256,
        "74ce8ef70fe821782cc16d5355008649cb1b6a47fa8a0c225ee2d72cbcd89001",
      );
      assert.notEqual(entry.sha256, entry.packagedSha256);
    } else if (
      entry.path === "maintenance/runtime/private/tests/pipelineStore.test.mjs"
    ) {
      assert.equal(
        entry.sha256,
        "26ad1e8366d23526c5069bcc0ae0075bdc95637f349ee426a84177cc4b9214fd",
      );
      assert.notEqual(entry.sha256, entry.packagedSha256);
    } else if (
      [
        "maintenance/runtime/private/cli.ts",
        "maintenance/runtime/private/src/weeklyReconciliation.ts",
        "maintenance/runtime/private/src/weeklyRuntime.ts",
        "maintenance/runtime/private/src/weeklyRuntimeApplication.ts",
        "maintenance/runtime/private/tests/weeklyRuntime.test.mjs",
        "maintenance/runtime/private/tests/weeklyRuntimeApplication.test.mjs",
      ].includes(entry.path)
    )
      assert.notEqual(entry.sha256, entry.packagedSha256);
    else if (/\/(?:src|tests|tools)\/|\/cli\.ts$/u.test(entry.path))
      assert.equal(entry.sha256, entry.packagedSha256);
  }
});

test("静态构建保留反馈契约和统计入口，后台源码与构建器不混入 site", async (t) => {
  const { options, materialize } = await fixture(t);
  const included = [
    "src/admin/contracts.ts",
    "src/metrics/page.ts",
    "src/metrics/visit.ts",
    "src/content/online.ts",
    "scripts/typecheck.mjs",
    "assets/metrics.js",
  ];
  const excluded = [
    "src/admin/page.ts",
    "src/admin/charts.ts",
    "maintenance/console/server.ts",
    "maintenance/console/public/admin.js",
    "tests/localEditorialEvidence.test.mjs",
    "scripts/buildConsole.mjs",
    "scripts/checkConsole.mjs",
    "scripts/testConsole.mjs",
    "scripts/packageConsole.mjs",
  ];
  for (const name of [...included, ...excluded])
    await put(options.repoRoot, name, "export {};\n");
  const plan = await materialize({ ...options, planOnly: true });
  for (const name of included)
    assert.ok(
      plan.files.some((file) => file.source === name),
      name,
    );
  for (const name of excluded)
    assert.ok(!plan.files.some((file) => file.source === name), name);
  await put(options.repoRoot, "src/admin/unknown.ts", "export {};\n");
  await assert.rejects(
    materialize({ ...options, planOnly: true }),
    /site_admin_file_not_allowed/u,
  );
});

test("活动发现代码和显式绑定进入私有运行包，其他JSON不能夹带", async (t) => {
  const { options, materialize } = await fixture(t);
  const additions = {
    "maintenance/runtime/private/src/eventDiscovery.ts": "export {};\n",
    "maintenance/runtime/private/tests/eventDiscovery.test.mjs": "export {};\n",
    "maintenance/runtime/private/discovery-bindings.v1.json":
      '{"schemaVersion":"idol-discovery-bindings-v1","bindings":[]}\n',
  };
  for (const [name, text] of Object.entries(additions))
    await put(options.repoRoot, name, text);
  const plan = await materialize({ ...options, planOnly: true });
  for (const [name, text] of Object.entries(additions)) {
    const entry = plan.files.find((file) => file.source === name);
    assert.ok(entry);
    assert.equal(
      entry.destination,
      `${STAGE}/${name.slice("maintenance/runtime/".length)}`,
    );
    assert.equal(entry.sha256, hash(text));
  }
  await put(
    options.repoRoot,
    "maintenance/runtime/private/arbitrary.json",
    "{}\n",
  );
  await assert.rejects(
    materialize({ ...options, planOnly: true }),
    /package_file_not_allowed:maintenance\/runtime\/private\/arbitrary.json/u,
  );
});

test("维护源码CRLF与LF产生相同打包字节，公开文件和私有种子原样保留", async (t) => {
  const { options, materialize } = await fixture(t);
  const controlled = new Map([
    ...Object.entries(originals),
    ["maintenance/runtime/private/server/runner.ts", "export {};\n"],
    ["maintenance/runtime/private/tests/serverRunner.test.mjs", "export {};\n"],
  ]);
  for (const [name, text] of controlled)
    await put(options.repoRoot, name, text.replace(/\n/gu, "\r\n"));
  const publicBytes = Buffer.from(
    "<!doctype html>\r\n<title>公开字节</title>\r\n",
  );
  await put(options.repoRoot, "index.html", publicBytes);
  const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await put(options.repoRoot, "assets/synthetic.png", imageBytes);
  const seedBytes = Buffer.from('{"secret":"合成种子"}\r\n');
  await put(options.privateSeedRoot, "ledger/private.json", seedBytes);
  const before = new Map(
    await Promise.all(
      [...controlled.keys()].map(async (name) => [
        name,
        await readFile(path.join(options.repoRoot, name)),
      ]),
    ),
  );
  const plan = await materialize({ ...options, planOnly: true });
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
  const created = await materialize(options);
  assert.equal(created.mode, "created");
  assert.equal(created.sourceSha256, plan.sourceSha256);
  for (const [name, text] of controlled) {
    const entry = created.files.find((file) => file.source === name);
    assert.equal(entry.sha256, hash(text));
    assert.equal(entry.bytes, Buffer.byteLength(text));
    assert.deepEqual(
      await readFile(path.join(options.workspaceRoot, entry.destination)),
      Buffer.from(text),
    );
    assert.deepEqual(
      await readFile(path.join(options.repoRoot, name)),
      before.get(name),
    );
    const historical = fakeProvenance.find((file) => file.path === name);
    if (historical) assert.equal(entry.originalSha256, historical.sha256);
  }
  assert.deepEqual(
    await readFile(path.join(options.workspaceRoot, STAGE, "site/index.html")),
    publicBytes,
  );
  assert.deepEqual(
    await readFile(
      path.join(options.workspaceRoot, STAGE, "site/assets/synthetic.png"),
    ),
    imageBytes,
  );
  assert.deepEqual(
    await readFile(path.join(options.privateSeedRoot, "ledger/private.json")),
    seedBytes,
  );
  for (const [name, text] of controlled)
    await put(options.repoRoot, name, text);
  const repeated = await materialize(options);
  assert.equal(repeated.mode, "verified");
  assert.equal(repeated.sourceSha256, created.sourceSha256);
});

test("规范化不放宽既有输出的逐字节校验", async (t) => {
  const { options, materialize } = await fixture(t);
  await materialize(options);
  const target = path.join(options.workspaceRoot, STAGE, "private/src/core.ts");
  const changed = (await readFile(target, "utf8")).replace(/\n/gu, "\r\n");
  await writeFile(target, changed);
  await assert.rejects(materialize(options), /existing_source_conflict/u);
  assert.equal(await readFile(target, "utf8"), changed);
});

test("受控源码非法UTF8与独立CR不被规范化掩盖", async (t) => {
  const { options, materialize } = await fixture(t);
  const runner = "maintenance/runtime/private/server/runner.ts";
  await put(options.repoRoot, runner, Buffer.from([0xff, 13, 10]));
  await assert.rejects(materialize(options), /invalid_source_utf8/u);
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
  await put(options.repoRoot, runner, "export {};\n");
  await put(
    options.repoRoot,
    "maintenance/runtime/private/src/core.ts",
    originals["maintenance/runtime/private/src/core.ts"].replace(/\n/gu, "\r"),
  );
  await assert.rejects(materialize(options), /source_hash_mismatch/u);
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
});

test("清单模式无写入，首次复制为普通文件且只保留白名单", async (t) => {
  const { options, materialize } = await fixture(t);
  const plan = await materialize({ ...options, planOnly: true });
  assert.equal(plan.mode, "plan");
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
  assert.equal(plan.files.length, 8);
  assert.ok(
    plan.files.every(
      (entry) =>
        !/node_modules|\.git|\.build|ledger|private\.txt/u.test(entry.source),
    ),
  );
  const result = await materialize(options);
  assert.equal(result.mode, "created");
  assert.equal(result.sourceSha256, plan.sourceSha256);
  for (const entry of result.files) {
    const target = path.join(options.workspaceRoot, entry.destination);
    assert.equal((await lstat(target)).isSymbolicLink(), false);
    assert.equal(hash(await readFile(target)), entry.sha256);
  }
  assert.equal(
    (
      await lstat(path.join(options.workspaceRoot, STAGE, "site"))
    ).isSymbolicLink(),
    false,
  );
  assert.equal(
    await readFile(
      path.join(options.privateSeedRoot, "ledger/private.json"),
      "utf8",
    ),
    '{"secret":"测试专用，不应读取或复制"}\n',
  );
  await assert.rejects(
    lstat(path.join(options.workspaceRoot, STAGE, "site/maintenance")),
    { code: "ENOENT" },
  );
});

test("全国地图页面、模型及精确地理输入可计划和复制，未登记文件仍拒绝", async (t) => {
  const { options, materialize } = await fixture(t);
  const files = [
    "geography.html",
    "data/nation-reviewed.v1.json",
    "src/geography/model.ts",
    "styles/geography.css",
    "assets/geography.js",
    "data/geography/SOURCES.md",
    "data/geography/cities.v1.json",
    "data/geography/geonames-admin1-cn.tsv",
    "data/geography/geonames-selected.tsv",
    "data/geography/import-geonames.mjs",
    "data/geography/basemap.cn.v1.json",
    "data/geography/basemap.provenance.json",
    "data/geography/import-natural-earth.py",
    "data/geography/geonames-1821061.rdf",
    "data/geography/geonames-8758525.rdf",
  ];
  for (const name of files)
    await put(options.repoRoot, name, `合成地理输入：${name}\n`);
  const plan = await materialize({ ...options, planOnly: true });
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
  for (const name of files)
    assert.ok(
      plan.files.some(
        (entry) =>
          entry.source === name &&
          entry.destination === `${STAGE}/site/${name}`,
      ),
    );
  const created = await materialize(options);
  assert.equal(created.sourceSha256, plan.sourceSha256);
  for (const name of files)
    assert.deepEqual(
      await readFile(path.join(options.workspaceRoot, STAGE, "site", name)),
      await readFile(path.join(options.repoRoot, name)),
    );
  const marker = path.join(
    options.workspaceRoot,
    STAGE,
    ".materialized-source.v1.json",
  );
  const before = await readFile(marker);
  await materialize(options);
  assert.deepEqual(await readFile(marker), before);
  const unknown = await put(
    options.repoRoot,
    "data/geography/not-reviewed.json",
    "{}\n",
  );
  await assert.rejects(
    materialize({ ...options, planOnly: true }),
    /site_data_not_allowed/u,
  );
  await rm(unknown);
  await put(options.repoRoot, "geography-private.html", "不在白名单\n");
  await assert.rejects(
    materialize({ ...options, planOnly: true }),
    /site_file_not_allowed/u,
  );
});

test("重复物化只核验身份，不覆盖额外运行态或改变源码 mtime", async (t) => {
  const { options, materialize } = await fixture(t);
  const first = await materialize(options);
  const target = path.join(options.workspaceRoot, STAGE, "private/src/core.ts");
  const before = await lstat(target);
  const ledger = await put(
    options.workspaceRoot,
    `${STAGE}/private/weekly-runtime/ledger.json`,
    "仅运行态\n",
  );
  const repeated = await materialize(options);
  assert.equal(repeated.mode, "verified");
  assert.equal(repeated.sourceSha256, first.sourceSha256);
  assert.equal((await lstat(target)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(ledger, "utf8"), "仅运行态\n");
});

test("原始来源 SHA 漂移先停止，工作区尚未产生", async (t) => {
  const { options, materialize } = await fixture(t);
  await put(
    options.repoRoot,
    "maintenance/runtime/private/src/core.ts",
    "篡改\n",
  );
  await assert.rejects(materialize(options), /source_hash_mismatch/u);
  await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
});

test("已标记工作区夹带未知源码时停止，私有运行态仍可保留", async (t) => {
  const { options, materialize } = await fixture(t);
  await materialize(options);
  await put(
    options.workspaceRoot,
    `${STAGE}/private/src/unknown.ts`,
    "export {};\n",
  );
  await assert.rejects(materialize(options), /existing_unmanaged_source/u);
});

test("已有源码与来源清单冲突均不覆盖", async (t) => {
  const { options, materialize } = await fixture(t);
  await materialize(options);
  const target = await put(
    options.workspaceRoot,
    `${STAGE}/site/index.html`,
    "已有维护内容\n",
  );
  await assert.rejects(materialize(options), /existing_source_conflict/u);
  assert.equal(await readFile(target, "utf8"), "已有维护内容\n");
  await put(options.repoRoot, "index.html", "新仓库版本\n");
  await assert.rejects(
    materialize(options),
    /existing_source_identity_conflict/u,
  );
});

test("未标记旧工作区和半安装目录停止，保留原内容", async (t) => {
  const { options, materialize } = await fixture(t);
  const sentinel = await put(
    options.workspaceRoot,
    "unrelated.txt",
    "旧内容\n",
  );
  await assert.rejects(
    materialize(options),
    /existing_workspace_without_source_identity/u,
  );
  assert.deepEqual(await readdir(options.workspaceRoot), ["unrelated.txt"]);
  assert.equal(await readFile(sentinel, "utf8"), "旧内容\n");
  const another = {
    ...options,
    workspaceRoot: path.join(
      path.dirname(options.workspaceRoot),
      "second-workspace",
    ),
  };
  await materialize(another);
  await rename(
    path.join(another.workspaceRoot, ARCHIVE, "tools"),
    path.join(another.workspaceRoot, ARCHIVE, "tools-held"),
  );
  await assert.rejects(
    materialize({ ...another, planOnly: true }),
    /partial_existing_installation/u,
  );
  await assert.rejects(
    lstat(path.join(another.workspaceRoot, ARCHIVE, "tools")),
    { code: "ENOENT" },
  );
});

for (const file of [
  "maintenance/runtime/private/ledger.json",
  "maintenance/legacy/tools/private.json",
  "data/raw-evidence.json",
  "src/session.json",
  ".env",
]) {
  test(`私有或未知文件混入停止：${file}`, async (t) => {
    const { options, materialize } = await fixture(t);
    await put(options.repoRoot, file, "合成敏感哨兵\n");
    await assert.rejects(
      materialize(options),
      /not_allowed|private_file_forbidden/u,
    );
    await assert.rejects(lstat(options.workspaceRoot), { code: "ENOENT" });
  });
}

test("根参数必须绝对、互不重叠且不含路径逃逸", async (t) => {
  const { options, materialize } = await fixture(t);
  await assert.rejects(
    materialize({ ...options, workspaceRoot: "relative" }),
    /absolute_workspaceRoot_required/u,
  );
  await assert.rejects(
    materialize({
      ...options,
      workspaceRoot: path.join(options.repoRoot, "nested"),
    }),
    /overlapping_roots/u,
  );
  await assert.rejects(
    materialize({
      ...options,
      workspaceRoot: `${options.workspaceRoot}${path.sep}..${path.sep}escape`,
    }),
    /path_escape/u,
  );
  await assert.rejects(
    materialize({
      ...options,
      workspaceRoot: path.parse(options.workspaceRoot).root,
    }),
    /filesystem_root_forbidden/u,
  );
});

test("目录链接与父路径链接在复制前停止", async (t) => {
  const { root, options, materialize } = await fixture(t);
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await symlink(
    outside,
    path.join(options.repoRoot, "assets"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(materialize(options), /symbolic_link/u);
  const linked = path.join(root, "linked-parent");
  await symlink(
    outside,
    linked,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    materialize({ ...options, workspaceRoot: path.join(linked, "workspace") }),
    /symbolic_link/u,
  );
  assert.deepEqual(await readdir(outside), []);
});

test("已有运行源码父目录被替换为链接后停止", async (t) => {
  const { root, options, materialize } = await fixture(t);
  await materialize(options);
  const site = path.join(options.workspaceRoot, STAGE, "site");
  const moved = path.join(root, "moved-site");
  await rename(site, moved);
  await symlink(moved, site, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(materialize(options), /symbolic_link/u);
});

test("CLI 清单入口可运行，缺参和重复参数以非零退出", async (t) => {
  const { options, modulePath } = await fixture(t);
  const argumentsList = [
    modulePath,
    "--repo-root",
    options.repoRoot,
    "--workspace-root",
    options.workspaceRoot,
    "--private-seed-root",
    options.privateSeedRoot,
    "--plan",
  ];
  const result = spawnSync(process.execPath, argumentsList, {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).mode, "plan");
  const missing = spawnSync(process.execPath, [modulePath, "--plan"], {
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /absolute_repoRoot_required/u);
  const repeated = spawnSync(process.execPath, [...argumentsList, "--plan"], {
    encoding: "utf8",
  });
  assert.equal(repeated.status, 1);
  assert.match(repeated.stderr, /duplicate_argument/u);
});
