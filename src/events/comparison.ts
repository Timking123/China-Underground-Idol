import { element, link } from "../groups/dom";
import {
  compareTimes,
  comparisonSlot,
  crossCity,
  orderedTripRows,
  tripOrder,
  type TripReview,
} from "../favorites/tripPlan";
import { compareAddresses, verifiedVenue } from "../favorites/tripShare";
import type { Trip } from "../preferences/trips";
import { eventHasEnded, preferredEventSource } from "./facts";
import type { EventRecord } from "./model";
import {
  buildVenueNavigationUrl,
  eventFieldLabel,
  type EventVerificationRecord,
} from "./verification";

type Records = ReadonlyMap<string, EventVerificationRecord>;

// 只认已核地址起首的明示行政区。商圈、场馆名和相似路名都不能证明跨区。
function district(value: string) {
  const name = value.match(/^([\p{Script=Han}]{1,7}?)区/u)?.[1];
  return name &&
    !/[省市区县路街道镇乡村巷号馆]|(?:小|校|园|景|社|片|商)$/u.test(name)
    ? name
    : undefined;
}

function places(a: EventRecord, b: EventRecord, records: Records) {
  if (crossCity(comparisonSlot(a), comparisonSlot(b))) return "跨城";
  if (
    !buildVenueNavigationUrl(a, records.get(a.id)) ||
    !buildVenueNavigationUrl(b, records.get(b.id))
  )
    return "场馆或地址待核";
  const address = compareAddresses(a, b);
  if (!address) return "请核对场馆和地址";
  const { sameName, sameAddress, ambiguous } = address;
  if (sameAddress)
    return sameName ? "同名场馆 · 请核对入口" : "疑似同址 · 请核对场馆";
  if (ambiguous) return "请核对场馆和地址";
  const from = district(address.from),
    to = district(address.to);
  if (from && to && from !== to) return sameName ? "同名场馆 · 跨区" : "跨区";
  return sameName ? "同名场馆 · 地址不同" : "换馆";
}

function checkedStart(event: EventRecord, records: Records) {
  return (
    event.startsAt &&
    eventFieldLabel(event, records.get(event.id), "startsAt") === event.startsAt
  );
}

function interval(
  a: EventRecord,
  b: EventRecord,
  records: Records,
  pending: boolean,
) {
  const risk = compareTimes(comparisonSlot(a), comparisonSlot(b));
  const uncertain: string[] = [];
  const checked = (field: "date" | "status") =>
    [a, b].every(
      (event) =>
        eventFieldLabel(event, records.get(event.id), field) === event[field],
    );
  if (!checked("date")) uncertain.push("日期待核");
  if (
    a.status !== "scheduled" ||
    b.status !== "scheduled" ||
    !checked("status")
  )
    uncertain.push("举行安排待核");
  // 即使日期或举行状态仍待核，也提示按现有资料可见的冲突。不能给出确定的可用分钟数。
  const warning = (text: string, priority = 1) => ({
    text: [...uncertain, text].filter(Boolean).join(" · "),
    priority,
  });
  if (
    !a.startsAt ||
    !b.startsAt ||
    !checkedStart(a, records) ||
    !checkedStart(b, records)
  )
    return warning("开演时间待核，无法判断先后");
  const conflict = (text: string) =>
    warning((uncertain.length ? "按收录时段，" : "") + text, 0);
  if (a.startsAt === b.startsAt && risk) return conflict(risk.text);
  if (!a.endsAt || eventFieldLabel(a, records.get(a.id), "endsAt") !== a.endsAt)
    return warning("前场结束时间待核");
  if (a.startsAt >= a.endsAt || (b.endsAt && b.startsAt >= b.endsAt))
    return warning("时段待核");
  if (a.endsAt === b.startsAt) return conflict("前场结束即开演，没有换场间隔");
  if (risk?.priority === 0) return conflict(risk.text);
  if (uncertain.length) return warning("");
  if (risk) return warning("请核对交通，未计路程", 2);
  if (pending) return warning("行程有变化，请先核对");
  if (!verifiedVenue(a, records) || !verifiedVenue(b, records))
    return warning("时间或地点待核", 3);
  const minutes = (time: string) =>
    Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return warning(
    "前场结束到后场开演相隔 " +
      (minutes(b.startsAt) - minutes(a.endsAt)) +
      " 分钟，未计交通和入场",
    3,
  );
}

// 只对本页已核主档做一次排序，不能用旧快照补时间，也不能让筛选隐藏的行程消失。
export function sameDayPlan(
  trips: Trip[],
  events: EventRecord[],
  now: Date,
  dataTime: number,
  stale: ReadonlySet<string>,
) {
  const days = new Map<string, TripReview[]>();
  for (const row of orderedTripRows(trips, events, [], now, dataTime, stale)) {
    const event = row.event;
    if (
      !event ||
      row.historical ||
      event.status === "cancelled" ||
      event.status === "postponed"
    )
      continue;
    const list = days.get(event.date) ?? [];
    list.push(row);
    days.set(event.date, list);
  }
  return days;
}

