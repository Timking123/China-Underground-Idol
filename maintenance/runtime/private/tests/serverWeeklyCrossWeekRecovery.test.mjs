import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createSyntheticWeeklyRuntime } from "../src/weeklyRuntime.ts";
import {
  createSyntheticWeeklyRuntimeApplication,
  prepareWeeklyRuntimeProjection,
} from "../src/weeklyRuntimeApplication.ts";
import * as reconciliation from "../src/weeklyReconciliation.ts";
import { weeklySlot } from "../src/weeklyScope.ts";
import { sha256 } from "../src/sourceCapture.ts";
import { weeklyFixture } from "./weeklyFixtures.mjs";
import { collectWeeklyWithRecovery } from "../server/weeklyCollection.ts";
import * as preflight from "../server/weeklyPreflight.ts";
import {
  requestWeeklyRunRecovery,
  completeWeeklyRunRecovery,
  readWeeklyRunReceipt,
} from "../server/weeklyRunRecovery.ts";
import { writeOnce } from "../server/state.ts";
import {
  buildMonthlyProfileReview,
  persistMonthlyProfileReview,
  readMonthlyProfileReview,
} from "../server/monthlyProfiles.ts";

const OLD = "scheduled-2026-09-11";
const CURRENT = "scheduled-2026-09-18";
const accountScope = "9".repeat(16);
const bytes = (value) => Buffer.from(JSON.stringify(value) + "\n");
const fixtures = path.resolve("reports/weekly-runtime/fixtures");

// 全部 IO 为合成函数；时间推进只发生在测试时钟，不调用生产 adapter。
async function harness(count = 125, monthlyPolicy) {
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "crossweek-"));
  const source = weeklyFixture(count);
  const state = {
    time: Date.parse("2026-09-11T00:00:00+08:00"),
    balance: 24000,
    probes: 0,
    inputs: 0,
    requests: [],
    partialRequests: new Set([0, 1]),
  };
  const now = () => new Date(state.time);
  const runtime = await createSyntheticWeeklyRuntime({
    root,
    now,
    monthlyPolicy,
    inputs: async () => {
      state.inputs++;
      return source.inputs();
    },
    wait: async (ms) => {
      state.time += ms;
    },
    capability: async () => {
      state.probes++;
      const observedAt = now().toISOString();
      const proof = bytes({ kind: "synthetic", observedAt });
      return {
        capability: {
          schemaVersion: "idol-weekly-capability-v2",
          evidenceKind: "synthetic",
          accountScope,
          serviceKind: "formal_active",
          commandId: 318,
          command: "users/show_batch/other",
          billingUnit: "returned_item",
          unitCost: state.unitCost ?? 3,
          balance: state.balance,
          observedAt,
          priceObservedAt: observedAt,
          evidence: [{ path: "synthetic.json", sha256: sha256(proof) }],
        },
        files: { "synthetic.json": proof },
      };
    },
    queryProfiles: async (uids) => {
      const startedAt = now().toISOString();
      state.time += 20;
      state.balance -= uids.length * 3;
      const partial = state.partialRequests.has(state.requests.length);
      state.requests.push({
        uids: [...uids],
        startedAt,
        observedAt: now().toISOString(),
        balanceAfter: state.balance,
      });
      return {
        cliVersion: "0.9.1",
        stdout: JSON.stringify({
          total_number: uids.length,
          states: uids.map((uid) => ({ [uid]: 1 })),
          users: uids.map((uid, index) =>
            partial && index === 1
              ? { id: Number(uid), european_user: true }
              : { idstr: uid, followers_count: 1050, ...(state.profile ?? {}) },
          ),
        }),
        stderr: "",
        exitCode: 0,
        timedOut: false,
        signal: null,
      };
    },
  });
  return { root, source, state, now, runtime };
}

function accounting(h, offset = 0) {
  const createdAt = (row) =>
    new Date(
      Math.floor(Date.parse(row.observedAt) / 1000) * 1000,
    ).toISOString();
  return bytes({
    schemaVersion: "idol-official-accounting-observation-v1",
    projectionAt: h.now().toISOString(),
    accountScopeHash: accountScope,
    sourceKind: "official_browser_response_whitelist_projection",
    sources: {
      ledger: "https://open.weibo.com/cli/api/me/credit/ledger?limit=20&page=1",
      usage: "https://open.weibo.com/cli/api/me/usage-logs?limit=20",
      page: "https://open.weibo.com/cli/logs",
    },
    ledger: h.state.requests.slice(offset).map((row, index) => ({
      id: String(5000 + index),
      source_id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
      createdAt: createdAt(row),
      delta: String(-row.uids.length * 3),
      balanceAfter: String(row.balanceAfter),
      description: `[users/show_batch/other] per_record: ${row.uids.length} records × 3 pts`,
      type: "api_deduct",
      sourceType: "api_call",
      accountMatched: true,
    })),
    usage: h.state.requests.slice(offset).map((row, index) => ({
      id: String(8000 + index),
      createdAt: createdAt(row),
      method: "GET",
      commandPath: "users/show_batch/other",
      status: 200,
      recordCount: row.uids.length,
      billingType: 1,
      creditsDeducted: row.uids.length * 3,
      requestParams: { uids: row.uids.join(",") },
      accountMatched: true,
    })),
    notes: ["离线合成核账"],
  });
}

async function archiveBytes(store) {
  const result = new Map();
  for (const kind of [
    "weekly-plans",
    "weekly-guards",
    "weekly-attempts",
    "weekly-responses",
    "weekly-receipts",
    "weekly-reconciliations",
  ])
    for (const run of await store.listRuns(kind))
      for (const [name, value] of Object.entries(run.files))
        result.set(`${kind}/${run.runId}/${name}`, Buffer.from(value));
  return result;
}

