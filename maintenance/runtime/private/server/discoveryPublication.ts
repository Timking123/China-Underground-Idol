import { resolve } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import {
  eventGroupIds,
  readCurrentReview,
} from "../../site/scripts/reviewedGroups.mjs";
import { prepareEventUpdate } from "../src/eventApplication.ts";
import { readStageFile, validateCaptureImport } from "../src/pipeline.ts";
import { createPipelineStore } from "../src/pipelineStore.ts";
import {
  encode,
  isTimestamp,
  sha256,
  type SourceCapture,
} from "../src/sourceCapture.ts";
import {
  object,
  requireState,
  validateSourceRegistry,
} from "../src/sourceRegistry.ts";
import {
  optionalState,
  pendingApplicationIntents,
  retainAggregationSnapshot,
} from "./discoveryBootstrap.ts";
import {
  deferPublication,
  isPublicationCapacity,
} from "./publicationCapacity.ts";
import type { PublicationOptions, preparePublication } from "./publisher.ts";
import { shanghaiDay } from "./schedule.ts";
import { readOptional, regularPath, safeFailure, writeOnce } from "./state.ts";

type Roots = Pick<
  PublicationOptions,
  "stageRoot" | "repoRoot" | "stateRoot" | "runId"
>;
const parse = (bytes: Buffer): unknown => JSON.parse(bytes.toString("utf8"));
const path = "data/events.v1.json";

function checkDay(runId: string, now: Date) {
  const day = shanghaiDay(now);
  requireState(
    runId === "server-discovery-bootstrap-" + day,
    "discovery_publication_day_mismatch",
  );
  return day;
}

