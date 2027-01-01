import {
  approvedPriceRetry,
  isPriceReadFailure,
} from "./maintenanceControl.ts";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { encode, isTimestamp, sha256 } from "../src/sourceCapture.ts";
import { requireState } from "../src/sourceRegistry.ts";
import { regularPath, writeOnce } from "./state.ts";
import { MONTHLY_FROM, profileMonth, shanghaiDay } from "./schedule.ts";

export interface WeeklyRunRecoveryRequest {
  schemaVersion: "idol-weekly-run-recovery-request-v1";
  runId: string;
  originalAttemptSha256: string;
  originalReceiptSha256: string;
  requestedAt: string;
  cause?: "legacy_seed_enoent";
}
interface RecordFile {
  value: Record<string, unknown>;
  sha256: string;
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hashPattern = /^[a-f0-9]{64}$/u;
const exactKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join("|") === [...keys].sort().join("|");

function paths(stateRoot: string, runId: string) {
  requireState(
    isAbsolute(stateRoot) &&
      !stateRoot.split(/[\\/]/u).includes("..") &&
      resolve(stateRoot) !== dirname(resolve(stateRoot)) &&
      /^weekly-\d{4}-\d{2}-\d{2}$/u.test(runId) &&
      isTimestamp(`${runId.slice(7)}T00:00:00Z`),
    "weekly_run_recovery_invalid_path",
  );
  return {
    attempt: resolve(stateRoot, "runs", runId, "attempt.json"),
    original: resolve(stateRoot, "runs", runId, "receipt.json"),
    request: resolve(stateRoot, "weekly-recoveries", runId, "request.json"),
    recovery: resolve(stateRoot, "weekly-recoveries", runId, "receipt.json"),
    blocked: resolve(stateRoot, "weekly-recoveries", runId, "blocked.json"),
  };
}

/** 普通文件、单链接与字节哈希同时校验；读取不创建状态目录。 */
async function read(path: string): Promise<RecordFile | null> {
  await regularPath(path, true);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const before = await handle.stat({ bigint: true });
    requireState(
      before.isFile() && before.nlink === 1n && before.size <= 1024n * 1024n,
      "weekly_run_recovery_invalid_file",
    );
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    await regularPath(path);
    const named = await lstat(path, { bigint: true });
    requireState(
      after.nlink === 1n &&
        named.isFile() &&
        named.nlink === 1n &&
        before.dev === after.dev &&
        before.ino === after.ino &&
        // Windows 的路径 lstat 可返回 dev=0；inode 仍须精确匹配。
        (named.dev === after.dev ||
          (process.platform === "win32" && named.dev === 0n)) &&
        named.ino === after.ino &&
        named.size === after.size &&
        named.mtimeNs === after.mtimeNs &&
        named.ctimeNs === after.ctimeNs &&
        before.size === BigInt(bytes.length) &&
        after.size === before.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs,
      "weekly_run_recovery_file_changed",
    );
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    requireState(object(value), "weekly_run_recovery_invalid_record");
    return { value, sha256: sha256(bytes) };
  } finally {
    await handle.close();
  }
}

function completed(
  value: unknown,
  runId: string,
  earliest: string,
  now: number,
  unstarted = false,
): asserts value is Record<string, unknown> {
  requireState(object(value), "weekly_run_recovery_invalid_completion");
  const result = value.result;
  const application = object(result) ? result.application : null;
  const collection = object(result) ? result.collection : null;
  if (unstarted) {
    const review = object(value.monthly) ? value.monthly.profileReview : null;
    requireState(
      object(review) &&
        Number.isSafeInteger(review.count) &&
        Number(review.count) >= 0 &&
        typeof review.sha256 === "string" &&
        hashPattern.test(review.sha256) &&
        object(value.publication) &&
        value.publication.changed === value.changed,
      "weekly_run_recovery_invalid_completion",
    );
  }
  requireState(
    value.schemaVersion === "idol-server-run-v1" &&
      value.runId === runId &&
      value.status === "complete" &&
      value.code === undefined &&
      isTimestamp(value.finishedAt) &&
      Date.parse(value.finishedAt) >= Date.parse(earliest) &&
      Date.parse(value.finishedAt) <= now &&
      object(application) &&
      object(collection) &&
      collection.slotId === runId.replace(/^weekly-/u, "scheduled-") &&
      application.slotId === collection.slotId &&
      application.status === "complete" &&
      application.blocker === undefined &&
      (application.publicWrites === 0 || application.publicWrites === 1) &&
      application.changed === (application.publicWrites === 1) &&
      value.changed === application.changed,
    "weekly_run_recovery_invalid_completion",
  );
}

