import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import {
  MONTHLY_FROM,
  profileMonth,
  shanghaiDay,
  showWeek,
} from "./schedule.ts";
import { sha256, isTimestamp } from "../src/sourceCapture.ts";
import {
  readWeeklyRunReceipt,
  requestWeeklyRunRecovery,
  completeWeeklyRunRecovery,
} from "./weeklyRunRecovery.ts";
import type { Incident } from "./notify.ts";
import { sendMaintenanceIncident, sendMaintenanceNotice } from "./incident.ts";
import {
  privateDirectory,
  readOptional,
  safeFailure,
  writeOnce,
} from "./state.ts";
import { object, requireState } from "../src/sourceRegistry.ts";
import {
  readMaintenanceControl,
  assertMaintenanceEnabled,
} from "./maintenanceControl.ts";

// 只允许本服务需要的运行环境流入 npm、Git、原图库助手和浏览器。
// 通知凭据和 systemd 退出状态仅在当前模块内使用，手动入口也走同一处。
const { sendKey, serviceFailed } = (() => {
  const sendKey = process.env.SERVERCHAN_SENDKEY;
  const result = process.env.SERVICE_RESULT;
  const keep = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "APPDATA",
    "NODE_ENV",
    "PLAYWRIGHT_BROWSERS_PATH",
    "IDOL_MEDIA_VAULT",
  ]);
  for (const name of Object.keys(process.env))
    if (!keep.has(name)) delete process.env[name];
  return { sendKey, serviceFailed: Boolean(result && result !== "success") };
})();

const STAGE = fileURLToPath(new URL("../../", import.meta.url));
const BASE = "/srv/china-underground-idol/maintenance";
const STATE = resolve(BASE, "state");
const REPO = resolve(BASE, "repo");
const PROFILE = resolve(STATE, "browser-profile");
const day = () => shanghaiDay(new Date());

async function notify(incident: Omit<Incident, "message">) {
  assertMaintenanceEnabled();
  const result = await sendMaintenanceIncident(incident, {
    stateRoot: STATE,
    sendKey,
  });
  console.log(
    JSON.stringify({ notification: result.status, code: result.code }),
  );
  return result;
}

async function cycleAlert(kind: string, code: string) {
  return notify({
    runId: "health-" + day(),
    kind: "health",
    code,
    source: kind,
    action:
      code === "notification_pending"
        ? "configure_credentials"
        : "inspect_logs",
  }).catch((error) => {
    // 外推通道故障不能掩盖缺回执、发布未决等实际事项。
    console.error(
      JSON.stringify({ source: kind, code, delivery: safeFailure(error) }),
    );
    throw error;
  });
}

// 仅已核实的完成回执可以转本地提醒。月度应用与槽位由 readWeeklyRunReceipt 校验。
async function checkNotices(
  source: "shows" | "profiles",
  receipt: Record<string, unknown>,
) {
  const {
    notificationFailures: failures,
    notices,
    publication,
    result,
  } = receipt;
  if (!Array.isArray(failures) || !failures.length) return;
  if (
    !sendKey &&
    receipt.status === "complete" &&
    receipt.code === undefined &&
    typeof receipt.changed === "boolean" &&
    object(publication) &&
    publication.changed === receipt.changed &&
    object(result) &&
    (source === "profiles" ||
      (result.changed === receipt.changed &&
        Array.isArray(result.sources) &&
        result.sources.some(
          (item) => object(item) && item.status === "complete",
        ))) &&
    Array.isArray(notices) &&
    notices.length === failures.length &&
    failures.every((failure, index) => {
      const notice = notices[index];
      return (
        object(failure) &&
        object(notice) &&
        typeof failure.code === "string" &&
        !!failure.code &&
        failure.code === notice.code &&
        failure.status === "blocked" &&
        notice.status === "blocked" &&
        failure.notificationCode === "SEND_KEY_MISSING" &&
        notice.notificationCode === "SEND_KEY_MISSING"
      );
    })
  ) {
    console.log(
      JSON.stringify({
        source,
        runId: receipt.runId,
        notification: "blocked",
        code: "SEND_KEY_MISSING",
        localOnly: true,
        count: failures.length,
      }),
    );
    return;
  }
  await cycleAlert(source, "notification_pending");
}

