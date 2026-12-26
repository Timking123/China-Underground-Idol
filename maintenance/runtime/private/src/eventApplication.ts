import {
  validateEventDataset,
  type EventDataset,
  type EventRecord,
} from "../../site/src/events/model.ts";
import type { CandidateSnapshot } from "./eventCandidates.ts";
import { isMinimalAggregationCreate } from "./eventDiscovery.ts";
import {
  encode,
  isTimestamp,
  matchesCaptureSource,
  sha256,
  verifyCapture,
  type SourceCapture,
} from "./sourceCapture.ts";
import {
  object,
  registrySource,
  requireState,
  type SourceRegistry,
} from "./sourceRegistry.ts";

export interface ReviewedEventChange {
  event: EventRecord;
  action: "create" | "update";
  evidence: ({
    captureId: string;
    excerpt: string;
    supports: string[];
  } & Partial<EventRecord["sources"][number]>)[];
  rationale: string;
}
export interface EventUpdateDraft {
  schemaVersion: "idol-reviewed-event-update-v1";
  baselineSha256: string;
  reviewedAt: string;
  reviewedBy: string;
  changes: ReviewedEventChange[];
}

/** 只换算同一观察时刻的合法写法。链接、发布者、类别和标题仍按真实归档逐项比对。 */
function matchesObservation(capture: SourceCapture, source: unknown): boolean {
  return (
    object(source) &&
    isTimestamp(source.observedAt) &&
    Date.parse(source.observedAt) === Date.parse(capture.source.observedAt) &&
    matchesCaptureSource(capture, {
      ...source,
      observedAt: capture.source.observedAt,
    })
  );
}