// 在初次准入和历史链上使用同一规则。审批移开后仍能校验原始失败及批准当时的槽。
function unstartedOriginal(
  runId: string,
  attempt: Record<string, unknown>,
  original: Record<string, unknown>,
  requestedAt: Date,
  priceFailure = false,
) {
  const started = new Date(String(attempt.startedAt));
  const month = profileMonth(requestedAt);
  const finished = new Date(String(original.finishedAt));
  const boundary = Date.parse(month.closesAt);
  requireState(
    exactKeys(attempt, ["schemaVersion", "runId", "kind", "startedAt"]) &&
      exactKeys(original, [
        "schemaVersion",
        "runId",
        "status",
        "code",
        "finishedAt",
        "notificationFailures",
        "notices",
      ]) &&
      original.status === "blocked" &&
      (priceFailure
        ? isPriceReadFailure(original.code)
        : original.code === "weekly_runtime_failed") &&
      Array.isArray(original.notificationFailures) &&
      original.notificationFailures.length === 0 &&
      Array.isArray(original.notices) &&
      original.notices.length === 0 &&
      month.due &&
      "weekly-" + month.date === runId &&
      profileMonth(started).due &&
      (priceFailure
        ? // 价目读取可在月末发起并于次月首日返回。付款与授权仍按原启动月核验。
          profileMonth(finished).date === month.date ||
          (shanghaiDay(started) === shanghaiDay(new Date(boundary - 1)) &&
            shanghaiDay(finished) === shanghaiDay(new Date(boundary)))
        : shanghaiDay(started) === month.date &&
          shanghaiDay(finished) === month.date),
    "weekly_unstarted_original_invalid",
  );
}

async function inspect(stateRoot: string, runId: string, at = new Date()) {
  requireState(
    Number.isFinite(at.getTime()),
    "weekly_run_recovery_invalid_time",
  );
  const files = paths(stateRoot, runId);
  const attempt = await read(files.attempt);
  const original = await read(files.original);
  const request = await read(files.request);
  const recovery = await read(files.recovery);
  const blocked = await read(files.blocked);
  requireState(
    !blocked || (request && !recovery),
    "weekly_run_recovery_conflicting_result",
  );
  const now = at.getTime();
  if (!original) {
    requireState(!request && !recovery, "weekly_run_recovery_orphaned");
    return { files, attempt, original, request, recovery, effective: null };
  }
  requireState(
    attempt &&
      attempt.value.schemaVersion === "idol-server-attempt-v1" &&
      attempt.value.runId === runId &&
      attempt.value.kind === "weekly" &&
      isTimestamp(attempt.value.startedAt) &&
      original.value.schemaVersion === "idol-server-run-v1" &&
      original.value.runId === runId &&
      isTimestamp(original.value.finishedAt) &&
      Date.parse(attempt.value.startedAt) <=
        Date.parse(original.value.finishedAt) &&
      Date.parse(original.value.finishedAt) <= now &&
      (original.value.status === "blocked" ||
        original.value.status === "complete"),
    "weekly_run_recovery_invalid_original",
  );
  if (original.value.status === "complete")
    completed(original.value, runId, attempt.value.startedAt, now);
  else
    requireState(
      typeof original.value.code === "string" &&
        /^[a-z][a-z0-9_]{0,94}$/u.test(original.value.code),
      "weekly_run_recovery_invalid_original",
    );
  if (request || recovery) {
    requireState(request, "weekly_run_recovery_orphaned");
    const unstarted = original.value.code === "weekly_runtime_failed";
    requireState(
      original.value.status === "blocked" &&
        (unstarted ||
          original.value.code === "incomplete_weekly_response" ||
          isPriceReadFailure(original.value.code)),
      "weekly_run_recovery_ineligible_original",
    );
    const value = request.value;
    requireState(
      exactKeys(value, [
        "schemaVersion",
        "runId",
        "originalAttemptSha256",
        "originalReceiptSha256",
        "requestedAt",
        ...(unstarted ? ["cause"] : []),
      ]) &&
        (!unstarted || value.cause === "legacy_seed_enoent") &&
        value.schemaVersion === "idol-weekly-run-recovery-request-v1" &&
        value.runId === runId &&
        value.originalAttemptSha256 === attempt.sha256 &&
        value.originalReceiptSha256 === original.sha256 &&
        isTimestamp(value.requestedAt) &&
        Date.parse(value.requestedAt) >=
          Date.parse(original.value.finishedAt) &&
        Date.parse(value.requestedAt) <= now,
      "weekly_run_recovery_request_mismatch",
    );
    if (unstarted)
      unstartedOriginal(
        runId,
        attempt.value,
        original.value,
        new Date(value.requestedAt),
      );
    if (blocked) {
      const stopped = blocked.value;
      requireState(
        stopped.schemaVersion === "idol-weekly-recovery-blocked-v1" &&
          stopped.status === "blocked" &&
          stopped.runId === runId &&
          stopped.requestSha256 === request.sha256 &&
          stopped.originalReceiptSha256 === original.sha256 &&
          typeof stopped.code === "string" &&
          /^[a-z][a-z0-9_]{0,94}$/u.test(stopped.code) &&
          isTimestamp(stopped.finishedAt) &&
          Date.parse(stopped.finishedAt) >= Date.parse(value.requestedAt) &&
          Date.parse(stopped.finishedAt) <= now,
        "weekly_run_recovery_invalid_blocked",
      );
      return {
        files,
        attempt,
        original,
        request,
        recovery,
        effective: stopped,
      };
    }
    if (recovery) {
      const receipt = recovery.value;
      requireState(
        exactKeys(receipt, [
          "schemaVersion",
          "runId",
          "requestSha256",
          "originalAttemptSha256",
          "originalReceiptSha256",
          "completedReceipt",
        ]) &&
          receipt.schemaVersion === "idol-weekly-run-recovery-receipt-v1" &&
          receipt.runId === runId &&
          receipt.requestSha256 === request.sha256 &&
          receipt.originalAttemptSha256 === attempt.sha256 &&
          receipt.originalReceiptSha256 === original.sha256,
        "weekly_run_recovery_receipt_mismatch",
      );
      completed(
        receipt.completedReceipt,
        runId,
        value.requestedAt,
        now,
        unstarted,
      );
      return {
        files,
        attempt,
        original,
        request,
        recovery,
        effective: receipt.completedReceipt,
      };
    }
  }
  return {
    files,
    attempt,
    original,
    request,
    recovery,
    effective: original.value,
  };
}

