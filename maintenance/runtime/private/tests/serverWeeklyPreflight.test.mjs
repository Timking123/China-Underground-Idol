import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  utimes,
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
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// 开发树未物化 site 时，测试仅把两个已知源目录之间的相对导入对齐。
const site = new URL("../../site/src/", import.meta.url);
try {
  await lstat(site);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  const fallback = new URL("../../../../src/", import.meta.url);
  await lstat(fallback);
  register(
    `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && context.parentURL) {
        const url = new URL(specifier, context.parentURL).href;
        if (url.startsWith(${JSON.stringify(site.href)})) return nextResolve(${JSON.stringify(fallback.href)} + url.slice(${site.href.length}), context);
      }
      return nextResolve(specifier, context);
    }
  `)}`,
    import.meta.url,
  );
}
const { assertWeeklyApplicationReady, selectWeeklyRunId } =
  await import("../server/weeklyPreflight.ts");
const {
  requestWeeklyRunRecovery,
  completeWeeklyRunRecovery,
  readWeeklyRunReceipt,
} = await import("../server/weeklyRunRecovery.ts");
const { writeOnce } = await import("../server/state.ts");
const { createPipelineStore } = await import("../src/pipelineStore.ts");
const { prepareWeeklyRuntimeProjection } =
  await import("../src/weeklyRuntimeApplication.ts");
const { weeklyFixture } = await import("./weeklyFixtures.mjs");
const { buildWeeklyRuntimePlan, weeklySlot } =
  await import("../src/weeklyScope.ts");
const { encode, sha256 } = await import("../src/sourceCapture.ts");
const empty = {
  schemaVersion: "idol-follower-observations-v2",
  updatedAt: null,
  records: [],
};
const legacy = {
  schemaVersion: "idol-follower-observations-v1",
  updatedAt: null,
  records: [],
};
const NOW = new Date("2026-09-18T00:00:00.000Z");
const PLAN = "weekly-application-plans",
  RECEIPT = "weekly-applications";

async function fixture(t) {
  // 失败收据、恢复请求与预检使用同一个合成时钟，避免实时时间落在样例周之后。
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const temporary = await mkdtemp(
    path.join(tmpdir(), "idol-weekly-preflight-"),
  );
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(temporary)), path.resolve(tmpdir()));
    assert.ok(path.basename(temporary).startsWith("idol-weekly-preflight-"));
    assert.equal((await lstat(temporary)).isSymbolicLink(), false);
    await rm(temporary, { recursive: true, force: true });
  });
  const stageRoot = path.join(temporary, "stage"),
    stateRoot = path.join(temporary, "state");
  await mkdir(path.join(stageRoot, "private"), { recursive: true });
  await mkdir(path.join(stageRoot, "site/data"), { recursive: true });
  await mkdir(stateRoot);
  const output = path.join(
    stageRoot,
    "site/data/follower-observations.v2.json",
  );
  await writeFile(output, encode(empty));
  const root = path.join(stageRoot, "private/weekly-application-v2");
  const store = await createPipelineStore(root);
  const sources = weeklyFixture(3);
  const calls = { prices: 0, queries: 0 };
  return {
    temporary,
    stageRoot,
    stateRoot,
    output,
    root,
    store,
    sources,
    calls,
    check: () => assertWeeklyApplicationReady(stageRoot, stateRoot, NOW),
    next: async () => {
      await assertWeeklyApplicationReady(stageRoot, stateRoot, NOW);
      calls.prices++;
      calls.queries++;
    },
  };
}

async function addApplication(
  h,
  date = "2026-09-11",
  complete = true,
  mutate = () => {},
) {
  const now = new Date(`${date}T00:00:00.000Z`);
  const plan = buildWeeklyRuntimePlan(
    h.sources.inputs(),
    weeklySlot("scheduled", now),
    now.toISOString(),
  );
  const snapshot = {
    schemaVersion: "idol-weekly-snapshot-v2",
    slotId: plan.slot.id,
    planSha256: sha256(encode(plan)),
    sourceSha256: plan.scope.sourceSha256,
    accountScope: "1".repeat(16),
    complete: true,
    observedThrough: now.toISOString(),
    responseReferences: [],
    policy: {
      candidateOnly: true,
      automaticIdentityBinding: false,
      automaticPublishing: false,
      actualChargedCredits: null,
    },
    candidates: plan.scope.targets.map((target) => ({
      id: target.id,
      uid: target.uid,
      identityGate: target.identityGate,
      entityKind: target.entityKind,
      scopeNote: target.scopeNote,
      identityAcceptedByThisRun: false,
      canonicalImpact: "none",
      candidateOnly: true,
      followersValue: 1001,
      followersDisplay: "1001",
      followersApproximate: false,
      followersObservedAt: now.toISOString(),
      displayNameCandidate: null,
      sourceUrl: `https://weibo.com/u/${target.uid}`,
      requestKey: "a".repeat(64),
      responseSha256: "b".repeat(64),
      responsePath: "synthetic-only",
    })),
  };
  const inspection = {
    mode: "provider",
    slotId: plan.slot.id,
    plan,
    snapshot,
    archiveSha256: "c".repeat(64),
  };
  const before = await readFile(h.output),
    old = Buffer.from(encode(legacy));
  const projection = prepareWeeklyRuntimeProjection({
    inspection,
    inputs: h.sources.inputs(),
    current: JSON.parse(before),
    legacy,
    now,
  });
  assert.equal(projection.status, "ready", projection.errors.join(","));
  const after = Buffer.from(encode(projection.dataset));
  const application = {
    schemaVersion: "idol-weekly-application-plan-v2",
    mode: "provider",
    slotId: plan.slot.id,
    preparedAt: now.toISOString(),
    runtimeArchiveSha256: inspection.archiveSha256,
    runtimePlanSha256: sha256(encode(plan)),
    snapshotSha256: sha256(encode(snapshot)),
    sourceSha256: projection.sourceSha256,
    legacySha256: sha256(old),
    beforeSha256: sha256(before),
    afterSha256: sha256(after),
    applied: projection.applied,
    unchanged: projection.unchanged,
    review: projection.review,
  };
  mutate(application);
  await h.store.withStoreLock("weekly-application", async () => {
    await h.store.commitRun(
      PLAN,
      plan.slot.id,
      {
        "plan.json": Buffer.from(encode(application)),
        "before.json": before,
        "after.json": after,
        "legacy-v1.json": old,
        "runtime-plan.json": Buffer.from(encode(plan)),
        "snapshot.json": Buffer.from(encode(snapshot)),
        ...Object.fromEntries(
          Object.entries(h.sources.inputs().files).map(([name, bytes]) => [
            `sources/${name}`,
            bytes,
          ]),
        ),
      },
      { mode: "provider" },
    );
    // 与真实反例相同：公开输出已替换，但收据归档可能尚未完成。
    await writeFile(h.output, after);
    if (complete)
      await h.store.commitRun(
        RECEIPT,
        plan.slot.id,
        {
          "receipt.json": Buffer.from(
            encode({
              schemaVersion: "idol-weekly-application-receipt-v2",
              mode: "provider",
              slotId: plan.slot.id,
              planSha256: sha256(encode(application)),
              outputSha256: application.afterSha256,
              applied: application.applied,
              changed: application.beforeSha256 !== application.afterSha256,
              appliedAt: null,
              note: "公开输出字节与不可变计划一致；不推断文件替换时刻。",
            }),
          ),
        },
        { mode: "provider" },
      );
  });
  return { slotId: plan.slot.id, application, snapshot };
}

