import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import test from "node:test";
import { archiveImport } from "../src/pipeline.ts";
import { createPipelineStore } from "../src/pipelineStore.ts";
import { captureBrowserProof, encode, sha256 } from "../src/sourceCapture.ts";
import {
  registrySource,
  validateSourceRegistry,
} from "../src/sourceRegistry.ts";
import { runDiscoveryBootstrap } from "../server/discoveryBootstrap.ts";
import {
  prepareDiscoveryPublication,
  resumeDiscoveryNpmPublication,
} from "../server/discoveryPublication.ts";
import { resumePublication } from "../server/publicationCapacity.ts";
import { consumePublication } from "../server/publicationReceipt.ts";
import {
  createPublicationPreparer,
  PUBLIC_FILES,
} from "../server/publisher.ts";

const head = "a".repeat(40),
  next = "b".repeat(40);
const events = "data/events.v1.json",
  followers = "data/follower-observations.v2.json";
const runId = "server-discovery-bootstrap-2027-01-01";
const instant = new Date("2026-12-31T16:40:00.000Z");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
async function put(file, bytes) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, bytes);
}

// 实际导入、补录及签收。只有公开格式的合成样例，不访问会话和来源网站。
async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: instant });
  const base = await mkdtemp(resolve(tmpdir(), "discovery-publish-"));
  t.after(async () => {
    assert.equal(dirname(base), resolve(tmpdir()));
    assert.ok(basename(base).startsWith("discovery-publish-"));
    await rm(base, { recursive: true, force: true });
  });
  const stageRoot = resolve(base, "stage"),
    stateRoot = resolve(base, "maintenance/state"),
    repoRoot = resolve(base, "maintenance/repo");
  const roots = { stageRoot, stateRoot, repoRoot, runId };
  const registry = validateSourceRegistry(
    await json(new URL("../sources.v1.json", import.meta.url)),
  );
  const source = registrySource(registry, "weibo-board");
  const text = "正文开始\n2027年\n1/2 上海 合成演出 微博正文\n正文结束";
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt: "2026-12-31T16:39:00.000Z",
    captureMethod: "public-browser-visible-article",
    text,
    textSha256: sha256(text),
    links: [
      {
        text: "微博正文",
        href: "https://weibo.com/7716940453/5340601463603690",
      },
    ],
  };
  const bytes = Buffer.from(encode(proof));
  const capture = captureBrowserProof(
    proof,
    bytes,
    source,
    { start: "正文开始", end: "正文结束", complete: true },
    instant,
  );
  const input = {
    schemaVersion: "idol-capture-import-v1",
    captures: [capture],
    proofs: [
      {
        captureId: capture.captureId,
        sha256: sha256(bytes),
        bytesBase64: bytes.toString("base64"),
      },
    ],
    snapshots: [],
    mappings: [],
  };
  const original = encode({
    schemaVersion: "idol-events-v1",
    coverage: "partial",
    updatedAt: "2026-12-31T15:00:00.000Z",
    events: [],
  });
  const tracked = [
    events,
    followers,
    "data/event-verifications.v1.json",
    "data/feed-state.v1.json",
    "data/updates.v1.json",
  ];
  await put(resolve(stageRoot, "private/sources.v1.json"), encode(registry));
  await put(
    resolve(stageRoot, "site/data.js"),
    'window.IDOL_MAP_DATA = {"groups":[]};\n',
  );
  for (const name of tracked) {
    const value = name === events ? original : "unchanged\n";
    await put(resolve(repoRoot, name), value);
    await put(resolve(stageRoot, "site", name), value);
  }
  const store = await createPipelineStore(resolve(stageRoot, "private/store"));
  await archiveImport(
    store,
    Buffer.from(encode(input)),
    registry,
    "fixture-current-board",
    instant,
  );
  const weekly = resolve(stateRoot, "runs/shows-2027-01-01/receipt.json");
  await put(weekly, "既有周演出回执原件\n");
  const result = await runDiscoveryBootstrap({ stageRoot, stateRoot });
  assert.equal(result.runId, runId);
  assert.equal(result.requests, 0);
  assert.equal(result.discovery.created, 1, JSON.stringify(result.reviews));
  const applied = resolve(stateRoot, "daily/applied", runId + ".json");
  const approval = sha256(await readFile(applied));
  const published = resolve(stateRoot, "publish/pending.json");
  const ticket = resolve(stateRoot, "publish/capacity", runId, "blocked.json");
  const receipt = resolve(stateRoot, "runs", runId, "receipt.json");
  const calls = [];
  // 只替代外部命令、站点基线和预览，运行真实单文件白名单、准备守卫、容量和消费。
  const prepare = (overflow = false, variant = {}) => {
    let committed = false;
    const current = variant.current ?? head;
    const feeds = variant.feeds ? tracked.slice(3) : [];
    return createPublicationPreparer({
      base,
      assertEnabled: () => {},
      now: () => new Date(),
      deriveFeeds: async (_repo, _publish, _event, recordedAt) => {
        calls.push("feed");
        const result = [];
        for (const name of feeds) {
          const target = resolve(repoRoot, name);
          const previous = await readFile(target);
          const next = Buffer.from(encode({ name, recordedAt }));
          await put(target, next);
          result.push({ name, previous, next });
        }
        return result;
      },
      baseline: async () => ({
        previous: "releases/old",
        previousManifestSha256: "c".repeat(64),
        configSha256: "d".repeat(64),
      }),
      browser: async () => {
        calls.push("browser");
        await variant.browser?.();
      },
      command: async (file, raw) => {
        if (file === "npm") {
          calls.push("npm");
          if (variant.npm) throw new Error("publication_command_failed_npm");
          if (overflow) throw new Error("publication_capacity_entries");
          const root = resolve(repoRoot, ".build/site");
          const lines = [];
          for (const name of PUBLIC_FILES) {
            const value =
              name === "assets/public-artifacts.v1.json"
                ? encode({
                    schemaVersion: "idol-public-artifacts-v1",
                    files: [],
                  })
                : "fixture";
            await put(resolve(root, name), value);
            lines.push(sha256(value) + "  " + name);
          }
          await put(resolve(root, "manifest.sha256"), lines.join("\n") + "\n");
          return "";
        }
        assert.equal(file, "git");
        const args = raw.slice(2);
        const cmd = args[0];
        calls.push(cmd);
        if (cmd === "branch") return "main";
        if (cmd === "rev-parse") {
          if (args[1] === "HEAD^@") return variant.parents ?? head;
          if (args[1] === "refs/remotes/origin/main")
            return variant.remote ?? current;
          return committed ? next : current;
        }
        if (cmd === "status" && variant.dirty) return " M data/events.v1.json";
        if (cmd === "ls-files")
          return args.includes("--others") ? "" : tracked.join("\0") + "\0";
        if (cmd === "diff") {
          if (args.includes("--raw")) {
            assert.ok(
              args.includes("--no-renames") && args.includes("--no-abbrev"),
            );
            assert.deepEqual(args.slice(-3), [head, "HEAD", "--"]);
            return variant.delta ?? repairDelta;
          }
          return args.includes("-z") ? [events, ...feeds, ""].join("\0") : "";
        }
        if (cmd === "commit") {
          committed = true;
          await variant.commit?.();
        }
        if (cmd === "push") await variant.push?.();
        if (cmd === "ls-remote") return next + "\trefs/heads/main";
        assert.ok(["status", "commit", "push", "fetch", "add"].includes(cmd));
        return "";
      },
    });
  };
  return {
    base,
    roots,
    store,
    capture,
    original,
    weekly,
    applied,
    approval,
    published,
    ticket,
    receipt,
    calls,
    prepare,
  };
}