export function comparisons(
  candidate: EventRecord,
  day: TripReview[],
  records: Records,
) {
  const next = day.findIndex((row) => tripOrder(candidate, row.event!) <= 0);
  const at = next < 0 ? day.length : next;
  const saved = day[at]?.saved.id === candidate.id ? day[at] : undefined;
  const previous = day[at - 1],
    following = day[at + (saved ? 1 : 0)];
  // 邻场用于核对间隔。较早开演的长场、缺时或待核场也可能冲突，逐场核查并优先展示。
  return day
    .flatMap((row) => {
      if (row === saved) return [];
      const other = row.event!;
      const [a, b] =
        tripOrder(candidate, other) < 0
          ? [candidate, other]
          : [other, candidate];
      const pending = !!(row.changes.length || saved?.changes.length);
      const timing = interval(a, b, records, pending);
      const adjacent = row === previous || row === following;
      if (!adjacent && timing.priority === 3) return [];
      const label =
        !adjacent ||
        !checkedStart(a, records) ||
        !checkedStart(b, records) ||
        a.startsAt === b.startsAt
          ? "同日"
          : other === a
            ? "上一场"
            : "下一场";
      return {
        other,
        pending,
        priority: timing.priority,
        text:
          label +
          " · " +
          (other.venue ?? other.title) +
          " · " +
          places(a, b, records) +
          " · " +
          timing.text,
      };
    })
    .sort((a, b) => a.priority - b.priority);
}

function endpoint(
  event: EventRecord,
  record: EventVerificationRecord | undefined,
  selected: boolean,
) {
  const box = element("div");
  const field = (key: "startsAt" | "endsAt" | "venue" | "address") =>
    eventFieldLabel(event, record, key);
  box.append(
    element("strong", (selected ? "已加入" : "本场") + " · " + event.title),
    element(
      "p",
      (event.city ?? "城市待核") +
        " · " +
        field("venue") +
        " · " +
        field("address"),
    ),
    element("p", "开演 " + field("startsAt") + " · 结束 " + field("endsAt")),
  );
  const source = preferredEventSource(event);
  if (source) {
    const label =
      source.kind === "organizer" || source.kind === "official"
        ? "查看官宣"
        : "查看来源";
    const original = link(label + " ↗", source.url, true);
    original.setAttribute(
      "aria-label",
      label + " · " + event.title + "（在新窗口打开）",
    );
    box.append(original);
  }
  for (const key of ["startsAt", "endsAt"] as const) {
    if (field(key) === event[key]) continue;
    const label = key === "startsAt" ? "补充开演时间" : "补充结束时间";
    const report = link(
      label,
      "contribute.html?" +
        new URLSearchParams({ kind: "event", id: event.id, field: key }),
    );
    report.setAttribute("aria-label", label + " · " + event.title);
    box.append(report);
  }
  return box;
}

export function showComparisons(
  root: HTMLElement,
  events: EventRecord[],
  records: Records,
  trips: Trip[],
  now: Date,
  dataTime: number,
  stale: ReadonlySet<string>,
) {
  if (!trips.length && !root.querySelector(".events-comparison")) return;
  const days = sameDayPlan(trips, events, now, dataTime, stale);
  const byId = new Map(events.map((event) => [event.id, event]));
  for (const button of root.querySelectorAll<HTMLButtonElement>(
    ".events-entry-actions button[data-trip-id]",
  )) {
    const candidate = byId.get(button.dataset.tripId!);
    const actions = button.parentElement!;
    const old =
      actions.parentElement!.querySelector<HTMLElement>(".events-comparison");
    const day = candidate && days.get(candidate.date);
    const items =
      candidate &&
      day &&
      !button.hidden &&
      !eventHasEnded(candidate, now) &&
      !stale.has(candidate.id) &&
      candidate.status !== "cancelled" &&
      candidate.status !== "postponed"
        ? comparisons(candidate, day, records)
        : [];
    const active = button.getAttribute("aria-pressed") === "true";
    const key = JSON.stringify([
      active,
      items.map((item) => [item.other.id, item.text, item.pending]),
    ]);
    if (old?.dataset.view === key) continue;
    const focus = old?.contains(document.activeElement);
    old?.remove();
    button.removeAttribute("aria-describedby");
    if (candidate && items.length) {
      const section = element("div", "", "events-comparison");
      section.dataset.view = key;
      const hint = element("div");
      hint.id = "compare-" + candidate.id;
      for (const { text } of items) hint.append(element("strong", text));
      section.append(hint);
      button.setAttribute("aria-describedby", hint.id);
      const details = element("details");
      details.append(element("summary", "对照场馆、时间与官宣"));
      const stops = [candidate, ...items.map((item) => item.other)].sort(
        tripOrder,
      );
      for (const event of stops)
        details.append(
          endpoint(event, records.get(event.id), active || event !== candidate),
        );
      section.append(details);
      if (items.some((item) => item.pending))
        section.append(link("行程有变化，查看并确认", "favorites.html#trips"));
      actions.before(section);
    }
    if (focus)
      (button.hidden
        ? button.closest<HTMLElement>(".events-entry")
        : button
      )?.focus({ preventScroll: true });
  }
}
