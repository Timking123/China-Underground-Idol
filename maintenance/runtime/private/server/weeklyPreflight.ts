import {
  approvedPriceRetry,
  isPriceReadFailure,
  matchesApprovedBaseline,
} from "./maintenanceControl.ts";
import { MONTHLY_FROM, profileMonth } from "./schedule.ts";
import {
  assertMonthlyReviewSnapshot,
  readMonthlyProfileReview,
} from "./monthlyProfiles.ts";
import { hostname } from "node:os";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { encode, isTimestamp, sha256 } from "../src/sourceCapture.ts";
import { object, requireState } from "../src/sourceRegistry.ts";
import {
  parseWeeklyRuntimeInputs,
  WEEKLY_STAGE,
  weeklySlot,
} from "../src/weeklyScope.ts";
import { prepareWeeklyRuntimeProjection } from "../src/weeklyRuntimeApplication.ts";
import type { WeeklyRuntimeInspection } from "../src/weeklyRuntime.ts";
import { regularPath } from "./state.ts";
import {
  approvedUnstartedOriginal,
  reviewedMonthlyOriginal,
  assertWeeklyRunRecovery,
  readWeeklyRunReceipt,
} from "./weeklyRunRecovery.ts";
import { validateScopedFollowerObservations } from "../../site/src/catalog/scopedFollowerObservations.ts";

const PLAN = "weekly-application-plans";
const RECEIPT = "weekly-applications";
const SLOT = /^(?:manual|scheduled)-\d{4}-\d{2}-\d{2}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const MAX_BYTES = 16 * 1024 * 1024;
const same = (a: unknown, b: unknown) => encode(a) === encode(b);
const parse = (bytes: Buffer): Record<string, unknown> => {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  requireState(object(value), "weekly_preflight_invalid_json");
  return value;
};
const exact = (value: object, keys: string[]) =>
  same(Object.keys(value).sort(), [...keys].sort());
const missing = (error: unknown) => object(error) && error.code === "ENOENT";

