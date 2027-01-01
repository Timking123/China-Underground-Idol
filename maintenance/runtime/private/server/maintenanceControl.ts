import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { isTimestamp } from "../src/sourceCapture.ts";

export const MAINTENANCE_CONTROL =
  "/etc/china-underground-idol/maintenance-control.json";
export interface MaintenanceControl {
  paused: boolean;
  code:
    | "maintenance_paused"
    | "maintenance_enabled"
    | "maintenance_control_invalid";
}

function rootBytes(filename: string, maxBytes = 1024): Buffer {
  let directory = path.dirname(filename);
  for (;;) {
    const info = lstatSync(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (process.platform !== "win32" &&
        (info.uid !== 0 || (info.mode & 0o022) !== 0))
    )
      throw new Error("control_parent");
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const info = lstatSync(filename);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > maxBytes ||
    (process.platform !== "win32" &&
      (info.uid !== 0 || (info.mode & 0o022) !== 0))
  )
    throw new Error("control_file");
  return readFileSync(filename);
}

function rootRecord(filename: string): Record<string, unknown> {
  const raw = rootBytes(filename).toString("utf8");
  const value = JSON.parse(raw) as Record<string, unknown>;
  // 这些控制记录均为单层对象。只数 JSON 字符串外的字段分隔符，
  // 再与解码后的键数比对，拒绝同名或转义同名键被最后一个值覆盖。
  const fields = raw.match(/"(?:[^"\\]|\\.)*"|:/gu)?.filter((s) => s === ":");
  if (fields?.length !== Object.keys(value).length)
    throw new Error("control_duplicate_key");
  return value;
}

/** 独立人工实查交接只读。缺失与合法空清单不同，内容随月计划冻结。 */
export function readMonthlyHandoff(
  filename = "/etc/china-underground-idol/maintenance-recent.json",
): Buffer {
  try {
    return rootBytes(filename, 2 * 1024 * 1024);
  } catch {
    throw new Error("monthly_handoff_unavailable");
  }
}

/** 只有 root 管理的明确 enabled 才放行；缺失、损坏、链接或权限漂移均拒绝。 */
export function readMaintenanceControl(
  filename = MAINTENANCE_CONTROL,
): MaintenanceControl {
  try {
    const value = rootRecord(filename);
    if (
      Object.keys(value).sort().join(",") !== "mode,schemaVersion" ||
      value.schemaVersion !== "idol-maintenance-control-v1" ||
      (value.mode !== "paused" && value.mode !== "enabled")
    )
      throw new Error("control_schema");
    return value.mode === "enabled"
      ? { paused: false, code: "maintenance_enabled" }
      : { paused: true, code: "maintenance_paused" };
  } catch {
    return { paused: true, code: "maintenance_control_invalid" };
  }
}

export function assertMaintenanceEnabled(): void {
  const control = readMaintenanceControl();
  if (control.paused) throw new Error(control.code);
}

export interface MonthlyPolicy {
  monthlyBudgetCredits: number | "balance";
  reserveCredits: number;
}

/** 独立于总暂停开关。缺失、非正规文件、未知字段或零预算都不得启动收费。 */
export function readMonthlyPolicy(
  filename = "/etc/china-underground-idol/maintenance-monthly.json",
): MonthlyPolicy {
  try {
    const value = rootRecord(filename);
    const { monthlyBudgetCredits, reserveCredits } = value;
    const valid = (n: unknown): n is number =>
      typeof n === "number" &&
      Number.isSafeInteger(n) &&
      n >= 0 &&
      Number.isSafeInteger(n * 1_000_000);
    if (
      Object.keys(value).sort().join(",") !==
        "monthlyBudgetCredits,reserveCredits,schemaVersion" ||
      value.schemaVersion !== "idol-maintenance-monthly-v1" ||
      !valid(reserveCredits) ||
      !(monthlyBudgetCredits === "balance" || valid(monthlyBudgetCredits))
    )
      throw new Error("invalid");
    if (monthlyBudgetCredits !== 0)
      return { monthlyBudgetCredits, reserveCredits };
  } catch {
    throw new Error("monthly_policy_invalid");
  }
  throw new Error("monthly_budget_disabled");
}

/** 只接受已复核的旧末槽 → 新公开文件这一条边，不能跳过缺失账本、失败或未签收的应用。 */
export function matchesApprovedBaseline(
  priorSlot: string,
  priorOutput: string,
  nextInput: string,
  filename = "/etc/china-underground-idol/maintenance-baseline.json",
): boolean {
  try {
    const approval = rootRecord(filename);
    return (
      Object.keys(approval).sort().join(",") ===
        "nextInput,priorOutput,priorSlot,schemaVersion" &&
      approval.schemaVersion === "idol-maintenance-baseline-v1" &&
      /^scheduled-\d{4}-\d{2}-\d{2}$/u.test(priorSlot) &&
      priorSlot < "scheduled-2027-01-01" &&
      /^[a-f0-9]{64}$/u.test(priorOutput) &&
      /^[a-f0-9]{64}$/u.test(nextInput) &&
      priorOutput !== nextInput &&
      approval.priorSlot === priorSlot &&
      approval.priorOutput === priorOutput &&
      approval.nextInput === nextInput
    );
  } catch {
    return false;
  }
}