test("补录签收拒绝异日、仿冒、未核准、未签收、未决、原件漂移和混杂差量", async (t) => {
  const f = await fixture(t);
  const { stageRoot, stateRoot } = f.roots;
  const prepare = f.prepare();
  const start = () =>
    prepareDiscoveryPublication(f.roots, f.approval, head, prepare);
  for (const other of [
    runId + "-1",
    runId.replace("01-01", "01-02"),
    "shows-2027-01-01",
    "weekly-2027-01-01",
  ]) {
    await assert.rejects(
      prepareDiscoveryPublication(
        { ...f.roots, runId: other },
        f.approval,
        head,
        prepare,
      ),
      /day_mismatch/u,
    );
  }
  await assert.rejects(
    prepareDiscoveryPublication(f.roots, "0".repeat(64), head, prepare),
    /not_approved/u,
  );
  await assert.rejects(
    prepareDiscoveryPublication(f.roots, f.approval, "", prepare),
    /approval_required/u,
  );
  const output = resolve(stageRoot, "site", events);
  const appliedBytes = await readFile(f.applied);
  await rm(f.applied);
  await assert.rejects(start(), /applied_missing/u);
  await writeFile(f.applied, appliedBytes);
  const supplement = resolve(stageRoot, "site/data/nation-reviewed.v1.json");
  await put(supplement, "{}");
  await assert.rejects(start(), /application_mismatch/u);
  await rm(supplement);
  const signed = {
    runId,
    path: events,
    beforeSha256: sha256(f.original),
    afterSha256: sha256(await readFile(output)),
  };
  await assert.rejects(
    prepare({ ...f.roots, expectedHead: head, signed }),
    /attempt_mismatch/u,
  );
  const result = resolve(
    stateRoot,
    "discovery-bootstrap/2027-01-01/result.json",
  );
  const archive = resolve(
    stageRoot,
    "private/store/runs/activities",
    runId,
    "files/proofs",
    f.capture.captureId + ".json",
  );
  const application = resolve(
    stageRoot,
    "private/store/runs/applications",
    (await json(f.applied)).applicationId,
    "complete.json",
  );
  for (const [target, replacement, reason] of [
    [
      result,
      encode({ ...(await json(result)), pendingIntentIds: ["unfinished"] }),
      /result_mismatch/u,
    ],
    [
      result,
      encode({ ...(await json(result)), changed: false }),
      /result_mismatch/u,
    ],
    [archive, "{}", /archive_mismatch/u],
    [application, "{}", /application_mismatch/u],
    [output, "{}", /application_mismatch/u],
  ]) {
    const bytes = await readFile(target);
    await writeFile(target, replacement);
    await assert.rejects(start(), reason);
    await writeFile(target, bytes);
  }
  await put(resolve(stageRoot, "site", followers), "other change");
  await assert.rejects(start(), /publication_unsigned_change/u);
  assert.equal((await json(f.receipt)).status, "blocked");
  assert.equal(f.calls.includes("fetch"), false);
  assert.equal(await readFile(f.weekly, "utf8"), "既有周演出回执原件\n");
});