async function exists(target: string): Promise<boolean> {
  await regularPath(dirname(target));
  try {
    await regularPath(target);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** 预检只打开现有普通文件；不创建目录、加锁、恢复或重写归档。 */
async function read(target: string): Promise<Buffer> {
  await regularPath(target);
  const before = await lstat(target, { bigint: true });
  requireState(
    before.isFile() && before.size <= MAX_BYTES,
    "weekly_preflight_file_invalid",
  );
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat({ bigint: true });
    requireState(
      opened.ino === before.ino && opened.nlink === 1n,
      "weekly_preflight_file_drift",
    );
    const bytes = await handle.readFile();
    const after = await lstat(target, { bigint: true });
    requireState(
      bytes.length <= MAX_BYTES &&
        after.isFile() &&
        !after.isSymbolicLink() &&
        after.ino === before.ino &&
        after.nlink === 1n &&
        after.size === before.size &&
        after.mtimeNs === before.mtimeNs &&
        after.ctimeNs === before.ctimeNs,
      "weekly_preflight_file_drift",
    );
    return bytes;
  } finally {
    await handle.close();
  }
}

async function names(target: string): Promise<string[]> {
  await regularPath(target);
  requireState(
    (await lstat(target)).isDirectory(),
    "weekly_preflight_directory_required",
  );
  const result = (await readdir(target)).sort();
  requireState(result.length <= 10000, "weekly_preflight_capacity");
  for (const name of result) {
    requireState(
      !/[\\/:]/u.test(name) && name !== "." && name !== "..",
      "weekly_preflight_unsafe_name",
    );
    await regularPath(resolve(target, name));
  }
  return result;
}

async function inventory(target: string): Promise<string[]> {
  const result: string[] = [];
  const walk = async (directory: string, prefix: string, depth: number) => {
    requireState(
      depth <= 24 && result.length <= 4228,
      "weekly_preflight_capacity",
    );
    for (const name of await names(directory)) {
      const relative = `${prefix}${name}`;
      const child = resolve(directory, name);
      const directoryEntry = (await lstat(child)).isDirectory();
      result.push(relative + (directoryEntry ? "/" : ""));
      if (directoryEntry) await walk(child, `${relative}/`, depth + 1);
    }
  };
  await walk(target, "", 0);
  return result.sort();
}

async function archive(root: string, kind: string, slotId: string) {
  const base = resolve(root, "runs", kind, slotId);
  const intentBytes = await read(resolve(base, "intent.json"));
  const intent = parse(intentBytes);
  requireState(
    exact(intent, ["schemaVersion", "kind", "runId", "files", "metadata"]) &&
      intent.schemaVersion === "pipeline-run-intent-v1" &&
      intent.kind === kind &&
      intent.runId === slotId &&
      object(intent.metadata) &&
      exact(intent.metadata, ["mode"]) &&
      intent.metadata.mode === "provider" &&
      Array.isArray(intent.files) &&
      intent.files.length > 0 &&
      intent.files.length <= 128,
    "weekly_preflight_invalid_intent",
  );
  const files: Record<string, Buffer> = {};
  const manifest: { path: string; sha256: string; size: number }[] = [];
  const expected = new Set(["intent.json", "complete.json", "files/"]);
  let previous = "";
  for (const file of intent.files) {
    requireState(
      object(file) &&
        exact(file, ["path", "sha256", "size"]) &&
        typeof file.path === "string" &&
        file.path > previous &&
        /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/u.test(file.path) &&
        !file.path.split("/").some((part) => part === "." || part === "..") &&
        typeof file.sha256 === "string" &&
        HASH.test(file.sha256) &&
        Number.isSafeInteger(file.size) &&
        Number(file.size) >= 0 &&
        Number(file.size) <= MAX_BYTES,
      "weekly_preflight_invalid_manifest",
    );
    previous = file.path;
    manifest.push({
      path: file.path,
      sha256: file.sha256,
      size: Number(file.size),
    });
    const parts = ["files", ...file.path.split("/")];
    for (let index = 1; index < parts.length; index++)
      expected.add(parts.slice(0, index).join("/") + "/");
    expected.add(parts.join("/"));
    const bytes = await read(resolve(base, ...parts));
    requireState(
      bytes.length === file.size && sha256(bytes) === file.sha256,
      "weekly_preflight_archive_hash_mismatch",
    );
    files[file.path] = bytes;
  }
  requireState(
    intentBytes.equals(
      Buffer.from(
        JSON.stringify({
          files: manifest,
          kind,
          metadata: { mode: "provider" },
          runId: slotId,
          schemaVersion: "pipeline-run-intent-v1",
        }) + "\n",
      ),
    ),
    "weekly_preflight_noncanonical_intent",
  );
  const marker = parse(await read(resolve(base, "complete.json")));
  requireState(
    exact(marker, [
      "schemaVersion",
      "kind",
      "runId",
      "intentSha256",
      "completedAt",
    ]) &&
      marker.schemaVersion === "pipeline-run-complete-v1" &&
      marker.kind === kind &&
      marker.runId === slotId &&
      marker.intentSha256 === sha256(intentBytes) &&
      isTimestamp(marker.completedAt),
    "weekly_preflight_incomplete_archive",
  );
  requireState(
    same(await inventory(base), [...expected].sort()),
    "weekly_preflight_archive_set_mismatch",
  );
  return files;
}

function validatePlan(
  files: Record<string, Buffer>,
  slotId: string,
  now: Date,
) {
  const plan = parse(files["plan.json"]);
  requireState(
    plan.schemaVersion === "idol-weekly-application-plan-v2" &&
      plan.mode === "provider" &&
      plan.slotId === slotId &&
      isTimestamp(plan.preparedAt) &&
      Date.parse(plan.preparedAt) <= now.getTime() &&
      typeof plan.runtimeArchiveSha256 === "string" &&
      HASH.test(plan.runtimeArchiveSha256),
    "weekly_preflight_invalid_plan",
  );
  const preparedAt = new Date(plan.preparedAt);
  const runtimePlan = parse(files["runtime-plan.json"]);
  const snapshot = parse(files["snapshot.json"]);
  const inputs = parseWeeklyRuntimeInputs(
    Object.fromEntries(
      Object.entries(files)
        .filter(([name]) => name.startsWith("sources/"))
        .map(([name, bytes]) => [name.slice(8), bytes]),
    ),
  );
  const projection = prepareWeeklyRuntimeProjection({
    inspection: {
      mode: "provider",
      slotId,
      archiveSha256: plan.runtimeArchiveSha256,
      plan: runtimePlan,
      snapshot,
    } as unknown as WeeklyRuntimeInspection,
    inputs,
    legacy: parse(files["legacy-v1.json"]),
    current: parse(files["before.json"]),
    now: preparedAt,
  });
  requireState(
    projection.status === "ready",
    "weekly_preflight_projection_blocked",
  );
  const after = projection.applied.length
    ? Buffer.from(encode(projection.dataset))
    : files["before.json"];
  const rebuilt = {
    schemaVersion: "idol-weekly-application-plan-v2",
    mode: "provider",
    slotId,
    preparedAt: plan.preparedAt,
    runtimeArchiveSha256: plan.runtimeArchiveSha256,
    runtimePlanSha256: sha256(encode(runtimePlan)),
    snapshotSha256: sha256(encode(snapshot)),
    sourceSha256: projection.sourceSha256,
    legacySha256: sha256(files["legacy-v1.json"]),
    beforeSha256: sha256(files["before.json"]),
    afterSha256: sha256(after),
    applied: projection.applied,
    unchanged: projection.unchanged,
    review: projection.review,
  };
  const expectedFiles = [
    "plan.json",
    "before.json",
    "after.json",
    "legacy-v1.json",
    "snapshot.json",
    "runtime-plan.json",
    ...Object.keys(inputs.files).map((name) => `sources/${name}`),
  ].sort();
  requireState(
    same(plan, rebuilt) &&
      files["after.json"].equals(after) &&
      files["plan.json"].equals(Buffer.from(encode(rebuilt))) &&
      files["runtime-plan.json"].equals(Buffer.from(encode(runtimePlan))) &&
      files["snapshot.json"].equals(Buffer.from(encode(snapshot))) &&
      same(Object.keys(files).sort(), expectedFiles),
    "weekly_preflight_plan_content_mismatch",
  );
  return rebuilt;
}

/** 只读核验 PipelineStore 在应用根留下的完整恢复对。原锁授权仍由恢复入口核对。 */
async function applicationRecoveries(root: string, now: Date) {
  const base = resolve(root, ".lock-recoveries");
  const scope = "weekly-application";
  const code = "weekly_preflight_invalid_lock_recovery";
  const uuid =
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
  const canonical = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value, Object.keys(value).sort()) + "\n");
  requireState(same(await names(base), [scope]), code);
  const folder = resolve(base, scope);
  const files = await names(folder);
  requireState(files.length > 0 && files.length % 2 === 0, code);
  const originals = new Set<string>();
  const nonces = new Set<string>();
  for (let i = 0; i < files.length; i += 2) {
    const id = files[i].slice(0, 36);
    requireState(
      uuid.test(id) &&
        files[i] === id + ".complete.json" &&
        files[i + 1] === id + ".intent.json",
      code,
    );
    const raw = await read(resolve(folder, files[i + 1]));
    const intent = parse(raw);
    const done = await read(resolve(folder, files[i]));
    const complete = parse(done);
    requireState(
      exact(intent, [
        "schemaVersion",
        "scope",
        "expectedSha256",
        "originalPid",
        "originalHost",
        "originalNonce",
        "recoveryPid",
        "recoveryId",
        "requestedAt",
      ]) &&
        intent.schemaVersion === "pipeline-lock-recovery-intent-v1" &&
        intent.scope === scope &&
        intent.recoveryId === id &&
        typeof intent.expectedSha256 === "string" &&
        HASH.test(intent.expectedSha256) &&
        !originals.has(intent.expectedSha256) &&
        typeof intent.originalNonce === "string" &&
        uuid.test(intent.originalNonce) &&
        !nonces.has(intent.originalNonce) &&
        intent.originalHost === hostname() &&
        Number.isSafeInteger(intent.originalPid) &&
        Number(intent.originalPid) > 0 &&
        Number.isSafeInteger(intent.recoveryPid) &&
        Number(intent.recoveryPid) > 0 &&
        intent.originalPid !== intent.recoveryPid &&
        isTimestamp(intent.requestedAt) &&
        new Date(intent.requestedAt).toISOString() === intent.requestedAt &&
        raw.equals(canonical(intent)) &&
        exact(complete, [
          "schemaVersion",
          "scope",
          "expectedSha256",
          "intentSha256",
          "recoveredAt",
        ]) &&
        complete.schemaVersion === "pipeline-lock-recovery-complete-v1" &&
        complete.scope === scope &&
        complete.expectedSha256 === intent.expectedSha256 &&
        complete.intentSha256 === sha256(raw) &&
        isTimestamp(complete.recoveredAt) &&
        new Date(complete.recoveredAt).toISOString() === complete.recoveredAt &&
        complete.recoveredAt >= intent.requestedAt &&
        Date.parse(complete.recoveredAt) <= now.getTime() &&
        done.equals(canonical(complete)),
      code,
    );
    originals.add(intent.expectedSha256);
    nonces.add(intent.originalNonce);
  }
}