test("跨周核账暂断恢复后只续旧槽 pending，再执行当前槽；原归档不动", async () => {
  const h = await harness();
  const first = await h.runtime.run({
    trigger: "scheduled",
    live: true,
    budgetCredits: "auto",
    expectedSlot: OLD,
  });
  assert.equal(first.blocker, "incomplete_weekly_response");
  assert.equal(first.requests, 1);
  const original = await archiveBytes(h.runtime.store);
  h.state.time = Date.parse("2026-09-18T00:00:00+08:00");
  const run = (live) =>
    h.runtime.run({
      trigger: "scheduled",
      live,
      budgetCredits: "auto",
      expectedSlot: OLD,
      resumeSlot: OLD,
    });
  await assert.rejects(
    collectWeeklyWithRecovery(OLD, {
      run,
      refreshPrice: async () => {},
      reconcile: async () => {
        throw new Error("synthetic_accounting_unavailable");
      },
    }),
    /synthetic_accounting_unavailable/,
  );
  assert.equal(h.state.requests.length, 1);
  let refreshes = 0;
  const recovered = await collectWeeklyWithRecovery(OLD, {
    run,
    refreshPrice: async () => {
      refreshes++;
    },
    reconcile: (slot) => h.runtime.reconcileRecurring(slot, accounting(h)),
  });
  assert.equal(recovered.status, "complete", recovered.blocker);
  assert.equal(recovered.slotId, OLD);
  assert.equal(recovered.requests, 2);
  assert.equal(
    recovered.reconciledBatches,
    2,
    "恢复周新 partial 也必须能核账闭合",
  );
  assert.equal(refreshes, 2);
  assert.deepEqual(
    h.state.requests.map((row) => row.uids.length),
    [50, 50, 25],
  );
  assert.equal(new Set(h.state.requests.flatMap((row) => row.uids)).size, 125);
  const currentArchive = await archiveBytes(h.runtime.store);
  for (const [name, value] of original)
    assert.deepEqual(currentArchive.get(name), value, name);
  const guards = await h.runtime.store.listRuns("weekly-guards");
  assert.ok(
    guards.slice(0).some((row) => {
      const guard = JSON.parse(row.files["guard.json"]);
      return (
        guard.resume?.slotId === OLD &&
        guard.resume.executionSlotId === CURRENT &&
        Date.parse(guard.checkedAt) >= Date.parse("2026-09-18T00:00:00+08:00")
      );
    }),
  );
  const inspection = await h.runtime.inspect(OLD);
  assert.equal(inspection.snapshot.candidates.length, 123);
  assert.ok(
    inspection.snapshot.candidates.some(
      (row) =>
        Date.parse(row.followersObservedAt) <
        Date.parse("2026-09-18T00:00:00+08:00"),
    ),
  );
  const preserved = inspection.snapshot.unavailableProfiles.map((item) => {
    const target = inspection.plan.scope.targets.find(
      (row) => row.uid === item.uid,
    );
    return {
      groupId: target.id,
      uid: target.uid,
      followersValue: 900,
      followersDisplay: "900",
      followersApproximate: false,
      followersObservedAt: "2026-09-09T12:00:00.000Z",
      sourceUrl: `https://weibo.com/u/${target.uid}`,
      slotId: "manual-2026-09-09",
      identityGate: target.identityGate,
      entityKind: target.entityKind,
      scopeNote: target.scopeNote,
      responseSha256: "f".repeat(64),
    };
  });
  const projection = prepareWeeklyRuntimeProjection({
    inspection,
    inputs: h.source.inputs(),
    current: {
      schemaVersion: "idol-follower-observations-v2",
      updatedAt: "2026-09-09T12:00:00.000Z",
      records: preserved,
    },
    legacy: {
      schemaVersion: "idol-follower-observations-v1",
      updatedAt: null,
      records: [],
    },
    now: h.now(),
  });
  assert.equal(projection.status, "ready", projection.errors.join(","));
  assert.equal(projection.dataset.records.length, 125);
  for (const previous of preserved)
    assert.deepEqual(
      projection.dataset.records.find(
        (row) => row.groupId === previous.groupId,
      ),
      previous,
    );
  for (const row of projection.dataset.records.filter(
    (row) => !preserved.some((old) => old.groupId === row.groupId),
  )) {
    assert.equal(
      row.followersObservedAt,
      inspection.snapshot.candidates.find(
        (candidate) => candidate.id === row.groupId,
      ).followersObservedAt,
    );
    assert.equal(
      row.slotId,
      weeklySlot("scheduled", new Date(row.followersObservedAt)).id,
    );
  }
  assert.equal(
    projection.dataset.records.filter((row) => row.slotId === OLD).length,
    49,
  );
  assert.equal(
    projection.dataset.records.filter((row) => row.slotId === CURRENT).length,
    74,
  );
  const applicationRoot = await mkdtemp(path.join(fixtures, "crossweek-app-"));
  const outputPath = path.join(
    applicationRoot,
    "site/data/follower-observations.v2.json",
  );
  await writeOnce(outputPath, {
    schemaVersion: "idol-follower-observations-v2",
    updatedAt: "2026-09-09T12:00:00.000Z",
    records: preserved,
  });
  await writeOnce(
    path.join(applicationRoot, "site/data/follower-observations.v1.json"),
    {
      schemaVersion: "idol-follower-observations-v1",
      updatedAt: null,
      records: [],
    },
  );
  const application = await createSyntheticWeeklyRuntimeApplication({
    root: applicationRoot,
    now: h.now,
    inputs: async () => h.source.inputs(),
    withInspection: h.runtime.withInspection,
  });
  const oldApplication = await application.run({ slotId: OLD, apply: true });
  assert.equal(oldApplication.status, "complete", oldApplication.blocker);
  assert.equal(oldApplication.slotId, OLD);
  assert.equal(oldApplication.publicWrites, 1);
  assert.deepEqual(
    JSON.parse(await readFile(outputPath, "utf8")),
    projection.dataset,
  );
  const applicationReplay = await application.run({ slotId: OLD, apply: true });
  assert.equal(applicationReplay.status, "complete", applicationReplay.blocker);
  assert.equal(applicationReplay.reused, true);
  assert.equal(applicationReplay.publicWrites, 0);
  const replay = await run(true);
  assert.equal(replay.status, "complete", replay.blocker);
  assert.equal(replay.requests, 0);
  const current = await h.runtime.run({
    trigger: "scheduled",
    live: true,
    budgetCredits: "auto",
    expectedSlot: CURRENT,
  });
  assert.equal(current.status, "complete", current.blocker);
  assert.equal(current.slotId, CURRENT);
  assert.equal(current.requests, 2);
  assert.equal(current.cachedBatches, 1);
  assert.equal(current.plan.recoveredTail.slotId, OLD);
  assert.equal(current.plan.recoveredTail.batchCount, 1);
  assert.equal(current.snapshot.candidates.length, 125);
  assert.deepEqual(
    h.state.requests.map((row) => row.uids.length),
    [50, 50, 25, 50, 50],
  );
  // 旧版两次各查 125 条；本周已观测的 25 条整批沿用原时间、请求键、路径与哈希。
  assert.equal(24000 - h.state.balance, 225 * 3);
  assert.deepEqual(
    current.snapshot.candidates.slice(-25),
    inspection.snapshot.candidates.slice(-25),
  );
  assert.deepEqual(
    current.snapshot.responseReferences.at(-1),
    inspection.snapshot.responseReferences.at(-1),
  );
  const probes = h.state.probes;
  const replayCurrent = await h.runtime.run({
    trigger: "scheduled",
    live: true,
    budgetCredits: "auto",
    expectedSlot: CURRENT,
  });
  assert.deepEqual(replayCurrent.snapshot, current.snapshot);
  assert.equal(replayCurrent.requests, 0);
  assert.equal(h.state.probes, probes);
  assert.equal(h.state.requests.length, 5);
  const currentApplication = await application.run({
    slotId: CURRENT,
    apply: true,
  });
  assert.equal(
    currentApplication.status,
    "complete",
    currentApplication.blocker,
  );
  assert.equal(currentApplication.slotId, CURRENT);
  assert.ok(
    JSON.parse(await readFile(outputPath, "utf8")).records.every(
      (row) => row.slotId === CURRENT,
    ),
  );
});