for (const overflow of [false, true]) {
  test(
    overflow
      ? "已签收补录容量延后，仅恢复同日原签收，root 核销后闭合"
      : "正常补录只发布单一活动差量，已核销不可重放",
    async (t) => {
      const f = await fixture(t);
      const { repoRoot, stateRoot, stageRoot } = f.roots;
      const start = () =>
        prepareDiscoveryPublication(
          f.roots,
          f.approval,
          head,
          f.prepare(overflow),
        );
      let prepared;
      if (overflow) {
        await assert.rejects(start(), /publication_capacity_entries/u);
        await assert.rejects(readFile(f.receipt), { code: "ENOENT" });
        const bytes = await readFile(f.ticket);
        const original = JSON.parse(bytes);
        const resume = () =>
          resumePublication(f.roots, sha256(bytes), head, f.prepare());
        assert.equal(original.signed.path, events);
        await put(resolve(repoRoot, events), f.original);
        const bad = encode({
          ...original,
          signed: { ...original.signed, path: followers },
        });
        await writeFile(f.ticket, bad);
        await assert.rejects(
          resumePublication(f.roots, sha256(bad), head, f.prepare()),
          /discovery_ticket/u,
        );
        await writeFile(f.ticket, bytes);
        const saved = await readFile(f.applied);
        await writeFile(f.applied, "{}");
        await assert.rejects(resume(), /not_approved/u);
        await writeFile(f.applied, saved);
        t.mock.timers.setTime(instant.getTime() + 86400000);
        await assert.rejects(resume(), /day_mismatch/u);
        t.mock.timers.setTime(instant.getTime());
        assert.equal(f.calls.includes("push"), false);
        prepared = await resume();
        // 首次续发已移除 preparing，第二次在核查该守卫时即被拒绝。
        await assert.rejects(resume(), /publication_capacity_missing_record/u);
        await assert.rejects(readFile(f.receipt), { code: "ENOENT" });
      } else {
        prepared = await start();
        assert.equal((await json(f.receipt)).status, "complete");
      }
      assert.equal(prepared.status, "awaiting_publication");
      assert.equal(f.calls.filter((c) => c === "push").length, 1);
      assert.ok(
        f.calls.indexOf("feed") < f.calls.indexOf("browser") &&
          f.calls.indexOf("browser") < f.calls.indexOf("push"),
      );
      const request = await json(f.published);
      assert.equal(request.runId, runId);
      const root = resolve(f.base, "maintenance-receipts");
      const consume = () => consumePublication(stateRoot, root, () => {});
      await assert.rejects(consume(), /publication_not_confirmed/u);
      await put(
        resolve(root, request.release + ".json"),
        encode({
          schemaVersion: "idol-publication-receipt-v1",
          status: "published",
          runId,
          newSha: request.newSha,
          manifestSha256: request.manifestSha256,
          requestSha256: sha256(await readFile(f.published)),
        }),
      );
      assert.equal((await consume()).status, "published");
      assert.equal((await consume()).status, "noop");
      assert.equal((await json(f.receipt)).result.approvedSha256, f.approval);
      await assert.rejects(start(), /already_attempted/u);
      assert.equal(
        (await runDiscoveryBootstrap({ stageRoot, stateRoot })).reused,
        true,
      );
      assert.equal((await f.store.listRuns("applications")).length, 1);
      assert.equal(await readFile(f.weekly, "utf8"), "既有周演出回执原件\n");
    },
  );
}