async function auxiliaryState(root: string, planIds: string[]) {
  const staging = resolve(root, ".staging");
  if (await exists(staging))
    requireState(
      (await inventory(staging)).every((name) => name.endsWith("/")),
      "weekly_preflight_unfinished_staging",
    );
  const failures = resolve(root, ".run-failures");
  if (!(await exists(failures))) return;
  for (const kind of await names(failures)) {
    requireState(
      [PLAN, RECEIPT].includes(kind),
      "weekly_preflight_unknown_failure_kind",
    );
    for (const id of await names(resolve(failures, kind))) {
      requireState(planIds.includes(id), "weekly_preflight_orphan_failure");
      const intentHash = sha256(
        await read(resolve(root, "runs", kind, id, "intent.json")),
      );
      for (const name of await names(resolve(failures, kind, id))) {
        requireState(
          /^[a-f0-9]{64}\.json$/u.test(name),
          "weekly_preflight_invalid_failure",
        );
        const bytes = await read(resolve(failures, kind, id, name));
        const failure = parse(bytes);
        requireState(
          sha256(bytes) === name.slice(0, -5) &&
            exact(failure, [
              "schemaVersion",
              "kind",
              "runId",
              "intentSha256",
              "attemptedAt",
              "nonce",
              "code",
              "message",
            ]) &&
            failure.schemaVersion === "pipeline-run-failure-v1" &&
            failure.kind === kind &&
            failure.runId === id &&
            failure.intentSha256 === intentHash &&
            isTimestamp(failure.attemptedAt) &&
            typeof failure.nonce === "string" &&
            /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(
              failure.nonce,
            ) &&
            typeof failure.code === "string" &&
            typeof failure.message === "string",
          "weekly_preflight_invalid_failure",
        );
      }
    }
  }
}

