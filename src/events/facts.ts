import type { EventRecord, EventSource } from "./model.ts";

const day = 86400000;
const offset = 8 * 3600000;
const inChina = (date: string, time: string) => Date.parse(date + "T" + time + ":00+08:00");

/** 只使用确知的当日结束时间。没有具体结束时间时，次日才归档。 */
export function eventHasEnded(event: Pick<EventRecord, "date" | "endsAt">, now = new Date()): boolean {
  return now.getTime() >= (event.endsAt ? inChina(event.date, event.endsAt) : inChina(event.date, "00:00") + day);
}

/** 到原定开演点只说明时刻已到。结束时间缺失的场次仍按北京时间跨日归档。 */
export function eventStartNotice(
  event: Pick<EventRecord, "status" | "date" | "startsAt" | "endsAt">,
  now: Date,
): string {
  if (
    !event.startsAt || event.endsAt ||
    event.status === "cancelled" || event.status === "postponed"
  ) return "";
  return now.getTime() >= inChina(event.date, event.startsAt) && !eventHasEnded(event, now)
    ? "已到原定开演时间，结束时间未知。是否已开演、已结束或仍可入场，请向主办方核实。"
    : "";
}

/** 长说明给出可辨认的开头，全文保留原始换行，避免在代理对中间截断。 */
export function eventNotePreview(text: string): string | null {
  const chars = Array.from(text);
  if (chars.length <= 80 && text.split(/\r\n?|\n/u, 3).length <= 2) return null;
  return chars.slice(0, 32).join("").replace(/\s+/gu, " ").trim() + (chars.length > 32 ? "…" : "");
}

/** 新的主办方核验与团体原文优先于聚合页。观察时间相同则保持原顺序。 */
export function preferredEventSource(event: Pick<EventRecord, "sources">): EventSource | undefined {
  // 核过的改场原文优先于较晚补充地址的公告，即使二者都是官方来源。
  // 无标记的旧主档保留原排序，已发布日历不会因此漂移。
  const first = event.sources[0];
  if (
    first && first.kind !== "aggregator" && first.kind !== "wiki" &&
    (first.primaryFor === "city" || first.primaryFor === "venue" ||
      event.sources.some((entry) => entry.kind === "venue" || entry.kind === "ticketing"))
  ) return first;
  let best: EventSource | undefined;
  let priority = 0;
  for (const candidate of event.sources) {
    const rank = candidate.kind === "official" || candidate.kind === "organizer" ? 3 : candidate.kind === "venue" ? 2 : 1;
    if (!best || rank > priority || (rank === priority && Date.parse(candidate.observedAt) > Date.parse(best.observedAt))) {
      best = candidate;
      priority = rank;
    }
  }
  return best;
}

/** 跨日、已知结束、原定开演后待核及进入 48 小时范围时重新计算。 */
export function nextEventBoundary(events: readonly EventRecord[], now: number) {
  let next = (Math.floor((now + offset) / day) + 1) * day - offset;
  for (const e of events) {
    const end = e.endsAt ? inChina(e.date, e.endsAt) : NaN;
    const start = e.startsAt ? inChina(e.date, e.startsAt) : NaN;
    const soon = start - 2 * day;
    if (end > now && end < next) next = end;
    if (
      !e.endsAt && start > now && start < next &&
      e.status !== "cancelled" && e.status !== "postponed"
    ) next = start;
    if (soon > now && soon < next) next = soon;
  }
  return next;
}

export function watchEventClock(events: readonly EventRecord[], refresh: () => void) {
  let timer = 0;
  let disposed = false;
  let deadline = nextEventBoundary(events, Date.now());
  const check = () => {
    window.clearTimeout(timer);
    if (disposed || document.visibilityState === "hidden") return;
    const now = Date.now();
    if (deadline <= now) {
      deadline = nextEventBoundary(events, now);
      refresh();
    }
    if (!disposed) timer = window.setTimeout(check, Math.max(1, deadline - now));
  };
  const pause = () => window.clearTimeout(timer);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", check);
  document.addEventListener("visibilitychange", check);
  check();
  return () => {
    disposed = true;
    pause();
    window.removeEventListener("pagehide", pause);
    window.removeEventListener("pageshow", check);
    document.removeEventListener("visibilitychange", check);
  };
}