function validShowReceipt(
  receipt: Record<string, unknown>,
  runId: string,
  now: Date,
) {
  return (
    receipt.schemaVersion === "idol-server-run-v1" &&
    receipt.runId === runId &&
    receipt.status === "complete" &&
    isTimestamp(receipt.finishedAt) &&
    Date.parse(receipt.finishedAt) <= now.getTime() &&
    Date.parse(receipt.finishedAt) >=
      Date.parse(runId.slice(6) + "T00:00:00+08:00")
  );
}

async function outstandingPublication() {
  for (const name of ["pending.json", "preparing.json", ".prepare.lock"])
    if (await readOptional(resolve(STATE, "publish", name))) return true;
  return false;
}

async function scheduledHealth() {
  const now = new Date();
  if (await outstandingPublication()) {
    await cycleAlert("publication", "publication_unconfirmed");
    throw new Error("publication_unconfirmed");
  }
  // 只追当前周期，按实际观测时间采集。每轮只处理一个槽，留给 supervisor 独立消费。
  const showId = "shows-" + showWeek(now);
  if (showWeek(now) >= MONTHLY_FROM) {
    const folder = resolve(STATE, "runs", showId);
    const show = await readOptional(resolve(folder, "receipt.json"));
    if (!show && !(await readOptional(resolve(folder, "attempt.json"))))
      return {
        status: "complete",
        checkedAt: now.toISOString(),
        showMaintenance: await maintenance("daily"),
      };
    if (!show || !validShowReceipt(show, showId, now))
      await cycleAlert("shows", "scheduled_run_missing");
    if (show) await checkNotices("shows", show);
  }
  if (profileMonth(now).due) {
    const { selectWeeklyRunId } = await import("./weeklyPreflight.ts");
    const selected = await selectWeeklyRunId(STATE, now);
    const receipt = await readWeeklyRunReceipt(STATE, selected, now);
    if (receipt?.status !== "complete") {
      if (
        !receipt &&
        (await readOptional(resolve(STATE, "runs", selected, "attempt.json")))
      )
        await cycleAlert("profiles", "scheduled_run_missing");
      else {
        try {
          return {
            status: "complete",
            checkedAt: now.toISOString(),
            weeklyMaintenance: await maintenance("weekly"),
          };
        } catch (error) {
          // 项目月预算关闭时保留演出与站点检查，未产生意图的月份仍可在启用后补跑。
          if (safeFailure(error) !== "monthly_budget_disabled") throw error;
          console.log(JSON.stringify({ monthly: "disabled" }));
        }
      }
    }
    if (receipt) await checkNotices("profiles", receipt);
  }
  return null;
}

async function health() {
  const now = new Date();
  let failure: unknown;
  try {
    const completed = await scheduledHealth();
    if (completed) return completed;
  } catch (error) {
    failure = error;
    console.error(
      JSON.stringify({ schedule: "blocked", code: safeFailure(error) }),
    );
  }
  try {
    assertMaintenanceEnabled();
    const response = await fetch("https://chikaidol.cn/manifest.sha256", {
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: { "Cache-Control": "no-cache" },
    });
    requireState(response.ok, "public_site_unavailable");
    const manifest = await response.text();
    requireState(
      manifest.length > 1000 &&
        manifest.length < 2_000_000 &&
        /^[a-f0-9]{64} {2}/u.test(manifest),
      "public_manifest_invalid",
    );
  } catch (error) {
    console.error(
      JSON.stringify({ site: "blocked", code: safeFailure(error) }),
    );
    if (!failure) throw error;
  }
  if (failure) throw failure;
  return { status: "complete", checkedAt: now.toISOString() };
}