const repair = "d".repeat(40);
const entry = (name) =>
  ":100644 100644 " + head + " " + repair + " M\0" + name + "\0";
const repairDelta = [
  "maintenance/runtime/private/server/discoveryPublication.ts",
  "maintenance/runtime/private/tests/serverDiscoveryPublication.test.mjs",
  "maintenance/README.md",
  "maintenance/localEditorial.mjs",
  "tests/catalog.test.mjs",
  "tests/followerObservations.test.mjs",
]
  .map(entry)
  .join("");

async function npmFixture(t) {
  const f = await fixture(t);
  const { stateRoot, repoRoot, stageRoot } = f.roots;
  await assert.rejects(
    prepareDiscoveryPublication(
      f.roots,
      f.approval,
      head,
      f.prepare(false, { npm: true, feeds: true }),
    ),
    /publication_command_failed_npm/,
  );
  assert.ok(!f.calls.includes("commit"));
  const attempt = resolve(stateRoot, "runs", runId, "attempt.json");
  const preparing = resolve(stateRoot, "publish/preparing.json");
  const retryRoot = resolve(stateRoot, "publish/discovery-npm", runId);
  const originals = [attempt, f.receipt, preparing];
  const raw = await Promise.all(originals.map((file) => readFile(file)));
  assert.equal((await json(f.receipt)).code, "publication_command_failed_npm");
  const authorize = (target, parts = raw) =>
    sha256(
      [
        "idol-discovery-npm-retry-v1",
        runId,
        ...parts.map((bytes) => sha256(bytes)),
        target,
        "",
      ].join("\n"),
    );
  const start = (variant = {}, approval = authorize(variant.current ?? head)) =>
    resumeDiscoveryNpmPublication(
      f.roots,
      approval,
      variant.current ?? head,
      f.prepare(false, { feeds: true, ...variant }),
    );
  const feeds = ["data/feed-state.v1.json", "data/updates.v1.json"];
  const derived = await Promise.all(
    feeds.map((name) => readFile(resolve(repoRoot, name))),
  );
  // 仅在隔离夹具中模拟封存失败现场后换用干净的受控维护树。原应用档与签收不动。
  await put(resolve(repoRoot, events), f.original);
  for (const name of feeds)
    await put(
      resolve(repoRoot, name),
      await readFile(resolve(stageRoot, "site", name)),
    );
  f.calls.length = 0;
  t.mock.timers.setTime(instant.getTime() + 20 * 60 * 1000);
  return {
    ...f,
    attempt,
    preparing,
    retryRoot,
    originals,
    raw,
    authorize,
    start,
    feeds,
    derived,
  };
}