test("跨周复用两批，实查前缀出现部分缺失仍按当期账单闭合，旧批不再收费", async () => {
  const h = await harness();
  h.state.partialRequests = new Set([0, 3]);
  const live = { trigger: "scheduled", live: true, budgetCredits: "auto" };
  assert.equal(
    (await h.runtime.run(live)).blocker,
    "incomplete_weekly_response",
  );
  h.state.time = Date.parse("2026-09-18T00:00:00+08:00");
  await h.runtime.reconcileRecurring(OLD, accounting(h));
  const previous = await h.runtime.run({
    ...live,
    resumeSlot: OLD,
    expectedSlot: OLD,
  });
  assert.equal(previous.status, "complete", previous.blocker);
  h.state.balance = 4150;
  const current = await collectWeeklyWithRecovery(CURRENT, {
    run: (enabled) =>
      h.runtime.run({ ...live, live: enabled, expectedSlot: CURRENT }),
    refreshPrice: async () => {},
    reconcile: (slot) => h.runtime.reconcileRecurring(slot, accounting(h, 3)),
  });
  assert.equal(current.status, "complete", current.blocker);
  assert.equal(current.requests, 1);
  assert.equal(current.reconciledBatches, 1);
  assert.equal(current.plan.recoveredTail.batchCount, 2);
  assert.equal(current.snapshot.unavailableProfiles.length, 1);
  assert.equal(current.snapshot.candidates.length, 124);
  assert.equal(h.state.balance, 4000);
  assert.equal(h.state.requests.length, 4);
  assert.deepEqual(
    current.snapshot.candidates.slice(-75),
    previous.snapshot.candidates.slice(-75),
  );
  const inspected = await h.runtime.inspect(CURRENT);
  assert.deepEqual(inspected.snapshot, current.snapshot);
});

test("同周旧槽续采后来源已变，不能以相同 UID 复用旧观测", async () => {
  const h = await harness(75);
  h.state.partialRequests = new Set([0]);
  const live = { trigger: "scheduled", live: true, budgetCredits: "auto" };
  assert.equal(
    (await h.runtime.run(live)).blocker,
    "incomplete_weekly_response",
  );
  h.state.time = Date.parse("2026-09-18T00:00:00+08:00");
  await h.runtime.reconcileRecurring(OLD, accounting(h));
  const previous = await h.runtime.run({
    ...live,
    resumeSlot: OLD,
    expectedSlot: OLD,
  });
  assert.equal(previous.status, "complete", previous.blocker);
  h.source.model.display.groups[0].name = "变更后的显示名称";
  const current = await h.runtime.run({
    ...live,
    live: false,
    expectedSlot: CURRENT,
  });
  assert.equal(current.status, "planned", current.blocker);
  assert.equal(current.cachedBatches, 0);
  assert.equal(current.pendingBatches, 2);
  assert.equal(current.plan.recoveredTail, undefined);
});

