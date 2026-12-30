import {
  eventHasEnded,
  eventStartNotice,
  watchEventClock,
} from "../events/facts.ts";
import {
  isGroupArchive,
  normalizeRegionName,
  type CatalogGroup,
} from "../catalog/model.ts";
import type { EventRecord } from "../events/model";
import type { Preferences } from "../preferences/model.ts";
import type { TripStore } from "../preferences/trips.ts";
import { versionNotice } from "../site/reading.ts";

export type DiscoveryGroup = Pick<
  CatalogGroup,
  | "id"
  | "name"
  | "avatar"
  | "visual"
  | "status"
  | "isActive"
  | "styleState"
  | "styleLabel"
> & {
  activity: Pick<CatalogGroup["activity"], "city">;
  profileInfo?: Pick<NonNullable<CatalogGroup["profileInfo"]>, "styleBasis">;
};

export interface DiscoveryCity {
  name: string;
  groupCount: number;
  upcomingCount: number;
  pastCount: number;
  reviewCount?: number;
}

/** UTC+8 日期只用于日程筛选，不改写活动状态或来源观察时间。 */
export function discoveryDate(now: Date): string {
  if (!Number.isFinite(now.getTime())) throw new RangeError("当前日期无效");
  return new Date(now.getTime() + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

/** 页面和构建都按主要活动地筛选，再使用相同的档案顺序和数量。 */
export function groupsForCity(
  groups: readonly DiscoveryGroup[],
  city: string | null,
): DiscoveryGroup[] {
  return discoveryGroups(
    city
      ? groups.filter(
          (g) =>
            g.activity.city && normalizeRegionName(g.activity.city) === city,
        )
      : groups,
  );
}

/** 保留档案顺序，不从粉丝量、图片或缺失资料推断推荐次序。 */
export function discoveryGroups(
  groups: readonly DiscoveryGroup[],
  limit = 6,
): DiscoveryGroup[] {
  return groups
    .filter((group) => isGroupArchive(group) && group.isActive)
    .slice(0, Math.max(0, limit));
}

/** 先匹配城市、团体和日期，再区分版本冲突。限额只作用于可见记录。 */
export function visibleSchedule(
  matches: readonly EventRecord[],
  stale?: ReadonlySet<string>,
) {
  const visible = matches.filter((event) => !stale?.has(event.id));
  return {
    visible,
    total: matches.length,
    hidden: matches.length - visible.length,
  };
}

function byStart(a: EventRecord, b: EventRecord) {
  return (
    a.date.localeCompare(b.date) ||
    (a.startsAt ?? "99:99").localeCompare(b.startsAt ?? "99:99") ||
    a.id.localeCompare(b.id)
  );
}

/** 保留旧接口的全部状态。限制条数时先列可选场次，再列入场待核与失效提醒。 */
export function discoveryEvents(
  events: readonly EventRecord[],
  now: Date,
  limit = 3,
): EventRecord[] {
  const { dates, pending, warnings } = agendaSections(
    events.filter((event) => !eventHasEnded(event, now)),
    now,
  );
  return [...dates, ...pending, ...warnings].slice(0, Math.max(0, limit));
}

/** 城市仅来自正式主要活动地或活动字段，使用共享归一化，不推断归属。 */
export function discoveryCities(
  groups: readonly DiscoveryGroup[],
  events: readonly EventRecord[],
  now: Date,
  normalize: (value: string) => string,
): DiscoveryCity[] {
  const cities = new Map<string, DiscoveryCity>();
  const getCity = (value: string | null): DiscoveryCity | null => {
    if (!value) return null;
    const name = normalize(value);
    if (!name) return null;
    let item = cities.get(name);
    if (!item) {
      item = { name, groupCount: 0, upcomingCount: 0, pastCount: 0 };
      cities.set(name, item);
    }
    return item;
  };
  for (const group of groups) {
    if (isGroupArchive(group) && group.isActive) {
      const city = getCity(group.activity.city);
      if (city) city.groupCount += 1;
    }
  }
  for (const event of events) {
    const city = getCity(event.city);
    if (city) {
      if (eventHasEnded(event, now)) city.pastCount += 1;
      else if (
        eventStartNotice(event, now) ||
        stopped(event) ||
        inOriginalWindow(event, now)
      )
        city.reviewCount = (city.reviewCount ?? 0) + 1;
      else city.upcomingCount += 1;
    }
  }
  const score = (city: DiscoveryCity) =>
    city.groupCount +
    city.upcomingCount +
    city.pastCount +
    (city.reviewCount ?? 0);
  return [...cities.values()].sort(
    (a, b) =>
      score(b) - score(a) ||
      b.groupCount - a.groupCount ||
      a.name.localeCompare(b.name, "zh-CN"),
  );
}

export function groupUrl(id: string): string {
  return `group.html?${new URLSearchParams({ group: id })}`;
}

export function eventUrl(event: Pick<EventRecord, "id">): string {
  // 使用 all 保持跨日后的深链接可达，详情页负责定位与日期提示。
  return `events.html?period=all#${encodeURIComponent(event.id)}`;
}

export function cityUrl(city: DiscoveryCity): string {
  const params = new URLSearchParams({ city: city.name });
  if (
    !city.groupCount &&
    !city.upcomingCount &&
    !city.reviewCount &&
    city.pastCount
  )
    params.set("period", "past");
  return `city.html?${params}`;
}

export const quickPeriods = [
  "upcoming",
  "today",
  "tomorrow",
  "weekend",
] as const;
export type QuickPeriod = (typeof quickPeriods)[number];
export function quickPeriod(value: string | null): QuickPeriod {
  return quickPeriods.find((period) => period === value) ?? "upcoming";
}

/** 所有日期以北京时间自然日为界。周日仍在本周末内，但不再推荐周六。 */
export function calendarWindow(now: Date, period: QuickPeriod) {
  const today = discoveryDate(now);
  const anchor = Date.parse(today + "T00:00:00Z");
  const offset = (days: number) =>
    new Date(anchor + days * 86400000).toISOString().slice(0, 10);
  if (period === "today") return { from: today, to: today };
  if (period === "tomorrow") return { from: offset(1), to: offset(1) };
  if (period === "weekend") {
    const sunday = (7 - new Date(anchor).getUTCDay()) % 7;
    return { from: offset(Math.max(0, sunday - 1)), to: offset(sunday) };
  }
  return { from: today, to: null };
}

function stopped(event: EventRecord) {
  return event.status === "cancelled" || event.status === "postponed";
}

function inOriginalWindow(event: EventRecord, now: Date) {
  return (
    !!event.startsAt &&
    !!event.endsAt &&
    !stopped(event) &&
    now.getTime() >= Date.parse(`${event.date}T${event.startsAt}:00+08:00`) &&
    !eventHasEnded(event, now)
  );
}

/** 只描述公告中的时间范围，不推断演出实际进度或入场资格。 */
export function eventWindowNotice(
  event: EventRecord,
  now: Date,
  end = event.endsAt,
): string {
  return inOriginalWindow(event, now)
    ? `已到原定开演时间，原定 ${end} 结束。能否入场请向主办方核实。`
    : "";
}

/** 仅列收录的出演线索，不把拼盘阵容当作实际到场或上台情况。 */
export function performerHint(event: EventRecord): string {
  const { performers } = event;
  if (!performers.length) return "出演名单待核实";
  const names = performers
    .slice(0, 2)
    .map((p) => p.name)
    .join("、");
  return `收录 ${performers.length} 组出演 · ${names}${performers.length > 2 ? "等" : ""}`;
}

/** 简版行没有独立的状态栏。入场提醒由折叠区或时段说明提供，整场安排仍需逐场标注。 */
export function admissionHint(event: EventRecord, windowNote = ""): string {
  const hint = windowNote || performerHint(event);
  return event.status === "unconfirmed" ? `安排待确认 · ${hint}` : hint;
}

export function admissionTitle(count: number): string {
  return `入场待核 · ${count} 场已到原定开演时间，结束时间未知`;
}

export function admissionSource(
  kind: EventRecord["sources"][number]["kind"],
): string {
  return kind === "aggregator" || kind === "wiki"
    ? "查看资料来源 ↗"
    : "核对原文 ↗";
}

/** 正式场次和本机版本提示共用同一日期边界。 */
function inPeriod(now: Date, period?: QuickPeriod | "past") {
  const range =
    period && period !== "past" ? calendarWindow(now, period) : null;
  return (row: Pick<EventRecord, "date" | "endsAt">) => {
    if (!period) return true;
    if (!range) return eventHasEnded(row, now);
    return (
      row.date >= range.from &&
      (!range.to || row.date <= range.to) &&
      !eventHasEnded(row, now)
    );
  };
}

export function quickAgenda(
  events: readonly EventRecord[],
  now: Date,
  period: QuickPeriod,
  stale?: ReadonlySet<string>,
) {
  const inRange = events.filter(inPeriod(now, period));
  const { visible, total, hidden } = visibleSchedule(inRange, stale);
  return { ...agendaSections(visible, now), total, hidden };
}

/** 只对已筛出的可见近期场次分组。取消或延期的提醒不占用推荐名额。 */
export function agendaSections(visible: readonly EventRecord[], now: Date) {
  const dates: EventRecord[] = [],
    started: EventRecord[] = [],
    pending: EventRecord[] = [],
    warnings: EventRecord[] = [];
  for (const event of visible) {
    if (stopped(event)) warnings.push(event);
    else if (eventStartNotice(event, now)) pending.push(event);
    else if (inOriginalWindow(event, now)) started.push(event);
    else dates.push(event);
  }
  // 待核区只比较原定开演时刻，离现在最近的排在前面。同刻保持稳定 ID 顺序。
  pending.sort(
    (a, b) =>
      (b.startsAt ?? "").localeCompare(a.startsAt ?? "") ||
      a.id.localeCompare(b.id),
  );
  return {
    dates: dates.sort(byStart).concat(started.sort(byStart)),
    pending,
    warnings: warnings.sort(byStart),
  };
}

/** 只有同日已过原定结束点的记录才按时段归档，不能据此认定整天已过。 */
export function archiveNotice(archived: readonly EventRecord[], now: Date) {
  const today = discoveryDate(now);
  return archived.some((e) => e.date === today && eventHasEnded(e, now))
    ? "今天归档的场次仅表示原定时段已过，不代表实际举办。"
    : "原定日期已过，不代表实际举办。";
}

type AgendaArea =
  | {
      city?: string | null;
      groupId?: string;
      lineup?: (row: Pick<EventRecord, "performers">) => boolean;
    }
  | { followed: Pick<Preferences, "group" | "city" | "event"> };
type AgendaGuard = Pick<TripStore, "conflicts" | "newerSnapshots">;

function inArea(
  row: Pick<EventRecord, "id" | "city" | "performers">,
  area: AgendaArea,
) {
  // 与关注页的公开记录筛选同口径。常看城市、出演名称都不是关注关系。
  if ("followed" in area) {
    const { event, city, group } = area.followed;
    return (
      event.includes(row.id) ||
      (!!row.city && city.includes(normalizeRegionName(row.city))) ||
      row.performers.some(
        (p) => p.groupId !== null && group.includes(p.groupId),
      )
    );
  }
  return (
    (!area.lineup || area.lineup(row)) &&
    (!area.city ||
      (!!row.city && normalizeRegionName(row.city) === area.city)) &&
    (!area.groupId || row.performers.some((p) => p.groupId === area.groupId))
  );
}

/** 只用本机新版快照排除误导性的空态。旧版原范围已隐藏的同一场不再重复提示。 */
export function agendaVersions(
  store: AgendaGuard,
  events: readonly EventRecord[],
  area: AgendaArea,
  now: Date,
  period?: QuickPeriod | "past",
  dataTime?: number | null,
) {
  const stale = store.conflicts(events, dataTime);
  const newer = store.newerSnapshots().filter((row) => inArea(row, area));
  const matches = inPeriod(now, period);
  const hidden = new Set(
    events
      .filter((e) => stale.has(e.id) && inArea(e, area) && matches(e))
      .map((e) => e.id),
  );
  return {
    stale,
    newerInArea: newer.length > 0,
    incoming: newer.some((row) => matches(row) && !hidden.has(row.id)),
  };
}

/** 本页未发布的场次不计入收录数，也不显示清单内的标题、地点或阵容。 */
export function appendAgendaNotice(
  root: HTMLElement,
  total: number,
  hidden: number,
  incoming: boolean,
  scope?: string,
  buttonId?: string,
) {
  if (hidden) {
    const note = versionNotice(total, hidden, scope, buttonId);
    if (incoming) note.append(" 另有新版资料待核。");
    root.append(note);
  } else if (incoming) {
    const note = document.createElement("p");
    note.className = "trip-warning";
    note.setAttribute("role", "status");
    note.textContent = "本机清单中有新版资料待核，请刷新页面并核对官宣。";
    const refresh = document.createElement("button");
    refresh.type = "button";
    if (buttonId) refresh.id = buttonId;
    refresh.textContent = "刷新核对";
    refresh.addEventListener("click", () => window.location.reload());
    note.append(" ", refresh);
    root.append(note);
  }
}

/** 新增场次不在旧目录中。比较本页冲突 ID 与相关快照版本，移入、移出和等量换场均重绘。 */
export function watchAgendaClock(
  store: AgendaGuard,
  events: readonly EventRecord[],
  area: AgendaArea,
  refresh: () => void,
  onBoundary = refresh,
) {
  let key: string | undefined;
  let stop = () => {};
  const sync = (boundary: boolean) => {
    const stale = store.conflicts(events);
    const newer = store.newerSnapshots().filter((row) => inArea(row, area));
    const next = JSON.stringify([
      events.filter((e) => stale.has(e.id) && inArea(e, area)).map((e) => e.id),
      newer.map(({ id, dataTime }) => [id, dataTime]),
    ]);
    if (key === next) {
      if (boundary) onBoundary();
      return;
    }
    const mounted = key !== undefined;
    key = next;
    stop();
    // 沿用同一个公共时钟。新版只补充旧页缺失的归档边界，不产生可展示或可加入的场次。
    stop = watchEventClock(
      [
        ...events,
        ...newer
          .filter((row) => row.endsAt)
          .map((row) => ({
            ...row,
            startsAt: null,
            notes: "",
            performers: [],
            sources: [],
            poster: null,
          })),
      ],
      () => sync(true),
      check,
    );
    if (boundary) onBoundary();
    else if (mounted) refresh();
  };
  const check = () => sync(false);
  check();
  return { check, dispose: () => stop() };
}

export function watchAgenda(
  store: TripStore,
  events: readonly EventRecord[],
  area: AgendaArea,
  refresh: () => void,
  onBoundary = refresh,
) {
  const clock = watchAgendaClock(store, events, area, refresh, onBoundary);
  const unsubscribe = store.subscribe(clock.check);
  return () => {
    unsubscribe();
    clock.dispose();
  };
}

/** 查询参数只用于本次浏览。只有主动选定目录内的城市才写入常看城市。 */
export function readQuickCity(
  params: URLSearchParams,
  fallback: string | null,
  normalize: (s: string) => string,
): string | null {
  if (!params.has("city")) return fallback;
  const raw = (params.get("city") ?? "").normalize("NFKC").trim();
  if (!raw) return null;
  const city = normalize(raw);
  if (
    typeof city !== "string" ||
    !city ||
    city.length > 40 ||
    /[<>\p{Cc}\p{Cf}]/u.test(city)
  )
    return "未识别的城市";
  return city;
}
