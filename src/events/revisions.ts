import type {
  CalendarRevision,
  ManualCalendarRevision,
  EventRecord,
} from "./model.ts";
import { preferredEventSource } from "./facts.ts";
import type {
  UpdateChange,
  UpdateDataset,
  UpdateEntry,
} from "../updates/model.ts";
import {
  distinctUpdateSources,
  formatUpdateValue,
  updateFieldLabel,
  validateUpdates,
} from "../updates/model.ts";
import {
  canonical,
  validateFeedState,
  type FeedState,
} from "../subscriptions/model.ts";

/** 只消除排版差异，保留场馆编号、分隔符和原始展示文字。 */
export function placeKey(value: string) {
  return value.normalize("NFKC").replace(/\s/g, "").toLowerCase();
}

export interface EventChangeSummary {
  sequence: number;
  recordedAt: string;
  messages: string[];
  withdrawn: boolean;
}

export interface EventRevision extends CalendarRevision {
  entries: UpdateEntry[];
  summary?: EventChangeSummary;
}

/** 供发现、城市和静态页共同读取。补出处仍更新台账，摘要沿用实际变更那一版。 */
export function eventRevisionSummaries(
  input: unknown,
): Map<string, EventChangeSummary> {
  const result = new Map<string, EventChangeSummary>();
  for (const [id, revision] of indexEventRevisions(validateUpdates(input))) {
    if (revision.summary) result.set(id, revision.summary);
  }
  return result;
}

export function indexEventRevisions(
  history: UpdateDataset,
): Map<string, EventRevision> {
  const index = new Map<string, EventRevision>();
  // 用修订链而非文件排列顺序判定最新版本。初始化时已存在的场次没有新增动态。
  for (const entry of [...history.entries].sort(
    (a, b) => a.sequence - b.sequence,
  )) {
    const previous = index.get(entry.eventId);
    if (
      (entry.kind === "added") !== (entry.sequence === 0) ||
      Date.parse(entry.recordedAt) <= Date.parse(history.initializedAt) ||
      (previous ? previous.sequence + 1 : entry.kind === "added" ? 0 : 1) !==
        entry.sequence ||
      (previous &&
        (entry.beforeHash !== previous.entries.at(-1)?.afterHash ||
          Date.parse(entry.recordedAt) <= Date.parse(previous.modifiedAt)))
    ) {
      throw new Error("演出修订链不连续");
    }
    const entries = previous?.entries ?? [];
    entries.push(entry);
    const messages = revisionMessages(entry);
    const summary = messages.length
      ? {
          sequence: entry.sequence,
          recordedAt: entry.recordedAt,
          messages,
          withdrawn: entry.kind === "withdrawn",
        }
      : previous?.summary;
    index.set(entry.eventId, {
      entries,
      sequence: entry.sequence,
      modifiedAt: entry.recordedAt,
      createdAt:
        previous?.createdAt ??
        (entry.kind === "added" ? entry.recordedAt : history.initializedAt),
      summary,
      messages: summary?.messages ?? [],
    });
  }
  return index;
}

/** 浏览器只消费同一构建的台账和更新，避免错版时仍给出可下载的订阅。 */
export function checkSubscriptionRevisions(
  state: FeedState,
  history: UpdateDataset,
): Map<string, EventRevision> {
  const index = indexEventRevisions(history);
  let matched = 0;
  for (const row of state.records) {
    const revision = index.get(row.snapshot.event.id);
    const last = revision?.entries.at(-1);
    if (revision) matched++;
    if (
      row.sequence !== (revision?.sequence ?? 0) ||
      row.createdAt !== (revision?.createdAt ?? history.initializedAt) ||
      row.modifiedAt !== (revision?.modifiedAt ?? history.initializedAt) ||
      (last &&
        (last.afterHash !== row.fingerprint ||
          canonical(last.scopes) !== canonical(row.scopes))) ||
      row.snapshot.withdrawn !== (last?.kind === "withdrawn")
    )
      throw new Error("订阅状态与修订记录不一致");
  }
  if (matched !== index.size || state.initializedAt !== history.initializedAt)
    throw new Error("订阅与更新基线不一致");
  return index;
}

export function calendarRevisions(
  events: readonly EventRecord[],
  history: UpdateDataset,
  input: unknown,
): Map<string, ManualCalendarRevision> {
  return checkedCalendar(events, history, input).revisions;
}