async function maintenance(kind: "daily" | "weekly") {
  assertMaintenanceEnabled();
  const now = new Date();
  let slot = showWeek(now);
  requireState(slot >= MONTHLY_FROM, "schedule_not_started");
  requireState(!(await outstandingPublication()), "publication_unconfirmed");
  if (kind === "weekly") {
    requireState(profileMonth(now).due, "monthly_not_due");
    const { selectWeeklyRunId } = await import("./weeklyPreflight.ts");
    slot = (await selectWeeklyRunId(STATE, now)).slice(7);
  }
  const runId = (kind === "weekly" ? "weekly-" : "shows-") + slot;
  const folder = resolve(STATE, "runs", runId);
  const existing =
    kind === "weekly"
      ? await readWeeklyRunReceipt(STATE, runId)
      : await readOptional(resolve(folder, "receipt.json"));
  let recovery: { runId: string; expectedReceiptSha256: string } | undefined;
  if (kind === "weekly" && existing?.status !== "complete") {
    const { readMonthlyPolicy } = await import("./maintenanceControl.ts");
    readMonthlyPolicy();
  }
  let resume = false;
  let unstarted = false;
  if (existing) {
    if (existing.status === "complete") {
      if (kind === "weekly") {
        const { assertWeeklyApplicationReady } =
          await import("./weeklyPreflight.ts");
        await assertWeeklyApplicationReady(STAGE, STATE);
      } else
        requireState(
          validShowReceipt(existing, runId, now),
          "invalid_show_receipt",
        );
      return { runId, reused: true, status: "complete" };
    }
    requireState(kind === "weekly", "failed_run_requires_review");
    unstarted = existing.code === "weekly_runtime_failed";
    resume =
      !unstarted &&
      (existing.code === "incomplete_weekly_response" ||
        (await (
          await import("./weeklyPreflight.ts")
        ).priceRecoveryMode(STATE, runId, existing.code)) === "resume");
    recovery = {
      runId,
      expectedReceiptSha256: sha256(
        await readFile(resolve(folder, "receipt.json")),
      ),
    };
    if (!unstarted)
      await requestWeeklyRunRecovery(
        STATE,
        runId,
        recovery.expectedReceiptSha256,
      );
  }
  const { preparePublication } = await import("./publisher.ts");
  const roots = { stageRoot: STAGE, repoRoot: REPO, stateRoot: STATE, runId };
  const { baseSha: expectedHead } = await preparePublication({
    ...roots,
    inspectOnly: true,
  });
  requireState(expectedHead, "publication_base_sha");
  // 空槽仅在主分支和应用账本复核通过后签收一次。原失败与尝试文件保持不变。
  if (unstarted && recovery)
    await requestWeeklyRunRecovery(
      STATE,
      runId,
      recovery.expectedReceiptSha256,
      true,
    );
  if (!recovery) {
    requireState(
      !(await readOptional(resolve(folder, "attempt.json"))),
      "unfinished_run_requires_review",
    );
    await writeOnce(resolve(folder, "attempt.json"), {
      schemaVersion: "idol-server-attempt-v1",
      runId,
      kind,
      startedAt: new Date().toISOString(),
    });
  }
  let monthly:
    | {
        deferred: number;
        balanceAfter?: number;
        actualChargedCredits?: number | null;
        profileReview?: { count: number; sha256: string };
      }
    | undefined;
  const incidents: { code: string; source?: string; action?: string }[] = [];
  // 同类来源故障合并一次通知；具名来源与细节保留在私有回执。
  const notificationFailures: {
    code: string;
    status: string;
    notificationCode: string;
  }[] = [];
  const notices: { code: string; status: string; notificationCode: string }[] =
    [];
  const sent = new Set<string>();
  const deliver = async () => {
    for (const incident of new Map(
      incidents.map((item) => [item.code, item]),
    ).values()) {
      if (sent.has(incident.code)) continue;
      sent.add(incident.code);
      assertMaintenanceEnabled();
      const notice = await sendMaintenanceNotice(
        {
          runId,
          kind,
          code: incident.code,
          source: kind,
          action: incident.action ?? "inspect_logs",
        },
        { stateRoot: STATE, sendKey },
      ).catch(() => ({ status: "blocked" as const, code: "NOTICE_FAILED" }));
      console.log(
        JSON.stringify({ notification: notice.status, code: notice.code }),
      );
      notices.push({
        code: incident.code,
        status: notice.status,
        notificationCode: notice.code,
      });
      if (
        notice.status === "blocked" ||
        (notice.status === "suppressed" && notice.code !== "DUPLICATE")
      )
        notificationFailures.push({
          code: incident.code,
          status: notice.status,
          notificationCode: notice.code,
        });
    }
  };
  let result: unknown;
  let signed: import("./publisher.ts").SignedUpdate | undefined;
  try {
    let changed = false;
    if (kind === "daily") {
      const { runDaily } = await import("./daily.ts");
      const daily = await runDaily({
        stageRoot: STAGE,
        stateRoot: STATE,
        profileRoot: PROFILE,
      });
      requireState(
        daily.sources.some((item) => item.status === "complete"),
        "daily_no_successful_sources",
      );
      changed = daily.changed;
      if (changed) {
        requireState(daily.signed, "daily_unsigned_change");
        signed = { runId, path: "data/events.v1.json", ...daily.signed };
      }
      result = daily;
      incidents.push(...daily.incidents);
    } else {
      if (!unstarted) {
        const { assertWeeklyApplicationReady } =
          await import("./weeklyPreflight.ts");
        await assertWeeklyApplicationReady(STAGE, STATE, new Date(), recovery);
      }
      const { runWeeklyRuntime, reconcileRecurringWeeklyBatch } =
        await import("../src/weeklyRuntime.ts");
      const { collectWeeklyWithRecovery } =
        await import("./weeklyCollection.ts");
      const { refreshWeeklyPrice } = await import("./weeklyProbe.ts");
      const collection = await collectWeeklyWithRecovery(`scheduled-${slot}`, {
        run: (live) =>
          runWeeklyRuntime({
            trigger: "scheduled",
            live,
            budgetCredits: "auto",
            expectedSlot: `scheduled-${slot}`,
            expectedHead,
            ...(resume ? { resumeSlot: `scheduled-${slot}` } : {}),
          }),
        refreshPrice: async () => {
          assertMaintenanceEnabled();
          (await import("./maintenanceControl.ts")).readMonthlyPolicy();
          await preparePublication({
            ...roots,
            inspectOnly: true,
            expectedHead,
          });
          return refreshWeeklyPrice({ stageRoot: STAGE, profileRoot: PROFILE });
        },
        reconcile: async (slotId) => {
          assertMaintenanceEnabled();
          return reconcileRecurringWeeklyBatch(slotId, PROFILE);
        },
      });
      requireState(
        collection.status === "complete" && collection.slotId,
        collection.blocker ?? "weekly_collection_blocked",
      );
      if (collection.plan?.monthly) {
        monthly = {
          deferred: collection.plan.monthly.deferred.length,
          balanceAfter:
            collection.snapshot?.policy.balanceAfter ??
            collection.unspentBalance,
          actualChargedCredits:
            collection.snapshot?.policy.actualChargedCredits,
        };
      }
      if (collection.plan?.monthly?.deferred.length)
        incidents.push({
          code: "monthly_queue_deferred",
          action: "check_budget",
        });
      if (
        collection.plan?.monthly &&
        monthly?.balanceAfter !== undefined &&
        monthly.balanceAfter <= collection.plan.monthly.reserveCredits
      )
        incidents.push({
          code: "monthly_balance_exhausted",
          action: "balance_exhausted",
        });
      if (collection.plan?.scope.review.length)
        incidents.push({
          code: "monthly_identity_review",
          action: "review_changes",
        });
      // 核账一旦完成就先通知。后续资料筛选、写入、打包或发布异常也保留已投递结果。
      await deliver();
      if (monthly && collection.plan && collection.snapshot) {
        assertMaintenanceEnabled();
        const { saveMonthlyProfileReview } =
          await import("./monthlyProfiles.ts");
        monthly.profileReview = await saveMonthlyProfileReview(
          STATE,
          collection.plan,
          collection.snapshot,
        );
        if (
          monthly.profileReview.count &&
          !incidents.some((item) => item.action === "review_changes")
        ) {
          incidents.push({
            code: "monthly_profile_review",
            action: "review_changes",
          });
          await deliver();
        }
      }
      const { runWeeklyRuntimeApplication } =
        await import("../src/weeklyRuntimeApplication.ts");
      assertMaintenanceEnabled();
      const application = await runWeeklyRuntimeApplication({
        slotId: collection.slotId,
        apply: true,
      });
      requireState(
        application.status === "complete",
        application.blocker ?? "weekly_application_blocked",
      );
      changed = application.changed === true;
      requireState(
        application.slotId === collection.slotId &&
          application.publicWrites === (changed ? 1 : 0) &&
          application.changed === changed,
        "weekly_application_unconfirmed",
      );
      if (changed) {
        requireState(
          application.beforeSha256 &&
            application.outputSha256 &&
            !application.reused,
          "weekly_unsigned_change",
        );
        signed = {
          runId,
          path: "data/follower-observations.v2.json",
          beforeSha256: application.beforeSha256,
          afterSha256: application.outputSha256,
        };
      }
      result = {
        collection: {
          slotId: collection.slotId,
          requests: collection.requests,
          cachedBatches: collection.cachedBatches,
          reused: collection.reused,
          reconciledBatches: collection.reconciledBatches,
          actualChargedCredits:
            collection.snapshot?.policy.actualChargedCredits,
          balanceAfter: collection.snapshot?.policy.balanceAfter,
          deferred: collection.plan?.monthly?.deferred ?? [],
          current: collection.plan?.monthly?.current.length ?? 0,
          review: collection.plan?.scope.review ?? [],
        },
        application,
      };
      if (
        application.review.some(
          (item) =>
            item.reason === "provider_profile_unavailable_preserve_previous",
        )
      )
        incidents.push({
          code: "weekly_accounts_skipped",
          source: "weekly",
          action: "accounts_skipped",
        });
      if (
        !incidents.some((item) => item.action === "review_changes") &&
        application.review.some(
          (item) =>
            item.reason !== "provider_profile_unavailable_preserve_previous",
        )
      )
        incidents.push({
          code: "weekly_changes_need_review",
          source: "weekly",
          action: "review_changes",
        });
    }
    await deliver();
    requireState(changed === !!signed, "publication_missing_signature");
    const publication = await preparePublication({
      ...roots,
      expectedHead,
      signed,
    });
    requireState(
      publication.changed === changed,
      "publication_result_mismatch",
    );
    const receipt = {
      schemaVersion: "idol-server-run-v1",
      runId,
      status: "complete",
      changed,
      result,
      publication,
      notificationFailures,
      notices,
      ...(monthly ? { monthly } : {}),
      finishedAt: new Date().toISOString(),
    };
    if (recovery)
      await completeWeeklyRunRecovery(
        STATE,
        runId,
        recovery.expectedReceiptSha256,
        receipt,
      );
    else await writeOnce(resolve(folder, "receipt.json"), receipt);
    return {
      runId,
      status: changed ? "awaiting_publication" : "complete",
      changed,
      incidents: incidents.length,
    };
  } catch (error) {
    const code = safeFailure(error);
    if (signed && result && code.startsWith("publication_capacity_")) {
      const { deferPublication, isPublicationCapacity } =
        await import("./publicationCapacity.ts");
      if (isPublicationCapacity(code)) {
        // 不写“已完成”，也不覆盖原有恢复回执。待办只允许重走同一份已签收结果的发布。
        incidents.push({ code, action: "resolve_capacity" });
        await deliver().catch(() => {
          console.error(
            JSON.stringify({ notification: "blocked", cause: code }),
          );
        });
        try {
          const ticketSha256 = await deferPublication(roots, {
            signed,
            result,
            code,
            expectedHead,
            notificationFailures,
            notices,
            monthly,
            recovery,
          });
          console.error(
            JSON.stringify({
              status: "blocked",
              runId,
              code,
              ticketSha256,
              action: "resume_publication_only",
            }),
          );
        } catch (ticketError) {
          console.error(
            JSON.stringify({
              failure: "capacity_ticket_failed",
              code: safeFailure(ticketError),
              cause: code,
            }),
          );
        }
        throw new Error(code, { cause: error });
      }
    }
    const failure = {
      schemaVersion: "idol-server-run-v1",
      runId,
      status: "blocked",
      code,
      notificationFailures,
      notices,
      ...(monthly ? { monthly } : {}),
      finishedAt: new Date().toISOString(),
    };
    try {
      if (recovery) {
        const { blockWeeklyRunRecovery } =
          await import("./weeklyRunRecovery.ts");
        await blockWeeklyRunRecovery(
          STATE,
          runId,
          recovery.expectedReceiptSha256,
          failure,
        );
      } else await writeOnce(resolve(folder, "receipt.json"), failure);
    } catch (receiptError) {
      console.error(
        JSON.stringify({
          failure: "receipt_write_failed",
          code: safeFailure(receiptError),
          cause: code,
        }),
      );
    }
    await notify({
      runId,
      kind: "service",
      code: "maintenance_failed",
      source: kind,
      action: "inspect_logs",
    }).catch(() =>
      console.error(
        JSON.stringify({
          notification: "blocked",
          code: "notification_delivery_failed",
        }),
      ),
    );
    throw new Error(code, { cause: error });
  }
}

