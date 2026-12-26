import type { EventRecord, EventSource } from "./model.ts";

const day = 86400000;
const offset = 8 * 3600000;
const inChina = (date: string, time: string) =>
  Date.parse(date + "T" + time + ":00+08:00");

type BeijingForm = "date" | "short" | "minute";
let historicalFormats: Partial<Record<BeijingForm, Intl.DateTimeFormat>> | undefined;

/** 当代公告与日程使用同一 UTC+8 口径；历史资料仍查上海时区，保留曾用的夏令时。 */
export function beijingLabel(time: number, form: BeijingForm): string {
  if (time >= Date.UTC(2000, 0, 1) && time < Date.UTC(2100, 0, 1)) {
    const stamp = new Date(time + offset).toISOString();
    const date = stamp.slice(form === "short" ? 5 : 0, 10).replaceAll("-", "/");
    return form === "date" ? date : date + " " + stamp.slice(11, 16);
  }
  historicalFormats ??= {};
  const formatter = historicalFormats[form] ??= new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: form === "short" ? undefined : "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: form === "date" ? undefined : "2-digit",
    minute: form === "date" ? undefined : "2-digit",
    hourCycle: "h23",
  });
  return formatter.format(time);
}

/** 只使用确知的当日结束时间。没有具体结束时间时，次日才归档。 */
export function eventHasEnded(
  event: Pick<EventRecord, "date" | "endsAt">,
  now = new Date(),
): boolean {
  return (
    now.getTime() >=
    (event.endsAt
      ? inChina(event.date, event.endsAt)
      : inChina(event.date, "00:00") + day)
  );
}

/** 到原定开演点只说明时刻已到。结束时间缺失的场次仍按北京时间跨日归档。 */
export function eventStartNotice(
  event: Pick<EventRecord, "status" | "date" | "startsAt" | "endsAt">,
  now: Date,
): string {
  if (
    !event.startsAt ||
    event.endsAt ||
    event.status === "cancelled" ||
    event.status === "postponed"
  )
    return "";
  return now.getTime() >= inChina(event.date, event.startsAt) &&
    !eventHasEnded(event, now)
    ? "已到原定开演时间，结束时间未知。是否已开演、已结束或仍可入场，请向主办方核实。"
    : "";
}

/** 长说明给出可辨认的开头，全文保留原始换行，避免在代理对中间截断。 */
export function eventNotePreview(text: string): string | null {
  const chars = Array.from(text);
  if (chars.length <= 80 && text.split(/\r\n?|\n/u, 3).length <= 2) return null;
  return (
    chars.slice(0, 32).join("").replace(/\s+/gu, " ").trim() +
    (chars.length > 32 ? "…" : "")
  );
}

// 仅用于首条是历史汇总或百科的记录，直接票务原文优先于二手线索。
const fallbackPriority: Record<EventSource["kind"], number> = {
  official: 3,
  organizer: 3,
  venue: 2,
  ticketing: 1,
  aggregator: 0,
  wiki: 0,
};

/** 维护端复核取消、改期和改场时已把本次直接依据排在首位。采集日期不能代表公告先后。 */
export function preferredEventSource(
  event: Pick<EventRecord, "sources">,
): EventSource | undefined {
  const first = event.sources[0];
  if (first && first.kind !== "aggregator" && first.kind !== "wiki")
    return first;
  let best: EventSource | undefined;
  let priority = 0;
  for (const candidate of event.sources) {
    const rank = fallbackPriority[candidate.kind];
    if (
      !best ||
      rank > priority ||
      (rank === priority &&
        Date.parse(candidate.observedAt) > Date.parse(best.observedAt))
    ) {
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
      start > now &&
      start < next &&
      e.status !== "cancelled" &&
      e.status !== "postponed"
    )
      next = start;
    if (soon > now && soon < next) next = soon;
  }
  return next;
}

export function watchEventClock(
  events: readonly EventRecord[],
  refresh: () => void,
  resume?: () => void,
) {
  let timer = 0;
  let disposed = false;
  let deadline = nextEventBoundary(events, Date.now());
  const check = () => {
    if (disposed) return;
    window.clearTimeout(timer);
    if (document.visibilityState === "hidden") return;
    const now = Date.now();
    const elapsed = deadline <= now;
    if (elapsed) deadline = nextEventBoundary(events, now);
    // 重绘可能恢复焦点或换掉整组监听，先登记下一次计时，供重入检查或释放时取消。
    timer = window.setTimeout(check, Math.max(1, deadline - now));
    if (elapsed) refresh();
  };
  const resumeVisible = () => {
    // 整机休眠时标签可能始终可见。到期重绘已会复核盘面，未到期才单独补查漏掉的通知。
    if (
      !disposed &&
      document.visibilityState !== "hidden" &&
      deadline > Date.now()
    )
      resume?.();
    check();
  };
  const pause = () => window.clearTimeout(timer);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", check);
  window.addEventListener("focus", resumeVisible);
  document.addEventListener("visibilitychange", resumeVisible);
  check();
  return () => {
    disposed = true;
    pause();
    window.removeEventListener("pagehide", pause);
    window.removeEventListener("pageshow", check);
    window.removeEventListener("focus", resumeVisible);
    document.removeEventListener("visibilitychange", resumeVisible);
  };
}
