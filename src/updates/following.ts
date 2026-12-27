import { lineupRevision, placeKey } from "../events/revisions.ts";
import type { EventRecord } from "../events/model.ts";
import {
  formatUpdateValue,
  updateFieldLabel,
  type UpdateChange,
  type UpdateEntry,
} from "./model.ts";

export const categories = {
  important: "重要变更",
  added: "新增收录",
  other: "其他修订",
};
export type Category = keyof typeof categories;
export interface FollowingEvent {
  latest: UpdateEntry;
  history: UpdateEntry[];
  category: Category;
  messages: string[];
}

function present(value: string | null) {
  return value !== null && value !== "null" && value !== '""';
}

// 同次改绑由阵容差异判定。跨版返场按既有团号撤销旧退出记录，同名异团不能代替返场。
function removedPerformers(history: UpdateEntry[]) {
  const key = (p: EventRecord["performers"][number]) =>
    p.groupId ? "id:" + p.groupId : "name:" + p.name;
  const removed = new Map<string, string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    const change = entry.changes.find((item) => item.field === "performers");
    if (!change) continue;
    const diff = lineupRevision(change);
    for (const performer of diff.after) removed.delete(key(performer));
    for (const { performer, message } of diff.removed)
      removed.set(key(performer), message);
  }
  return removed.values();
}

// 对比最早可见的修订前值和最后值，撤回的变更留在原始记录。补来源不能冲掉改场。
function summarize(history: UpdateEntry[]): FollowingEvent {
  const latest = history[0];
  const messages: string[] = [];
  const net = new Map<string, UpdateChange>();
  for (const entry of history) {
    for (const change of entry.changes) {
      const existing = net.get(change.field);
      // 倒序回溯到首次已知值，不能把空白补录当提前，也不能让空白吞掉补录后的变化。
      if (existing)
        existing.before = present(change.before) ? change.before : change.after;
      else net.set(change.field, { ...change });
    }
  }
  let currentStatus = net.get("status")?.after;
  // 首次收录可能已经延期或取消。只取明确的状态，后续修订优先。
  const initial = net.get("record")?.after;
  if (currentStatus === undefined && initial) {
    try {
      const row = JSON.parse(initial) as { status?: unknown } | null;
      if (row?.status === "postponed" || row?.status === "cancelled")
        currentStatus = JSON.stringify(row.status);
    } catch {
      // 早期记录可能没有结构化快照，保留原始差异。
    }
  }
  const lineup = net.get("performers");
  for (const [field, change] of net)
    if (change.before === change.after) net.delete(field);
  if (latest.kind === "withdrawn")
    return {
      latest,
      history,
      category: "other",
      messages: ["资料已撤下，不能据此认定整场取消"],
    };

  if (currentStatus === '"cancelled"')
    messages.push("整场已取消，请勿按原安排出发");
  else if (currentStatus === '"postponed"')
    messages.push("已延期，请等待重新定档");
  else if (currentStatus && net.has("status"))
    messages.push("举行安排变更 · " + formatUpdateValue(currentStatus));
  const date = net.get("date");
  for (const name of [
    "date",
    "opensAt",
    "startsAt",
    "endsAt",
    "city",
    "venue",
    "address",
  ]) {
    const change = net.get(name);
    if (!change || !present(change.before)) continue;
    if (!present(change.after)) {
      messages.push(updateFieldLabel(name) + "待核，请勿沿用原安排");
      continue;
    }
    const before = formatUpdateValue(change.before),
      after = formatUpdateValue(change.after);
    if (
      (name === "venue" || name === "city" || name === "address") &&
      placeKey(before) === placeKey(after)
    )
      continue;
    // 跨日只看日期先后。不把改到次日的上午说成提前，也不把补录称为换馆。
    const earlier =
      (name === "date" || (!date && name.endsWith("At"))) && after < before;
    const label =
      name === "venue"
        ? "换馆"
        : updateFieldLabel(name) + (earlier ? "提前" : "变更");
    messages.push(label + " · " + before + " → " + after);
  }
  if (lineup) {
    try {
      messages.push(...removedPerformers(history));
    } catch {
      messages.push("阵容变更待核，请查看修订原文");
    }
  }
  const category = messages.length
    ? "important"
    : history.length === 1 && latest.kind === "added"
      ? "added"
      : "other";
  return { latest, history, category, messages };
}

/** 输入为已按关注范围筛选的修订。按场次而非关注命中数计数，历史不标为未读。 */
export function groupFollowing(entries: readonly UpdateEntry[]) {
  const grouped = new Map<string, UpdateEntry[]>();
  for (const entry of entries) {
    const revisions = grouped.get(entry.eventId) ?? [];
    revisions.push(entry);
    grouped.set(entry.eventId, revisions);
  }
  const result: Record<Category, FollowingEvent[]> = {
    important: [],
    added: [],
    other: [],
  };
  for (const history of grouped.values()) {
    const event = summarize(history.sort((a, b) => b.sequence - a.sequence));
    result[event.category].push(event);
  }
  return result;
}