// 独立维护包不依赖管理端。与 corrections.ts 共用相同比较规则，归档绑定仍逐条使用原始链接。
function normalizeEvidenceUrl(value: string): string {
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
/** 多份等价归档可以合并到同一公开出处。新增的实际公开链接仍须逐字匹配其中一份真实归档。 */
function coversSource(
  capture: SourceCapture,
  source: EventRecord["sources"][number],
) {
  if (
    !object(source) ||
    typeof source.url !== "string" ||
    !URL.canParse(source.url)
  )
    return false;
  return (
    normalizeEvidenceUrl(capture.source.sourceUrl) ===
      normalizeEvidenceUrl(source.url) &&
    matchesObservation(capture, { ...source, url: capture.source.sourceUrl })
  );
}
/** 明确复核稿只应用指定记录；hash锁定基线，拒绝删除、重复身份或缺少原文证据。 */
export function prepareEventUpdate(
  baselineBytes: Uint8Array,
  input: unknown,
  captures: SourceCapture[],
  registry: SourceRegistry,
  groupIds: string[],
  now = new Date(),
): { dataset: EventDataset; bytes: string; changedIds: string[] } {
  requireState(
    object(input) &&
      input.schemaVersion === "idol-reviewed-event-update-v1" &&
      input.baselineSha256 === sha256(baselineBytes),
    "event_baseline_drift",
  );
  requireState(
    isTimestamp(input.reviewedAt) &&
      Date.parse(input.reviewedAt) <= now.getTime() &&
      typeof input.reviewedBy === "string" &&
      input.reviewedBy.trim().length > 0 &&
      Array.isArray(input.changes) &&
      input.changes.length > 0 &&
      input.changes.length <= 100,
    "invalid_review_metadata",
  );
  const current = validateEventDataset(
    JSON.parse(Buffer.from(baselineBytes).toString("utf8")),
    groupIds,
  );
  requireState(current.valid, "invalid_event_baseline");
  requireState(
    Date.parse(input.reviewedAt) >= Date.parse(current.data.updatedAt),
    "review_time_regression",
  );
  const byId = new Map<string, SourceCapture>();
  for (const capture of captures) {
    verifyCapture(capture, registrySource(registry, capture.registryId), now);
    requireState(!byId.has(capture.captureId), "duplicate_capture");
    byId.set(capture.captureId, capture);
  }
  const draft = input as unknown as EventUpdateDraft;
  const next = structuredClone(current.data);
  const changedIds: string[] = [];
  for (const change of draft.changes) {
    requireState(
      object(change) &&
        object(change.event) &&
        Array.isArray(change.evidence) &&
        change.evidence.length > 0 &&
        typeof change.rationale === "string" &&
        change.rationale.trim().length > 10,
      "invalid_reviewed_change",
    );
    const id = change.event.id;
    requireState(
      typeof id === "string" && !changedIds.includes(id),
      "duplicate_reviewed_event",
    );
    const old = current.data.events.find((event) => event.id === id);
    requireState(
      (change.action === "create" && !old) ||
        (change.action === "update" && old),
      "event_identity_action_conflict",
    );
    const cited: SourceCapture[] = [];
    const supported = new Set<string>();
    const changedCity = !!old && old.city !== change.event.city;
    const changedVenue = !!old && old.venue !== change.event.venue;
    const sameVenue =
      changedCity && !changedVenue && change.event.venue !== null;
    const retainedNotes =
      !!old &&
      (changedCity || changedVenue) &&
      !!old.notes.trim() &&
      change.event.notes === old.notes;
    requireState(
      change.event.city !== null ||
        ((!change.event.address ||
          (!changedCity &&
            !changedVenue &&
            old?.address === change.event.address)) &&
          (!change.event.venue ||
            (!changedCity && old?.venue === change.event.venue))),
      "unknown_city_with_location",
    );
    if (old && (changedCity || changedVenue)) {
      requireState(
        old.address === null || change.event.address !== old.address,
        "location_inherited_address",
      );
      if (sameVenue)
        requireState(
          change.evidence.some(
            (row) =>
              Array.isArray(row?.supports) &&
              row.supports.includes("city") &&
              row.supports.includes("venue"),
          ),
          "city_inherited_venue",
        );
    }
    // 既有维护稿只携带编号、摘录和支持字段。编辑候选自带完整出处，必须逐项比对。
    const attributed = change.evidence.some(
      (row) =>
        object(row) &&
        ["url", "label", "publisher", "kind", "observedAt"].some((key) =>
          Object.hasOwn(row, key),
        ),
    );
    for (const evidence of change.evidence) {
      requireState(
        object(evidence) &&
          typeof evidence.captureId === "string" &&
          typeof evidence.excerpt === "string" &&
          evidence.excerpt.trim().length > 0 &&
          Array.isArray(evidence.supports) &&
          evidence.supports.every((field) => typeof field === "string"),
        "invalid_review_evidence",
      );
      const capture = byId.get(evidence.captureId);
      requireState(
        capture && capture.bodyText.includes(evidence.excerpt),
        "review_excerpt_not_in_capture",
      );
      requireState(
        Date.parse(capture.source.observedAt) <= Date.parse(draft.reviewedAt),
        "capture_observed_after_review",
      );
      if (attributed) {
        requireState(
          matchesObservation(capture, evidence) &&
            !cited.includes(capture) &&
            Array.isArray(change.event.sources) &&
            change.event.sources.some((source) =>
              coversSource(capture, source),
            ),
          "review_capture_source_mismatch",
        );
        requireState(
          !old?.sources.some(
            (source) =>
              normalizeEvidenceUrl(source.url) ===
                normalizeEvidenceUrl(capture.source.sourceUrl) &&
              Date.parse(source.observedAt) >
                Date.parse(capture.source.observedAt),
          ),
          "review_capture_observation_regression",
        );
        requireState(
          evidence.supports.length > 0 &&
            new Set(evidence.supports).size === evidence.supports.length &&
            evidence.supports.every(
              (field) =>
                Object.hasOwn(change.event, field) &&
                (!old ||
                  (field === "notes" && retainedNotes) ||
                  (field === "venue" && sameVenue) ||
                  (field === "province" &&
                    changedCity &&
                    change.event.province !== null) ||
                  JSON.stringify(change.event[field as keyof EventRecord]) !==
                    JSON.stringify(old[field as keyof EventRecord])),
            ),
          "review_capture_field_mismatch",
        );
      }
      cited.push(capture);
      for (const field of evidence.supports) supported.add(field);
    }
    const aggregationCreate = isMinimalAggregationCreate(
      change,
      cited,
      now,
      current.data.events,
    );
    requireState(
      cited.some(
        (capture) =>
          capture.source.completeness === "complete" &&
          ["official", "organizer", "venue", "ticketing"].includes(
            capture.source.kind,
          ),
      ) || aggregationCreate,
      "complete_primary_evidence_required",
    );
    for (const field of [
      "title",
      "date",
      "province",
      "city",
      "venue",
      "address",
      "opensAt",
      "startsAt",
      "endsAt",
      "status",
      "performers",
    ] as const) {
      const value = change.event[field];
      if (
        value !== null &&
        !(Array.isArray(value) && value.length === 0) &&
        (!old || JSON.stringify(value) !== JSON.stringify(old[field]))
      )
        requireState(supported.has(field), `missing_field_evidence_${field}`);
    }
    requireState(
      Array.isArray(change.event.sources),
      "missing_reviewed_sources",
    );
    // 改场与取消或改期可能在同一轮发生。仍需逐项验证地点，但首项应为本轮取消、延期或改期的完整原文。
    const schedule =
      old &&
      old.status !== change.event.status &&
      (change.event.status === "cancelled" ||
        change.event.status === "postponed")
        ? "status"
        : old && old.date !== change.event.date
          ? "date"
          : undefined;
    const direct = (capture: SourceCapture) =>
      capture.source.completeness === "complete" &&
      ["official", "organizer", "venue", "ticketing"].includes(
        capture.source.kind,
      );
    // 维护包独立运行。只延续未改状态、日期的直接公告，不允许把历史改场标记升回首位。
    const previous = old?.sources[0];
    const keepNotice =
      !!old &&
      !!previous &&
      !schedule &&
      old.status === change.event.status &&
      (old.status === "cancelled" || old.status === "postponed") &&
      !previous.primaryFor &&
      previous.kind !== "aggregator" &&
      previous.kind !== "wiki";
    if (keepNotice)
      requireState(
        JSON.stringify(change.event.sources[0]) === JSON.stringify(previous),
        "status_notice_replaced",
      );
    if (old && (changedCity || changedVenue)) {
      // 清空和同省跨城的明确复核也必须有出处，不能靠继承旧记录或另一份完整资料代替。
      for (const field of [
        "city",
        "province",
        "venue",
        "address",
        "notes",
      ] as const) {
        if (
          old[field] === change.event[field] &&
          !(field === "notes" && retainedNotes) &&
          !(field === "province" && changedCity && old.province !== null)
        )
          continue;
        requireState(
          change.evidence.some(
            (row, index) =>
              row.supports.includes(field) && direct(cited[index]),
          ),
          "missing_location_evidence_" + field,
        );
      }
      const key = changedCity ? "city" : "venue";
      const locations =
        schedule || keepNotice
          ? change.event.sources
          : change.event.sources.slice(0, 1);
      requireState(
        change.evidence.some(
          (row, index) =>
            row.supports.includes(key) &&
            (!sameVenue || row.supports.includes("venue")) &&
            direct(cited[index]) &&
            locations.some((source) => coversSource(cited[index], source)),
        ),
        "location_primary_source_mismatch",
      );
    }
    for (const source of change.event.sources) {
      if (
        old?.sources.some(
          (existing) => JSON.stringify(source) === JSON.stringify(existing),
        )
      )
        continue;
      // 维护稿不可自行给新出处加优先标记。旧记录只能原样继承。
      requireState(
        object(source) && !Object.hasOwn(source, "primaryFor"),
        "unverified_location_priority",
      );
      requireState(
        aggregationCreate ||
          cited.some((capture) => matchesObservation(capture, source)),
        "public_source_provenance_mismatch",
      );
    }
    requireState(
      change.event.sources.some((source) =>
        cited.some((capture) => source.url === capture.source.sourceUrl),
      ),
      "reviewed_evidence_not_cited",
    );
    // 归档和支持字段核对通过后再标记首项，不修改原审核稿。
    const approved = structuredClone(change.event);
    const first = approved.sources[0];
    const ongoing =
      approved.status !== "cancelled" && approved.status !== "postponed";
    if (first.primaryFor) {
      // 旧式仅携带归档编号的维护稿也不得把历史改场公告重排为主证据。
      requireState(
        ongoing &&
          old &&
          JSON.stringify(first) === JSON.stringify(old.sources[0]) &&
          !!approved[first.primaryFor] &&
          !!approved.address &&
          supported.size === 1 &&
          supported.has("address") &&
          Object.keys(old).every(
            (key) =>
              key === "address" ||
              key === "sources" ||
              JSON.stringify(old[key as keyof EventRecord]) ===
                JSON.stringify(approved[key as keyof EventRecord]),
          ),
        "stale_location_priority",
      );
    }
    if (schedule) {
      const notices = cited.filter(
        (capture, index) =>
          direct(capture) && change.evidence[index].supports.includes(schedule),
      );
      // 只比较本次实际支持该字段的原文。旧公告哪怕抓取更晚，也不能夺回首位。
      const newest = Math.max(
        ...notices.map((capture) => Date.parse(capture.source.observedAt)),
      );
      requireState(
        notices.some(
          (capture) =>
            Date.parse(capture.source.observedAt) === newest &&
            coversSource(capture, first),
        ),
        "schedule_primary_source_mismatch",
      );
    }
    if (attributed) {
      for (const source of approved.sources) {
        if (
          old?.sources.some(
            (previous) => JSON.stringify(source) === JSON.stringify(previous),
          )
        )
          continue;
        const original =
          cited.find((capture) => matchesCaptureSource(capture, source)) ??
          cited.find((capture) => matchesObservation(capture, source));
        if (original) source.observedAt = original.source.observedAt;
      }
    }
    const move = changedCity ? "city" : changedVenue ? "venue" : undefined;
    if (!schedule && move && ongoing && approved[move]) first.primaryFor = move;
    if (old)
      next.events[next.events.findIndex((event) => event.id === id)] = approved;
    else next.events.push(approved);
    changedIds.push(id);
  }
  next.updatedAt = draft.reviewedAt;
  const validated = validateEventDataset(next, groupIds);
  requireState(
    validated.valid,
    `invalid_reviewed_dataset:${validated.valid ? "" : JSON.stringify(validated.errors)}`,
  );
  return { dataset: validated.data, bytes: encode(validated.data), changedIds };
}

/** 正文未改的分段可延续保存键；改日期或改链接须在复核时显式对应，绝不猜测同场。 */
export function assignStableItemKeys(
  current: CandidateSnapshot,
  previous?: CandidateSnapshot,
): CandidateSnapshot {
  if (previous)
    requireState(
      previous.source.sourceId === current.source.sourceId &&
        Date.parse(current.source.observedAt) >=
          Date.parse(previous.source.observedAt),
      "source_observation_regression",
    );
  const fingerprint = (item: CandidateSnapshot["items"][number]): string =>
    sha256(
      encode({
        fields: item.fields,
        originalEventUrl: item.originalEventUrl ?? null,
        originalUrlIsUnique: item.originalUrlIsUnique ?? false,
      }),
    );
  return {
    source: current.source,
    items: current.items.map((item) => {
      if (item.sourceItemKey) return item;
      const matches =
        previous?.items.filter(
          (old) => fingerprint(old) === fingerprint(item),
        ) ?? [];
      requireState(matches.length <= 1, "ambiguous_saved_source_item");
      return {
        ...item,
        sourceItemKey:
          matches[0]?.sourceItemKey ?? `item-${fingerprint(item).slice(0, 24)}`,
      };
    }),
  };
}