for (const current of [head, repair]) {
  test(
    "同日 npm 失败沿用原三件和订阅时间，核销后不重放 " +
      (current === head ? "原提交" : "唯一修复子提交"),
    async (t) => {
      const f = await npmFixture(t);
      const { stateRoot, stageRoot } = f.roots;
      const result = await f.start({ current });
      assert.equal(result.status, "awaiting_publication");
      assert.equal(result.requests, 0);
      assert.equal(f.calls.filter((name) => name === "push").length, 1);
      assert.deepEqual(await readFile(f.attempt), f.raw[0]);
      assert.deepEqual(await readFile(f.receipt), f.raw[1]);
      assert.deepEqual(
        await readFile(resolve(f.retryRoot, "preparing.json")),
        f.raw[2],
      );
      await assert.rejects(readFile(f.preparing), { code: "ENOENT" });
      await assert.rejects(readFile(f.ticket), { code: "ENOENT" });
      for (const [index, name] of f.feeds.entries())
        assert.deepEqual(
          await readFile(resolve(stageRoot, "site", name)),
          f.derived[index],
        );
      const pending = await json(f.published);
      const requestSha256 = sha256(await readFile(f.published));
      const prepared = await json(resolve(f.retryRoot, "prepared.json"));
      assert.equal(prepared.requestSha256, requestSha256);
      assert.equal(prepared.approvalSha256, f.authorize(current));
      assert.equal(pending.baseSha, current);
      assert.equal(pending.newSha, next);
      assert.equal(
        (await json(resolve(f.retryRoot, "request.json"))).originalHead,
        head,
      );
      const root = resolve(f.base, "maintenance-receipts");
      const consume = () => consumePublication(stateRoot, root, () => {});
      await assert.rejects(consume(), /publication_not_confirmed/);
      await put(
        resolve(root, pending.release + ".json"),
        encode({
          schemaVersion: "idol-publication-receipt-v1",
          status: "published",
          runId,
          newSha: next,
          manifestSha256: pending.manifestSha256,
          requestSha256,
        }),
      );
      assert.equal((await consume()).status, "published");
      assert.equal((await consume()).status, "noop");
      await assert.rejects(f.start({ current }), /retry_used/);
      await assert.rejects(
        prepareDiscoveryPublication(f.roots, f.approval, head, f.prepare()),
        /already_attempted/,
      );
      assert.equal((await f.store.listRuns("applications")).length, 1);
      assert.equal(await readFile(f.weekly, "utf8"), "既有周演出回执原件\n");
      assert.equal(f.calls.filter((name) => name === "push").length, 1);
    },
  );
}