/** 只核首次签收前的原件。正常补跑后价目和运行档会更新，不能再以空槽为完成条件。 */
export async function approvedUnstartedOriginal(
  stateRoot: string,
  runId: string,
  now: Date,
) {
  const state = await inspect(stateRoot, runId, now);
  requireState(
    state.attempt && state.original && !state.request,
    "weekly_unstarted_already_requested",
  );
  unstartedOriginal(runId, state.attempt.value, state.original.value, now);
  const { approvedUnstartedRetry } = await import("./maintenanceControl.ts");
  requireState(
    approvedUnstartedRetry(runId, state.attempt.sha256, state.original.sha256),
    "prior_weekly_server_run_failed",
  );
  return { attempt: state.attempt, original: state.original };
}

/** 跨月只读核证，不签收恢复请求，也不将旧失败转为完成。 */
export async function reviewedMonthlyOriginal(
  stateRoot: string,
  runId: string,
  now: Date,
) {
  const state = await inspect(stateRoot, runId, now);
  requireState(
    state.attempt && state.original && !state.request,
    "weekly_unstarted_already_requested",
  );
  const { attempt, original } = state;
  const code = original.value.code;
  const started = new Date(String(attempt.value.startedAt));
  requireState(
    runId < "weekly-" + profileMonth(now).date,
    "monthly_rollover_not_elapsed",
  );
  unstartedOriginal(
    runId,
    attempt.value,
    original.value,
    started,
    isPriceReadFailure(code),
  );
  const { approvedMonthlyRollover } = await import("./maintenanceControl.ts");
  requireState(
    approvedMonthlyRollover(
      runId,
      code,
      attempt.sha256,
      original.sha256,
      String(original.value.finishedAt),
      now,
    ),
    "monthly_rollover_unverified",
  );
  return { attempt, original };
}

async function eligible(
  stateRoot: string,
  runId: string,
  expectedReceiptSha256: string,
  now = new Date(),
  creatingUnstarted = false,
) {
  requireState(
    hashPattern.test(expectedReceiptSha256),
    "weekly_run_recovery_invalid_hash",
  );
  const state = await inspect(stateRoot, runId, now);
  requireState(
    state.effective?.schemaVersion !== "idol-weekly-recovery-blocked-v1",
    "weekly_run_recovery_stopped",
  );
  requireState(
    state.original?.sha256 === expectedReceiptSha256,
    "weekly_run_recovery_original_hash_mismatch",
  );
  requireState(
    state.original.value.status === "blocked" &&
      (creatingUnstarted
        ? state.original.value.code === "weekly_runtime_failed"
        : (state.original.value.code === "weekly_runtime_failed" &&
            state.request) ||
          state.original.value.code === "incomplete_weekly_response" ||
          approvedPriceRetry(
            runId,
            state.original.value.code,
            expectedReceiptSha256,
          )) &&
      state.attempt,
    "weekly_run_recovery_ineligible_original",
  );
  return { ...state, original: state.original, attempt: state.attempt };
}

