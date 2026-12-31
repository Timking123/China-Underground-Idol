import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { readStageFile } from "../src/pipeline.ts";
import { encode, isTimestamp, sha256 } from "../src/sourceCapture.ts";
import { object, requireState } from "../src/sourceRegistry.ts";
import {
  weeklyObjectHash,
  type WeeklyRawResponse,
} from "../src/weeklyContract.ts";
import { extractRecurringPartialProfiles } from "../src/weeklyReconciliation.ts";
import type { WeeklySnapshot } from "../src/weeklyRuntime.ts";
import { WEEKLY_STAGE, type WeeklyPlan } from "../src/weeklyScope.ts";
import { privateDirectory, readOptional, writeOnce } from "./state.ts";
import { readWeeklyRunReceipt } from "./weeklyRunRecovery.ts";

const schemaVersion = "idol-monthly-profile-review-v1";
const hash = /^[a-f0-9]{64}$/u;
const slot = /^scheduled-\d{4}-\d{2}-01$/u;
type Field = "nickname" | "avatar" | "bio" | "statusEvidence";
type Fingerprints = Partial<Record<Field, string>>;
interface ProfileRecord {
  id: string;
  identitySha256: string;
  observedAt: string;
  requestKey: string;
  responseSha256: string;
  rowIndex: number;
  fields: Fingerprints;
}
interface Prior {
  slotId: string;
  record: ProfileRecord;
}