test("npm 续发拒绝过期、异单、审批漂移、非 npm 故障、未决、核销和混杂业务", async (t) => {
  const f = await npmFixture(t);
  const { stateRoot, stageRoot, repoRoot } = f.roots;
  await assert.rejects(f.start({}, f.approval), /retry_mismatch/);
  await assert.rejects(
    f.start({ current: repair }, f.authorize(head)),
    /retry_mismatch/,
  );
  for (const id of ["shows-2027-01-01", "weekly-2027-01-01", runId + "-x"])
    await assert.rejects(
      resumeDiscoveryNpmPublication(
        { ...f.roots, runId: id },
        f.authorize(head),
        head,
        f.prepare(),
      ),
      /day_mismatch/,
    );
  t.mock.timers.setTime(instant.getTime() + 86400000);
  await assert.rejects(f.start(), /day_mismatch/);
  t.mock.timers.setTime(instant.getTime() + 60000);
  for (const [index, file] of f.originals.entries()) {
    await writeFile(file, Buffer.concat([f.raw[index], Buffer.from(" ")]));
    await assert.rejects(f.start(), /retry_mismatch/);
    await writeFile(file, f.raw[index]);
  }
  for (const code of [
    "publication_capacity_bytes",
    "publication_command_failed_git",
    "publication_push_unverified",
  ]) {
    const parts = [...f.raw];
    parts[1] = Buffer.from(encode({ ...JSON.parse(parts[1]), code }));
    await writeFile(f.receipt, parts[1]);
    await assert.rejects(
      f.start({}, f.authorize(head, parts)),
      /retry_mismatch/,
    );
    await writeFile(f.receipt, f.raw[1]);
  }
  for (const file of [
    f.published,
    resolve(stateRoot, "publish/verified", runId + ".json"),
    resolve(stateRoot, "publish/consumed/previous.json"),
  ]) {
    await put(file, encode({ runId }));
    await assert.rejects(f.start(), /retry_mismatch/);
    await rm(file);
  }
  const applied = await readFile(f.applied);
  await put(f.applied, "{}");
  await assert.rejects(f.start(), /not_approved/);
  await put(f.applied, applied);
  await put(resolve(stageRoot, "site", followers), "mixed");
  await assert.rejects(f.start(), /unsigned_change/);
  await put(resolve(stageRoot, "site", followers), "unchanged\n");
  for (const name of f.feeds) {
    await put(resolve(stageRoot, "site", name), "drift");
    await put(resolve(repoRoot, name), "drift");
    await assert.rejects(f.start(), /preparing_drift/);
    await put(resolve(stageRoot, "site", name), "unchanged\n");
    await put(resolve(repoRoot, name), "unchanged\n");
  }
  await put(f.ticket, encode({ runId }));
  await assert.rejects(f.start(), /retry_mismatch/);
  assert.ok(!f.calls.includes("npm"));
  await assert.rejects(readFile(resolve(f.retryRoot, "request.json")), {
    code: "ENOENT",
  });
});

test("npm 续发拒绝脏树、远端漂移、合并、跨代、删改输入和混杂子提交", async (t) => {
  const f = await npmFixture(t);
  await assert.rejects(f.start({ dirty: true }), /repo_dirty/);
  await assert.rejects(f.start({ remote: repair }), /origin_drift/);
  for (const variant of [
    { parents: next },
    { parents: head + "\n" + next },
    { delta: "" },
    { delta: repairDelta + entry(events) },
    { delta: entry("maintenance/localEditorialLock.mjs") },
    { delta: entry("maintenance/runtime/package.json") },
    { delta: entry("tests/other.test.mjs") },
    {
      delta: entry("maintenance/runtime/private/server/a.ts").replace(
        "100644 100644",
        "100644 120000",
      ),
    },
    { delta: entry("maintenance/README.md").replace(" M\0", " D\0") },
  ])
    await assert.rejects(
      f.start({ current: repair, ...variant }),
      /retry_revision/,
    );
  await assert.rejects(readFile(resolve(f.retryRoot, "request.json")), {
    code: "ENOENT",
  });
  assert.ok(!f.calls.includes("npm"));
  assert.ok(!f.calls.includes("push"));
});

for (const scenario of ["npm", "receipt", "archive", "day", "commit"]) {
  test("npm 续发已签收后故障保留现场且不能再提交 " + scenario, async (t) => {
    const f = await npmFixture(t);
    const browser = async () => {
      if (scenario === "receipt") await put(f.receipt, "{}");
      if (scenario === "archive")
        await put(resolve(f.retryRoot, "preparing.json"), "{}");
      if (scenario === "day")
        t.mock.timers.setTime(instant.getTime() + 86400000);
    };
    const commit = async () => {
      if (scenario === "commit") await put(f.applied, "{}");
    };
    await assert.rejects(
      f.start({ browser, commit, npm: scenario === "npm" }),
      /failed_npm|retry_mismatch|retry_drift|day_mismatch|not_approved/,
    );
    assert.equal(f.calls.includes("commit"), scenario === "commit");
    assert.ok(!f.calls.includes("push"));
    assert.deepEqual(await readFile(f.preparing), f.raw[2]);
    if (scenario === "day") t.mock.timers.setTime(instant.getTime() + 60000);
    await assert.rejects(f.start(), /retry_used/);
    await assert.rejects(readFile(f.published), { code: "ENOENT" });
    assert.equal(f.calls.filter((name) => name === "npm").length, 1);
  });
}

