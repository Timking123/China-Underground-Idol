import { readStageFile } from "../src/pipeline.ts";
import { sha256 } from "../src/sourceCapture.ts";
import { requireState } from "../src/sourceRegistry.ts";
import { WEEKLY_STAGE } from "../src/weeklyScope.ts";
import { readMonthlyProfileReview } from "./monthlyProfiles.ts";
import { safeFailure } from "./state.ts";

// 仅核对当月已归档原件与回执，输出可定位字段，不输出账号、图片链接及正文。
async function inspect() {
  const slotId = process.argv[2];
  requireState(process.argv.length === 3, "monthly_review_invalid_slot");
  const review = await readMonthlyProfileReview(
    "/srv/china-underground-idol/maintenance/state",
    slotId,
  );
  const checked = new Map<string, string>();
  const changes = [];
  for (const field of review.pending) {
    const row = review.records.find((record) => record.id === field.id);
    requireState(
      row && /^[a-f0-9]{64}$/u.test(row.requestKey),
      "monthly_review_candidate_mismatch",
    );
    const batch = slotId + "-" + row.requestKey.slice(0, 16);
    if (!checked.has(batch)) {
      const bytes = await readStageFile(
        WEEKLY_STAGE,
        `private/weekly-runtime/runs/weekly-responses/${batch}/files/response.json`,
        16 * 1024 * 1024,
      );
      checked.set(batch, sha256(bytes));
    }
    requireState(
      checked.get(batch) === row.responseSha256,
      "monthly_review_evidence_changed",
    );
    changes.push({
      ...field,
      observedAt: row.observedAt,
      batch,
      rowIndex: row.rowIndex,
    });
  }
  console.log(JSON.stringify({ slotId, candidateOnly: true, changes }));
}
inspect().catch((error: unknown) => {
  console.error(
    JSON.stringify({ status: "blocked", code: safeFailure(error) }),
  );
  process.exitCode = 1;
});