test("resume 要求已有 scheduled 计划与精确 pin，未来或手动槽零读取、探测与收费", async () => {
  const h = await harness(3);
  h.state.time = Date.parse("2026-09-18T00:00:00+08:00");
  for (const options of [
    {
      resumeSlot: "scheduled-2026-09-25",
      expectedSlot: "scheduled-2026-09-25",
    },
    { resumeSlot: OLD, expectedSlot: CURRENT },
    { resumeSlot: OLD },
    { resumeSlot: "manual-2026-09-09", expectedSlot: "manual-2026-09-09" },
    { resumeSlot: OLD, expectedSlot: OLD, recoverCollection: true },
    { resumeSlot: OLD, expectedSlot: OLD },
  ]) {
    const result = await h.runtime.run({
      trigger: "scheduled",
      live: true,
      budgetCredits: "auto",
      ...options,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.requests, 0);
    assert.match(
      result.blocker,
      /weekly_resume_(?:slot_not_allowed|existing_plan_required)/,
    );
  }
  assert.equal(h.state.inputs, 0);
  assert.equal(h.state.probes, 0);
  assert.equal(h.state.requests.length, 0);
  assert.deepEqual(await h.runtime.store.listRuns("weekly-plans"), []);
});

test("旧 guard 不获跨周时窗；新 guard 的计划/执行周错绑均拒绝", async () => {
  const slot = weeklySlot("scheduled", new Date("2026-09-11T00:00:00+08:00"));
  const checkedAt = "2026-09-18T00:00:00+08:00";
  assert.equal(
    reconciliation.weeklyGuardDeadline(slot, { checkedAt }),
    Date.parse(slot.closesAt),
  );
  assert.equal(
    reconciliation.weeklyGuardDeadline(slot, {
      checkedAt,
      resume: { slotId: OLD, executionSlotId: CURRENT },
    }),
    Date.parse("2026-09-25T00:00:00+08:00"),
  );
  for (const resume of [
    null,
    {},
    { slotId: CURRENT, executionSlotId: CURRENT },
    { slotId: OLD, executionSlotId: "scheduled-2026-09-25" },
  ])
    assert.throws(
      () => reconciliation.weeklyGuardDeadline(slot, { checkedAt, resume }),
      /weekly_resume_guard/,
    );
});

async function serverFixture() {
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "crossweek-server-"));
  const stageRoot = path.join(root, "stage"),
    stateRoot = path.join(root, "state");
  await mkdir(path.join(stageRoot, "private"), { recursive: true });
  await mkdir(stateRoot);
  await writeOnce(
    path.join(stageRoot, "site/data/follower-observations.v2.json"),
    {
      schemaVersion: "idol-follower-observations-v2",
      updatedAt: null,
      records: [],
    },
  );
  const add = async (date, code = "incomplete_weekly_response") => {
    const runId = `weekly-${date}`;
    const folder = path.join(stateRoot, "runs", runId);
    await writeOnce(path.join(folder, "attempt.json"), {
      schemaVersion: "idol-server-attempt-v1",
      runId,
      kind: "weekly",
      startedAt: "2026-09-10T16:00:00.000Z",
    });
    const receipt = path.join(folder, "receipt.json");
    await writeOnce(receipt, {
      schemaVersion: "idol-server-run-v1",
      runId,
      status: "blocked",
      code,
      finishedAt: "2026-09-10T16:00:00.020Z",
    });
    return {
      runId,
      expectedReceiptSha256: sha256(await readFile(receipt)),
      receipt,
    };
  };
  return { stageRoot, stateRoot, add };
}

test("server 从最早既存失败槽恢复，未来槽与未知失败仍挡在收费前", async (t) => {
  const h = await serverFixture();
  const now = new Date("2026-09-18T00:00:00+08:00");
  t.mock.timers.enable({ apis: ["Date"], now });
  assert.equal(
    await preflight.selectWeeklyRunId(h.stateRoot, now),
    "weekly-2026-09-18",
    "无旧计划不补往周",
  );
  const recovery = await h.add("2026-09-11");
  const original = await readFile(recovery.receipt);
  assert.equal(
    await preflight.selectWeeklyRunId(h.stateRoot, now),
    recovery.runId,
  );
  await assert.rejects(
    preflight.assertWeeklyApplicationReady(
      h.stageRoot,
      h.stateRoot,
      now,
      recovery,
    ),
    /request_missing/,
  );
  await requestWeeklyRunRecovery(
    h.stateRoot,
    recovery.runId,
    recovery.expectedReceiptSha256,
  );
  await preflight.assertWeeklyApplicationReady(
    h.stageRoot,
    h.stateRoot,
    now,
    recovery,
  );
  await assert.rejects(
    preflight.assertWeeklyApplicationReady(h.stageRoot, h.stateRoot, now, {
      ...recovery,
      expectedReceiptSha256: "0".repeat(64),
    }),
    /original_hash_mismatch/,
  );
  await completeWeeklyRunRecovery(
    h.stateRoot,
    recovery.runId,
    recovery.expectedReceiptSha256,
    {
      schemaVersion: "idol-server-run-v1",
      runId: recovery.runId,
      status: "complete",
      changed: false,
      result: {
        collection: { slotId: OLD },
        application: {
          slotId: OLD,
          status: "complete",
          changed: false,
          publicWrites: 0,
        },
      },
      publication: { changed: false },
      finishedAt: new Date().toISOString(),
    },
  );
  assert.equal(
    (await readWeeklyRunReceipt(h.stateRoot, recovery.runId, now)).status,
    "complete",
  );
  assert.equal(
    await preflight.selectWeeklyRunId(h.stateRoot, now),
    "weekly-2026-09-18",
  );
  assert.deepEqual(await readFile(recovery.receipt), original);
  const unknown = await serverFixture();
  await unknown.add("2026-09-11", "unexpected_failure");
  await assert.rejects(
    preflight.selectWeeklyRunId(unknown.stateRoot, now),
    /prior_weekly_server_run_failed/,
  );
  const future = await serverFixture();
  await future.add("2026-09-25");
  await assert.rejects(
    preflight.selectWeeklyRunId(future.stateRoot, now),
    /invalid_server_run/,
  );
});