/** 调用方持有维护锁且已获明确授权；只追加恢复请求，绝不改写原失败。 */
export async function requestWeeklyRunRecovery(
  stateRoot: string,
  runId: string,
  expectedReceiptSha256: string,
  unstarted = false,
): Promise<WeeklyRunRecoveryRequest> {
  const state = await eligible(
    stateRoot,
    runId,
    expectedReceiptSha256,
    new Date(),
    unstarted,
  );
  // 即使价目重试批准仍留在原处，跨月也不再为它签发旧月恢复请求。
  if (
    runId >= "weekly-" + MONTHLY_FROM &&
    isPriceReadFailure(state.original.value.code)
  )
    requireState(
      runId === "weekly-" + profileMonth(new Date()).date,
      "monthly_price_retry_expired",
    );
  if (state.original.value.code === "weekly_runtime_failed") {
    requireState(
      unstarted && !state.request,
      "weekly_unstarted_already_requested",
    );
    // 一次性请求必须在当前分支核准且完整应用预检通过后才写。预检也供暂停窗口复用。
    const { assertWeeklyApplicationReady, selectWeeklyRunId } =
      await import("./weeklyPreflight.ts");
    const { WEEKLY_STAGE } = await import("../src/weeklyScope.ts");
    requireState(
      (await selectWeeklyRunId(stateRoot)) === runId,
      "prior_weekly_server_run_failed",
    );
    await assertWeeklyApplicationReady(WEEKLY_STAGE, stateRoot);
    const approved = await approvedUnstartedOriginal(
      stateRoot,
      runId,
      new Date(),
    );
    requireState(
      approved.attempt.sha256 === state.attempt.sha256 &&
        approved.original.sha256 === expectedReceiptSha256,
      "weekly_run_recovery_original_hash_mismatch",
    );
  }
  if (state.request)
    return state.request.value as unknown as WeeklyRunRecoveryRequest;
  await writeOnce(state.files.request, {
    schemaVersion: "idol-weekly-run-recovery-request-v1",
    runId,
    originalAttemptSha256: state.attempt.sha256,
    originalReceiptSha256: state.original.sha256,
    requestedAt: new Date().toISOString(),
    ...(unstarted ? { cause: "legacy_seed_enoent" } : {}),
  });
  return assertWeeklyRunRecovery(stateRoot, runId, expectedReceiptSha256);
}

export async function assertWeeklyRunRecovery(
  stateRoot: string,
  runId: string,
  expectedReceiptSha256: string,
  now = new Date(),
): Promise<WeeklyRunRecoveryRequest> {
  const state = await eligible(stateRoot, runId, expectedReceiptSha256, now);
  requireState(state.request, "weekly_run_recovery_request_missing");
  return state.request.value as unknown as WeeklyRunRecoveryRequest;
}

/** 历史读取始终绑定原 runId；跨日也不把旧恢复误记为本周完成。 */
export async function readWeeklyRunReceipt(
  stateRoot: string,
  runId: string,
  now = new Date(),
): Promise<Record<string, unknown> | null> {
  return (await inspect(stateRoot, runId, now)).effective;
}

/** 恢复中首次故障单独签收。历史的部分响应不能掩盖后续超扣、身份或未知实扣。 */
export async function blockWeeklyRunRecovery(
  stateRoot: string,
  runId: string,
  expectedReceiptSha256: string,
  failure: { code: string; finishedAt: string; [key: string]: unknown },
) {
  const state = await inspect(stateRoot, runId);
  requireState(
    state.request &&
      !state.recovery &&
      state.original?.sha256 === expectedReceiptSha256,
    "weekly_run_recovery_request_mismatch",
  );
  await writeOnce(state.files.blocked, {
    ...failure,
    schemaVersion: "idol-weekly-recovery-blocked-v1",
    runId,
    status: "blocked",
    requestSha256: state.request.sha256,
    originalReceiptSha256: expectedReceiptSha256,
  });
}

export async function completeWeeklyRunRecovery(
  stateRoot: string,
  runId: string,
  expectedReceiptSha256: string,
  completedReceipt: unknown,
): Promise<Record<string, unknown>> {
  const state = await eligible(stateRoot, runId, expectedReceiptSha256);
  requireState(state.request, "weekly_run_recovery_request_missing");
  completed(
    completedReceipt,
    runId,
    String(state.request.value.requestedAt),
    Date.now(),
    state.request.value.cause === "legacy_seed_enoent",
  );
  if (state.recovery) {
    requireState(
      encode(state.recovery.value.completedReceipt) ===
        encode(completedReceipt),
      "weekly_run_recovery_completion_conflict",
    );
    return state.effective!;
  }
  await writeOnce(state.files.recovery, {
    schemaVersion: "idol-weekly-run-recovery-receipt-v1",
    runId,
    requestSha256: state.request.sha256,
    originalAttemptSha256: state.attempt.sha256,
    originalReceiptSha256: state.original.sha256,
    completedReceipt,
  });
  return (await inspect(stateRoot, runId)).effective!;
}