/** 价格页只读失败可人工批准重试。批准绑定精确回执，不能覆盖收费超时、价差或核账争议。 */
export function isPriceReadFailure(code: unknown) {
  return (
    typeof code === "string" &&
    [
      "weekly_price_source_http_failure",
      "weekly_price_login_required",
      "weekly_price_timeout",
      "weekly_price_unavailable",
    ].includes(code)
  );
}
export function approvedPriceRetry(
  runId: string,
  code: unknown,
  receiptSha256: string,
  filename = "/etc/china-underground-idol/maintenance-retry-" + runId + ".json",
) {
  if (
    !/^weekly-\d{4}-\d{2}-\d{2}$/u.test(runId) ||
    !isPriceReadFailure(code) ||
    !/^[a-f0-9]{64}$/u.test(receiptSha256)
  )
    return false;
  try {
    const value = rootRecord(filename);
    return (
      Object.keys(value).sort().join(",") ===
        "code,receiptSha256,runId,schemaVersion" &&
      value.schemaVersion === "idol-maintenance-price-retry-v1" &&
      value.runId === runId &&
      value.code === code &&
      value.receiptSha256 === receiptSha256
    );
  } catch {
    return false;
  }
}

/** 仅限人工核明旧种子缺失且零扣费的当月首次故障。价格故障白名单保持独立。 */
export function approvedUnstartedRetry(
  runId: string,
  attemptSha256: string,
  receiptSha256: string,
  filename = "/etc/china-underground-idol/maintenance-retry-" + runId + ".json",
) {
  if (
    !/^weekly-\d{4}-(?:0[1-9]|1[0-2])-01$/u.test(runId) ||
    ![attemptSha256, receiptSha256].every((hash) =>
      /^[a-f0-9]{64}$/u.test(hash),
    )
  )
    return false;
  try {
    const value = rootRecord(filename);
    return (
      Object.keys(value).sort().join(",") ===
        "attemptSha256,cause,code,priceUnchanged,receiptSha256,runId,schemaVersion,zeroCharge" &&
      value.schemaVersion === "idol-maintenance-unstarted-retry-v1" &&
      value.runId === runId &&
      value.code === "weekly_runtime_failed" &&
      value.cause === "legacy_seed_enoent" &&
      value.attemptSha256 === attemptSha256 &&
      value.receiptSha256 === receiptSha256 &&
      value.priceUnchanged === true &&
      value.zeroCharge === true
    );
  } catch {
    return false;
  }
}

/** 只证明原月没有付费动作。不能作为旧批的重试许可，也不替代新月预算。 */
export function approvedMonthlyRollover(
  runId: string,
  code: unknown,
  attemptSha256: string,
  receiptSha256: string,
  finishedAt: string,
  now: Date,
) {
  if (
    !/^weekly-\d{4}-(?:0[1-9]|1[0-2])-01$/u.test(runId) ||
    !(code === "weekly_runtime_failed" || isPriceReadFailure(code)) ||
    ![attemptSha256, receiptSha256].every((hash) =>
      /^[a-f0-9]{64}$/u.test(hash),
    )
  )
    return false;
  try {
    const value = rootRecord(
      "/etc/china-underground-idol/maintenance-rollover-" + runId + ".json",
    );
    return (
      Object.keys(value).sort().join(",") ===
        "actualChargedCredits,attemptSha256,cause,code,paidRequests,receiptSha256,reviewedAt,reviewedBy,runId,schemaVersion" &&
      value.schemaVersion === "idol-maintenance-monthly-rollover-v1" &&
      value.runId === runId &&
      value.code === code &&
      value.cause ===
        (code === "weekly_runtime_failed"
          ? "legacy_seed_enoent"
          : "price_read_failed") &&
      value.attemptSha256 === attemptSha256 &&
      value.receiptSha256 === receiptSha256 &&
      value.paidRequests === 0 &&
      value.actualChargedCredits === 0 &&
      typeof value.reviewedBy === "string" &&
      /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u.test(value.reviewedBy) &&
      isTimestamp(value.reviewedAt) &&
      Date.parse(value.reviewedAt) >= Date.parse(finishedAt) &&
      Date.parse(value.reviewedAt) <= now.getTime()
    );
  } catch {
    return false;
  }
}