for (const problem of [
  "ok",
  "missing-folder",
  "missing-month",
  "corrupt",
  "wrong-generation",
  "wrong-plan",
  "orphan-month",
  "missing-signature",
]) {
  test("月度回执反查队列 " + problem + "，异常早于价目和请求", async (t) => {
    const h = await fixture(t);
    const now = new Date("2027-02-01T00:00:00.000Z");
    t.mock.timers.setTime(now.getTime());
    const { slotId, snapshot } = await addApplication(h, "2027-01-01");
    for (const kind of ["weekly-plans", "weekly-collections"])
      await mkdir(
        path.join(h.stageRoot, "private/weekly-runtime/runs", kind, slotId),
        { recursive: true },
      );
    const runId = "weekly-2027-01-01";
    const queue = path.join(h.stateRoot, "monthly-profile-review");
    const file = path.join(queue, slotId + ".json");
    const body = encode({
      schemaVersion: "idol-monthly-profile-review-v1",
      slotId,
      planSha256:
        problem === "wrong-plan" ? "e".repeat(64) : snapshot.planSha256,
      candidateOnly: true,
      automaticPublishing: false,
      records: snapshot.candidates.map((row, n) => ({
        id: row.id,
        identitySha256: sha256(
          encode([problem === "wrong-generation" ? "g999" : row.id, row.uid]),
        ),
        observedAt: row.followersObservedAt,
        requestKey: row.requestKey,
        responseSha256: row.responseSha256,
        fields: {},
        rowIndex: n,
      })),
      pending: [],
    });
    if (problem !== "missing-folder") await mkdir(queue, { mode: 0o700 });
    if (!problem.startsWith("missing-") || problem === "missing-signature")
      await writeFile(file, problem === "corrupt" ? body + " " : body);
    if (problem === "orphan-month")
      await writeFile(path.join(queue, "scheduled-2027-02-01.json"), body);
    const folder = path.join(h.stateRoot, "runs", runId);
    await writeOnce(path.join(folder, "attempt.json"), {
      schemaVersion: "idol-server-attempt-v1",
      runId,
      kind: "weekly",
      startedAt: "2027-01-01T00:00:00.000Z",
    });
    await writeOnce(path.join(folder, "receipt.json"), {
      schemaVersion: "idol-server-run-v1",
      runId,
      status: "complete",
      finishedAt: "2027-01-01T00:05:00.000Z",
      changed: true,
      monthly:
        problem === "missing-signature"
          ? {}
          : { profileReview: { count: 0, sha256: sha256(body) } },
      result: {
        collection: { slotId },
        application: {
          slotId,
          status: "complete",
          changed: true,
          publicWrites: 1,
        },
      },
    });
    const before = await tree(h.temporary);
    const check = async () => {
      await assertWeeklyApplicationReady(h.stageRoot, h.stateRoot, now);
      h.calls.prices++;
      h.calls.queries++;
    };
    if (problem === "ok") await check();
    else await assert.rejects(check(), /monthly_review_/u);
    assert.deepEqual(
      h.calls,
      problem === "ok" ? { prices: 1, queries: 1 } : { prices: 0, queries: 0 },
    );
    assert.deepEqual(await tree(h.temporary), before);
  });
}

