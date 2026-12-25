import { readFile } from "node:fs/promises";
import type {
  Feedback,
  FeedbackInput,
  FeedbackStatus,
} from "../../src/admin/contracts.ts";
import { validateCatalog } from "../../src/catalog/model.ts";
import { validateEventDataset } from "../../src/events/model.ts";
import {
  manualReview,
  resolveField,
  reviewedCurrent,
  type FieldData,
  type FieldRef,
  type FieldReview,
} from "../../src/content/correction.ts";
import type { SiteFile } from "./security.ts";
import type { ConsoleStore } from "./store.ts";
import { editorialSha256 } from "./editorial.ts";
import { HttpError } from "./validation.ts";

type ResolveFile = (name: string) => Promise<SiteFile>;

/** 一次读取固定在同一发行目录。只解析构建器写出的 JSON，不执行资料脚本。 */
export async function correctionData(
  pin?: () => Promise<ResolveFile>,
): Promise<FieldData> {
  try {
    if (!pin) throw new Error();
    const resolve = await pin();
    async function read(name: string, limit: number) {
      const file = await resolve(name);
      if (file.size > limit) throw new Error();
      const bytes = await readFile(file.filename);
      if (
        bytes.length !== file.size ||
        (await resolve(name)).revision !== file.revision
      )
        throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    const [script, json] = await Promise.all([
      read("assets/groups-data.js", 8 * 1024 * 1024),
      read("data/events.v1.json", 4 * 1024 * 1024),
    ]);
    const match = /^\s*window\.IDOL_GROUPS_DATA\s*=\s*([\s\S]+?);?\s*$/u.exec(
      script,
    );
    if (!match) throw new Error();
    const catalog = validateCatalog(JSON.parse(match[1]));
    if (!catalog.valid) throw new Error();
    const { groups, archiveDate } = catalog.data;
    const dataset = validateEventDataset(
      JSON.parse(json),
      groups.map((group) => group.id),
    );
    if (!dataset.valid) throw new Error();
    return {
      groups,
      archiveDate,
      events: dataset.data.events,
      updatedAt: dataset.data.updatedAt,
    };
  } catch {
    throw new HttpError(503, "公开资料暂时无法核对，请稍后重试");
  }
}
function fieldTag(store: ConsoleStore, ref: FieldRef) {
  return store.vault.tag(
    "feedback-field",
    JSON.stringify([ref.kind, ref.id, ref.field]),
  );
}
function valueTag(store: ConsoleStore, details: string) {
  return store.vault.tag(
    "feedback-value",
    details.normalize("NFC").replace(/\s+/gu, " "),
  );
}
function correctionKeys(store: ConsoleStore, input: FeedbackInput, ip: string) {
  const ref = input.correction!;
  const field = fieldTag(store, ref);
  const value = valueTag(store, input.details);
  const key = JSON.stringify([
    field,
    value,
    new URL(input.source).href,
    ref.version,
  ]);
  const id = store.vault.tag("feedback-proposal", key).slice(0, 24);
  const request = store.vault
    .tag("feedback-id", ip + "/" + input.requestId)
    .slice(0, 24);
  const hash = store.vault.tag("feedback-body", JSON.stringify(input));
  return { id, request, hash, field, value };
}
// 网络重试即使跨越换版也返回原受理状态，不能把旧建议写入新版本。
export function retryCorrection(
  store: ConsoleStore,
  input: FeedbackInput,
  ip: string,
) {
  const { id, request, hash } = correctionKeys(store, input, ip);
  const previous = store.get<{ id: string; hash: string }>(
    "correction-request",
    request,
  );
  if (!previous) {
    if (store.get("feedback", request))
      throw new HttpError(409, "提交编号已用于其他内容");
    return null;
  }
  if (previous.id !== id || previous.hash !== hash)
    throw new HttpError(409, "提交编号已用于其他内容");
  const saved = store.get<Feedback>("feedback", id);
  if (!saved?.correction) throw new HttpError(503, "暂时无法核对原受理状态");
  return saved;
}
export function createCorrection(
  store: ConsoleStore,
  input: FeedbackInput,
  ip: string,
  now: number,
  data: FieldData,
) {
  const ref = input.correction!;
  const resolved = resolveField(ref, data);
  if (!resolved) throw new HttpError(404, "当前公开资料没有此条目");
  if (editorialSha256(resolved.material) !== ref.version)
    throw new HttpError(409, "资料版本已变化，请刷新页面后重新核对");
  const { snapshot } = resolved;
  if (snapshot.before?.trim() === input.details)
    throw new HttpError(400, "建议与现值相同");
  const { id, request, hash, field, value } = correctionKeys(store, input, ip);
  return store.transaction(() => {
    const replay = retryCorrection(store, input, ip);
    if (replay) return { saved: replay, duplicate: true };
    if (!store.settings().acceptFeedback)
      throw new HttpError(503, "暂时暂停接收投稿");
    const existing = store.get<Feedback>("feedback", id);
    let saved: Feedback;
    if (existing) {
      if (!existing.correction) throw new HttpError(409, "受理编号冲突");
      existing.correction.submissions++;
      existing.correction.lastSubmittedAt = now;
      const prior = existing.correction;
      // 同一原文的新理由只作补充，不替换首份记录，也不能降低已有风险。
      if (
        ref.reason &&
        ref.reason !== prior.reason &&
        !prior.otherReasons?.includes(ref.reason)
      ) {
        prior.otherReasons = [...(prior.otherReasons ?? []), ref.reason].slice(
          -5,
        );
        prior.manual ||= manualReview(ref, input.details, ref.reason);
        prior.revision++;
      }
      saved = existing;
    } else {
      saved = {
        id,
        createdAt: now,
        updatedAt: now,
        status: "pending",
        note: "",
        kind: input.kind,
        target: ref.id,
        source: input.source,
        details: input.details,
        contact: "",
        ip,
        correction: {
          ...snapshot,
          version: ref.version,
          reason: ref.reason,
          manual: manualReview(ref, input.details, ref.reason),
          submissions: 1,
          lastSubmittedAt: now,
          revision: 1,
        },
      };
      store.db
        .prepare(
          "INSERT INTO correction_queue(feedback_id,field_tag,value_tag,urgent_from,urgent_to) VALUES(?,?,?,?,?)",
        )
        .run(
          id,
          field,
          value,
          snapshot.window?.[0] ?? null,
          snapshot.window?.[1] ?? null,
        );
      store.audit("收到字段补充", id, "访客", now);
    }
    store.put("feedback", id, saved, now);
    store.put("correction-request", request, { id, hash }, now);
    return { saved, duplicate: !!existing };
  });
}

/** 同字段跨页核对，冲突优先列出，绝不从公开响应返回其他人的建议或处理意见。 */
export function fieldReview(
  store: ConsoleStore,
  item: Feedback,
  data: FieldData | null,
  now: number,
): FieldReview {
  const ref = item.correction!;
  const resolved = data && resolveField(ref, data);
  const current = resolved && {
    version: editorialSha256(resolved.material),
    value: resolved.snapshot.before,
  };
  const field = fieldTag(store, ref);
  const value = valueTag(store, item.details);
  const { same, conflicts } = store.db
    .prepare(
      "SELECT count(*) FILTER(WHERE value_tag=?) AS same,count(*) FILTER(WHERE value_tag<>?) AS conflicts FROM correction_queue WHERE field_tag=? AND feedback_id<>?",
    )
    .get(value, value, field, item.id) as { same: number; conflicts: number };
  const peers = store.db
    .prepare(
      "SELECT feedback_id,value_tag FROM correction_queue WHERE field_tag=? AND feedback_id<>? ORDER BY value_tag=? ASC,rowid DESC LIMIT 8",
    )
    .all(field, item.id, value)
    .map((row) => {
      const peer = store.get<Feedback>("feedback", String(row.feedback_id))!;
      return {
        id: peer.id,
        details: peer.details,
        source: peer.source,
        submissions: peer.correction!.submissions,
        same: row.value_tag === value,
      };
    });
  const range = ref.window;
  const urgent =
    !!range &&
    range[0] <= now &&
    now <= range[1] &&
    ["pending", "reviewing"].includes(item.status);
  const token = editorialSha256(
    JSON.stringify([item.id, ref.revision, current?.version, same, conflicts]),
  );
  return { current, urgent, same, conflicts, peers, token };
}
export function checkCorrection(
  store: ConsoleStore,
  item: Feedback,
  data: FieldData | null,
  request: Record<string, unknown>,
  status: FeedbackStatus,
  actor: string,
  now: number,
): void {
  const ref = item.correction!;
  const review = fieldReview(store, item, data, now);
  const { current, token } = review;
  if (request.reviewToken !== token)
    throw new HttpError(409, "资料、意见或审核状态已变，请刷新后重新核对");
  if (status === "resolved" && ref.manual)
    throw new HttpError(409, "该项须转交第二人复核，不能由当前账号直接结案");
  if (
    status === "resolved" &&
    (!current ||
      (ref.version !== current.version && !reviewedCurrent(ref, review)))
  )
    throw new HttpError(409, "原资料已变化，请先保存核实中的复核记录");
  if (status === "resolved" || request.checked === true) {
    if (
      !current ||
      request.checked !== true ||
      !["resolved", "reviewing"].includes(status)
    )
      throw new HttpError(409, "请先核对最新条目和原文，并选择核实中或已处理");
    const observedAt = request.observedAt;
    if (
      typeof observedAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(observedAt) ||
      !Number.isFinite(Date.parse(observedAt)) ||
      Date.parse(observedAt) > now ||
      new Date(observedAt).toISOString() !== observedAt
    )
      throw new HttpError(400, "请填写真实且不晚于现在的来源观察时间");
    ref.checked = {
      ...current,
      by: actor,
      at: now,
      observedAt,
      candidates: review.same + review.conflicts + 1,
    };
  }
  ref.revision++;
}
