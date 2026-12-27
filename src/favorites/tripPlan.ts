import type { EventRecord, EventStatus } from "../events/model";
import { normalizeRegionName } from "../catalog/model.ts";
import { discoveryDate } from "../discover/model.ts";
import { eventHasEnded, eventStartNotice } from "../events/facts.ts";
import { outdatedTrip, type Trip } from "../preferences/trips.ts";

export const tripGroups = {
  soon: "近 48 小时",
  pending: "待核实",
  future: "未来",
  ended: "已结束 / 日期已过",
  cancelled: "已取消",
};
export const statusText: Record<EventStatus, string> = {
  scheduled: "计划举行",
  postponed: "已延期，原安排失效",
  cancelled: "整场已取消",
  unconfirmed: "安排待确认",
};
const labels = {
  status: "整场状态",
  date: "日期",
  province: "省份",
  city: "城市",
  venue: "场馆",
  address: "地址",
  opensAt: "入场",
  startsAt: "开演",
  endsAt: "结束",
  title: "名称",
};
type Change = { label: string; before: string; after: string; risk: number };
type Group = keyof typeof tripGroups;
export interface TripReview {
  saved: Trip;
  event: EventRecord | undefined;
  outdated: boolean;
  historical: boolean;
  scheduleWarning: string | null;
  group: Group;
  changes: Change[];
  conflicts: string[];
}

function changesSince(
  saved: Trip,
  event: EventRecord,
  following: Set<string>,
): Change[] {
  const changes: Change[] = [];
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    if (saved[key] === event[key]) continue;
    const display = (row: Pick<Trip, keyof typeof labels>) =>
      key === "status" ? statusText[row.status] : (row[key] ?? "未知");
    const risk = key === "status" ? 0 : key === "title" ? 4 : 1;
    changes.push({
      label: labels[key],
      before: display(saved),
      after: display(event),
      risk,
    });
  }

  if (saved.notes !== event.notes && (saved.notes !== null || event.notes)) {
    changes.push({
      label: event.notes.includes("售罄")
        ? "公开说明（售罄不代表取消）"
        : "公开说明",
      before: saved.notes === null ? "旧清单未记录" : saved.notes || "无",
      after: event.notes || "无",
      risk: 1,
    });
  }

  // 沿用日历修订的两轮配对顺序，先消耗稳定 ID，再匹配其余同名项。
  const remaining = [...event.performers];
  const unmatched: Trip["performers"] = [];
  for (const old of saved.performers) {
    const index = remaining.findIndex((p) =>
      old.groupId !== null
        ? old.groupId === p.groupId
        : p.groupId === null && p.name === old.name,
    );
    if (index < 0) unmatched.push(old);
    else {
      const [current] = remaining.splice(index, 1);
      if (current.name !== old.name)
        changes.push({
          label: "团名更新",
          before: old.name,
          after: current.name,
          risk: 3,
        });
    }
  }
  for (const old of unmatched) {
    const position = remaining.findIndex((p) => p.name === old.name);
    const followed = old.groupId !== null && following.has(old.groupId);
    if (position >= 0) {
      const [current] = remaining.splice(position, 1);
      changes.push({
        label: "档案关联更正 · " + old.name,
        before: old.groupId ?? "未绑定",
        after: current.groupId ?? "未绑定",
        risk:
          followed || (current.groupId && following.has(current.groupId))
            ? 1
            : 2,
      });
    } else
      changes.push({
        label: followed ? "关注团阵容变动" : "阵容变动",
        before: old.name,
        after: "当前阵容未列出，原因待核",
        risk: followed ? 1 : 2,
      });
  }
  for (const p of remaining)
    changes.push({
      label: "当前阵容",
      before: "原清单未列此项",
      after: p.name,
      risk: 3,
    });
  return changes.sort((a, b) => a.risk - b.risk);
}

const at = (date: string, time: string) =>
  Date.parse(date + "T" + time + ":00+08:00");

export function tripGroup(event: EventRecord | undefined, now: Date): Group {
  if (!event || event.status === "postponed") return "pending";
  if (event.status === "cancelled") return "cancelled";
  if (eventHasEnded(event, now)) return "ended";
  // 当天原定开演点已到而结束未知，仍参与同日时段复核，但不能说临近或已结束。
  if (eventStartNotice(event, now)) return "pending";
  const limit = now.getTime() + 48 * 60 * 60 * 1000;
  if (event.startsAt)
    return at(event.date, event.startsAt) <= limit ? "soon" : "future";
  // 只知道日期时按整天判断。边界日不借入场时间或零点代替开演。
  const boundary = discoveryDate(new Date(limit));
  return event.date < boundary
    ? "soon"
    : event.date > boundary
      ? "future"
      : "pending";
}

// 每场只规范化一次，避免同日两两比较时反复处理地名。展示仍沿用原始记录。
export function comparisonSlot({
  startsAt,
  endsAt,
  city,
  province,
}: EventRecord) {
  return {
    startsAt,
    endsAt,
    city: city && normalizeRegionName(city),
    province: province && normalizeRegionName(province),
  };
}
type ComparisonSlot = ReturnType<typeof comparisonSlot>;

export function crossCity(first: ComparisonSlot, second: ComparisonSlot) {
  // 同名城市只有双方都标明省份且确实不同时才提示跨城，不从省份推断缺失的城市。
  return !!(
    first.city &&
    second.city &&
    (first.city !== second.city ||
      (first.province && second.province && first.province !== second.province))
  );
}