async function tree(root) {
  const entries = [];
  async function walk(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const target = path.join(directory, name),
        stat = await lstat(target);
      entries.push([
        path.relative(root, target),
        stat.mode,
        stat.mtimeMs,
        stat.isFile() ? sha256(await readFile(target)) : null,
      ]);
      if (stat.isDirectory()) await walk(target);
    }
  }
  await walk(root);
  return entries;
}

test("首次空账本检查不创建状态，完整及同槽缓存归档允许继续", async (t) => {
  const h = await fixture(t);
  const initial = await tree(h.temporary);
  await h.check();
  assert.deepEqual(await tree(h.temporary), initial);
  await addApplication(h);
  const archived = await tree(h.temporary);
  await h.check();
  await h.check();
  assert.deepEqual(await tree(h.temporary), archived);
  await addApplication(h, "2026-09-18");
  await h.next();
  assert.deepEqual(h.calls, { prices: 1, queries: 1 });
});

test("跨周反例：前周 publicWrites 后缺收据，任何新价目与业务调用前阻塞", async (t) => {
  const h = await fixture(t);
  await addApplication(h, "2026-09-11", false);
  assert.equal(JSON.parse(await readFile(h.output)).records.length, 3);
  const before = await tree(h.temporary);
  await assert.rejects(h.next(), /prior_weekly_application_incomplete/);
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
  assert.deepEqual(await tree(h.temporary), before);
});

for (const problem of [
  "missing-plan",
  "missing-marker",
  "changed-archive",
  "public-drift",
  "unknown-kind",
  "extra-file",
]) {
  test(`不完整或不一致归档 ${problem} 在付费前阻塞`, async (t) => {
    const h = await fixture(t),
      saved = await addApplication(h);
    const base = path.join(h.root, "runs", PLAN, saved.slotId);
    if (problem === "missing-plan")
      await rename(base, path.join(h.temporary, "removed-plan"));
    if (problem === "missing-marker")
      await rename(
        path.join(base, "complete.json"),
        path.join(h.temporary, "removed-marker.json"),
      );
    if (problem === "changed-archive")
      await writeFile(path.join(base, "files/after.json"), encode(empty));
    if (problem === "public-drift") await writeFile(h.output, encode(empty));
    if (problem === "unknown-kind")
      await mkdir(path.join(h.root, "runs", "unexpected"));
    if (problem === "extra-file")
      await writeFile(path.join(base, "unexpected"), "extra");
    await assert.rejects(h.next());
    assert.deepEqual(h.calls, { prices: 0, queries: 0 });
  });
}

test("既有公开观察缺整个应用账本时阻塞，不自动重新初始化", async (t) => {
  const h = await fixture(t);
  await addApplication(h);
  await rename(h.root, path.join(h.temporary, "removed-ledger"));
  await assert.rejects(h.next(), /weekly_preflight_application_ledger_missing/);
  await assert.rejects(lstat(h.root), { code: "ENOENT" });
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
});

test("哈希自洽但内容与纯投影不符的计划也必须阻塞", async (t) => {
  const h = await fixture(t);
  await addApplication(h, "2026-09-11", true, (plan) => {
    plan.applied = [];
  });
  await assert.rejects(h.next(), /weekly_preflight_plan_content_mismatch/);
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
});

for (const kind of ["staging", "failure"]) {
  test(`孤立的 ${kind} 状态不会被完整历史掩盖`, async (t) => {
    const h = await fixture(t);
    await addApplication(h);
    const target =
      kind === "staging"
        ? path.join(h.root, ".staging", "orphan")
        : path.join(h.root, ".run-failures", PLAN, "scheduled-2026-09-04");
    await mkdir(target, { recursive: true });
    if (kind === "staging")
      await writeFile(path.join(target, "payload"), "unfinished");
    await assert.rejects(
      h.next(),
      /weekly_preflight_(unfinished_staging|orphan_failure)/,
    );
    assert.deepEqual(h.calls, { prices: 0, queries: 0 });
  });
}