async function emptyOutput(output: string, now: Date) {
  const current = validateScopedFollowerObservations(
    parse(await read(output)),
    now,
  );
  requireState(
    current.valid && current.data.records.length === 0,
    "weekly_preflight_application_ledger_missing",
  );
}

export interface WeeklyPreflightRecovery {
  runId: string;
  expectedReceiptSha256: string;
}

/** 只有无业务计划且无任何请求原件的已审价格故障可在跨月后关闭，旧意图和回执原样留存。 */
export async function priceRecoveryMode(
  stateRoot: string,
  id: string,
  code: unknown,
  stageRoot = WEEKLY_STAGE,
) {
  requireState(
    /^weekly-\d{4}-\d{2}-\d{2}$/u.test(id),
    "weekly_preflight_invalid_server_run",
  );
  const hash = sha256(
    await read(resolve(stateRoot, "runs", id, "receipt.json")),
  );
  requireState(
    approvedPriceRetry(id, code, hash),
    "prior_weekly_server_run_failed",
  );
  const slot = "scheduled-" + id.slice(7);
  const root = resolve(stageRoot, "private/weekly-runtime/runs");
  await regularPath(root, true);
  if (
    !(await lstat(root).catch((error) => {
      if (!missing(error)) throw error;
      return null;
    }))
  )
    return "unstarted";
  if (
    (await exists(resolve(root, "weekly-plans"))) &&
    (await exists(resolve(root, "weekly-plans", slot)))
  )
    return "resume";
  for (const kind of [
    "weekly-attempts",
    "weekly-receipts",
    "weekly-responses",
    "weekly-collections",
    "weekly-reconciliations",
  ]) {
    const folder = resolve(root, kind);
    if (await exists(folder))
      requireState(
        !(await names(folder)).some(
          (name) => name === slot || name.startsWith(slot + "-"),
        ),
        "weekly_orphan_business_intent",
      );
  }
  return "unstarted";
}

