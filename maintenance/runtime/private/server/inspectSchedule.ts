import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile, lstat } from "node:fs/promises";
import {
  readMaintenanceControl,
  readMonthlyPolicy,
} from "./maintenanceControl.ts";
import {
  assertWeeklyApplicationReady,
  selectWeeklyRunId,
} from "./weeklyPreflight.ts";
import { readOptional, safeFailure } from "./state.ts";
import { requireState } from "../src/sourceRegistry.ts";
import { sha256 } from "../src/sourceCapture.ts";
import { showWeek, profileMonth } from "./schedule.ts";

// 在暂停窗口和全局维护锁内运行。无动态执行、通知、浏览器或业务请求。
async function inspect() {
  requireState(
    readMaintenanceControl().code === "maintenance_paused",
    "inspection_requires_pause",
  );
  const stage = fileURLToPath(new URL("../../", import.meta.url));
  const state = "/srv/china-underground-idol/maintenance/state";
  const now = new Date();
  for (const name of ["pending.json", "preparing.json", ".prepare.lock"]) {
    const stat = await lstat(resolve(state, "publish", name)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    });
    requireState(!stat, "publication_unconfirmed");
  }
  const selected = await selectWeeklyRunId(state, now);
  requireState(
    !(await readOptional(resolve(state, "runs", selected, "attempt.json"))) ||
      (await readOptional(resolve(state, "runs", selected, "receipt.json"))),
    "unfinished_run_requires_review",
  );
  const hash = sha256(
    await readFile(resolve(stage, "site/data/follower-observations.v2.json")),
  );
  let policy;
  try {
    policy = readMonthlyPolicy();
  } catch (error) {
    if (safeFailure(error) !== "monthly_budget_disabled") throw error;
    policy = safeFailure(error);
  }
  console.log(
    JSON.stringify({
      mode: "paused",
      candidateSha256: hash,
      week: showWeek(now),
      month: profileMonth(now).date,
      selected,
      policy,
    }),
  );
  await assertWeeklyApplicationReady(stage, state, now);
  console.log(JSON.stringify({ status: "application_ledger_verified" }));
}
inspect().catch((error: unknown) => {
  console.error(
    JSON.stringify({ status: "blocked", code: safeFailure(error) }),
  );
  process.exitCode = 1;
});