async function main() {
  const command = process.argv[2];
  const control = readMaintenanceControl();
  if (control.paused) {
    if (command === "health" || command === "service-failure") {
      // 暂停时只报告控制状态，不升级周更、不联网、不通知、不创建状态目录。
      console.log(
        JSON.stringify({
          status: "paused",
          code: control.code,
          checkedAt: new Date().toISOString(),
        }),
      );
      return;
    }
    throw new Error(control.code);
  }
  await privateDirectory(STATE);
  if (command === "resume-publication" || command === "prepare-discovery") {
    requireState(process.argv.length === 6, "publication_capacity_arguments");
    const { readMonthlyPolicy } = await import("./maintenanceControl.ts");
    let disabled = false;
    try {
      readMonthlyPolicy();
    } catch (error) {
      if (safeFailure(error) !== "monthly_budget_disabled") throw error;
      disabled = true;
    }
    requireState(disabled, "publication_resume_requires_zero_budget");
    const { preparePublication } = await import("./publisher.ts");
    const [, , , runId, approvalSha256, expectedHead] = process.argv;
    const roots = { stageRoot: STAGE, repoRoot: REPO, stateRoot: STATE, runId };
    if (command === "prepare-discovery") {
      requireState(
        !(await outstandingPublication()),
        "publication_unconfirmed",
      );
      const { prepareDiscoveryPublication } =
        await import("./discoveryPublication.ts");
      console.log(
        JSON.stringify(
          await prepareDiscoveryPublication(
            roots,
            approvalSha256,
            expectedHead,
            preparePublication,
          ),
        ),
      );
      return;
    }
    // 已有非容量失败回执的同日补录只能走原件核准，不能借用容量票。
    if (
      /^server-discovery-bootstrap-\d{4}-\d{2}-\d{2}$/u.test(runId) &&
      (await readOptional(resolve(STATE, "runs", runId, "receipt.json")))
    ) {
      const { resumeDiscoveryNpmPublication } =
        await import("./discoveryPublication.ts");
      console.log(
        JSON.stringify(
          await resumeDiscoveryNpmPublication(
            roots,
            approvalSha256,
            expectedHead,
            preparePublication,
          ),
        ),
      );
      return;
    }
    const { resumePublication } = await import("./publicationCapacity.ts");
    console.log(
      JSON.stringify(
        await resumePublication(
          roots,
          approvalSha256,
          expectedHead,
          preparePublication,
        ),
      ),
    );
    return;
  }
  if (command === "publish-result") {
    const { consumePublication } = await import("./publicationReceipt.ts");
    console.log(
      JSON.stringify(
        await consumePublication(
          STATE,
          "/srv/china-underground-idol/maintenance-receipts",
        ),
      ),
    );
    return;
  }
  if (command === "service-failure") {
    if (serviceFailed)
      await notify({
        runId: `service-${day()}`,
        kind: "service",
        code: "maintenance_failed",
        source: process.argv[3] ?? "maintenance",
        action: "inspect_logs",
      });
    return;
  }
  requireState(
    ["daily", "weekly", "health"].includes(command),
    "unknown_maintenance_command",
  );
  console.log(
    JSON.stringify(
      command === "health"
        ? await health()
        : await maintenance(command as "daily" | "weekly"),
    ),
  );
}

main().catch(async (error: unknown) => {
  const code = safeFailure(error);
  console.error(JSON.stringify({ status: "blocked", code }));
  process.exitCode = 1;
});