/** 只读复核已解释的首次失败。这里不启动运行器，也不把缺失的归档目录当作空账本。 */
async function assertUnstartedSlot(
  stageRoot: string,
  stateRoot: string,
  id: string,
  now: Date,
  rollover = false,
) {
  const { attempt } = rollover
    ? await reviewedMonthlyOriginal(stateRoot, id, now)
    : await approvedUnstartedOriginal(stateRoot, id, now);
  const start = Date.parse(String(attempt.value.startedAt));
  // 后续月份可以留下独立的新价目和业务档案。旧槽始终必须没有计划和请求。
  const next = Date.parse(profileMonth(new Date(start)).closesAt);
  const later = (key: string) =>
    rollover &&
    /^scheduled-\d{4}-(?:0[1-9]|1[0-2])-01(?:-[a-f0-9]{16})?$/u.test(key) &&
    key.slice(10, 17) > id.slice(7, 14);
  const prior = (key: string) => !later(key);
  const slot = "scheduled-" + id.slice(7);
  const absent = async (target: string) => {
    await regularPath(target, true);
    const stat = await lstat(target).catch((error) => {
      if (!missing(error)) throw error;
      return null;
    });
    requireState(!stat, "weekly_unstarted_pending");
  };
  await absent(resolve(stateRoot, "weekly-recoveries", id));
  await absent(resolve(stateRoot, "monthly-profile-review", slot + ".json"));
  for (const name of [
    "pending.json",
    "preparing.json",
    ".prepare.lock",
    "capacity/" + id,
  ])
    await absent(resolve(stateRoot, "publish", name));

  const price = resolve(stageRoot, "private/provider-price");
  const unchanged = async (file: string) => {
    const bytes = await read(file);
    const value = parse(bytes);
    requireState(
      value.schemaVersion === "idol-weekly-provider-price-v1" &&
        isTimestamp(value.observedAt) &&
        ((Date.parse(value.observedAt) < start &&
          (await lstat(file)).mtimeMs < start) ||
          (rollover &&
            Date.parse(value.observedAt) >= next &&
            Date.parse(value.observedAt) <= now.getTime())),
      "weekly_unstarted_price_refreshed",
    );
    return sha256(bytes);
  };
  requireState(
    same(await names(price), ["current.json", "observations"]),
    "weekly_unstarted_price_pending",
  );
  const current = await unchanged(resolve(price, "current.json"));
  const observations = resolve(price, "observations");
  let found = false;
  for (const file of await names(observations)) {
    requireState(
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/u.test(file),
      "weekly_unstarted_price_pending",
    );
    if ((await unchanged(resolve(observations, file))) === current)
      found = true;
  }
  requireState(found, "weekly_unstarted_price_unbound");

  const runtime = resolve(stageRoot, "private/weekly-runtime");
  const runs = resolve(runtime, "runs");
  const code = "weekly_orphan_business_intent";
  for (const dir of [".locks", ".staging", ".run-failures"]) {
    const folder = resolve(runtime, dir);
    if (await exists(folder))
      requireState(
        dir === ".locks"
          ? (await names(folder)).length === 0
          : (await inventory(folder)).every((name) => name.endsWith("/")),
        code,
      );
  }
  const kinds = [
    "weekly-plans",
    "weekly-guards",
    "weekly-attempts",
    "weekly-responses",
    "weekly-receipts",
    "weekly-collections",
    "weekly-reconciliations",
  ];
  requireState(same(await names(runs), kinds.sort()), code);
  const plans = await names(resolve(runs, "weekly-plans"));
  const attempts = await names(resolve(runs, "weekly-attempts"));
  requireState(
    plans.some(prior) &&
      plans.every(
        (plan) =>
          SLOT.test(plan) &&
          (plan.slice(-10) < id.slice(7) ||
            (later(plan) && plan.slice(-10) <= profileMonth(now).date)),
      ),
    code,
  );
  // 后续相同日历规则也要闭合。只有已登记并待原恢复链处理的槽可暂缺响应。
  const open = new Set<string>();
  for (const plan of plans.filter(later)) {
    const receipt = await readWeeklyRunReceipt(
      stateRoot,
      "weekly-" + plan.slice(10),
      now,
    );
    if (receipt?.status === "blocked") open.add(plan);
    else requireState(receipt?.status === "complete", code);
  }
  const closed = (key: string) => !open.has(key.slice(0, slot.length));
  const history = (expected: string[], actual: string[]) =>
    same(expected.filter(closed), actual.filter(closed)) &&
    actual.every((key) => closed(key) || expected.includes(key));
  for (const kind of kinds) {
    if (kind === "weekly-plans") continue;
    const ids =
      kind === "weekly-attempts" ? attempts : await names(resolve(runs, kind));
    if (kind === "weekly-collections") requireState(history(plans, ids), code);
    else if (kind === "weekly-guards") {
      // 守卫以内容摘要命名，不能按运行号前缀排除。
      for (const key of ids) {
        requireState(HASH.test(key), code);
        const files = await archive(runtime, kind, key);
        const bytes = files["guard.json"];
        requireState(bytes && sha256(bytes) === key, code);
        const guard = parse(bytes);
        requireState(
          guard.schemaVersion === "idol-weekly-guard-v2" &&
            typeof guard.slotId === "string" &&
            plans.includes(guard.slotId) &&
            isTimestamp(guard.checkedAt) &&
            (later(guard.slotId)
              ? Date.parse(guard.checkedAt) >= next &&
                Date.parse(guard.checkedAt) <= now.getTime()
              : Date.parse(guard.checkedAt) < start),
          code,
        );
      }
    } else if (kind === "weekly-attempts")
      requireState(
        ids.every(
          (key) =>
            /-[a-f0-9]{16}$/u.test(key) && plans.includes(key.slice(0, -17)),
        ),
        code,
      );
    else if (kind === "weekly-reconciliations")
      requireState(
        ids.every((key) => attempts.includes(key)),
        code,
      );
    else requireState(history(attempts, ids), code);
  }
}

/** 旧月仅接受有独立零请求、零实扣证据的首次空槽。既有恢复和部分响应另走原链。 */
async function retainedMonthlyFailure(
  stageRoot: string,
  stateRoot: string,
  id: string,
  current: string,
  now: Date,
  receipt: Record<string, unknown>,
) {
  if (
    id < "weekly-" + MONTHLY_FROM ||
    id >= current ||
    receipt.status !== "blocked" ||
    !(
      receipt.code === "weekly_runtime_failed" ||
      isPriceReadFailure(receipt.code)
    )
  )
    return false;
  requireState(
    receipt.schemaVersion === "idol-server-run-v1",
    "weekly_run_recovery_stopped",
  );
  await assertUnstartedSlot(stageRoot, stateRoot, id, now, true);
  return true;
}

