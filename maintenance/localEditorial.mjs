import { build } from "esbuild";
import { originalsManifestPath } from "../scripts/siteManifest.mjs";
import {
  eventGroupIds,
  readCurrentReview,
  readReviewLayers,
} from "../scripts/reviewedGroups.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  acquireLocalEditorialLock,
  recoverLocalEditorialLock,
} from "./localEditorialLock.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const encode = (value) => `${JSON.stringify(value, null, 2)}\n`;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const INPUTS = [
  "data/events.v1.json",
  "data/event-verifications.v1.json",
  "data/feed-state.v1.json",
  "data/updates.v1.json",
  "data.js",
  "data/群体分布数据.json",
];
const NATIONAL_REVIEW = "data/nation-reviewed.v1.json";

export async function readLocalEditorialBaseline(root) {
  const baseline = Object.fromEntries(
    await Promise.all(
      INPUTS.map(async (name) => [name, await ordinary(root, name)]),
    ),
  );
  const review = await readCurrentReview(root, "nation", (name, bytes) => {
    baseline[name] = bytes;
  });
  if (!Object.hasOwn(baseline, "data/公开补充复核.json"))
    throw new Error("缺少本地维护公开复核基线");
  return { baseline, review };
}

// 原先没有全国层时也检查新增，防止在复制源码时混入另一版目录。
export function verifyLocalEditorialBaseline(root, baseline) {
  if (
    !Object.hasOwn(baseline, NATIONAL_REVIEW) &&
    lstatSync(path.join(root, NATIONAL_REVIEW), { throwIfNoEntry: false })
  )
    throw new Error("提交前公开基线已变化");
  for (const [name, bytes] of Object.entries(baseline)) {
    let target = root;
    for (const part of name.split("/")) {
      target = path.join(target, part);
      if (lstatSync(target).isSymbolicLink())
        throw new Error("本地维护拒绝链接");
    }
    if (
      !lstatSync(target).isFile() ||
      hash(readFileSync(target)) !== hash(bytes)
    )
      throw new Error("提交前公开基线已变化");
  }
}

