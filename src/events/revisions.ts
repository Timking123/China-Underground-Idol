import type { CalendarRevision, EventRecord } from "./model.ts";
import type { UpdateDataset, UpdateEntry } from "../updates/model.ts";
import { formatUpdateValue, updateFieldLabel } from "../updates/model.ts";
import { canonical, type FeedState } from "../subscriptions/model.ts";

export interface EventRevision extends CalendarRevision {
  entries: UpdateEntry[];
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
    index.set(entry.eventId, {
      entries,
      sequence: entry.sequence,
      modifiedAt: entry.recordedAt,
      createdAt:
        previous?.createdAt ??
        (entry.kind === "added" ? entry.recordedAt : history.initializedAt),
      messages: revisionMessages(entry),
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
  index: ReadonlyMap<string, EventRevision>,
): Map<string, CalendarRevision> {
  const result = new Map<string, CalendarRevision>();
  for (const event of events) {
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
    result.set(
      event.id,
      revision ?? {
        sequence: 0,
        createdAt: history.initializedAt,
        modifiedAt: history.initializedAt,
        messages: [],
      },
    );
  }
  return result;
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

function lineupMessages(before: Performer[], after: Performer[]): string[] {
  // 先匹配稳定 ID，再核对同名异档。不能把错绑、更名或单纯缺席推断成退演。
  const remaining = [...after];
  const changes: string[] = [];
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
    if (position < 0)
      changes.push("阵容移除 · " + old.name + "（仅涉及该团，原因见修订说明）");
    else {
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
  return changes;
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
      messages.push(
        ...lineupMessages(readLineup(change.before), readLineup(change.after)),
      );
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