test("npm 续发推送后归档漂移保留原准备记录，不重推或交 root", async (t) => {
  const f = await npmFixture(t);
  await assert.rejects(
    f.start({ push: () => put(resolve(f.retryRoot, "preparing.json"), "{}") }),
    /retry_drift/,
  );
  assert.deepEqual(await readFile(f.preparing), f.raw[2]);
  await assert.rejects(readFile(f.published), { code: "ENOENT" });
  await assert.rejects(f.start(), /retry_used/);
  assert.equal(f.calls.filter((name) => name === "push").length, 1);
});

test("原续发入口检查真零预算，未签收的容量票仍走原通道", () => {
  const runner = new URL("../server/runner.ts", import.meta.url).href;
  for (const mode of ["zero", "enabled", "invalid", "capacity", "paused"]) {
    const policy =
      mode === "enabled"
        ? "return {monthlyBudgetCredits:'balance'};"
        : mode === "invalid"
          ? "throw Error('monthly_policy_invalid');"
          : "throw Error('monthly_budget_disabled');";
    const stubs = {
      "maintenanceControl.ts":
        "export const readMaintenanceControl=()=>({paused:" +
        (mode === "paused") +
        ",code:'maintenance_paused'});export const assertMaintenanceEnabled=()=>{};export const readMonthlyPolicy=()=>{" +
        policy +
        "};",
      "state.ts":
        "export const privateDirectory=async()=>{};export const readOptional=async()=>" +
        (mode === "capacity" ? "null" : "({status:'blocked'})") +
        ";export const safeFailure=e=>e.message;export const writeOnce=()=>{throw Error('unexpected_write')};",
      "weeklyRunRecovery.ts":
        "export const readWeeklyRunReceipt=()=>{throw Error('unexpected_weekly')}; export const requestWeeklyRunRecovery=readWeeklyRunReceipt;export const completeWeeklyRunRecovery=readWeeklyRunReceipt;",
      "incident.ts":
        "export const sendMaintenanceIncident=()=>{throw Error('unexpected_notice')};export const sendMaintenanceNotice=sendMaintenanceIncident;",
      "publisher.ts":
        "export const preparePublication=()=>{throw Error('unexpected_publish')};",
      "discoveryPublication.ts":
        "export const resumeDiscoveryNpmPublication=async (roots,approval,revision)=>({route:'npm',runId:roots.runId,approval,revision});",
      "publicationCapacity.ts":
        "export const resumePublication=async()=>({route:'capacity'});",
    };
    const loader =
      "const stubs=" +
      JSON.stringify(stubs) +
      ";export async function load(url,c,next){const source=stubs[url.split('/').at(-1)];return source?{format:'module',shortCircuit:true,source}:next(url,c);}";
    const args = [
      "node",
      "runner",
      "resume-publication",
      runId,
      "c".repeat(64),
      repair,
    ];
    const script =
      "import {register} from 'node:module';register('data:text/javascript,'+encodeURIComponent(" +
      JSON.stringify(loader) +
      "),import.meta.url);process.argv=" +
      JSON.stringify(args) +
      ";await import(" +
      JSON.stringify(runner) +
      ");";
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        encoding: "utf8",
        timeout: 15000,
        env: {
          TEMP: tmpdir(),
          TMP: tmpdir(),
          TMPDIR: tmpdir(),
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
      },
    );
    assert.equal(result.error, undefined);
    assert.doesNotMatch(result.stdout + result.stderr, /unexpected_/);
    if (mode === "zero" || mode === "capacity") {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        JSON.parse(result.stdout),
        mode === "zero"
          ? { route: "npm", runId, approval: args[4], revision: repair }
          : { route: "capacity" },
      );
    } else {
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(
        result.stderr,
        mode === "paused"
          ? /maintenance_paused/
          : mode === "invalid"
            ? /monthly_policy_invalid/
            : /publication_resume_requires_zero_budget/,
      );
    }
  }
});