/** 编译既有领域实现；维护模块的 site 引用指向当前明确选择的源码根。 */
export async function loadLocalEditorialRuntime(
  root = ROOT,
  { outputRoot = path.join(root, "reports/city-upgrade-f/runtime") } = {},
) {
  const result = await build({
    stdin: {
      contents: [
        'export { ConsoleStore } from "./maintenance/console/store.ts";',
        'export { hashPassword } from "./maintenance/console/crypto.ts";',
        'export { createConsoleServer } from "./maintenance/console/server.ts";',
        'export { getEditorialHandoff, getEditorialRevision, prepareEditorialCandidate, recordEditorialReceipt, mutateEditorial } from "./maintenance/console/editorial.ts";',
        'export { captureBrowserProof } from "./maintenance/runtime/private/src/sourceCapture.ts";',
        'export { prepareEventUpdate } from "./maintenance/runtime/private/src/eventApplication.ts";',
        'export { validateSourceRegistry } from "./maintenance/runtime/private/src/sourceRegistry.ts";',
        'export { invalidateEventVerifications, validateEventVerificationDataset } from "./src/events/verification.ts";',
        'export { inspectPublicationCandidate } from "./maintenance/runtime/private/server/publisher.ts";',
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    plugins: [
      {
        name: "维护站点路径",
        setup(builder) {
          // 维护代码在物化树中从 site 导入复核模块，源码仓库使用相同的脚本。
          builder.onResolve(
            { filter: /^\.\.\/\.\.\/site\/scripts\/reviewedGroups\.mjs$/ },
            () => ({ path: path.join(root, "scripts", "reviewedGroups.mjs") }),
          );
          builder.onResolve({ filter: /site\/src\// }, (args) => ({
            path: path.join(root, "src", args.path.split("site/src/")[1]),
          }));
        },
      },
    ],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    write: false,
  });
  const moduleDirectory = path.resolve(outputRoot);
  await mkdir(moduleDirectory, { recursive: true });
  const target = path.join(
    moduleDirectory,
    `${hash(result.outputFiles[0].text)}.mjs`,
  );
  try {
    await writeFile(target, result.outputFiles[0].text, {
      flag: "wx",
      encoding: "utf8",
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  return import(pathToFileURL(target).href);
}

export async function ordinary(root, name) {
  if (
    path.isAbsolute(name) ||
    name.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")
  )
    throw new Error("本地维护路径无效");
  let target = root;
  for (const part of name.split("/")) {
    target = path.join(target, part);
    if ((await lstat(target)).isSymbolicLink())
      throw new Error("本地维护拒绝链接");
  }
  if (!(await lstat(target)).isFile())
    throw new Error("本地维护只读取普通文件");
  return readFile(target);
}

export async function writeNew(root, name, value) {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, value, { encoding: "utf8", flag: "wx" });
}

export async function sourceFiles(root) {
  const files = [];
  const { publicFiles, isPublicImage } = await import(
    pathToFileURL(path.join(root, "scripts/siteManifest.mjs")).href
  );
  files.push(...publicFiles.filter((name) => !name.startsWith("assets/")));
  files.push(
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "eslint.config.mjs",
    ".prettierrc.json",
    ".prettierignore",
  );
  const visit = async (directory) => {
    for (const entry of await readdir(path.join(root, directory), {
      withFileTypes: true,
    })) {
      const name = `${directory}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`源码快照拒绝链接：${name}`);
      if (entry.isDirectory()) await visit(name);
      else if (entry.isFile()) {
        if (directory.startsWith("assets")) {
          if (
            isPublicImage(name) ||
            /^assets\/event-posters\/[a-z0-9_-]+\.(?:png|jpe?g|webp)$/u.test(
              name,
            ) ||
            /^assets\/media-optimized\/(?:manifest\.v1\.json|[a-f0-9]{20}-\d+\.webp)$/u.test(
              name,
            )
          )
            files.push(name);
        } else files.push(name);
      } else throw new Error(`源码快照拒绝特殊文件：${name}`);
    }
  };
  for (const directory of ["src", "scripts", "data", "styles", "assets"])
    await visit(directory);
  return [...new Set(files)].sort();
}

async function run(file, args, cwd, log) {
  const chunks = [];
  const code = await new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (value) => chunks.push(value));
    child.stderr.on("data", (value) => chunks.push(value));
    child.once("error", reject);
    // 等待子进程输出管道关闭，完整保留双验日志。
    child.once("close", resolve);
  });
  if (log) await writeFile(log, Buffer.concat(chunks), { flag: "wx" });
  if (code !== 0)
    throw new Error(
      `本地维护验证失败：${log ? path.basename(log) : "回放 Python 校验"}（${code}）`,
    );
}

const SNAPSHOT_V1 = "idol-local-editorial-snapshot-v1";
const SNAPSHOT_V2 = "idol-local-editorial-snapshot-v2";
const isDigest = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

// 只认提交时封口的版本与包型。两个目录同时存在或缺少其中一个都不能改变选择。
export function localEditorialSite(source, snapshot) {
  if (isDigest(snapshot?.publicManifestSha256)) {
    if (
      snapshot.schemaVersion === SNAPSHOT_V1 &&
      !Object.hasOwn(snapshot, "packageKind") &&
      !Object.hasOwn(snapshot, "originalsManifestSha256")
    )
      return path.join(source, ".build/site");
    if (
      snapshot.schemaVersion === SNAPSHOT_V2 &&
      snapshot.packageKind === "site-vault" &&
      isDigest(snapshot.originalsManifestSha256)
    )
      return path.join(source, ".build/site-vault");
  }
  throw new Error("本地快照包型或清单摘要无效");
}

/** 初验、提交前重验和回放都须通过实际的两级校验。 */
export async function verifyLocalEditorialPublication({
  source,
  records,
  runtime,
  snapshot,
  log,
}) {
  const site =
    snapshot === undefined
      ? path.join(source, ".build/site-vault")
      : localEditorialSite(source, snapshot);
  const publication = await runtime.inspectPublicationCandidate(site);
  const sealed = { publicManifestSha256: publication.manifestSha256 };
  if (path.basename(site) === "site-vault") {
    const { originalManifest } = await import("../scripts/rehearseMedia.mjs");
    const { readEventAssets } = await import("../scripts/eventAssets.mjs");
    // 与正常打包一致，团体原图全部留存，活动海报只计本版实际引用。
    const { localPosters } = await readEventAssets(source);
    const expected = originalManifest(
      records.filter(
        (item) =>
          !item.path.startsWith("assets/event-posters/") ||
          localPosters.includes(item.path),
      ),
    );
    sealed.originalsManifestSha256 = hash(expected);
    if (
      publication.files[originalsManifestPath] !==
      sealed.originalsManifestSha256
    )
      throw new Error("发行原图清单与封口源码不一致");
  }
  if (
    snapshot &&
    (sealed.publicManifestSha256 !== snapshot.publicManifestSha256 ||
      sealed.originalsManifestSha256 !== snapshot.originalsManifestSha256)
  )
    throw new Error("封口发行候选或原图清单已变化");
  await run(
    process.platform === "linux" ? "/usr/bin/python3" : "python",
    [
      "-I",
      "-B",
      "-S",
      path.join(ROOT, "maintenance/localEditorialVerify.py"),
      site,
      sealed.publicManifestSha256,
      String(publication.publicFileCount),
      sealed.originalsManifestSha256 ?? "-",
    ],
    ROOT,
    log,
  );
  return sealed;
}

async function verifySealedSnapshot(output, expected, runtime, log) {
  const raw = await ordinary(output, "snapshot.json");
  if (hash(raw) !== expected) throw new Error("封口快照已变化");
  const snapshot = JSON.parse(raw);
  const manifest = await ordinary(output, "source-manifest.json");
  if (hash(manifest) !== snapshot.sourceManifestSha256)
    throw new Error("源码清单变化");
  const { files } = JSON.parse(manifest);
  const source = path.join(output, "source");
  await verifySources(source, files);
  await verifyLocalEditorialPublication({
    source,
    records: files,
    runtime,
    snapshot,
    log,
  });
}

export async function verifySources(source, entries) {
  for (const item of entries)
    if (hash(await ordinary(source, item.path)) !== item.sha256)
      throw new Error(`封口快照已变化：${item.path}`);
}

/** 取件、逐条核验并生成四份相互对应的资料。与后续写入及发行构建分开，便于用合成档案走同一条维护路径。 */
export async function prepareLocalEditorialData({
  root = ROOT,
  runtime,
  store,
  revisionId,
  baseline: supplied,
  evidence,
  now,
}) {
  const { baseline, review } = supplied
    ? {
        baseline: supplied,
        review: await readReviewLayers((name) =>
          supplied["data/" + name]?.toString("utf8"),
        ),
      }
    : await readLocalEditorialBaseline(root);
  const handoff = runtime.getEditorialHandoff(
    store,
    revisionId,
    baseline[INPUTS[0]],
  );
  const prepared = runtime.prepareEditorialCandidate(
    handoff.candidate,
    baseline[INPUTS[0]],
    now.getTime(),
  );
  if (prepared.candidateSha256 !== handoff.candidateSha256)
    throw new Error("候选哈希不一致");
  const registry = runtime.validateSourceRegistry(evidence.registry);
  const knownGroupIds = eventGroupIds(
    baseline["data.js"].toString("utf8"),
    review,
    JSON.parse(baseline["data/群体分布数据.json"]).groups.map((g) => g.id),
  );
  const update = runtime.prepareEventUpdate(
    baseline[INPUTS[0]],
    {
      schemaVersion: "idol-reviewed-event-update-v1",
      baselineSha256: prepared.candidate.baselineSha256,
      reviewedAt: prepared.candidate.reviewedAt,
      reviewedBy: prepared.candidate.reviewedBy,
      changes: [
        {
          action: "update",
          event: prepared.event,
          evidence: prepared.candidate.evidence,
          rationale: prepared.candidate.rationale,
        },
      ],
    },
    evidence.captures,
    registry,
    knownGroupIds,
    now,
  );
  const oldEvents = JSON.parse(baseline[INPUTS[0]]);
  const oldVerification = JSON.parse(baseline[INPUTS[1]]);
  if (
    !runtime.validateEventVerificationDataset(oldVerification, oldEvents.events)
      .valid
  )
    throw new Error("旧核验层无效");
  const verification = runtime.invalidateEventVerifications(
    oldVerification,
    oldEvents.events,
    update.dataset.events,
  );
  if (
    !runtime.validateEventVerificationDataset(
      verification,
      update.dataset.events,
    ).valid
  )
    throw new Error("候选核验层无效");
  const { createFeedRevision, validateFeedLedger } = await import(
    pathToFileURL(path.join(root, "scripts/generateSubscriptions.mjs")).href
  );
  const feed = createFeedRevision({
    events: update.dataset,
    verification,
    previousState: JSON.parse(baseline[INPUTS[2]]),
    previousUpdates: JSON.parse(baseline[INPUTS[3]]),
    recordedAt: now.toISOString(),
    reason: prepared.candidate.rationale,
  });
  validateFeedLedger(feed.state, feed.history);
  const next = {
    [INPUTS[0]]: update.bytes,
    [INPUTS[1]]: encode(verification),
    [INPUTS[2]]: encode(feed.state),
    [INPUTS[3]]: encode(feed.history),
  };
  return { handoff, update, next, baseline };
}

/** 独立候选快照只生成本地发行物；绝不写生产目录或当前资料源。 */
export async function applyLocalEditorial({
  root = ROOT,
  workspace,
  store,
  revisionId,
  evidence,
  now = new Date(),
  runtime,
  beforeCommit,
  afterCommit,
}) {
  runtime ??= await loadLocalEditorialRuntime(root);
  root = path.resolve(root);
  workspace = path.resolve(workspace);
  if (!workspace.startsWith(`${path.join(root, "reports")}${path.sep}`))
    throw new Error("本地候选目录必须位于当前仓库 reports 内");
  await mkdir(workspace, { recursive: true });
  if ((await lstat(workspace)).isSymbolicLink())
    throw new Error("候选根不能是链接");
  const lock = await acquireLocalEditorialLock(workspace);
  try {
    const revision = runtime.getEditorialRevision(store, revisionId);
    const candidate = revision.candidate;
    if (!candidate) throw new Error("修订没有已交付候选");
    const output = path.join(workspace, candidate.candidateId);
    const completion = path.join(output, "completed.json");
    const completedFile = await lstat(completion).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (completedFile) {
      const saved = JSON.parse(await ordinary(output, "completed.json"));
      if (saved.candidateSha256 !== revision.candidateSha256)
        throw new Error("重复应用候选不一致");
      await verifySealedSnapshot(
        output,
        saved.receipt.snapshotManifestSha256,
        runtime,
      );
      runtime.recordEditorialReceipt(
        store,
        revisionId,
        saved.receipt,
        "本地维护",
        Date.now(),
      );
      return { ...saved, output, replayed: true };
    }
    const { handoff, update, next, baseline } = await prepareLocalEditorialData(
      {
        root,
        runtime,
        store,
        revisionId,
        evidence,
        now,
      },
    );
    // 已有未完成目录不接管；失败证据保留，维护者可以另选新的本地候选根。
    await mkdir(output);
    const source = path.join(output, "source");
    const records = [];
    const files = await sourceFiles(root);
    if (
      files.includes(NATIONAL_REVIEW) !==
        Object.hasOwn(baseline, NATIONAL_REVIEW) ||
      Object.keys(baseline).some((name) => !files.includes(name))
    )
      throw new Error("快照公开基线已变化");
    for (const name of files) {
      const value = Object.hasOwn(next, name)
        ? Buffer.from(next[name])
        : (baseline[name] ?? (await ordinary(root, name)));
      await writeNew(source, name, value);
      records.push({ path: name, sha256: hash(value), bytes: value.length });
    }
    const sourceManifest = {
      schemaVersion: "idol-local-source-snapshot-v1",
      files: records,
    };
    await writeNew(output, "source-manifest.json", encode(sourceManifest));
    await verifySources(source, records);
    await run(
      process.execPath,
      [path.join(source, "scripts/build.mjs")],
      source,
      path.join(output, "build.log"),
    );
    await run(
      process.execPath,
      [path.join(source, "scripts/packageSite.mjs"), "--media-vault"],
      source,
      path.join(output, "package.log"),
    );
    await verifySources(source, records);
    const publication = await verifyLocalEditorialPublication({
      source,
      records,
      runtime,
      log: path.join(output, "publisher-python.log"),
    });
    const snapshot = {
      schemaVersion: SNAPSHOT_V2,
      packageKind: "site-vault",
      candidateId: candidate.candidateId,
      candidateSha256: handoff.candidateSha256,
      baseFiles: Object.keys(baseline).map((name) => ({
        path: name,
        sha256: hash(baseline[name]),
      })),
      sourceManifestSha256: hash(encode(sourceManifest)),
      ...publication,
      resultSha256: hash(update.bytes),
      completedAt: new Date().toISOString(),
    };
    const snapshotManifestSha256 = hash(encode(snapshot));
    await writeNew(output, "snapshot.json", encode(snapshot));
    const receipt = {
      schemaVersion: "idol-editorial-receipt-v1",
      candidateId: candidate.candidateId,
      candidateSha256: handoff.candidateSha256,
      baselineSha256: candidate.baselineSha256,
      resultSha256: hash(update.bytes),
      status: "applied",
      runId: `local-${candidate.candidateId}`,
      publicationId: `local-snapshot-${snapshotManifestSha256}`,
      snapshotManifestSha256,
      message: "本地发行候选已完整生成并校验；未部署服务器。",
      completedAt: snapshot.completedAt,
    };
    if (beforeCommit) await beforeCommit({ output, source, snapshot });
    await verifySealedSnapshot(
      output,
      snapshotManifestSha256,
      runtime,
      path.join(output, "publisher-python-precommit.log"),
    );
    const completed = { candidateSha256: handoff.candidateSha256, receipt };
    // SQLite 写事务阻止撤回与提交点交错；完成标识是唯一不可撤回点。
    store.transaction(() => {
      const current = runtime.getEditorialHandoff(
        store,
        revisionId,
        baseline[INPUTS[0]],
      );
      if (current.candidateSha256 !== handoff.candidateSha256)
        throw new Error("提交前候选已变化");
      verifyLocalEditorialBaseline(root, baseline);
      writeFileSync(completion, encode(completed), {
        encoding: "utf8",
        flag: "wx",
      });
    });
    // 仅模块集成测试使用：模拟完成标识落盘后进程中断，CLI不开放故障参数。
    if (afterCommit) await afterCommit({ output, source, snapshot });
    runtime.recordEditorialReceipt(
      store,
      revisionId,
      receipt,
      "本地维护",
      Date.now(),
    );
    return { ...completed, output, replayed: false };
  } finally {
    await lock.release();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const args = process.argv.slice(2);
  if (
    args[0] === "--recover-lock" &&
    args.length === 4 &&
    args[2] === "--expected-lock-sha256"
  ) {
    const directory = path.resolve(args[1]);
    if (!directory.startsWith(`${path.join(ROOT, "reports")}${path.sep}`))
      throw new Error("只能恢复当前仓库reports内的本地锁");
    const result = await recoverLocalEditorialLock(directory, args[3]);
    console.log(`已恢复退出进程 ${result.pid} 的本地锁；候选和回执未改变。`);
  } else if (args.includes("--help"))
    console.log(
      "本地维护：node maintenance/localEditorial.mjs --state <合成库目录> --key <合成密钥文件> --revision <修订ID> --evidence <受信来源归档JSON> [--workspace <reports内输出目录>]",
    );
  else {
    const options = {};
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index];
      if (
        ![
          "--state",
          "--key",
          "--revision",
          "--evidence",
          "--workspace",
        ].includes(key) ||
        !args[index + 1] ||
        options[key]
      )
        throw new Error("本地维护参数无效");
      options[key] = args[index + 1];
    }
    if (
      !["--state", "--key", "--revision", "--evidence"].every(
        (key) => options[key],
      )
    )
      throw new Error("缺少必需参数；使用 --help 查看");
    const runtime = await loadLocalEditorialRuntime();
    const store = new runtime.ConsoleStore(
      path.resolve(options["--state"]),
      await readFile(path.resolve(options["--key"])),
    );
    try {
      const result = await applyLocalEditorial({
        store,
        runtime,
        revisionId: options["--revision"],
        evidence: JSON.parse(await readFile(options["--evidence"], "utf8")),
        workspace:
          options["--workspace"] ??
          path.join(ROOT, "reports/city-upgrade-f/local-maintenance"),
      });
      console.log(
        `本地候选${result.replayed ? "回读" : "完成"}：${result.output}；未部署。`,
      );
    } finally {
      store.close();
    }
  }
}