test("跨周 pending 仍受余额保底与当前身份源冻结检查限制", async () => {
  for (const variant of ["balance", "source"]) {
    const h = await harness(75);
    await h.runtime.run({
      trigger: "scheduled",
      live: true,
      budgetCredits: "auto",
    });
    h.state.time = Date.parse("2026-09-18T00:00:00+08:00");
    await h.runtime.reconcileRecurring(OLD, accounting(h));
    if (variant === "balance") h.state.balance = 10;
    else h.source.model.display.groups[0].name = "已变更身份来源";
    const result = await h.runtime.run({
      trigger: "scheduled",
      live: true,
      budgetCredits: "auto",
      resumeSlot: OLD,
      expectedSlot: OLD,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.requests, 0);
    assert.equal(h.state.requests.length, 1);
    assert.equal(h.state.probes, variant === "balance" ? 2 : 1);
    assert.match(
      result.blocker,
      variant === "balance"
        ? /balance|budget|reserve/
        : /frozen_weekly_scope_changed/,
    );
  }
});

test("health 完成一槽即交 supervisor 发布，新 pending 不被本轮告警或站点检查阻断", () => {
  const runner = new URL("../server/runner.ts", import.meta.url).href;
  for (const scenario of [
    false,
    "pending",
    "preparing",
    "build_failed",
    "capacity",
    "notice_failed",
  ]) {
    const existingPending =
      ["pending", "preparing"].includes(scenario) && scenario;
    const budget = ["build_failed", "capacity", "notice_failed"].includes(
      scenario,
    );
    // 真实 runner 与采集编排，模块边界全部替换为内存依赖；不访问固定服务器根。
    const stubs = {
      "/server/maintenanceControl.ts": `
        export const readMaintenanceControl = () => ({ paused: false, code: 'maintenance_enabled' });
        export const assertMaintenanceEnabled = () => {};
        export const readMonthlyPolicy=()=>({monthlyBudgetCredits:"balance",reserveCredits:0});
      `,
      "/server/state.ts": `
        let pending = ${JSON.stringify(existingPending)};
        export const privateDirectory = async () => {};
        export const listDirectories = async () => [];
        export const readOptional = async (p) => p.includes("shows-2027-01-29") ? {schemaVersion:"idol-server-run-v1",runId:"shows-2027-01-29",status:"complete",finishedAt:"2027-01-30T02:30:00+08:00"} : p.replaceAll(String.fromCharCode(92), '/').endsWith('publish/'+pending+'.json') && pending ? { runId: 'previous' } : null;
        export const writeOnce = async (path, value) => { if(path.endsWith("receipt.json"))console.log("TEST_RECEIPT "+JSON.stringify(value)); };
        export const safeFailure = (e) => e.message;
        export const prepare = () => { if (pending) throw new Error('duplicate_pending'); pending = true; console.log('TEST_PUBLICATION_PREPARED'); };
      `,
      "/server/weeklyRunRecovery.ts": `
        export const readWeeklyRunReceipt = async () => null;
        export const requestWeeklyRunRecovery = async () => {};
        export const completeWeeklyRunRecovery = async () => {};
      `,
      "/server/weeklyPreflight.ts": `
        export const selectWeeklyRunId = async () => 'weekly-2027-02-01';
        export const assertWeeklyApplicationReady = async () => {};
      `,
      "/src/weeklyRuntime.ts": `
        export const runWeeklyRuntime = async () => ({ status: 'complete', slotId: 'scheduled-2027-02-01', requests: 0, pendingBatches: 0,
          ...(${budget}?{plan:{monthly:{deferred:[{id:"g790"}],current:[],reserveCredits:0},scope:{review:[]}},snapshot:{policy:{actualChargedCredits:30,balanceAfter:0}}}:{}) });
        export const reconcileRecurringWeeklyBatch = async () => { throw new Error('unexpected_accounting'); };
      `,
      "/server/weeklyProbe.ts": `export const refreshWeeklyPrice = async () => { throw new Error('unexpected_price'); };`,
      "/server/monthlyProfiles.ts": `export const saveMonthlyProfileReview = async () => ({count:1,sha256:"c".repeat(64)});`,
      "/src/weeklyRuntimeApplication.ts": `
        export const runWeeklyRuntimeApplication = async () => ({ status: 'complete', slotId: 'scheduled-2027-02-01', changed: true, beforeSha256:"a".repeat(64),outputSha256:"b".repeat(64),publicWrites: 1, review: [] });
      `,
      "/server/publisher.ts": `
        import { prepare } from 'crossweek:/server/state.ts';
        export const preparePublication = async ({inspectOnly,signed}) => {if(inspectOnly)return {changed:false,baseSha:"a".repeat(40)}; if(!signed)throw Error("missing_signed"); if(${scenario === "build_failed"})throw Error("publication_build_failure"); if(${scenario === "capacity"})throw Error("publication_capacity_vault"); prepare(); return { changed: true }; };
      `,
      "/server/publicationCapacity.ts": `
        export const isPublicationCapacity=()=>true;
        export const deferPublication=async (_,ticket)=>{console.log("TEST_TICKET "+JSON.stringify(ticket));return "e".repeat(64);};
      `,
      "/server/incident.ts": `
        export const sendMaintenanceNotice = async (incident) => {
          console.log("TEST_NOTICE " + incident.code);
          if(${scenario === "notice_failed"}) throw new Error('synthetic_unavailable');
          return {status:"sent",code:"DELIVERED"};
        };
        export const sendMaintenanceIncident = async (incident) => { console.log('TEST_INCIDENT_' + incident.code); throw new Error('synthetic_notify_unavailable'); };
      `,
    };
    const loader = `
      const stubs = ${JSON.stringify(stubs)};
      export async function resolve(specifier, context, next) {
        if (specifier.startsWith('crossweek:')) return { url: specifier, shortCircuit: true };
        if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
          const url = new URL(specifier, context.parentURL);
          const key = Object.keys(stubs).find((item) => url.pathname.endsWith('/private' + item));
          if (key) return { url: 'crossweek:' + key, shortCircuit: true };
        }
        return next(specifier, context);
      }
      export async function load(url, context, next) {
        if (url.startsWith('crossweek:')) return { format: 'module', source: stubs[url.slice(10)], shortCircuit: true };
        return next(url, context);
      }
    `;
    const script = `
      import { register } from 'node:module';
      register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), import.meta.url);
      const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : ['2027-02-01T02:30:00+08:00'])); } };
      globalThis.fetch = async () => { console.log('TEST_UNEXPECTED_FETCH'); throw new Error('network_forbidden'); };
      process.argv[2] = 'health';
      await import(${JSON.stringify(runner)});
    `;
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 15000 },
    );
    assert.equal(result.error, undefined);
    if (budget) {
      const lines = result.stdout.split(/\r?\n/u);
      assert.deepEqual(
        lines.filter((line) => line.startsWith("TEST_NOTICE ")),
        [
          "TEST_NOTICE monthly_queue_deferred",
          "TEST_NOTICE monthly_balance_exhausted",
          "TEST_NOTICE monthly_profile_review",
          ...(scenario === "capacity"
            ? ["TEST_NOTICE publication_capacity_vault"]
            : []),
        ],
      );
      if (scenario === "capacity") {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /resume_publication_only/u);
        assert.doesNotMatch(
          result.stdout,
          /TEST_RECEIPT|TEST_PUBLICATION_PREPARED/u,
        );
        const pending = JSON.parse(
          lines
            .find((line) => line.startsWith("TEST_TICKET "))
            .slice("TEST_TICKET ".length),
        );
        assert.equal(pending.monthly.actualChargedCredits, 30);
        assert.equal(pending.monthly.profileReview.count, 1);
        assert.equal(pending.code, "publication_capacity_vault");
        assert.equal(pending.signed.path, "data/follower-observations.v2.json");
        continue;
      }
      const receipt = JSON.parse(
        lines
          .find((line) => line.startsWith("TEST_RECEIPT "))
          .slice("TEST_RECEIPT ".length),
      );
      assert.equal(receipt.monthly.balanceAfter, 0);
      assert.equal(receipt.monthly.deferred, 1);
      assert.equal(receipt.monthly.actualChargedCredits, 30);
      assert.equal(receipt.monthly.profileReview.count, 1);
      assert.equal(receipt.notices.length, 3);
      if (scenario === "build_failed") {
        assert.equal(result.status, 1);
        assert.equal(receipt.status, "blocked");
        assert.equal(receipt.code, "publication_build_failure");
        assert.equal(receipt.notificationFailures.length, 0);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(receipt.status, "complete");
        assert.equal(receipt.notificationFailures.length, 3);
        assert.match(result.stdout, /TEST_PUBLICATION_PREPARED/);
      }
    } else if (existingPending) {
      assert.match(result.stdout, /TEST_UNEXPECTED_FETCH/);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /TEST_INCIDENT_publication_unconfirmed/);
      assert.doesNotMatch(result.stdout, /TEST_PUBLICATION_PREPARED/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /TEST_UNEXPECTED_FETCH/);
      assert.match(result.stdout, /TEST_PUBLICATION_PREPARED/);
      assert.match(
        result.stdout,
        /"weeklyMaintenance":\{"runId":"weekly-2027-02-01"/,
      );
      assert.doesNotMatch(result.stdout, /TEST_INCIDENT/);
    }
  }
});