for (const outcome of [
  "blocked",
  "missing",
  "complete",
  "unknown-writes",
  "blocked-application",
]) {
  test(`前周服务器回执 ${outcome} 按闭合状态保护新调用`, async (t) => {
    const h = await fixture(t);
    const id = "weekly-2026-09-11",
      folder = path.join(h.stateRoot, "runs", id);
    await mkdir(folder, { recursive: true });
    await writeFile(
      path.join(folder, "attempt.json"),
      encode({
        schemaVersion: "idol-server-attempt-v1",
        runId: id,
        kind: "weekly",
        startedAt: "2026-09-11T00:00:00.000Z",
      }),
    );
    if (outcome !== "missing")
      await writeFile(
        path.join(folder, "receipt.json"),
        encode({
          schemaVersion: "idol-server-run-v1",
          runId: id,
          status: outcome === "blocked" ? "blocked" : "complete",
          ...(outcome === "blocked"
            ? { code: "incomplete_weekly_response" }
            : {}),
          changed: false,
          result: {
            collection: { slotId: "scheduled-2026-09-11" },
            application: {
              slotId: "scheduled-2026-09-11",
              status:
                outcome === "blocked-application" ? "blocked" : "complete",
              publicWrites: outcome === "unknown-writes" ? null : 0,
              changed: false,
            },
          },
          finishedAt: "2026-09-11T00:01:00.000Z",
        }),
      );
    if (outcome === "complete") await h.check();
    else
      await assert.rejects(
        h.next(),
        /prior_weekly_server_(run|application)|weekly_run_recovery_invalid_completion/,
      );
    assert.deepEqual(h.calls, { prices: 0, queries: 0 });
  });
}