function checkedCalendar(
  events: readonly EventRecord[],
  history: unknown,
  input: unknown,
) {
  // 只有初始化台账确实含有相同快照时才允许第 0 版。缺项和多项一样要阻断错版下载。
  const state = validateFeedState(input);
  const index = checkSubscriptionRevisions(state, validateUpdates(history));
  const active = new Map(
    state.records
      .filter((row) => !row.snapshot.withdrawn)
      .map((row) => [row.snapshot.event.id, row]),
  );
  const result = new Map<string, ManualCalendarRevision>();
  for (const event of events) {
    const row = active.get(event.id);
    if (!row || result.has(event.id)) throw new Error("当前场次与台账不一致");
    if (canonical(row.snapshot.event) !== canonical(event))
      throw new Error("修订字段与主档不一致");
    const revision = index.get(event.id);
    const last = revision?.entries.at(-1);
    if (last && (last.kind === "withdrawn" || last.title !== event.title))
      throw new Error("当前场次与修订记录不一致");
    // 逐字段比对最后一个公开值，避免旧资料套上较新的日历修订号。
    if (revision) {
      const known = new Set<string>();
      for (const entry of [...revision.entries].reverse()) {
        for (const change of entry.changes) {
          const key = change.field;
          if (key === "record") {
            const snapshot = JSON.parse(
              change.after ?? "null",
            ) as EventRecord | null;
            if (
              !snapshot ||
              (Object.keys(event) as (keyof EventRecord)[]).some(
                (field) =>
                  !known.has(field) &&
                  canonical(event[field]) !== canonical(snapshot[field]),
              )
            )
              throw new Error("新增记录与主档不一致");
          } else if (Object.hasOwn(event, key) && !known.has(key)) {
            if (change.after !== canonical(event[key as keyof EventRecord]))
              throw new Error("修订字段与主档不一致");
            known.add(key);
          }
        }
      }
    }
    result.set(event.id, {
      sequence: row.sequence,
      createdAt: row.createdAt,
      modifiedAt: row.modifiedAt,
      summary: revision?.summary,
      messages: revision?.messages ?? [],
      sourceUrl: preferredEventSource(event)!.url,
      serializedEvent: JSON.stringify(event),
    });
  }
  if (result.size !== active.size) throw new Error("当前场次数量与台账不一致");
  return { index, revisions: result, initializedAt: state.initializedAt };
}

export interface PageEntry extends Pick<
  UpdateEntry,
  "eventId" | "title" | "kind" | "sequence" | "reason" | "recordedAt"
> {
  fields: string[];
  lines: string[];
  sources: Pick<UpdateEntry["sources"][number], "label" | "url">[];
}

export interface PageRevision {
  entries: PageEntry[];
  summary?: EventChangeSummary;
}

export interface PageCalendar {
  initializedAt: string;
  active: [
    id: string,
    sequence: number,
    createdAt: string,
    modifiedAt: string,
  ][];
  history: [id: string, item: PageRevision][];
}

/** 先在完整快照上逐场验算，页面只携带版本、已核对的差异和历史来源。
 * 新增修订的 record.after 已含整份主档，不能再把它和订阅快照重复发送。 */
export function projectPageCalendar(
  events: readonly EventRecord[],
  updates: unknown,
  state: unknown,
): PageCalendar {
  const { index, revisions, initializedAt } = checkedCalendar(
    events,
    updates,
    state,
  );
  return {
    initializedAt,
    active: Array.from(revisions, ([id, row]) => [
      id,
      row.sequence,
      row.createdAt,
      row.modifiedAt,
    ]),
    history: Array.from(index, ([id, item]) => [
      id,
      {
        summary: item.summary,
        entries: item.entries.map((entry) => ({
          eventId: id,
          title: entry.title,
          kind: entry.kind,
          sequence: entry.sequence,
          reason: entry.reason,
          recordedAt: entry.recordedAt,
          fields: entry.changes.map((change) => change.field),
          lines: revisionMessages(entry, false),
          sources: distinctUpdateSources(entry.sources).map(
            ({ label, url }) => ({ label, url }),
          ),
        })),
      },
    ]),
  };
}