/** 选槽和应用预检共用一个双向索引。允许没有任务的月份，不把丢失服务器原件当作空月。 */
async function checkedServerRuns(
  stageRoot: string,
  stateRoot: string,
  now: Date,
  current: string,
) {
  const optionalNames = async (folder: string) => {
    await regularPath(folder, true);
    const stat = await lstat(folder).catch((error) => {
      if (!missing(error)) throw error;
      return null;
    });
    return stat ? names(folder) : [];
  };
  const root = resolve(stateRoot, "runs");
  const ids = (await optionalNames(root)).filter((name) =>
    name.startsWith("weekly-"),
  );
  const effective = new Map<string, Record<string, unknown> | null>();
  const completed: string[] = [];
  const active = new Set<string>();
  for (const id of ids) {
    requireState(
      /^weekly-\d{4}-\d{2}-\d{2}$/u.test(id) &&
        id <= current &&
        "weekly-" +
          weeklySlot("scheduled", new Date(id.slice(7) + "T00:00:00+08:00"))
            .date ===
          id,
      "weekly_preflight_invalid_server_run",
    );
    const receipt = await readWeeklyRunReceipt(stateRoot, id, now);
    effective.set(id, receipt);
    if (id < "weekly-" + MONTHLY_FROM) continue;
    requireState(
      receipt || id === current,
      "prior_weekly_server_run_incomplete",
    );
    requireState(
      receipt?.schemaVersion !== "idol-weekly-recovery-blocked-v1",
      "weekly_run_recovery_stopped",
    );
    const slot = "scheduled-" + id.slice(7);
    if (receipt?.status === "complete") completed.push(slot);
    else if (
      receipt?.code === "incomplete_weekly_response" ||
      (id === current && isPriceReadFailure(receipt?.code))
    )
      active.add(slot);
  }
  const recovery = resolve(stateRoot, "weekly-recoveries");
  for (const id of await optionalNames(recovery)) {
    requireState(effective.has(id), "weekly_run_recovery_orphaned");
    const files = await names(resolve(recovery, id));
    requireState(files.length > 0, "weekly_unstarted_pending");
    requireState(
      files.includes("request.json") &&
        files.every((name) =>
          ["request.json", "receipt.json", "blocked.json"].includes(name),
        ),
      "weekly_run_recovery_orphaned",
    );
  }
  if (current < "weekly-" + MONTHLY_FROM) return effective;
  const monthly = async (folder: string, kind: string) =>
    (
      await optionalNames(resolve(stageRoot, "private", folder, "runs", kind))
    ).filter(
      (key) =>
        key.startsWith("scheduled-") && key >= "scheduled-" + MONTHLY_FROM,
    );
  const plans = await monthly("weekly-runtime", "weekly-plans");
  const collections = await monthly("weekly-runtime", "weekly-collections");
  const closed = (key: string) => !active.has(key);
  requireState(
    same(plans.filter(closed), completed) &&
      same(collections.filter(closed), completed) &&
      collections.every((key) => plans.includes(key)) &&
      [...active].every(
        (key) =>
          plans.includes(key) ||
          isPriceReadFailure(effective.get("weekly-" + key.slice(10))?.code),
      ),
    "weekly_orphan_business_intent",
  );
  for (const kind of [PLAN, RECEIPT])
    requireState(
      same(await monthly("weekly-application-v2", kind), completed),
      "monthly_review_application_mismatch",
    );
  return effective;
}

/** 只选择既存失败槽；没有旧计划时不生成往期任务，未知失败仍阻塞。 */
export async function selectWeeklyRunId(
  stateRoot: string,
  now = new Date(),
  stageRoot = WEEKLY_STAGE,
): Promise<string> {
  const current = `weekly-${weeklySlot("scheduled", now).date}`;
  requireState(
    isAbsolute(stateRoot) && !stateRoot.split(/[\\/]/u).includes(".."),
    "weekly_preflight_invalid_root",
  );
  let earliest: string | undefined;
  for (const [id, receipt] of await checkedServerRuns(
    stageRoot,
    stateRoot,
    now,
    current,
  )) {
    if (!receipt) {
      requireState(id === current, "prior_weekly_server_run_incomplete");
      continue;
    }
    if (receipt.status === "blocked") {
      requireState(
        receipt.schemaVersion !== "idol-weekly-recovery-blocked-v1",
        "weekly_run_recovery_stopped",
      );
      if (
        await retainedMonthlyFailure(
          stageRoot,
          stateRoot,
          id,
          current,
          now,
          receipt,
        )
      )
        continue;
      if (receipt.code === "weekly_runtime_failed")
        await assertUnstartedSlot(stageRoot, stateRoot, id, now);
      else if (
        receipt.code !== "incomplete_weekly_response" &&
        (await priceRecoveryMode(stateRoot, id, receipt.code, stageRoot)) ===
          "unstarted" &&
        id < current
      )
        continue;
      earliest ??= id;
    }
  }
  return earliest ?? current;
}

