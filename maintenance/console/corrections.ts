import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { feedbackPriority } from "../../src/admin/contracts.ts";
import {
  editorialFields,
  type EditorialDetail,
  type EditorialInput,
} from "../../src/admin/editorial-contracts.ts";
import type {
  Feedback,
  FeedbackInput,
  FeedbackStatus,
} from "../../src/admin/contracts.ts";
import { validateCatalog } from "../../src/catalog/model.ts";
import { validateEventDataset } from "../../src/events/model.ts";
import {
  manualReview,
  eventWindow,
  venueEvidenceFromIndex,
  resolveField,
  reviewedCurrent,
  type FieldData,
  type FieldRef,
  type FieldReview,
} from "../../src/content/correction.ts";
import type { SiteFile } from "./security.ts";
import type { ConsoleStore } from "./store.ts";
import { HttpError } from "./validation.ts";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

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
      venueEvidence: await read("events/index.html", 4 * 1024 * 1024)
        .then(venueEvidenceFromIndex)
        .catch(() => undefined),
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
/** 仅用于比较。保留实质查询参数的顺序、编码和原文锚点，不改投稿原文或归档链接。 */
export function normalizeEvidenceUrl(value: string): string {
  const url = new URL(value);
  const parts = url.search.slice(1).split("&");
  const kept = parts.filter(
    (part) =>
      !/^(?:utm_(?:source|medium|campaign|term|content|id)|gclid|fbclid)(?:=|$)/iu.test(
        part,
      ),
  );
  if (parts.length !== kept.length) url.search = kept.join("&");
  return url.href;
}
function correctionKeys(
  store: ConsoleStore,
  input: FeedbackInput,
  ip: string,
  version = input.correction!.version,
) {
  const field = fieldTag(store, input.correction!);
  const value = valueTag(store, input.details);
  const key = JSON.stringify([
    field,
    value,
    normalizeEvidenceUrl(input.source),
    version,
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
  const { request, hash } = correctionKeys(store, input, ip);
  const previous = store.get<{ id: string; hash: string }>(
    "correction-request",
    request,
  );
  if (!previous) {
    if (store.get("feedback", request))
      throw new HttpError(409, "提交编号已用于其他内容");
    return null;
  }
  if (previous.hash !== hash)
    throw new HttpError(409, "提交编号已用于其他内容");
  const saved = store.get<Feedback>("feedback", previous.id);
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
  const version = digest(resolved.material);
  const legacyVersion = digest(resolved.legacyMaterial);
  if (version !== ref.version && legacyVersion !== ref.version)
    throw new HttpError(409, "资料版本已变化，请刷新页面后重新核对");
  const { snapshot } = resolved;
  if (snapshot.before?.trim() === input.details)
    throw new HttpError(400, "建议与现值相同");
  const keys = correctionKeys(store, input, ip, version);
  const { request, hash, field, value } = keys;
  return store.transaction(() => {
    const replay = retryCorrection(store, input, ip);
    if (replay) return { saved: replay, duplicate: true };
    if (!store.settings().acceptFeedback)
      throw new HttpError(503, "暂时暂停接收投稿");
    const legacyId = correctionKeys(store, input, ip, legacyVersion).id;
    let existing =
      store.get<Feedback>("feedback", keys.id) ??
      store.get<Feedback>("feedback", legacyId);
    // 旧库可能把跟踪参数计入受理编号。只查同字段同建议的候选，沿用旧编号及全部核对历史。
    if (!existing) {
      const source = normalizeEvidenceUrl(input.source);
      for (const row of store.db
        .prepare(
          "SELECT feedback_id FROM correction_queue WHERE field_tag=? AND value_tag=? ORDER BY rowid DESC",
        )
        .all(field, value)) {
        const item = store.get<Feedback>("feedback", String(row.feedback_id));
        if (
          item?.correction &&
          [version, legacyVersion].includes(item.correction.version) &&
          normalizeEvidenceUrl(item.source) === source
        ) {
          existing = item;
          break;
        }
      }
    }
    const id = existing?.id ?? keys.id;
    let changed = !existing;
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
        prior.otherReasons = [...(prior.otherReasons ?? []), ref.reason];
        prior.manual ||= manualReview(ref, input.details, ref.reason);
        prior.evidenceRevision = (prior.evidenceRevision ?? 1) + 1;
        reopen(store, existing, now, "收到新增理由");
        changed = true;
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
          version,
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
    if (changed) {
      // 新理由或新建议会影响同字段的已核对结论；相同请求与无实质变化的同源补充不打断审核。
      for (const peer of related(store, saved)) {
        const check = peer.correction!.checked;
        if (
          check &&
          (check.version === version || check.version === legacyVersion) &&
          peer.status !== "rejected"
        ) {
          reopen(store, peer, now, "同字段证据变动");
          store.put("feedback", peer.id, peer, now);
        }
      }
    }
    store.put("feedback", id, saved, now);
    store.put("correction-request", request, { id, hash }, now);
    return { saved, duplicate: !!existing };
  });
}

function remember(item: Feedback, at: number, by: string) {
  const ref = item.correction!;
  // 旧记录没有独立的适用版本；清除核对之前保留其最近一次明确复核的版本。
  if (ref.checked) ref.applicableVersion = ref.checked.version;
  (ref.history ??= []).push({
    at,
    by,
    status: item.status,
    note: item.note,
    checked: ref.checked,
  });
  delete ref.checked;
}

function reopen(
  store: ConsoleStore,
  item: Feedback,
  now: number,
  reason: string,
) {
  remember(item, now, reason);
  item.correction!.revision++;
  item.status = "pending";
  item.note = "";
  item.updatedAt = now;
  store.audit(reason, item.id, "系统", now);
}

function related(store: ConsoleStore, item: Feedback): Feedback[] {
  return fieldSuggestions(store, item.correction!, item.id);
}

function fieldSuggestions(
  store: ConsoleStore,
  ref: FieldRef,
  exclude = "",
  onPage?: ReadonlyMap<string, Feedback>,
) {
  return store.db
    .prepare(
      "SELECT feedback_id FROM correction_queue WHERE field_tag=? AND feedback_id<>? ORDER BY rowid DESC",
    )
    .all(fieldTag(store, ref), exclude)
    .map((row) => {
      const id = String(row.feedback_id);
      const peer = onPage?.get(id) ?? store.get<Feedback>("feedback", id);
      if (!peer?.correction) throw new HttpError(503, "关联建议暂时无法核对");
      return peer;
    });
}

function pending(item: Feedback) {
  return item.status === "pending" || item.status === "reviewing";
}

/** 同时保留原安排、建议安排和当前公开安排；不能把两段相距数月的窗口连成一段。 */
function urgent(
  item: Feedback,
  now: number,
  current?: [number, number] | null,
) {
  const ref = item.correction!;
  if (!pending(item) || ref.kind !== "event") return false;
  const inside = (range: [number, number] | null) =>
    !!range && range[0] <= now && now <= range[1];
  if (inside(ref.window)) return true;
  const windows = current ? [ref.window, current] : [ref.window];
  if (current && inside(current)) return true;
  if (!["date", "opensAt", "startsAt", "endsAt"].includes(ref.field))
    return false;
  for (const range of windows) {
    if (!range) continue;
    const start = range[0] + 48 * 3600000;
    const day = new Date(start + 8 * 3600000).toISOString().slice(0, 10);
    const midnight = Date.parse(day + "T00:00+08:00");
    if (ref.field === "date") {
      const shift = Date.parse(item.details + "T00:00+08:00") - midnight;
      if (inside([range[0] + shift, range[1] + shift])) return true;
    } else {
      const time = Date.parse(day + "T" + item.details + "+08:00");
      if (
        inside([
          Math.min(range[0], time - 48 * 3600000),
          Math.max(range[1], time + 59999),
        ])
      )
        return true;
    }
  }
  return false;
}

const timingFields = ["date", "opensAt", "startsAt", "endsAt"] as const;

/** 只有仍适用于当前资料的时间建议才影响其他字段。相同场次、字段只解析一次。 */
function applicableClock(data: FieldData | null) {
  const versions = new Map<string, string[]>();
  return (ref: NonNullable<Feedback["correction"]>) => {
    if (
      !data ||
      ref.kind !== "event" ||
      !timingFields.some((field) => field === ref.field)
    )
      return false;
    const key = ref.id + "/" + ref.field;
    let active = versions.get(key);
    if (!active) {
      const field = resolveField(ref, data);
      active = field
        ? [digest(field.material), digest(field.legacyMaterial)]
        : [];
      versions.set(key, active);
    }
    return active.includes(applicableVersion(ref));
  };
}

/** 单条详情只查同一场次的时间建议。仅加急复核，不把建议当成公开时间。 */
function nearBySuggestion(
  store: ConsoleStore,
  data: FieldData | null,
  item: Feedback,
  now: number,
  current?: [number, number] | null,
) {
  const ref = item.correction!;
  const matches = applicableClock(data);
  return (
    !!data &&
    ref.kind === "event" &&
    pending(item) &&
    timingFields.some((field) =>
      fieldSuggestions(
        store,
        { kind: "event", id: ref.id, field },
        item.id,
      ).some((peer) => urgent(peer, now, current) && matches(peer.correction!)),
    )
  );
}

export function urgentIds(
  store: ConsoleStore,
  data: FieldData | null,
  now: number,
  nearEvents = new Set<string>(),
) {
  const windows = new Map(
    data?.events.map((event) => [event.id, eventWindow(event)]),
  );
  const rows = store.db
    .prepare(
      "SELECT feedback_id FROM correction_queue JOIN records ON bucket='feedback' AND id=feedback_id WHERE state_tag IN (?,?)",
    )
    .all(
      store.vault.tag("feedback-state", "pending"),
      store.vault.tag("feedback-state", "reviewing"),
    );
  // 同一次解密只留下排序需要的数值。先收齐独立时间窗，再排同场的取消、换馆和阵容风险。
  const matches = applicableClock(data);
  const ranked = rows.flatMap((row) => {
    const item = store.get<Feedback>("feedback", String(row.feedback_id));
    if (!item?.correction) return [];
    const ref = item.correction;
    const near = urgent(item, now, windows.get(ref.id));
    if (near && !nearEvents.has(ref.id) && matches(ref)) nearEvents.add(ref.id);
    return [
      {
        id: item.id,
        updatedAt: item.updatedAt,
        event: ref.kind === "event" ? ref.id : null,
        normal: feedbackPriority(item, near),
        rushed: feedbackPriority(item, true),
      },
    ];
  });
  const ordered = ranked.flatMap((item) => {
    const risk =
      item.event && nearEvents.has(item.event) ? item.rushed : item.normal;
    return risk === null ? [] : [{ id: item.id, risk, time: item.updatedAt }];
  });
  return ordered
    .sort(
      (a, b) => a.risk - b.risk || b.time - a.time || b.id.localeCompare(a.id),
    )
    .map((row) => row.id);
}

function applicableVersion(ref: NonNullable<Feedback["correction"]>) {
  if (ref.checked) return ref.checked.version;
  if (ref.applicableVersion) return ref.applicableVersion;
  // 旧版已经重开的投稿只能从留存的核对历史恢复适用版本，不能据此恢复批准。
  const history = ref.history ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const previous = history[i].checked;
    if (previous) return previous.version;
  }
  return ref.version;
}

function evidence(item: Feedback) {
  const ref = item.correction!;
  return [
    item.id,
    ref.version,
    ref.evidenceRevision ?? 1,
    item.source,
    item.details,
    ref.reason,
    ref.otherReasons ?? [],
    ref.manual,
  ];
}

/** 写入字段、上下级地点与取消延期共用异议复核。仅纳入同场次当前版本的未结建议。 */
export function linkedLocationReview(
  store: ConsoleStore,
  input: EditorialInput,
  originField: string | undefined,
  data?: FieldData,
): EditorialDetail["linkedReview"] {
  const conflicts: NonNullable<EditorialDetail["linkedReview"]>["conflicts"] =
    [];
  const basis: unknown[] = [];
  const touched = (field: string) => Object.hasOwn(input.patch, field);
  const locations = ["province", "city", "venue", "address"];
  const place = locations.some(touched);
  const schedule = ["date", "opensAt", "startsAt", "endsAt", "status"].some(
    touched,
  );
  for (const field of editorialFields) {
    const written = touched(field);
    const relatedPlace =
      locations.includes(field) && (place || touched("status"));
    const relatedStatus = field === "status" && (place || schedule);
    if (!written && !relatedPlace && !relatedStatus) continue;
    const target = { ...input.target, field };
    const proposed = written
      ? input.patch[field]
      : data?.events.find((event) => event.id === input.target.id)?.[field];
    const proposedTag = proposed == null ? null : valueTag(store, proposed);
    const peers = fieldSuggestions(store, target, input.feedbackId).filter(
      (peer) =>
        pending(peer) &&
        (peer.correction!.manual ||
          (field !== originField &&
            (written ||
              !relatedStatus ||
              ["cancelled", "postponed", "unconfirmed"].includes(
                peer.details,
              )) &&
            (proposedTag === null ||
              valueTag(store, peer.details) !== proposedTag))),
    );
    if (!peers.length) continue;
    const resolved = data && resolveField(target, data);
    if (!resolved) throw new HttpError(409, "请先核对关联字段的当前公开基线");
    const version = digest(resolved.material);
    const legacy = digest(resolved.legacyMaterial);
    for (const peer of peers) {
      const ref = peer.correction!;
      const applicable = applicableVersion(ref);
      if (applicable !== version && applicable !== legacy) continue;
      conflicts.push({
        id: peer.id,
        field,
        details: peer.details,
        source: peer.source,
        reasons: [ref.reason, ...(ref.otherReasons ?? [])].filter(Boolean),
        manual: ref.manual,
      });
      basis.push([
        field,
        proposed,
        version,
        applicable,
        evidence(peer),
        ref.revision,
        peer.status,
      ]);
    }
  }
  if (!conflicts.length) return;
  return {
    token: digest(
      JSON.stringify([input.feedbackId, input.baselineSha256, basis]),
    ),
    conflicts,
  };
}

/** 同一页固定数据库快照。只保留本页分组，逐组读取，跨页和写入核对均重新计算。 */
export function reviewFeedbackPage(
  store: ConsoleStore,
  page: number,
  status: string,
  now: number | undefined,
  data: FieldData | null,
) {
  store.db.exec("SAVEPOINT feedback_review_page");
  try {
    const time = now ?? Date.now();
    const nearEvents = new Set<string>();
    const result = store.feedbackPage(page, status, now, data, nearEvents);
    const groups = new Map<string, Feedback[]>();
    for (const item of result.items) {
      if (!item.correction) continue;
      const key = fieldTag(store, item.correction);
      const group = groups.get(key);
      if (group) group.push(item);
      else groups.set(key, [item]);
    }
    for (const group of groups.values()) {
      const field = prepareField(store, group, data);
      for (const item of group)
        item.review = reviewItem(store, item, time, 1, field, nearEvents);
    }
    return result;
  } finally {
    store.db.exec("RELEASE feedback_review_page");
  }
}

/** 同一字段的公开版本、适用范围和建议值标签只计算一次，原队列顺序决定令牌顺序。 */
function prepareField(
  store: ConsoleStore,
  group: Feedback[],
  data: FieldData | null,
) {
  const item = group[0];
  const ref = item.correction!;
  const resolved = data && resolveField(ref, data);
  const current = resolved && {
    version: digest(resolved.material),
    value: resolved.snapshot.before,
    affected: resolved.snapshot.affected,
    sources: resolved.snapshot.sources,
    title: resolved.snapshot.title,
  };
  const legacy = resolved && digest(resolved.legacyMaterial);
  const peers =
    group.length === 1
      ? related(store, item)
      : fieldSuggestions(
          store,
          ref,
          "",
          new Map(group.map((row) => [row.id, row])),
        );
  const candidates = peers.map((peer) => {
    const version = applicableVersion(peer.correction!);
    const active =
      !!current &&
      pending(peer) &&
      (version === current.version || version === legacy);
    return { peer, active, version, tag: valueTag(store, peer.details) };
  });
  return { current, window: resolved?.snapshot.window, candidates };
}

/** 独立详情与写入复核不能复用列表快照。 */
export function fieldReview(
  store: ConsoleStore,
  item: Feedback,
  data: FieldData | null,
  now: number,
  page = 1,
): FieldReview {
  const field = prepareField(store, [item], data);
  const nearEvents = new Set<string>();
  if (
    !urgent(item, now, field.window) &&
    nearBySuggestion(store, data, item, now, field.window)
  )
    nearEvents.add(item.correction!.id);
  return reviewItem(store, item, now, page, field, nearEvents);
}

/** 每项独立排除自身、区分同值和异议，再按原契约计算未分页的完整核对依据。 */
function reviewItem(
  store: ConsoleStore,
  item: Feedback,
  now: number,
  page: number,
  { current, window, candidates }: ReturnType<typeof prepareField>,
  nearEvents: ReadonlySet<string>,
): FieldReview {
  const ref = item.correction!;
  const value = valueTag(store, item.details);
  const rows = candidates
    .filter(({ peer }) => peer.id !== item.id)
    .map(({ peer, active, version, tag }) => ({
      peer,
      active,
      version,
      same: tag === value,
    }))
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || Number(a.same) - Number(b.same),
    );
  const live = rows.filter((row) => row.active);
  const same = live.filter((row) => row.same).length;
  const conflicts = live.length - same;
  const peers = rows
    .slice((page - 1) * 8, page * 8)
    .map(({ peer, active, version, same }) => {
      const other = peer.correction!;
      return {
        id: peer.id,
        details: peer.details,
        source: peer.source,
        submissions: other.submissions,
        status: peer.status,
        version,
        active,
        same,
        manual: other.manual,
        reasons: [other.reason, ...(other.otherReasons ?? [])].filter(Boolean),
      };
    });
  // 业务依据只随证据变化。审核表单令牌还绑定保存版本，避免并发覆盖和互相反复重审。
  const basis = digest(
    JSON.stringify([
      current?.version,
      evidence(item),
      live.map(({ peer }) => evidence(peer)),
    ]),
  );
  const token = digest(
    JSON.stringify([
      basis,
      ref.revision,
      live.map(({ peer }) => [peer.id, peer.correction!.revision, peer.status]),
    ]),
  );
  return {
    current,
    urgent:
      urgent(item, now, window) ||
      (ref.kind === "event" && pending(item) && nearEvents.has(ref.id)),
    same,
    conflicts,
    peers,
    totalPeers: rows.length,
    basis,
    token,
  };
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
    remember(item, now, actor);
    ref.applicableVersion = current.version;
    ref.checked = {
      version: current.version,
      value: current.value,
      basis: review.basis,
      by: actor,
      at: now,
      observedAt,
      candidates: review.same + review.conflicts + 1,
    };
  } else {
    remember(item, now, actor);
  }
  ref.revision++;
}
