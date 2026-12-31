import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { isTimestamp, encode, sha256 } from "../src/sourceCapture.ts";
import { requireState, object } from "../src/sourceRegistry.ts";
import { readOptional, writeOnce } from "./state.ts";
import type { PublicationOptions, SignedUpdate } from "./publisher.ts";

const allowed = /^publication_capacity_(entries|bytes|file|manifest|vault)$/u;
const hash = /^[0-9a-f]{64}$/u;
const validId =
  /^(?:shows|weekly|server-discovery-bootstrap)-\d{4}-\d\d-\d\d$/u;

/** 只识别既有容量门的准确错误，不向回执或通知透传命令输出。 */
export function publicationCapacityCode(error: unknown) {
  if (!object(error) || typeof error.stderr !== "string") return null;
  for (const line of error.stderr.split(/\r?\n/u)) {
    if (line === "Error: 发布清单超过 10000 项")
      return "publication_capacity_entries";
    if (line === "Error: 发布单文件字节数无效或超限")
      return "publication_capacity_file";
    if (line === "Error: 发布清单过大") return "publication_capacity_manifest";
    if (line === "Error: 紧凑候选含清单必须小于 60 MB")
      return "publication_capacity_vault";
    if (line.startsWith("Error: 发布容量超限，停止写入。发布包 "))
      return "publication_capacity_bytes";
  }
  return null;
}
export function isPublicationCapacity(code: string) {
  return allowed.test(code);
}

type Roots = Pick<
  PublicationOptions,
  "runId" | "stageRoot" | "stateRoot" | "repoRoot"
>;
function files(state: string, id: string) {
  requireState(validId.test(id), "publication_capacity_run_id");
  const folder = resolve(state, "publish", "capacity", id);
  return {
    ticket: resolve(folder, "blocked.json"),
    sent: resolve(folder, "prepared.json"),
    guard: resolve(state, "publish/preparing.json"),
    pending: resolve(state, "publish/pending.json"),
    attempt: resolve(state, "runs", id, "attempt.json"),
    receipt: resolve(state, "runs", id, "receipt.json"),
  };
}
async function document(file: string) {
  const data = await readOptional(file);
  requireState(object(data), "publication_capacity_missing_record");
  const raw = await readFile(file);
  requireState(
    encode(data) === encode(JSON.parse(raw.toString("utf8"))),
    "publication_capacity_record_drift",
  );
  return { data, digest: sha256(raw) };
}

interface Ticket {
  signed: SignedUpdate;
  code: string;
  expectedHead: string;
  result: unknown;
  monthly?: unknown;
  notices: unknown[];
  notificationFailures: unknown[];
  recovery?: { runId: string; expectedReceiptSha256: string };
}

// 签收校验只在服务器物化后的目录中加载。纯检查公开包的编辑工具没有私有站点目录。
export async function checkDiscoveryPublication(
  options: PublicationOptions,
  now: Date,
  ticketResult?: unknown,
) {
  const entry = new URL("./discoveryPublication.ts", import.meta.url);
  const verifier: typeof import("./discoveryPublication.ts") = await import(
    entry.href
  );
  await verifier.assertDiscoveryPublication(options, now, ticketResult);
}

async function checkDiscoveryTicket(roots: Roots, ticket: Ticket) {
  if (!roots.runId.startsWith("server-discovery-bootstrap-")) return;
  requireState(
    ticket.recovery === undefined &&
      ticket.monthly === undefined &&
      object(ticket.result) &&
      ticket.signed.path === "data/events.v1.json",
    "publication_capacity_discovery_ticket",
  );
  await checkDiscoveryPublication(
    { ...roots, signed: ticket.signed, expectedHead: ticket.expectedHead },
    new Date(),
    ticket.result,
  );
}

/** 仅在容量门确定失败之后保留已签收的业务结果。原 attempt 未闭合，常规轮次不得越过。 */
export async function deferPublication(roots: Roots, ticket: Ticket) {
  const p = files(roots.stateRoot, roots.runId);
  const guard = await document(p.guard),
    attempt = await document(p.attempt);
  requireState(
    isPublicationCapacity(ticket.code) &&
      ticket.signed.runId === roots.runId &&
      guard.data.schemaVersion === "idol-publication-preparing-v1" &&
      guard.data.runId === roots.runId &&
      guard.data.baseSha === ticket.expectedHead &&
      guard.data.repoRoot === roots.repoRoot &&
      isTimestamp(guard.data.recordedAt) &&
      attempt.data.runId === roots.runId &&
      !(await readOptional(p.pending)),
    "publication_capacity_preimage",
  );
  await checkDiscoveryTicket(roots, ticket);
  const value = {
    schemaVersion: "idol-publication-capacity-v1",
    status: "blocked",
    runId: roots.runId,
    attemptSha256: attempt.digest,
    preparationSha256: guard.digest,
    recordedAt: guard.data.recordedAt,
    ...ticket,
  };
  await writeOnce(p.ticket, value);
  return sha256(encode(value));
}