async function priorRuns(
  stageRoot: string,
  stateRoot: string,
  now: Date,
  monthlySlots: Set<string>,
  recovery?: WeeklyPreflightRecovery,
) {
  const root = resolve(stateRoot, "runs");
  const current = `weekly-${weeklySlot("scheduled", now).date}`;
  if (recovery) {
    requireState(
      recovery.runId <= current,
      "weekly_preflight_recovery_in_future",
    );
    await assertWeeklyRunRecovery(
      stateRoot,
      recovery.runId,
      recovery.expectedReceiptSha256,
      now,
    );
    requireState(
      recovery.runId === (await selectWeeklyRunId(stateRoot, now, stageRoot)),
      "prior_weekly_server_run_failed",
    );
  }
  const recoveredSlots: string[] = [];
  for (const [id, receipt] of await checkedServerRuns(
    stageRoot,
    stateRoot,
    now,
    current,
  )) {
    const folder = resolve(root, id);
    requireState(
      (await names(folder)).every((name) =>
        ["attempt.json", "receipt.json"].includes(name),
      ),
      "weekly_preflight_invalid_server_run",
    );
    const attempt = parse(await read(resolve(folder, "attempt.json")));
    requireState(
      attempt.schemaVersion === "idol-server-attempt-v1" &&
        attempt.runId === id &&
        attempt.kind === "weekly" &&
        isTimestamp(attempt.startedAt),
      "weekly_preflight_invalid_server_attempt",
    );
    const receiptPath = resolve(folder, "receipt.json");
    if (id === current && !(await exists(receiptPath))) continue;
    requireState(
      await exists(receiptPath),
      "prior_weekly_server_run_incomplete",
    );
    const original = parse(await read(receiptPath));
    // 仅最早既存失败槽的哈希绑定恢复可越过原失败；应用账本检查仍执行。
    if (receipt?.status === "blocked" && recovery?.runId === id) continue;
    if (
      receipt &&
      (await retainedMonthlyFailure(
        stageRoot,
        stateRoot,
        id,
        current,
        now,
        receipt,
      ))
    )
      continue;
    if (
      receipt?.status === "blocked" &&
      receipt.code === "weekly_runtime_failed"
    ) {
      await assertUnstartedSlot(stageRoot, stateRoot, id, now);
      continue;
    }
    if (
      receipt?.status === "blocked" &&
      receipt.code !== "incomplete_weekly_response" &&
      (await priceRecoveryMode(stateRoot, id, receipt.code, stageRoot)) ===
        "unstarted"
    )
      continue;
    requireState(
      receipt &&
        receipt.schemaVersion === "idol-server-run-v1" &&
        receipt.runId === id &&
        receipt.status === "complete" &&
        isTimestamp(receipt.finishedAt),
      "prior_weekly_server_run_failed",
    );
    const result = receipt.result;
    const application = object(result) ? result.application : null;
    requireState(
      object(application) &&
        application.status === "complete" &&
        application.slotId === id.replace(/^weekly-/u, "scheduled-") &&
        (application.publicWrites === 0 || application.publicWrites === 1) &&
        application.changed === (application.publicWrites === 1) &&
        receipt.changed === application.changed,
      "prior_weekly_server_application_uncertain",
    );
    if (id >= "weekly-" + MONTHLY_FROM) {
      requireState(
        /^weekly-\d{4}-\d{2}-01$/u.test(id) &&
          object(receipt.monthly) &&
          object(receipt.monthly.profileReview),
        "monthly_review_missing_receipt",
      );
      monthlySlots.add(id.replace(/^weekly-/u, "scheduled-"));
    }
    if (original.status === "blocked")
      recoveredSlots.push(id.replace(/^weekly-/u, "scheduled-"));
  }
  return recoveredSlots;
}