// 只读取已完成的补录。在内存中重验原文、复核稿和应用结果，不再执行采集或应用。
async function confirmation(
  { stageRoot, stateRoot, runId }: Roots,
  approvedSha256: string,
  now: Date,
) {
  const day = checkDay(runId, now);
  const state = await createPipelineStore(stateRoot);
  const appliedBytes = await optionalState(
    state,
    `daily/applied/${runId}.json`,
  );
  requireState(appliedBytes, "discovery_publication_applied_missing");
  requireState(
    sha256(appliedBytes) === approvedSha256,
    "discovery_publication_not_approved",
  );
  const applied = parse(appliedBytes);
  const resultBytes = await state.readRegular(
    `discovery-bootstrap/${day}/result.json`,
  );
  const result = parse(resultBytes);
  const registry = validateSourceRegistry(
    parse(await readStageFile(stageRoot, "private/sources.v1.json")),
  );
  const registrySha256 = sha256(encode(registry));
  requireState(
    object(applied) &&
      isTimestamp(applied.appliedAt) &&
      shanghaiDay(new Date(applied.appliedAt)) === day &&
      Date.parse(applied.appliedAt) <= now.getTime() &&
      object(result) &&
      result.runId === runId &&
      result.registrySha256 === registrySha256 &&
      result.changed === true &&
      result.reused === false &&
      result.requests === 0 &&
      object(result.discovery) &&
      Array.isArray(result.pendingIntentIds) &&
      !result.pendingIntentIds.length &&
      !(await pendingApplicationIntents(state)).pending.length,
    "discovery_publication_result_mismatch",
  );
  const intent = await state.readRun("daily-application-intents", runId);
  const store = await createPipelineStore(resolve(stageRoot, "private/store"));
  const archived = await store.readRun("activities", runId);
  requireState(
    intent.status === "complete" &&
      intent.intentSha256 === applied.intentSha256 &&
      object(intent.metadata) &&
      intent.metadata.day === day &&
      intent.metadata.registrySha256 === registrySha256 &&
      intent.metadata.schemaVersion === "server-daily-application-intent-v2" &&
      archived.status === "complete" &&
      object(archived.metadata) &&
      archived.metadata.registrySha256 === registrySha256,
    "discovery_publication_archive_mismatch",
  );
  const baseline = intent.files["baseline.json"];
  const beforeSha256 = sha256(baseline);
  const proposal = parse(intent.files["intent.json"]);
  const draftBytes = archived.files["draft.json"];
  const draft = parse(draftBytes);
  requireState(
    intent.metadata.baselineSha256 === beforeSha256 &&
      object(proposal) &&
      proposal.schemaVersion === intent.metadata.schemaVersion &&
      object(draft) &&
      draft.reviewedBy === "server-archived-discovery-bootstrap" &&
      draft.reviewedAt === applied.appliedAt &&
      Array.isArray(draft.changes) &&
      draft.changes.length === result.discovery.created &&
      draft.changes.every(
        (change) => object(change) && change.action === "create",
      ) &&
      encode(proposal.changes) === encode(draft.changes) &&
      intent.files["changes.json"].equals(Buffer.from(encode([]))),
    "discovery_publication_draft_mismatch",
  );
  const at = new Date(applied.appliedAt);
  const captures = parse(archived.files["captures.json"]) as SourceCapture[];
  const input = validateCaptureImport(
    {
      schemaVersion: "idol-capture-import-v1",
      captures,
      proofs: captures.map(({ captureId }) => {
        const bytes = archived.files[`proofs/${captureId}.json`];
        return {
          captureId,
          sha256: sha256(bytes),
          bytesBase64: bytes.toString("base64"),
        };
      }),
      snapshots: captures.flatMap((capture) =>
        retainAggregationSnapshot(capture, at),
      ),
      mappings: [],
      draft,
    },
    registry,
    at,
  );
  requireState(
    archived.metadata.inputSha256 === sha256(encode(input)) &&
      registry.sources.some(
        (source) => source.id === "weibo-board" && source.state === "pilot",
      ) &&
      captures.every(
        (capture) =>
          capture.registryId === "weibo-board" &&
          capture.source.kind === "aggregator" &&
          capture.source.completeness === "complete" &&
          capture.selection?.complete === true &&
          shanghaiDay(new Date(capture.source.observedAt)) === day,
      ),
    "discovery_publication_source_mismatch",
  );
  const draftHash = sha256(draftBytes);
  const applicationId = runId + "-" + draftHash.slice(0, 20);
  const plan = await store.readRun("application-plans", applicationId);
  const application = await store.readRun("applications", applicationId);
  const afterSha256 = sha256(await readStageFile(stageRoot, "site/" + path));
  const groups = await readStageFile(stageRoot, "site/data.js");
  const site = await createPipelineStore(resolve(stageRoot, "site"));
  const reviewHash = async (name: string) => {
    const bytes = await optionalState(site, "data/" + name);
    return bytes && sha256(bytes);
  };
  const nation = await reviewHash("nation-reviewed.v1.json");
  requireState(
    applied.applicationId === applicationId &&
      applied.outputSha256 === afterSha256 &&
      beforeSha256 !== afterSha256 &&
      plan.status === "complete" &&
      object(plan.metadata) &&
      plan.metadata.runId === runId &&
      plan.metadata.baselineSha256 === beforeSha256 &&
      plan.metadata.groupSha256 === sha256(groups) &&
      plan.metadata.reviewSha256 === (await reviewHash("公开补充复核.json")) &&
      plan.metadata.nationSha256 === nation &&
      plan.metadata.geographySha256 ===
        (nation ? await reviewHash("geography/cities.v1.json") : null) &&
      plan.metadata.outputSha256 === afterSha256 &&
      plan.files["before.events.json"].equals(baseline) &&
      plan.files["reviewed-draft.json"].equals(draftBytes) &&
      sha256(plan.files["after.events.json"]) === afterSha256 &&
      application.status === "complete" &&
      object(application.metadata) &&
      application.metadata.outputSha256 === afterSha256,
    "discovery_publication_application_mismatch",
  );
  const receipt = parse(application.files["receipt.json"]);
  const reviewed = prepareEventUpdate(
    baseline,
    draft,
    captures,
    registry,
    eventGroupIds(
      groups.toString("utf8"),
      await readCurrentReview(resolve(stageRoot, "site")),
    ),
    at,
  );
  requireState(
    sha256(reviewed.bytes) === afterSha256 &&
      object(receipt) &&
      receipt.applicationId === applicationId &&
      receipt.runId === runId &&
      receipt.draftHash === draftHash &&
      receipt.outputSha256 === afterSha256 &&
      isTimestamp(receipt.appliedAt) &&
      shanghaiDay(new Date(receipt.appliedAt)) === day &&
      Date.parse(receipt.appliedAt) >= at.getTime() &&
      Date.parse(receipt.appliedAt) <= now.getTime() &&
      encode(receipt.changedIds) === encode(reviewed.changedIds),
    "discovery_publication_unsigned",
  );
  return {
    signed: { runId, path, beforeSha256, afterSha256 },
    result: {
      runId,
      changed: true,
      requests: 0,
      created: reviewed.changedIds.length,
      approvedSha256,
      applicationId,
      registrySha256,
      intentSha256: intent.intentSha256,
      archiveSha256: archived.intentSha256,
      resultSha256: sha256(resultBytes),
      planSha256: plan.intentSha256,
      applicationSha256: application.intentSha256,
    },
  };
}