type Prepare = (
  options: PublicationOptions,
) => Promise<{ changed: boolean; requestPath?: string }>;
/** 显式复核后仅重走原发布器，不调用采集、余额、价格或计费模块。 */
export async function resumePublication(
  roots: Roots,
  ticketSha256: string,
  expectedHead: string,
  prepare: Prepare,
) {
  const p = files(roots.stateRoot, roots.runId);
  const original = await document(p.ticket);
  const ticket = original.data;
  requireState(
    hash.test(ticketSha256) &&
      original.digest === ticketSha256 &&
      ticket.schemaVersion === "idol-publication-capacity-v1" &&
      ticket.status === "blocked" &&
      ticket.runId === roots.runId &&
      typeof ticket.code === "string" &&
      allowed.test(ticket.code) &&
      typeof ticket.expectedHead === "string" &&
      /^[0-9a-f]{40}$/u.test(ticket.expectedHead) &&
      /^[0-9a-f]{40}$/u.test(expectedHead) &&
      isTimestamp(ticket.recordedAt) &&
      object(ticket.signed) &&
      ticket.signed.runId === roots.runId &&
      typeof ticket.preparationSha256 === "string" &&
      ticket.preparationSha256 === (await document(p.guard)).digest &&
      ticket.attemptSha256 === (await document(p.attempt)).digest &&
      !(await readOptional(p.pending)) &&
      !(await readOptional(p.sent)),
    "publication_capacity_ticket_mismatch",
  );
  await checkDiscoveryTicket(roots, ticket as unknown as Ticket);
  if (object(ticket.recovery))
    requireState(
      ticket.recovery.expectedReceiptSha256 ===
        (await document(p.receipt)).digest,
      "publication_capacity_recovery_mismatch",
    );
  else
    requireState(
      !(await readOptional(p.receipt)),
      "publication_capacity_already_finished",
    );
  if (roots.runId.startsWith("weekly-")) {
    const slot = roots.runId.replace(/^weekly-/u, "scheduled-");
    const review = await document(
      resolve(roots.stateRoot, "monthly-profile-review", slot + ".json"),
    );
    requireState(
      object(ticket.monthly) &&
        object(ticket.monthly.profileReview) &&
        ticket.monthly.profileReview.sha256 === review.digest &&
        review.data.slotId === slot,
      "publication_capacity_review_mismatch",
    );
  }
  const result = await prepare({
    ...roots,
    expectedHead,
    signed: ticket.signed as unknown as SignedUpdate,
    resume: {
      originalHead: ticket.expectedHead,
      preparationSha256: ticket.preparationSha256,
      recordedAt: ticket.recordedAt,
    },
  });
  requireState(
    result.changed && result.requestPath === p.pending,
    "publication_capacity_preparation_failed",
  );
  const request = await document(p.pending);
  requireState(
    request.data.runId === roots.runId && request.data.baseSha === expectedHead,
    "publication_capacity_request_mismatch",
  );
  await writeOnce(p.sent, {
    runId: roots.runId,
    ticketSha256,
    requestSha256: request.digest,
    preparedAt: new Date().toISOString(),
  });
  return { status: "awaiting_publication", runId: roots.runId };
}

/** 由现有发布结果消费者在核实 root 的 published 回执后调用。失败不补成功回执。 */
export async function closeDeferredPublication(
  stateRoot: string,
  runId: unknown,
  requestSha256: string,
) {
  if (typeof runId !== "string" || !validId.test(runId)) return;
  const p = files(stateRoot, runId);
  const ticket = await readOptional(p.ticket);
  const sent = await readOptional(p.sent);
  if (!ticket && !sent) return;
  requireState(
    ticket &&
      sent &&
      sent.runId === runId &&
      sent.requestSha256 === requestSha256 &&
      sent.ticketSha256 === sha256(encode(ticket)) &&
      sent.ticketSha256 === (await document(p.ticket)).digest &&
      ticket.runId === runId &&
      ticket.attemptSha256 === (await document(p.attempt)).digest &&
      isTimestamp(sent.preparedAt),
    "publication_capacity_completion_mismatch",
  );
  if (runId.startsWith("server-discovery-bootstrap-"))
    requireState(
      ticket.recovery === undefined &&
        ticket.monthly === undefined &&
        object(ticket.signed) &&
        ticket.signed.runId === runId &&
        ticket.signed.path === "data/events.v1.json" &&
        object(ticket.result) &&
        ticket.result.runId === runId &&
        encode(ticket.result) ===
          encode((await document(p.attempt)).data.result),
      "publication_capacity_discovery_ticket",
    );
  const completed = {
    schemaVersion: "idol-server-run-v1",
    runId,
    status: "complete",
    changed: true,
    result: ticket.result,
    publication: {
      changed: true,
      requestSha256,
      capacityTicketSha256: sent.ticketSha256,
    },
    notificationFailures: ticket.notificationFailures,
    notices: ticket.notices,
    monthly: ticket.monthly,
    finishedAt: sent.preparedAt,
  };
  if (object(ticket.recovery)) {
    requireState(
      ticket.recovery.runId === runId &&
        typeof ticket.recovery.expectedReceiptSha256 === "string",
      "publication_capacity_recovery_mismatch",
    );
    // 月度恢复仅在物化的服务端调用，公开清单检查不装载业务运行树。
    const recovery = new URL("./weeklyRunRecovery.ts", import.meta.url);
    const {
      completeWeeklyRunRecovery,
    }: typeof import("./weeklyRunRecovery.ts") = await import(recovery.href);
    await completeWeeklyRunRecovery(
      stateRoot,
      runId,
      ticket.recovery.expectedReceiptSha256,
      completed,
    );
  } else {
    const prior = await readOptional(p.receipt);
    if (prior)
      requireState(
        encode(prior) === encode(completed),
        "publication_capacity_receipt_conflict",
      );
    else await writeOnce(p.receipt, completed);
  }
}