export function compareTimes(first: ComparisonSlot, second: ComparisonSlot) {
  if (!first.startsAt || !second.startsAt)
    return { priority: 1, text: "开演时间不全，无法判断是否冲突" };
  if (first.startsAt === second.startsAt)
    return { priority: 0, text: "开演时间相同" };
  if (!first.endsAt)
    return { priority: 1, text: "前场结束时间未知，无法判断是否冲突" };
  if (first.endsAt > second.startsAt)
    return { priority: 0, text: "已知时段重叠" };
  if (crossCity(first, second))
    return { priority: 2, text: "跨城，未计路程，请核对交通" };
  return null;
}

function timeLabel(event: EventRecord): string {
  return (
    (event.city ?? "城市待核") +
    " · " +
    event.title +
    "（" +
    (event.startsAt ?? "开演待核") +
    " – " +
    (event.endsAt ?? "结束待核") +
    "）"
  );
}

function compareRows(a: TripReview, b: TripReview): number {
  return tripOrder(a.event ?? a.saved, b.event ?? b.saved);
}

export function tripOrder(
  x: Pick<Trip, "date" | "startsAt" | "id">,
  y: Pick<Trip, "date" | "startsAt" | "id">,
): number {
  return (
    x.date.localeCompare(y.date) ||
    (x.startsAt ?? "99:99").localeCompare(y.startsAt ?? "99:99") ||
    x.id.localeCompare(y.id)
  );
}

export function inactiveWarning(event: EventRecord | undefined): string | null {
  return event?.status === "cancelled" || event?.status === "postponed"
    ? statusText[event.status] + "，请勿按原安排出发。"
    : null;
}

function scheduleWarning(
  saved: Trip,
  event: EventRecord | undefined,
  now: Date,
  historical: boolean,
): string | null {
  if (!event || eventHasEnded(saved, now)) return null;
  // 整场失效优先于时刻比较。即使旧记录没有结束时间、新补录的时间已过，也要提醒到旧日期结束。
  const inactive = inactiveWarning(event);
  if (inactive) return saved.status !== event.status ? inactive : null;
  // 跨日先比较日期。同日只比较双方都有的时刻，不能把新补录的结束时间当成提前。
  const advanced =
    event.date < saved.date ||
    (event.date === saved.date &&
      ((event.startsAt && saved.startsAt && event.startsAt < saved.startsAt) ||
        (event.endsAt && saved.endsAt && event.endsAt < saved.endsAt)));
  if (!advanced) return null;
  if (!historical)
    return event.startsAt && now.getTime() >= at(event.date, event.startsAt)
      ? "原定时间已提前，请勿按原安排出发。"
      : null;
  return event.endsAt
    ? "时间已提前，新时段已过，请勿按原安排出发。"
    : "日期已提前，新日期已过，结束时间未知。请勿按原安排出发。";
}

export function orderedTripRows(
  trips: readonly Trip[],
  events: readonly EventRecord[],
  followed: readonly string[],
  now: Date,
  dataTime: number | null = null,
  stale?: ReadonlySet<string>,
) {
  const byId = new Map(events.map((event) => [event.id, event]));
  const following = new Set(followed);
  const rows: TripReview[] = trips.map((saved) => {
    const record = byId.get(saved.id);
    // 即使其他标签重新写回与本页完全相同的快照，也不能抹掉已核实的版本冲突。
    const outdated =
      !!stale?.has(saved.id) ||
      (!!record && outdatedTrip(saved, record, dataTime));
    const event = outdated ? undefined : record;
    const historical = !!event && eventHasEnded(event, now);
    return {
      saved,
      event,
      outdated,
      historical,
      scheduleWarning: scheduleWarning(saved, event, now, historical),
      group:
        outdated && saved.status === "cancelled"
          ? "cancelled"
          : tripGroup(event, now),
      changes: event ? changesSince(saved, event, following) : [],
      conflicts: [],
    };
  });
  return rows.sort(compareRows);
}

export function reviewTrips(...args: Parameters<typeof orderedTripRows>) {
  const rows = orderedTripRows(...args);
  const active = rows.flatMap((row) =>
    row.event?.status === "scheduled" && row.group !== "ended"
      ? [
          {
            row,
            event: row.event,
            slot: comparisonSlot(row.event),
            notices: [] as { priority: number; text: string }[],
          },
        ]
      : [],
  );
  for (let i = 0; i < active.length; i++) {
    const first = active[i];
    for (let j = i + 1; j < active.length; j++) {
      const second = active[j];
      if (first.event.date !== second.event.date) break;
      const reason = compareTimes(first.slot, second.slot);
      if (reason) {
        first.notices.push({
          priority: reason.priority,
          text: reason.text + " · " + timeLabel(second.event),
        });
        second.notices.push({
          priority: reason.priority,
          text: reason.text + " · " + timeLabel(first.event),
        });
      }
    }
    first.row.conflicts = first.notices
      .sort((a, b) => a.priority - b.priority)
      .map((notice) => notice.text);
  }
  const risk = (row: TripReview) => row.changes[0]?.risk ?? 0;
  const priority = rows
    .filter(
      (row) =>
        !row.event ||
        row.scheduleWarning ||
        (!row.historical && row.changes.length),
    )
    .sort((a, b) => risk(a) - risk(b) || compareRows(a, b));
  return { rows, priority };
}