// 只取已核账用户对象的公开字段。status 是一条微博，不能据此推断团体状态。
function fingerprints(row: Record<string, unknown>) {
  const fields: Fingerprints = {};
  const name =
    typeof row.screen_name === "string" ? row.screen_name.trim() : "";
  const bio =
    typeof row.description === "string" ? row.description.trim() : null;
  if (name) fields.nickname = sha256(name);
  if (bio !== null) fields.bio = sha256(bio);
  const avatar = [row.avatar_hd, row.avatar_large, row.profile_image_url].find(
    (value): value is string =>
      typeof value === "string" && /^https:\/\/[^\s]+$/u.test(value),
  );
  // 只做文本比对，忽略易变参数，不下载图片，不把 URL 或签名写入队列。
  if (avatar) fields.avatar = sha256(avatar.split(/[?#]/u)[0]);
  const cues = [
    ...new Set(
      (name + " " + (bio ?? "")).match(
        /解散|休止|暂停活动|停止活动|结束活动|恢复活动|筹备中|初披露|新体制|再始动|活動休止|活動終了/gu,
      ) ?? [],
    ),
  ].sort();
  if (cues.length || (name && bio !== null))
    fields.statusEvidence = sha256(encode(cues));
  return fields;
}

/** 私有队列只记档案号、字段摘要及可定位的响应证据，绝不发布正文或变更身份。 */
export async function buildMonthlyProfileReview(
  plan: WeeklyPlan,
  snapshot: WeeklySnapshot,
  prior: ReadonlyMap<string, Prior>,
  readEvidence: (relative: string) => Promise<Buffer>,
) {
  const slotId = plan.slot.id;
  requireState(
    plan.monthly &&
      slot.test(slotId) &&
      snapshot.slotId === slotId &&
      snapshot.complete &&
      snapshot.planSha256 === weeklyObjectHash(plan) &&
      snapshot.policy.actualChargedCredits !== null &&
      snapshot.policy.automaticPublishing === false &&
      snapshot.responseReferences.length === plan.batches.length,
    "monthly_review_unsettled",
  );
  const candidates = new Map(
    snapshot.candidates.map((item) => [item.uid, item]),
  );
  const targets = new Map(plan.scope.targets.map((item) => [item.uid, item]));
  const records: ProfileRecord[] = [];
  const pending: {
    id: string;
    field: Field;
    reason: "first" | "changed";
    priorSlot: string | null;
  }[] = [];
  for (const batch of plan.batches) {
    const ref = snapshot.responseReferences.find(
      (item) => item.requestKey === batch.key,
    );
    requireState(
      hash.test(batch.key) &&
        ref &&
        hash.test(ref.reconciliationSha256 ?? "") &&
        hash.test(ref.responseSha256),
      "monthly_review_batch_unsigned",
    );
    const relative = `runs/weekly-responses/${slotId}-${batch.key.slice(0, 16)}/files/response.json`;
    const bytes = await readEvidence(relative);
    requireState(
      sha256(bytes) === ref.responseSha256,
      "monthly_review_evidence_changed",
    );
    const raw = JSON.parse(bytes.toString("utf8")) as WeeklyRawResponse;
    const parsed = extractRecurringPartialProfiles(raw, batch.uids);
    const users = (
      JSON.parse(raw.stdout) as { users: Record<string, unknown>[] }
    ).users;
    for (const profile of parsed.profiles) {
      const candidate = candidates.get(profile.uid);
      const target = targets.get(profile.uid);
      requireState(
        candidate &&
          target &&
          /^g\d{3,8}$/u.test(target.id) &&
          target.id === candidate.id &&
          batch.groupIds[batch.uids.indexOf(profile.uid)] === target.id &&
          candidate.requestKey === batch.key &&
          candidate.responseSha256 === ref.responseSha256 &&
          candidate.responsePath === relative &&
          isTimestamp(candidate.followersObservedAt) &&
          candidate.followersValue === profile.followersValue &&
          candidate.displayNameCandidate === profile.displayName,
        "monthly_review_candidate_mismatch",
      );
      candidates.delete(profile.uid);
      const rowIndex = users.findIndex(
        (row) => String(row.idstr ?? row.uid ?? row.id) === profile.uid,
      );
      requireState(rowIndex >= 0, "monthly_review_missing_root_profile");
      const fields = fingerprints(users[rowIndex]);
      const identitySha256 = sha256(encode([target.id, target.uid]));
      const previous = prior.get(identitySha256);
      records.push({
        id: target.id,
        identitySha256,
        observedAt: candidate.followersObservedAt,
        requestKey: batch.key,
        responseSha256: ref.responseSha256,
        rowIndex,
        fields,
      });
      for (const field of Object.keys(fields) as Field[]) {
        const before = previous?.record.fields[field];
        if (before === fields[field]) continue;
        if (
          !before &&
          ((field === "nickname" &&
            fields[field] ===
              sha256((target.handle ?? target.name).replace(/^@/u, ""))) ||
            (field === "bio" && fields[field] === sha256("")) ||
            (field === "statusEvidence" &&
              fields[field] === sha256(encode([]))))
        )
          continue;
        pending.push({
          id: target.id,
          field,
          reason: before ? "changed" : "first",
          priorSlot: previous?.slotId ?? null,
        });
      }
    }
  }
  requireState(
    !candidates.size && records.length === snapshot.candidates.length,
    "monthly_review_incomplete",
  );
  return {
    schemaVersion,
    slotId,
    planSha256: snapshot.planSha256,
    candidateOnly: true,
    automaticPublishing: false,
    records,
    pending,
  };
}

type Review = Awaited<ReturnType<typeof buildMonthlyProfileReview>>;

/** 回查先按运行回执核对候选原件。发布失败也保留当时已经签收的资料。 */
export async function readMonthlyProfileReview(
  stateRoot: string,
  slotId: string,
  completedOnly = false,
  now = new Date(),
): Promise<Review> {
  requireState(slot.test(slotId), "monthly_review_invalid_slot");
  const receipt = await readWeeklyRunReceipt(
    stateRoot,
    slotId.replace("scheduled-", "weekly-"),
    now,
  );
  const summary = object(receipt?.monthly)
    ? receipt.monthly.profileReview
    : null;
  const bytes = await readStageFile(
    stateRoot,
    `monthly-profile-review/${slotId}.json`,
    1024 * 1024,
  );
  requireState(
    (!completedOnly || receipt?.status === "complete") &&
      object(summary) &&
      sha256(bytes) === summary.sha256,
    "monthly_review_prior_mismatch",
  );
  const review = JSON.parse(bytes.toString("utf8")) as Review;
  requireState(
    review.schemaVersion === schemaVersion &&
      review.slotId === slotId &&
      review.candidateOnly === true &&
      review.automaticPublishing === false &&
      typeof review.planSha256 === "string" &&
      hash.test(review.planSha256) &&
      Array.isArray(review.records) &&
      Array.isArray(review.pending) &&
      review.pending.length === summary.count,
    "monthly_review_prior_mismatch",
  );
  return review;
}

/** 一份回执只能签收同代、同计划、同响应的队列，不能拿别的月份或同号上一代顶替。 */
export function assertMonthlyReviewSnapshot(
  review: Review,
  snapshot: Record<string, unknown>,
) {
  requireState(
    snapshot.slotId === review.slotId &&
      snapshot.planSha256 === review.planSha256 &&
      Array.isArray(snapshot.candidates) &&
      snapshot.candidates.length === review.records.length,
    "monthly_review_snapshot_mismatch",
  );
  const expected = new Map(snapshot.candidates.map((row) => [row.id, row]));
  for (const record of review.records) {
    const candidate = expected.get(record.id);
    requireState(
      candidate &&
        record.identitySha256 ===
          sha256(encode([candidate.id, candidate.uid])) &&
        record.observedAt === candidate.followersObservedAt &&
        record.requestKey === candidate.requestKey &&
        record.responseSha256 === candidate.responseSha256,
      "monthly_review_snapshot_mismatch",
    );
    expected.delete(record.id);
  }
  requireState(!expected.size, "monthly_review_snapshot_mismatch");
}

export async function persistMonthlyProfileReview(
  stateRoot: string,
  review: Review,
) {
  requireState(slot.test(review.slotId), "monthly_review_invalid_slot");
  const destination = resolve(
    stateRoot,
    "monthly-profile-review",
    review.slotId + ".json",
  );
  const existing = await readOptional(destination);
  if (!existing) await writeOnce(destination, review);
  const bytes = await readStageFile(
    stateRoot,
    `monthly-profile-review/${review.slotId}.json`,
    1024 * 1024,
  );
  requireState(
    bytes.equals(Buffer.from(encode(review))),
    "monthly_review_receipt_mismatch",
  );
  return { count: review.pending.length, sha256: sha256(bytes) };
}

/** 仅复用旧响应。由运行入口在维护锁内调用，历史队列按原完成回执验签，重复运行只认相同字节。 */
export async function saveMonthlyProfileReview(
  stateRoot: string,
  plan: WeeklyPlan,
  snapshot: WeeklySnapshot,
) {
  const folder = resolve(stateRoot, "monthly-profile-review");
  await privateDirectory(folder);
  const prior = new Map<string, Prior>();
  for (const file of (await readdir(folder)).sort().reverse()) {
    const slotId = file.slice(0, -5);
    requireState(
      slot.test(slotId) && file === slotId + ".json",
      "monthly_review_invalid_filename",
    );
    if (slotId >= plan.slot.id) continue;
    const previous = await readMonthlyProfileReview(stateRoot, slotId, true);
    for (const record of previous.records) {
      if (!prior.has(record.identitySha256))
        prior.set(record.identitySha256, { slotId, record });
    }
  }
  const review = await buildMonthlyProfileReview(
    plan,
    snapshot,
    prior,
    (path) =>
      readStageFile(
        resolve(WEEKLY_STAGE, "private/weekly-runtime"),
        path,
        16 * 1024 * 1024,
      ),
  );
  return persistMonthlyProfileReview(stateRoot, review);
}