async function present(file: string) {
  await regularPath(file, true);
  return lstat(file).catch((error) => {
    if (object(error) && error.code === "ENOENT") return null;
    throw error;
  });
}

// 限于尚未提交的 npm 失败。人工核准绑定原始三份字节以及本次获准的修复版本。
async function npmFailure(
  roots: Roots,
  approvalSha256: string,
  expectedHead: string,
  now: Date,
) {
  const { runId, stateRoot, repoRoot } = roots;
  const day = checkDay(runId, now);
  const publish = resolve(stateRoot, "publish");
  const error = "discovery_npm_retry_mismatch";
  requireState(
    /^[a-f0-9]{64}$/u.test(approvalSha256) &&
      /^[a-f0-9]{40}$/u.test(expectedHead) &&
      !(await present(resolve(publish, "pending.json"))) &&
      !(await present(resolve(publish, "verified", runId + ".json"))) &&
      !(await present(resolve(publish, "capacity", runId))),
    error,
  );
  const consumed = resolve(publish, "consumed");
  if (await present(consumed)) {
    for (const entry of await readdir(consumed)) {
      const previous = await readOptional(resolve(consumed, entry));
      requireState(previous && previous.runId !== runId, error);
    }
  }
  const read = (path: string) => readStageFile(stateRoot, path, 1024 * 1024);
  const attemptBytes = await read("runs/" + runId + "/attempt.json");
  const receiptBytes = await read("runs/" + runId + "/receipt.json");
  const preparation = await read("publish/preparing.json");
  const attempt = parse(attemptBytes);
  const failed = parse(receiptBytes);
  const guard = parse(preparation);
  const preparationSha256 = sha256(preparation);
  const approved = sha256(
    [
      "idol-discovery-npm-retry-v1",
      runId,
      sha256(attemptBytes),
      sha256(receiptBytes),
      preparationSha256,
      expectedHead,
      "",
    ].join("\n"),
  );
  requireState(
    approved === approvalSha256 &&
      object(attempt) &&
      object(attempt.result) &&
      typeof attempt.result.approvedSha256 === "string" &&
      typeof attempt.expectedHead === "string" &&
      /^[a-f0-9]{40}$/u.test(attempt.expectedHead) &&
      object(failed) &&
      object(guard) &&
      guard.schemaVersion === "idol-publication-preparing-v1" &&
      guard.runId === runId &&
      guard.repoRoot === repoRoot &&
      guard.baseSha === attempt.expectedHead &&
      isTimestamp(attempt.startedAt) &&
      isTimestamp(guard.recordedAt) &&
      isTimestamp(failed.finishedAt) &&
      shanghaiDay(new Date(attempt.startedAt)) === day &&
      Date.parse(attempt.startedAt) <= Date.parse(guard.recordedAt) &&
      Date.parse(guard.recordedAt) <= Date.parse(failed.finishedAt) &&
      Date.parse(failed.finishedAt) <= now.getTime() &&
      attemptBytes.equals(
        Buffer.from(
          encode({
            schemaVersion: "idol-server-attempt-v1",
            runId,
            kind: "discover-events",
            startedAt: attempt.startedAt,
            expectedHead: attempt.expectedHead,
            result: attempt.result,
          }),
        ),
      ) &&
      receiptBytes.equals(
        Buffer.from(
          encode({
            schemaVersion: "idol-server-run-v1",
            runId,
            result: attempt.result,
            notificationFailures: [],
            notices: [],
            status: "blocked",
            code: "publication_command_failed_npm",
            finishedAt: failed.finishedAt,
          }),
        ),
      ),
    error,
  );
  return {
    resume: {
      originalHead: attempt.expectedHead,
      preparationSha256,
      recordedAt: guard.recordedAt,
      discoveryNpmSha256: approvalSha256,
    },
    approvedSha256: attempt.result.approvedSha256,
    result: attempt.result,
  };
}