/** 调用方持有全局维护锁；必须在价目刷新及任何新业务请求之前调用。 */
export async function assertWeeklyApplicationReady(
  stageRoot: string,
  stateRoot?: string,
  now = new Date(),
  recovery?: WeeklyPreflightRecovery,
): Promise<void> {
  const safeRoot = (root: string) =>
    isAbsolute(root) &&
    !root.split(/[\\/]/u).includes("..") &&
    resolve(root) !== dirname(resolve(root));
  requireState(
    safeRoot(stageRoot) &&
      (!stateRoot || safeRoot(stateRoot)) &&
      (!recovery || Boolean(stateRoot)) &&
      Number.isFinite(now.getTime()),
    "weekly_preflight_invalid_root",
  );
  await regularPath(stageRoot);
  const monthlySlots = new Set<string>();
  const recoveredSlots = stateRoot
    ? await priorRuns(stageRoot, stateRoot, now, monthlySlots, recovery)
    : [];
  // 必须从已受理的运行回执反查文件。只扫描现存文件无法发现整月漏迁。
  if (stateRoot) {
    const queue = resolve(stateRoot, "monthly-profile-review");
    const actual = (await exists(queue)) ? await names(queue) : [];
    const expected = [...monthlySlots].map((id) => id + ".json").sort();
    requireState(same(actual, expected), "monthly_review_queue_mismatch");
  }
  const publicLocks = resolve(stageRoot, ".locks");
  if (await exists(publicLocks))
    requireState(
      !(await names(publicLocks)).some((name) =>
        [
          "public-followers-v2.lock.json",
          "recovery-public-followers-v2.lock.json",
        ].includes(name),
      ),
      "weekly_preflight_public_locked",
    );
  const root = resolve(stageRoot, "private/weekly-application-v2");
  const output = resolve(stageRoot, "site/data/follower-observations.v2.json");
  if (!(await exists(root))) {
    requireState(!monthlySlots.size, "monthly_review_application_missing");
    requireState(
      recoveredSlots.length === 0,
      "weekly_preflight_recovered_application_missing",
    );
    await emptyOutput(output, now);
    return;
  }
  const entries = await names(root);
  const allowed = new Set(["runs", ".locks", ".staging", ".run-failures"]);
  if (entries.includes(".lock-recoveries")) {
    await applicationRecoveries(root, now);
    allowed.add(".lock-recoveries");
  }
  requireState(
    entries.every((name) => allowed.has(name)),
    "weekly_preflight_invalid_application_root",
  );
  const locks = resolve(root, ".locks");
  if (await exists(locks))
    requireState(
      (await names(locks)).length === 0,
      "weekly_preflight_application_locked",
    );
  const runs = resolve(root, "runs");
  if (!(await exists(runs))) {
    requireState(!monthlySlots.size, "monthly_review_application_missing");
    requireState(
      recoveredSlots.length === 0,
      "weekly_preflight_recovered_application_missing",
    );
    requireState(
      (await names(root)).length === 0,
      "weekly_preflight_application_ledger_missing",
    );
    await emptyOutput(output, now);
    return;
  }
  requireState(
    (await names(runs)).every((name) => [PLAN, RECEIPT].includes(name)),
    "weekly_preflight_unknown_application_kind",
  );
  const ids = async (kind: string) =>
    (await exists(resolve(runs, kind))) ? await names(resolve(runs, kind)) : [];
  const plans = await ids(PLAN),
    receipts = await ids(RECEIPT);
  if (stateRoot)
    requireState(
      same(
        plans.filter((id) => id >= "scheduled-" + MONTHLY_FROM),
        [...monthlySlots].sort(),
      ),
      "monthly_review_application_mismatch",
    );
  requireState(
    plans.every((id) => SLOT.test(id)) && same(plans, receipts),
    "prior_weekly_application_incomplete",
  );
  requireState(
    recoveredSlots.every((id) => plans.includes(id)),
    "weekly_preflight_recovered_application_missing",
  );
  await auxiliaryState(root, plans);
  const completed = [];
  for (const id of plans) {
    const files = await archive(root, PLAN, id);
    const plan = validatePlan(files, id, now);
    if (stateRoot && monthlySlots.has(id)) {
      const review = await readMonthlyProfileReview(stateRoot, id, true, now);
      assertMonthlyReviewSnapshot(review, parse(files["snapshot.json"]));
    }
    const receiptFiles = await archive(root, RECEIPT, id);
    const expected = {
      schemaVersion: "idol-weekly-application-receipt-v2",
      mode: plan.mode,
      slotId: id,
      planSha256: sha256(encode(plan)),
      outputSha256: plan.afterSha256,
      applied: plan.applied,
      changed: plan.beforeSha256 !== plan.afterSha256,
      appliedAt: null,
      note: "公开输出字节与不可变计划一致；不推断文件替换时刻。",
    };
    requireState(
      same(Object.keys(receiptFiles), ["receipt.json"]) &&
        receiptFiles["receipt.json"].equals(Buffer.from(encode(expected))),
      "weekly_preflight_receipt_mismatch",
    );
    completed.push(plan);
  }
  completed.sort((a, b) => a.preparedAt.localeCompare(b.preparedAt));
  for (let index = 1; index < completed.length; index++)
    requireState(
      completed[index].beforeSha256 === completed[index - 1].afterSha256 ||
        (completed[index].slotId >= "scheduled-" + MONTHLY_FROM &&
          matchesApprovedBaseline(
            completed[index - 1].slotId,
            completed[index - 1].afterSha256,
            completed[index].beforeSha256,
          )),
      "weekly_preflight_public_chain_mismatch",
    );
  const current = await read(output);
  if (completed.length)
    requireState(
      sha256(current) === completed.at(-1)!.afterSha256 ||
        (validateScopedFollowerObservations(parse(current), now).valid &&
          matchesApprovedBaseline(
            completed.at(-1)!.slotId,
            completed.at(-1)!.afterSha256,
            sha256(current),
          )),
      "weekly_preflight_public_output_drift",
    );
  else await emptyOutput(output, now);
}