async function settled(h, command, offset = 0) {
  const slotId = command.expectedSlot ?? weeklySlot("scheduled", h.now()).id;
  return collectWeeklyWithRecovery(slotId, {
    run: (live) => h.runtime.run({ ...command, live }),
    refreshPrice: async () => {},
    reconcile: (slot) =>
      h.runtime.reconcileRecurring(slot, accounting(h, offset)),
  });
}

test("月度完整响应逐批结算，恰好用尽与重放均有实扣证据", async () => {
  const h = await harness(51);
  h.state.partialRequests.clear();
  h.state.time = Date.parse("2027-04-01T03:00:00+08:00");
  h.state.balance = 153;
  const result = await settled(h, {
    trigger: "scheduled",
    budgetCredits: "auto",
  });
  assert.equal(result.reconciledBatches, 2);
  assert.equal(result.snapshot.policy.actualChargedCredits, 153);
  assert.equal(result.snapshot.policy.balanceAfter, 0);
  assert.equal(h.state.requests.length, 2);
  const replay = await h.runtime.inspect(result.slotId);
  assert.equal(replay.snapshot.policy.actualChargedCredits, 153);
});

test("月度结算真实快照逐批落入独立队列，回执可核对且重复不改写", async () => {
  const h = await harness(51);
  h.state.time = Date.parse("2027-04-01T03:00:00+08:00");
  h.state.profile = {
    description: "测试简介，活动休止",
    screen_name: "测试公开昵称",
    avatar_hd: "https://example.org/photo.jpg",
  };
  const result = await settled(h, {
    trigger: "scheduled",
    budgetCredits: "auto",
  });
  const review = await buildMonthlyProfileReview(
    result.plan,
    result.snapshot,
    new Map(),
    (relative) => readFile(path.join(h.root, relative)),
  );
  assert.equal(review.records.length, result.snapshot.candidates.length);
  assert.equal(review.pending.length, review.records.length * 4);
  assert.equal(new Set(review.records.map((row) => row.requestKey)).size, 2);
  assert.doesNotMatch(JSON.stringify(review), /测试|https:|screen_name/u);
  const state = path.resolve(h.root, "state");
  const summary = await persistMonthlyProfileReview(state, review);
  assert.deepEqual(await persistMonthlyProfileReview(state, review), summary);
  await assert.rejects(
    persistMonthlyProfileReview(state, { ...review, pending: [] }),
    /monthly_review_receipt_mismatch/u,
  );
  const runId = "weekly-2027-04-01";
  const folder = path.join(state, "runs", runId);
  const now = new Date().toISOString();
  await writeOnce(path.join(folder, "attempt.json"), {
    schemaVersion: "idol-server-attempt-v1",
    runId,
    kind: "weekly",
    startedAt: now,
  });
  await writeOnce(path.join(folder, "receipt.json"), {
    schemaVersion: "idol-server-run-v1",
    runId,
    status: "blocked",
    code: "publication_build_failure",
    finishedAt: now,
    monthly: { profileReview: summary },
  });
  assert.deepEqual(
    await readMonthlyProfileReview(state, result.slotId),
    review,
  );
  await assert.rejects(
    readMonthlyProfileReview(state, result.slotId, true),
    /monthly_review_prior_mismatch/u,
  );
  assert.equal(h.state.requests.length, 2);
});