/** 独立编译与正式包共用读取端。台账不全时不推断任何场次的版本。 */
export function readPageCalendar(
  events: readonly EventRecord[],
  page: PageCalendar,
) {
  const index = new Map(page.history);
  const revisions = new Map<string, ManualCalendarRevision>();
  if (
    !Number.isFinite(Date.parse(page.initializedAt)) ||
    events.length !== page.active.length ||
    index.size !== page.history.length
  )
    throw new Error("演出日历数量不一致");
  for (const [i, event] of events.entries()) {
    const [id, sequence, createdAt, modifiedAt] = page.active[i];
    const item = index.get(id);
    const first = item?.entries[0];
    const last = item?.entries.at(-1);
    if (
      id !== event.id ||
      revisions.has(id) ||
      createdAt !==
        (first?.kind === "added" ? first.recordedAt : page.initializedAt) ||
      sequence !== (last?.sequence ?? 0) ||
      (last
        ? last.kind === "withdrawn" ||
          last.recordedAt !== modifiedAt ||
          last.title !== event.title
        : createdAt !== modifiedAt)
    )
      throw new Error("场次与日历版本不一致");
    revisions.set(id, {
      sequence,
      createdAt,
      modifiedAt,
      summary: item?.summary,
      messages: item?.summary?.messages ?? [],
      sourceUrl: preferredEventSource(event)!.url,
      serializedEvent: JSON.stringify(event),
    });
  }
  for (const [id, item] of index) {
    const last = item.entries.at(-1);
    let previousAt = Date.parse(page.initializedAt);
    let next = item.entries[0]?.kind === "added" ? 0 : 1;
    for (const entry of item.entries) {
      const recordedAt = Date.parse(entry.recordedAt);
      if (
        entry.eventId !== id ||
        entry.sequence !== next ||
        !(recordedAt > previousAt)
      )
        throw new Error("修订历史与页面不一致");
      previousAt = recordedAt;
      next++;
    }
    if (
      !last ||
      revisions.has(id) === (last.kind === "withdrawn") ||
      (item.summary &&
        !item.entries.some(
          (entry) =>
            entry.sequence === item.summary!.sequence &&
            entry.recordedAt === item.summary!.recordedAt,
        ))
    ) {
      throw new Error("修订历史与页面不一致");
    }
  }
  return { index, revisions };
}

type Performer = EventRecord["performers"][number];

function readLineup(value: string | null): Performer[] {
  const rows: unknown = JSON.parse(value ?? "null");
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (row) =>
        row &&
        typeof row.name === "string" &&
        (row.groupId === null || typeof row.groupId === "string"),
    )
  )
    throw new Error("阵容修订无效");
  return rows;
}

function compareLineup(
  before: readonly Performer[],
  after: readonly Performer[],
) {
  // 先匹配稳定 ID，再核对同名异档。不能把错绑、更名或单纯缺席推断成退演。
  const remaining = [...after];
  const changes: string[] = [];
  const removed: { performer: Performer; message: string }[] = [];
  const unmatched: Performer[] = [];
  for (const old of before) {
    const position = remaining.findIndex((p) =>
      old.groupId
        ? old.groupId === p.groupId
        : !p.groupId && old.name === p.name,
    );
    if (position < 0) unmatched.push(old);
    else {
      const [current] = remaining.splice(position, 1);
      if (old.name !== current.name)
        changes.push("团名更新 · " + old.name + " → " + current.name);
    }
  }
  for (const old of unmatched) {
    const position = remaining.findIndex((p) => p.name === old.name);
    if (position < 0) {
      const message =
        "阵容移除 · " + old.name + "（仅涉及该团，原因见修订说明）";
      changes.push(message);
      removed.push({ performer: old, message });
    } else {
      const [current] = remaining.splice(position, 1);
      changes.push(
        "档案关联更正 · " +
          old.name +
          "（" +
          (old.groupId ?? "未绑定") +
          " → " +
          (current.groupId ?? "未绑定") +
          "）",
      );
    }
  }
  for (const item of remaining) changes.push("阵容新增 · " + item.name);
  return { messages: changes, removed, after };
}

export function lineupMessages(
  before: readonly Performer[],
  after: readonly Performer[],
): string[] {
  return compareLineup(before, after).messages;
}

export function lineupRevision(change: UpdateChange) {
  return compareLineup(readLineup(change.before), readLineup(change.after));
}

export function lineupChangeMessages(change: UpdateChange): string[] {
  return lineupRevision(change).messages;
}

const important = [
  "status",
  "date",
  "province",
  "city",
  "venue",
  "address",
  "opensAt",
  "startsAt",
  "endsAt",
  "performers",
  "title",
];

export function revisionMessages(
  entry: UpdateEntry,
  includeReason = true,
): string[] {
  if (entry.kind === "added") return [];
  if (entry.kind === "withdrawn") return ["资料已撤下，不能据此认定整场取消"];
  const messages =
    entry.kind === "restored" ? ["资料已恢复，请重新核对安排"] : [];
  for (const field of important) {
    const change = entry.changes.find((item) => item.field === field);
    if (!change) continue;
    if (field === "performers") {
      messages.push(...lineupChangeMessages(change));
    } else {
      messages.push(
        updateFieldLabel(field) +
          " · " +
          formatUpdateValue(change.before, field) +
          " → " +
          formatUpdateValue(change.after, field),
      );
    }
  }
  if (
    includeReason &&
    (messages.length || entry.changes.some((item) => item.field === "notes"))
  )
    messages.push("修订说明 · " + entry.reason);
  return messages;
}