/** 仅重走签收后的发布。原失败回执永不覆盖，最终上线以原 root 发布和消费回执为准。 */
export async function resumeDiscoveryNpmPublication(
  roots: Roots,
  approvalSha256: string,
  expectedHead: string,
  prepare: typeof preparePublication,
) {
  const { stateRoot, runId } = roots;
  const now = new Date();
  checkDay(runId, now);
  const folder = resolve(stateRoot, "publish/discovery-npm", runId);
  requireState(!(await present(folder)), "discovery_npm_retry_used");
  const retry = await npmFailure(roots, approvalSha256, expectedHead, now);
  const { signed, result } = await confirmation(
    roots,
    retry.approvedSha256,
    now,
  );
  requireState(
    encode(result) === encode(retry.result),
    "discovery_publication_signature_mismatch",
  );
  const publication = await prepare({
    ...roots,
    signed,
    expectedHead,
    resume: retry.resume,
  });
  const pending = await readStageFile(
    stateRoot,
    "publish/pending.json",
    64_000,
  );
  const request = parse(pending);
  requireState(
    publication.changed &&
      publication.requestPath === resolve(stateRoot, "publish/pending.json") &&
      object(request) &&
      request.runId === runId &&
      request.baseSha === expectedHead &&
      sha256(await readStageFile(folder, "preparing.json")) ===
        retry.resume.preparationSha256,
    "discovery_npm_retry_pending_mismatch",
  );
  await writeOnce(resolve(folder, "prepared.json"), {
    schemaVersion: "idol-discovery-npm-prepared-v1",
    runId,
    approvalSha256,
    expectedHead,
    requestSha256: sha256(pending),
    preparedAt: new Date().toISOString(),
  });
  return { runId, status: "awaiting_publication", changed: true, requests: 0 };
}