test("完整响应未核账或官方账单偏差均不许发下一批", async () => {
  const h = await harness(51);
  h.state.partialRequests.clear();
  h.state.time = Date.parse("2027-04-01T03:00:00+08:00");
  const cmd = { trigger: "scheduled", live: true, budgetCredits: "auto" };
  const result = await h.runtime.run(cmd);
  assert.equal(result.blocker, "monthly_accounting_required");
  const proof = JSON.parse(accounting(h));
  proof.usage[0].creditsDeducted++;
  await assert.rejects(
    h.runtime.reconcileRecurring(result.slotId, bytes(proof)),
    /recurring_usage_charge_mismatch/,
  );
  const retry = await h.runtime.run(cmd);
  assert.match(retry.blocker, /weekly_uncertain_attempt/);
  assert.equal(h.state.requests.length, 1);
  await h.runtime.reconcileRecurring(result.slotId, accounting(h));
  h.state.balance--;
  assert.equal((await h.runtime.run(cmd)).blocker, "monthly_balance_changed");
  h.state.balance++;
  h.state.unitCost = 4;
  assert.equal(
    (await h.runtime.run(cmd)).blocker,
    "monthly_unit_price_changed",
  );
  assert.equal(h.state.requests.length, 1);
});

test("月度增量按较小余额和月上限截取；待查次月优先，重复触发不再查余额", async () => {
  const h = await harness(6, () => ({
    monthlyBudgetCredits: 7,
    reserveCredits: 1,
  }));
  h.state.partialRequests.clear();
  h.state.balance = 3038;
  h.state.time = Date.parse("2027-01-29T03:00:00+08:00");
  h.source.model.display.groups[1].weiboUid =
    h.source.model.display.groups[0].weiboUid;
  const command = { trigger: "scheduled", live: true, budgetCredits: "auto" };
  const preview = await h.runtime.run({ ...command, live: false });
  assert.equal(preview.status, "planned");
  assert.equal(h.state.probes, 0);
  const first = await settled(h, command);
  assert.equal(first.status, "complete", first.blocker);
  assert.equal(first.slotId, "scheduled-2027-01-01");
  assert.equal(first.plan.scope.review.length, 2);
  assert.equal(first.plan.monthly.deferred.length, 2);
  assert.equal(first.snapshot.candidates.length, 2);
  const repeated = await h.runtime.run(command);
  assert.equal(repeated.reused, true);
  assert.equal(h.state.probes, 1);
  const projection = prepareWeeklyRuntimeProjection({
    inspection: await h.runtime.inspect(first.slotId),
    inputs: h.source.inputs(),
    legacy: {
      schemaVersion: "idol-follower-observations-v1",
      updatedAt: null,
      records: [],
    },
    current: {
      schemaVersion: "idol-follower-observations-v2",
      updatedAt: null,
      records: [],
    },
    now: h.now(),
  });
  assert.equal(projection.status, "ready", projection.errors.join(","));
  assert.equal(projection.dataset.records.length, 2);
  assert.ok(
    projection.dataset.records.every(
      (r) => r.slotId === "scheduled-2027-01-29",
    ),
  );
  h.state.balance = 4;
  h.state.time = Date.parse("2027-02-01T02:00:00+08:00");
  const next = await settled(h, command, 1);
  assert.equal(next.status, "complete", next.blocker);
  assert.equal(next.plan.maximumAccounts, 1);
  assert.deepEqual(h.state.requests[1].uids, [
    first.plan.monthly.deferred[0].uid,
  ]);
  assert.equal(h.state.balance, 1);
  assert.equal(next.plan.monthly.current.length, 2);
  assert.equal(next.plan.monthly.deferred.length, 1);
});

test("余额不足一条保全待查，已有当月观察和争议项不发请求", async () => {
  const h = await harness(3);
  h.state.balance = 2;
  h.state.time = Date.parse("2028-02-29T23:59:00+08:00");
  h.source.model.display.groups[0].followersObservedAt =
    "2028-02-01T05:00:00+08:00";
  h.source.model.display.groups[1].uidConfidence = "low";
  const result = await h.runtime.run({
    trigger: "scheduled",
    live: true,
    budgetCredits: "auto",
  });
  assert.equal(result.status, "complete", result.blocker);
  assert.equal(result.plan.monthly.current.length, 1);
  assert.equal(result.plan.monthly.deferred.length, 1);
  assert.equal(result.unspentBalance, 2);
  const guards = await h.runtime.store.listRuns("weekly-guards");
  assert.equal(guards.length, 1);
  assert.equal(JSON.parse(guards[0].files["guard.json"]).capability.balance, 2);
  assert.equal((await h.runtime.store.listRuns("weekly-attempts")).length, 0);
  assert.equal(result.plan.scope.review.length, 1);
  assert.equal(h.state.requests.length, 0);
  assert.equal(
    (await h.runtime.inspect(result.slotId)).snapshot.candidates.length,
    0,
  );
});

test("同月部分响应核账后只续未查，跨月续查不重复计入本月新计划", async () => {
  const h = await harness(51);
  h.state.partialRequests = new Set([0]);
  h.state.time = Date.parse("2027-12-31T23:40:00+08:00");
  h.state.balance = 3038;
  const command = { trigger: "scheduled", live: true, budgetCredits: "auto" };
  const first = await h.runtime.run(command);
  assert.equal(first.blocker, "incomplete_weekly_response");
  h.state.time = Date.parse("2028-01-01T02:00:00+08:00");
  await h.runtime.reconcileRecurring(first.slotId, accounting(h));
  const recovery = await settled(h, {
    ...command,
    expectedSlot: first.slotId,
    resumeSlot: first.slotId,
  });
  assert.equal(recovery.status, "complete", recovery.blocker);
  const next = await settled(h, command, 2);
  assert.equal(next.status, "complete", next.blocker);
  assert.equal(next.plan.monthly.current.length, 51);
  assert.deepEqual(
    h.state.requests.map((row) => row.uids.length),
    [50, 1],
  );
});