test("本槽新 attempt 可继续，归档符号链接必须拒绝", async (t) => {
  const h = await fixture(t);
  const id = "weekly-2026-09-18",
    folder = path.join(h.stateRoot, "runs", id);
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(folder, "attempt.json"),
    encode({
      schemaVersion: "idol-server-attempt-v1",
      runId: id,
      kind: "weekly",
      startedAt: NOW.toISOString(),
    }),
  );
  await h.check();
  const outside = path.join(h.temporary, "outside");
  await mkdir(outside);
  await symlink(
    outside,
    path.join(h.root, "runs"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(h.next(), /symbolic_link/);
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
  assert.deepEqual(await readdir(outside), []);
});

async function failedServerRun(h, date = weeklySlot("scheduled", NOW).date) {
  const runId = `weekly-${date}`;
  const folder = path.join(h.stateRoot, "runs", runId);
  const attemptPath = path.join(folder, "attempt.json");
  const receiptPath = path.join(folder, "receipt.json");
  await writeOnce(attemptPath, {
    schemaVersion: "idol-server-attempt-v1",
    runId,
    kind: "weekly",
    startedAt: new Date(Date.now() - 1000).toISOString(),
  });
  await writeOnce(receiptPath, {
    schemaVersion: "idol-server-run-v1",
    runId,
    status: "blocked",
    code: "incomplete_weekly_response",
    finishedAt: new Date().toISOString(),
  });
  return {
    runId,
    expectedReceiptSha256: sha256(await readFile(receiptPath)),
    attemptPath,
    receiptPath,
  };
}

async function requestRecovery(h, recovery) {
  await requestWeeklyRunRecovery(
    h.stateRoot,
    recovery.runId,
    recovery.expectedReceiptSha256,
  );
}

async function nextWithRecovery(h, recovery, now = NOW) {
  await assertWeeklyApplicationReady(h.stageRoot, h.stateRoot, now, recovery);
  h.calls.prices++;
  h.calls.queries++;
}

async function finishRecovery(h, recovery) {
  return completeWeeklyRunRecovery(
    h.stateRoot,
    recovery.runId,
    recovery.expectedReceiptSha256,
    {
      schemaVersion: "idol-server-run-v1",
      runId: recovery.runId,
      status: "complete",
      changed: true,
      result: {
        collection: { slotId: recovery.runId.replace("weekly-", "scheduled-") },
        application: {
          slotId: recovery.runId.replace("weekly-", "scheduled-"),
          status: "complete",
          changed: true,
          publicWrites: 1,
        },
      },
      publication: { changed: false },
      finishedAt: new Date().toISOString(),
    },
  );
}

test("当前周恢复必须显式绑定请求，预检不改写原失败", async (t) => {
  const h = await fixture(t);
  const recovery = await failedServerRun(h);
  await assert.rejects(nextWithRecovery(h, recovery), /request_missing/);
  await requestRecovery(h, recovery);
  await assert.rejects(nextWithRecovery(h), /prior_weekly_server_run_failed/);
  const before = await tree(h.temporary);
  await nextWithRecovery(h, recovery);
  assert.deepEqual(await tree(h.temporary), before);
  assert.equal(
    sha256(await readFile(recovery.receiptPath)),
    recovery.expectedReceiptSha256,
  );
  assert.deepEqual(h.calls, { prices: 1, queries: 1 });
});

test("恢复错误 SHA 或未来周期不能放行，已绑定旧周期可继续", async (t) => {
  const h = await fixture(t);
  const recovery = await failedServerRun(h);
  await requestRecovery(h, recovery);
  await assert.rejects(
    nextWithRecovery(h, { ...recovery, expectedReceiptSha256: "0".repeat(64) }),
    /original_hash_mismatch/,
  );
  const nextWeek = new Date(NOW.getTime() + 7 * 86400_000);
  await nextWithRecovery(h, recovery, nextWeek);
  await assert.rejects(
    nextWithRecovery(h, recovery, new Date(NOW.getTime() - 7 * 86400_000)),
    /recovery_in_future/,
  );
  await assert.rejects(
    assertWeeklyApplicationReady(h.stageRoot, undefined, NOW, recovery),
    /invalid_root/,
  );
  assert.deepEqual(h.calls, { prices: 1, queries: 1 });
});

test("当前恢复不能掩盖另一历史失败", async (t) => {
  const h = await fixture(t);
  const prior = weeklySlot(
    "scheduled",
    new Date(NOW.getTime() - 7 * 86400_000),
  ).date;
  await failedServerRun(h, prior);
  const recovery = await failedServerRun(h);
  await requestRecovery(h, recovery);
  await assert.rejects(
    nextWithRecovery(h, recovery),
    /prior_weekly_server_run_failed/,
  );
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
});

test("当前失败已授权恢复也不能绕过真实应用缺收据", async (t) => {
  const h = await fixture(t);
  const prior = weeklySlot(
    "scheduled",
    new Date(NOW.getTime() - 7 * 86400_000),
  ).date;
  await addApplication(h, prior, false);
  const recovery = await failedServerRun(h);
  await requestRecovery(h, recovery);
  const before = await tree(h.temporary);
  await assert.rejects(
    nextWithRecovery(h, recovery),
    /prior_weekly_application_incomplete/,
  );
  assert.deepEqual(await tree(h.temporary), before);
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
});

test("恢复完成 JSON 内部自洽但没有真实应用档案仍阻塞", async (t) => {
  const h = await fixture(t);
  const recovery = await failedServerRun(h);
  await requestRecovery(h, recovery);
  await finishRecovery(h, recovery);
  await assert.rejects(nextWithRecovery(h), /recovered_application_missing/);
  await assert.rejects(
    nextWithRecovery(h, recovery),
    /recovered_application_missing/,
  );
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
});

test("有效恢复完成读取原周期档案链，跨周仍拒绝公开输出漂移", async (t) => {
  const h = await fixture(t);
  const recovery = await failedServerRun(h);
  await addApplication(h, recovery.runId.slice(7));
  const original = await readFile(recovery.receiptPath);
  await requestRecovery(h, recovery);
  await finishRecovery(h, recovery);
  const before = await tree(h.temporary);
  await nextWithRecovery(h);
  assert.deepEqual(await tree(h.temporary), before);
  const nextWeek = new Date(NOW.getTime() + 7 * 86400_000);
  await nextWithRecovery(h, undefined, nextWeek);
  assert.deepEqual(await readFile(recovery.receiptPath), original);
  await writeFile(h.output, encode(empty));
  await assert.rejects(
    nextWithRecovery(h, undefined, nextWeek),
    /public_output_drift/,
  );
  assert.deepEqual(h.calls, { prices: 2, queries: 2 });
});

test("公开输出遗留锁在新调用前阻塞，且不清理锁或接受父级穿越", async (t) => {
  const h = await fixture(t);
  const lock = path.join(
    h.stageRoot,
    ".locks",
    "public-followers-v2.lock.json",
  );
  await mkdir(path.dirname(lock));
  await writeFile(lock, "existing-lock");
  await assert.rejects(h.next(), /weekly_preflight_public_locked/);
  assert.equal(await readFile(lock, "utf8"), "existing-lock");
  assert.deepEqual(h.calls, { prices: 0, queries: 0 });
  await assert.rejects(
    assertWeeklyApplicationReady(`${h.stageRoot}/../stage`, h.stateRoot, NOW),
    /weekly_preflight_invalid_root/,
  );
});

const run = "weekly-2027-01-01";
const monthSlot = "scheduled-2027-01-01";
async function unstarted(t, rollover = false) {
  const h = await fixture(t);
  await chmod(h.stateRoot, 0o700);
  const now = new Date("2027-01-01T00:00:00Z");
  t.mock.timers.setTime(now.getTime());
  const inside = (name) => path.join(h.temporary, name);
  const folder = inside("state/runs/" + run);
  const original = {
    schemaVersion: "idol-server-run-v1",
    runId: run,
    status: "blocked",
    code: "weekly_runtime_failed",
    finishedAt: "2027-01-01T02:00:04+08:00",
    notices: [],
    notificationFailures: [],
  };
  const attempt = {
    schemaVersion: "idol-server-attempt-v1",
    runId: run,
    kind: "weekly",
    startedAt: "2027-01-01T02:00:01+08:00",
  };
  await writeOnce(path.join(folder, "attempt.json"), attempt);
  await writeOnce(path.join(folder, "receipt.json"), original);
  await writeOnce(inside("state/runs/shows-2027-01-01/receipt.json"), {
    schemaVersion: "idol-server-run-v1",
    runId: "shows-2027-01-01",
    status: "complete",
    finishedAt: "2027-01-01T01:00:00+08:00",
  });
  const approval = {
    schemaVersion: "idol-maintenance-unstarted-retry-v1",
    runId: run,
    code: original.code,
    cause: "legacy_seed_enoent",
    priceUnchanged: true,
    zeroCharge: true,
    attemptSha256: sha256(encode(attempt)),
    receiptSha256: sha256(encode(original)),
  };
  await writeFile(inside("approval.json"), encode(approval));
  if (rollover) {
    await writeOnce(inside("state/runs/shows-2027-01-29/receipt.json"), {
      schemaVersion: "idol-server-run-v1",
      runId: "shows-2027-01-29",
      status: "complete",
      finishedAt: "2027-01-29T01:00:00+08:00",
    });
    await writeFile(
      inside("rollover.json"),
      encode({
        schemaVersion: "idol-maintenance-monthly-rollover-v1",
        runId: run,
        code: original.code,
        cause: approval.cause,
        attemptSha256: approval.attemptSha256,
        receiptSha256: approval.receiptSha256,
        paidRequests: 0,
        actualChargedCredits: 0,
        reviewedBy: "test-operator",
        reviewedAt: "2027-02-01T00:10:00+08:00",
      }),
    );
  }
  const old = new Date("2026-09-15T00:00:00Z");
  for (const name of [
    "current.json",
    "observations/00000000-0000-0000-0000-000000000000.json",
  ]) {
    const file = inside("stage/private/provider-price/" + name);
    await writeOnce(file, {
      schemaVersion: "idol-weekly-provider-price-v1",
      observedAt: old.toISOString(),
    });
    await utimes(file, old, old);
  }
  const runtime = inside("stage/private/weekly-runtime");
  const prior = "scheduled-2026-09-11";
  const store = await createPipelineStore(runtime);
  const guard = Buffer.from(
    encode({
      schemaVersion: "idol-weekly-guard-v2",
      slotId: prior,
      checkedAt: old.toISOString(),
    }),
  );
  await store.withStoreLock("weekly", () =>
    store.commitRun(
      "weekly-guards",
      sha256(guard),
      { "guard.json": guard },
      { mode: "provider" },
    ),
  );
  for (const name of [
    "plans",
    "collections",
    "attempts",
    "responses",
    "receipts",
    "reconciliations",
  ]) {
    const suffix = ["plans", "collections"].includes(name)
      ? ""
      : "-" + "b".repeat(16);
    await mkdir(path.join(runtime, "runs", "weekly-" + name, prior + suffix), {
      recursive: true,
    });
  }
  // 使用同一投影和 PipelineStore 预制应用档，模拟运行器真正交付后才移入工作区。
  const { snapshot } = await addApplication(
    h,
    rollover ? "2027-02-01" : "2027-01-01",
  );
  await rename(h.root, inside("ready"));
  await rename(h.output, inside("output"));
  await writeFile(h.output, encode(empty));
  await writeFile(
    inside("review.json"),
    encode({
      schemaVersion: "idol-monthly-profile-review-v1",
      slotId: rollover ? "scheduled-2027-02-01" : monthSlot,
      planSha256: snapshot.planSha256,
      candidateOnly: true,
      automaticPublishing: false,
      pending: [],
      records: snapshot.candidates.map((row, rowIndex) => ({
        id: row.id,
        identitySha256: sha256(encode([row.id, row.uid])),
        observedAt: row.followersObservedAt,
        requestKey: row.requestKey,
        responseSha256: row.responseSha256,
        fields: {},
        rowIndex,
      })),
    }),
  );
  const source = await lstat(site).then(
    () => site.href,
    () => new URL("../../../../src/", import.meta.url).href,
  );
  const helper = new URL("./serverWeeklyUnstarted.fixture.mjs", import.meta.url)
    .href;
  const child = (mode, exit = 0) => {
    const args = JSON.stringify([h.temporary, mode, source]);
    const script =
      "import { exercise } from " +
      JSON.stringify(helper) +
      ";await exercise(..." +
      args +
      ");";
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: {
          TEMP: tmpdir(),
          TMP: tmpdir(),
          TMPDIR: tmpdir(),
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        timeout: 35000,
        encoding: "utf8",
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, exit, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  const unchanged = async () => {
    assert.equal(
      sha256(await readFile(path.join(folder, "attempt.json"))),
      approval.attemptSha256,
    );
    assert.equal(
      sha256(await readFile(path.join(folder, "receipt.json"))),
      approval.receiptSha256,
    );
  };
  return {
    ...h,
    child,
    inside,
    unchanged,
    approval,
    signed: inside("state/weekly-recoveries/" + run),
  };
}

test("空槽恢复只准本月精确双签，拒绝七类业务、旧价目变化、未决和再次申请", async (t) => {
  const h = await unstarted(t);
  assert.match(h.child("guards"), /GUARDS_OK/);
  await h.unchanged();
});

test("空槽暂停检查只读，零预算和主分支检查失败均不消耗一次性请求", async (t) => {
  const h = await unstarted(t);
  const before = await tree(h.temporary);
  assert.match(h.child("inspect"), /application_ledger_verified/);
  assert.match(h.child("zero"), /"monthly":"disabled"/);
  assert.match(h.child("git", 1), /publication_command_failed_git/);
  assert.deepEqual(await tree(h.temporary), before);
});

test("空槽二次故障留存原失败和追加阻断，后续健康不再请求", async (t) => {
  const h = await unstarted(t);
  assert.match(h.child("second", 1), /DRY_FIRST/);
  assert.doesNotMatch(
    h.child("second", 1),
    /HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE/,
  );
  assert.equal(
    (await readWeeklyRunReceipt(h.stateRoot, run)).schemaVersion,
    "idol-weekly-recovery-blocked-v1",
  );
  await assert.rejects(
    requestWeeklyRunRecovery(h.stateRoot, run, h.approval.receiptSha256, true),
    /recovery_stopped/,
  );
  await h.unchanged();
});

for (const mode of ["normal", "capacity"]) {
  test("空槽健康补跑沿用签收、历史核验与容量续发 " + mode, async (t) => {
    const h = await unstarted(t);
    const log = h.child(mode, mode === "normal" ? 0 : 1);
    assert.deepEqual(
      log.match(/HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE|SIGNED_OK/gu),
      [
        "HEAD_OK",
        "DRY_FIRST",
        "HEAD_OK",
        "PRICE_ONCE",
        "LIVE_ONCE",
        "SIGNED_OK",
      ],
    );
    await rename(h.inside("approval.json"), h.inside("retired.json"));
    if (mode === "capacity") {
      const { resumePublication, closeDeferredPublication } =
        await import("../server/publicationCapacity.ts");
      const baseSha = "c".repeat(40);
      const ticket = await readFile(
        h.inside("state/publish/capacity/" + run + "/blocked.json"),
      );
      const pending = h.inside("state/publish/pending.json");
      const roots = {
        stateRoot: h.stateRoot,
        stageRoot: h.stageRoot,
        repoRoot: h.inside("repo"),
        runId: run,
      };
      const prepare = async (options) => {
        assert.equal(options.signed.runId, run);
        await writeOnce(pending, { runId: run, baseSha });
        return { changed: true, requestPath: pending };
      };
      assert.match(log, /resume_publication_only/);
      assert.equal(
        (await readWeeklyRunReceipt(h.stateRoot, run)).status,
        "blocked",
      );
      await assert.rejects(
        resumePublication(roots, "1".repeat(64), baseSha, prepare),
        /ticket_mismatch/,
      );
      await resumePublication(roots, sha256(ticket), baseSha, prepare);
      await closeDeferredPublication(
        h.stateRoot,
        run,
        sha256(await readFile(pending)),
      );
    }
    const next = new Date("2027-02-01T03:00:00+08:00");
    const receipt = await readWeeklyRunReceipt(h.stateRoot, run, next);
    assert.equal(receipt.status, "complete");
    assert.equal(receipt.monthly.actualChargedCredits, 9);
    assert.equal(receipt.monthly.balanceAfter, 11);
    assert.equal(receipt.result.collection.requests, 1);
    await assert.rejects(
      completeWeeklyRunRecovery(h.stateRoot, run, h.approval.receiptSha256, {
        ...receipt,
        monthly: {},
      }),
      /invalid_completion/,
    );
    await assertWeeklyApplicationReady(h.stageRoot, h.stateRoot, next);
    assert.equal(
      await selectWeeklyRunId(h.stateRoot, next, h.stageRoot),
      "weekly-2027-02-01",
    );
    await assert.rejects(
      requestWeeklyRunRecovery(
        h.stateRoot,
        run,
        h.approval.receiptSha256,
        true,
      ),
      /already_requested/,
    );
    await h.unchanged();
    const request = path.join(h.signed, "request.json");
    await writeFile(request, (await readFile(request, "utf8")) + " ");
    await assert.rejects(
      readWeeklyRunReceipt(h.stateRoot, run, next),
      /receipt_mismatch/,
    );
  });
}

test("跨月只认原件双摘要和零请求零实扣复核，跨年不吞早期未决及重试", async (t) => {
  const h = await unstarted(t, true);
  assert.match(h.child("rollover-guards"), /ROLLOVER_GUARDS_OK/);
  await h.unchanged();
});

for (const mode of ["rollover-health", "rollover-service"]) {
  test("跨月保留旧失败，只生成一次独立新月请求和核账 " + mode, async (t) => {
    const h = await unstarted(t, true);
    const before = await tree(h.temporary);
    assert.doesNotMatch(
      h.child("rollover-early"),
      /HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE/,
    );
    assert.deepEqual(await tree(h.temporary), before);
    const log = h.child(mode);
    assert.deepEqual(
      log.match(/HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE|SIGNED_OK/gu),
      [
        "HEAD_OK",
        "DRY_FIRST",
        "HEAD_OK",
        "PRICE_ONCE",
        "LIVE_ONCE",
        "SIGNED_OK",
      ],
    );
    const newId = "weekly-2027-02-01";
    const later = new Date("2027-03-01T02:00:00+08:00");
    const next = await readWeeklyRunReceipt(h.stateRoot, newId, later);
    assert.equal(next.status, "complete");
    assert.equal(next.monthly.actualChargedCredits, 9);
    assert.equal(
      (await readWeeklyRunReceipt(h.stateRoot, run, later)).status,
      "blocked",
    );
    await assert.rejects(lstat(h.signed), { code: "ENOENT" });
    const after = await tree(h.temporary);
    assert.doesNotMatch(
      h.child("rollover-service"),
      /HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE/,
    );
    assert.doesNotMatch(
      h.child("rollover-health"),
      /HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE/,
    );
    assert.match(h.child("rollover-following"), /ROLLOVER_FOLLOWING_OK/);
    assert.deepEqual(await tree(h.temporary), after);
    if (mode === "rollover-service") {
      const collection = h.inside(
        "stage/private/weekly-runtime/runs/weekly-collections/scheduled-2027-02-01",
      );
      await rename(collection, h.inside("saved-collection"));
      assert.match(
        h.child("rollover-following", 1),
        /weekly_orphan_business_intent/,
      );
      await rename(h.inside("saved-collection"), collection);
    }
    await h.unchanged();
  });
}

test("跨月后新批再次验价失败，原故障和新首因分开，两批均不重放", async (t) => {
  const h = await unstarted(t, true);
  const log = h.child("rollover-failure", 1);
  assert.match(log, /weekly_price_login_required/);
  assert.doesNotMatch(log, /LIVE_ONCE|SIGNED_OK/);
  const before = await tree(h.temporary);
  assert.doesNotMatch(
    h.child("rollover-health", 1),
    /HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE/,
  );
  assert.deepEqual(await tree(h.temporary), before);
  await h.unchanged();
  const other = await readWeeklyRunReceipt(
    h.stateRoot,
    "weekly-2027-02-01",
    new Date("2027-03-01T02:00:00+08:00"),
  );
  assert.equal(other.status, "blocked");
  assert.equal(other.code, "weekly_price_login_required");
});

test("跨月证据矩阵覆盖重复键、恢复反查、月末和价格恢复", async (t) => {
  const h = await unstarted(t, true);
  const log = h.child("rollover-matrix");
  const outcomes = JSON.parse(log.match(/ROLLOVER_MATRIX (.+)/u)[1]);
  const rejectBoth = (key, code) =>
    assert.deepEqual(outcomes[key], [code, code], key);
  for (const key of [
    "paidRequests",
    "actualChargedCredits",
    "\\u0070aidRequests",
    "actual\\u0043hargedCredits",
  ])
    rejectBoth(key, "monthly_rollover_unverified");
  rejectBoth("orphanRecovery", "weekly_run_recovery_orphaned");
  for (const key of ["unclosedFebruary", "noFebruaryServer", "missingRuns"])
    rejectBoth(key, "weekly_orphan_business_intent");
  for (const key of [PLAN, RECEIPT])
    rejectBoth(key, "monthly_review_application_mismatch");
  rejectBoth("restoredPrice", "weekly_unstarted_price_refreshed");
  for (const month of ["2027-02", "2028-01"]) {
    for (const code of [
      "weekly_price_login_required",
      "weekly_price_timeout",
      "weekly_price_source_http_failure",
      "weekly_price_unavailable",
    ])
      assert.deepEqual(outcomes[month + ":" + code], [
        "weekly-" + month + "-01",
        "ready",
      ]);
    rejectBoth(
      month + ":weekly_runtime_failed",
      "weekly_unstarted_original_invalid",
    );
    rejectBoth(
      month + ":weekly_price_billing_changed",
      "prior_weekly_server_run_failed",
    );
  }
  assert.deepEqual(outcomes.noFurtherTask, ["weekly-2027-03-01", "ready"]);
  await h.unchanged();
});

test("残余旧应用计划或签收在两个入口写新月尝试前阻断", async (t) => {
  const h = await unstarted(t, true);
  for (const kind of [PLAN, RECEIPT]) {
    const target = h.inside(
      "stage/private/weekly-application-v2/runs/" + kind + "/" + monthSlot,
    );
    await mkdir(target, { recursive: true });
    const before = await tree(h.temporary);
    for (const mode of ["rollover-health", "rollover-service"]) {
      const output = h.child(mode, 1);
      assert.match(output, /monthly_review_application_mismatch/);
      assert.doesNotMatch(output, /HEAD_OK|DRY_FIRST|PRICE_ONCE|LIVE_ONCE/);
      assert.deepEqual(await tree(h.temporary), before);
    }
    await rename(target, h.inside("saved-" + kind));
  }
  await h.unchanged();
});