// 首次准备、容量续发、已审 npm 续发和推送均复核同一张人工核准的应用回执。
export async function assertDiscoveryPublication(
  options: PublicationOptions,
  now: Date,
  ticketResult?: unknown,
) {
  const { stateRoot, runId, signed, expectedHead, resume } = options;
  const day = checkDay(runId, now);
  const folder = resolve(stateRoot, "runs", runId);
  const attempt = await readOptional(resolve(folder, "attempt.json"));
  const receipt = await readOptional(resolve(folder, "receipt.json"));
  const npmRetry = resume?.discoveryNpmSha256 !== undefined;
  requireState(
    signed &&
      signed.runId === runId &&
      signed.path === path &&
      expectedHead &&
      attempt?.schemaVersion === "idol-server-attempt-v1" &&
      attempt.kind === "discover-events" &&
      attempt.runId === runId &&
      isTimestamp(attempt.startedAt) &&
      shanghaiDay(new Date(attempt.startedAt)) === day &&
      Date.parse(attempt.startedAt) <= now.getTime() &&
      attempt.expectedHead === (resume?.originalHead ?? expectedHead) &&
      object(attempt.result) &&
      typeof attempt.result.approvedSha256 === "string" &&
      (npmRetry ? Boolean(receipt) : !receipt) &&
      !(await readOptional(
        resolve(stateRoot, "publish/verified", runId + ".json"),
      )),
    "discovery_publication_attempt_mismatch",
  );
  if (npmRetry) {
    const retry = await npmFailure(
      options,
      resume.discoveryNpmSha256!,
      expectedHead,
      now,
    );
    requireState(
      ticketResult === undefined &&
        encode(retry.resume) === encode(resume) &&
        encode(retry.result) === encode(attempt.result),
      "discovery_npm_retry_mismatch",
    );
  }
  const confirmed = await confirmation(
    options,
    attempt.result.approvedSha256,
    now,
  );
  requireState(
    encode(confirmed.signed) === encode(signed) &&
      encode(confirmed.result) === encode(attempt.result) &&
      (ticketResult === undefined ||
        encode(ticketResult) === encode(confirmed.result)),
    "discovery_publication_signature_mismatch",
  );
}

/** 只供维护锁内手动使用。零变化没有 applied，不启动发布，也不补写任何周期回执。 */
export async function prepareDiscoveryPublication(
  roots: Roots,
  approvedSha256: string,
  expectedHead: string,
  prepare: typeof preparePublication,
) {
  const { stateRoot, runId } = roots;
  const now = new Date();
  checkDay(runId, now);
  requireState(
    /^[0-9a-f]{64}$/u.test(approvedSha256) &&
      /^[0-9a-f]{40}$/u.test(expectedHead),
    "discovery_publication_approval_required",
  );
  const folder = resolve(stateRoot, "runs", runId);
  const receiptPath = resolve(folder, "receipt.json");
  requireState(
    !(await readOptional(resolve(folder, "attempt.json"))) &&
      !(await readOptional(receiptPath)) &&
      !(await readOptional(
        resolve(stateRoot, "publish/verified", runId + ".json"),
      )) &&
      !(await readOptional(
        resolve(stateRoot, "publish/capacity", runId, "blocked.json"),
      )),
    "discovery_publication_already_attempted",
  );
  const { signed, result } = await confirmation(roots, approvedSha256, now);
  await writeOnce(resolve(folder, "attempt.json"), {
    schemaVersion: "idol-server-attempt-v1",
    runId,
    kind: "discover-events",
    startedAt: now.toISOString(),
    expectedHead,
    result,
  });
  const receipt = {
    schemaVersion: "idol-server-run-v1",
    runId,
    result,
    notificationFailures: [],
    notices: [],
  };
  try {
    const publication = await prepare({ ...roots, signed, expectedHead });
    requireState(
      publication.changed &&
        publication.requestPath === resolve(stateRoot, "publish/pending.json"),
      "discovery_publication_result_mismatch",
    );
    await writeOnce(receiptPath, {
      ...receipt,
      status: "complete",
      changed: true,
      publication,
      finishedAt: new Date().toISOString(),
    });
    return {
      runId,
      status: "awaiting_publication",
      changed: true,
      requests: 0,
    };
  } catch (error) {
    const code = safeFailure(error);
    try {
      if (isPublicationCapacity(code)) {
        const ticketSha256 = await deferPublication(roots, {
          signed,
          result,
          code,
          expectedHead,
          notificationFailures: [],
          notices: [],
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
      } else {
        await writeOnce(receiptPath, {
          ...receipt,
          status: "blocked",
          code,
          finishedAt: new Date().toISOString(),
        });
      }
    } catch (receiptError) {
      console.error(
        JSON.stringify({
          failure: "discovery_publication_record_failed",
          cause: code,
          code: safeFailure(receiptError),
        }),
      );
    }
    throw error;
  }
}