function handoff(h, records, publicRecords = []) {
  const source = h.source.inputs.bind(h.source);
  h.source.inputs = () => {
    const input = source();
    input.files["monthly-public.json"] = bytes({
      schemaVersion: "idol-follower-observations-v2",
      updatedAt: publicRecords[0]?.followersObservedAt ?? null,
      records: publicRecords,
    });
    input.files["monthly-handoff.json"] = bytes({
      schemaVersion: "idol-maintenance-recent-v1",
      records,
    });
    return input;
  };
}
const evidence = (group, observedAt = "2026-12-31T01:23:45.000Z") => ({
  groupId: group.id,
  uid: group.weiboUid,
  observedAt,
  responseSha256: "b".repeat(64),
});
const observed = (g) => ({
  groupId: g.id,
  uid: g.weiboUid,
  followersValue: 1000,
  followersDisplay: "1000",
  followersApproximate: false,
  followersObservedAt: "2026-12-25T16:24:31.518Z",
  sourceUrl: g.profileUrl,
  slotId: "manual-2026-12-26",
  identityGate: "strict_uid_match",
  entityKind: "团体账号",
  scopeNote: null,
  responseSha256: "c".repeat(64),
});

test("元旦按同代去重公开、人工和静态来源，28天到期补缺，次月重算", async () => {
  const h = await harness(8);
  h.state.partialRequests.clear();
  h.state.time = Date.parse("2027-01-01T02:00:00+08:00");
  const groups = h.source.model.display.groups;
  groups[2].followersObservedAt = "2026-12-31T01:30:00.000Z";
  handoff(
    h,
    [
      evidence(groups[1]),
      evidence(groups[0]),
      { ...evidence(groups[3]), groupId: "g991" },
      { ...evidence(groups[4]), uid: "123456789" },
      evidence(
        groups[5],
        new Date(h.state.time - 28 * 86400000 + 1).toISOString(),
      ),
      evidence(groups[6], new Date(h.state.time - 28 * 86400000).toISOString()),
    ],
    [observed(groups[0]), observed(groups[7])],
  );
  const command = { trigger: "scheduled", live: true, budgetCredits: "auto" };
  const preview = await h.runtime.run({ ...command, live: false });
  assert.equal(preview.status, "planned", preview.blocker);
  assert.equal(h.state.probes, 0);
  assert.deepEqual(preview.plan.scope.targets.map((row) => row.id).sort(), [
    "g004",
    "g005",
    "g007",
  ]);
  const result = await settled(h, command);
  assert.equal(result.status, "complete", result.blocker);
  assert.equal(result.plan.monthly.current.length, 5);
  assert.equal(result.snapshot.policy.actualChargedCredits, 9);
  assert.equal(result.plan.scope.sourceFiles.length, 10);
  assert.equal(
    (await h.runtime.inspect(result.slotId)).snapshot.candidates.length,
    3,
  );
  h.state.time = Date.parse("2027-02-01T02:00:00+08:00");
  const next = await h.runtime.run({ ...command, live: false });
  assert.equal(next.plan.maximumAccounts, 8);
  assert.equal(h.state.requests.length, 1);
});

test("全部新鲜不探价不发请求，不会将账号单号当成换代命中", async () => {
  const h = await harness(1);
  h.state.time = Date.parse("2027-01-01T02:00:00+08:00");
  const g = h.source.model.display.groups[0];
  handoff(h, [evidence(g)]);
  const result = await settled(h, {
    trigger: "scheduled",
    budgetCredits: "auto",
  });
  assert.equal(result.status, "complete", result.blocker);
  assert.equal(result.snapshot.policy.actualChargedCredits, 0);
  assert.equal(result.plan.monthly.current.length, 1);
  assert.equal(h.state.probes, 0);
  assert.equal(h.state.requests.length, 0);
  const { buildWeeklyRuntimePlan } = await import("../src/weeklyScope.ts");
  assert.throws(
    () =>
      buildWeeklyRuntimePlan(
        h.source.inputs(),
        result.plan.slot,
        h.now().toISOString(),
        {
          capacity: 1,
          reserveCredits: 0,
          observed: { [g.weiboUid]: h.now().toISOString() },
        },
      ),
    /invalid_monthly_selection/u,
  );
});

test("人工交接未来时间、摘要错误、重复键、额外字段与公开身份漂移均早于探价", async () => {
  const h = await harness(1);
  h.state.time = Date.parse("2027-01-01T02:00:00+08:00");
  const g = h.source.model.display.groups[0];
  const valid = evidence(g);
  const records = [],
    publicRecords = [];
  handoff(h, records, publicRecords);
  for (const items of [
    [{ ...valid, observedAt: "2027-01-01T16:00:00.000Z" }],
    [{ ...valid, responseSha256: "abc" }],
    [valid, valid],
    [{ ...valid, extra: "forbidden" }],
    [],
  ]) {
    records.splice(0, records.length, ...items);
    if (!items.length)
      publicRecords.push({
        ...observed(g),
        uid: "1234567",
        sourceUrl: "https://weibo.com/u/1234567",
      });
    const result = await h.runtime.run({
      trigger: "scheduled",
      live: true,
      budgetCredits: "auto",
    });
    assert.equal(result.status, "blocked");
    assert.match(
      result.blocker,
      /^monthly_(invalid_handoff|duplicate_handoff|public_identity_mismatch)$/u,
    );
  }
  assert.equal(h.state.probes, 0);
  assert.equal(h.state.requests.length, 0);
  assert.equal((await h.runtime.store.listRuns("weekly-plans")).length, 0);
});

test("月内配置变化在请求前熔断", async () => {
  let reads = 0;
  const h = await harness(1, () => ({
    monthlyBudgetCredits: ++reads === 1 ? 100 : 10,
    reserveCredits: 0,
  }));
  h.state.time = Date.parse("2027-02-01T02:00:00+08:00");
  const result = await h.runtime.run({
    trigger: "scheduled",
    live: true,
    budgetCredits: "auto",
  });
  assert.equal(result.blocker, "monthly_policy_changed");
  assert.equal(h.state.requests.length, 0);
});
