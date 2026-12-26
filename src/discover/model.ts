import { eventHasEnded } from "../events/facts.ts";
import { normalizeRegionName, type CatalogGroup } from "../catalog/model.ts";
import type { EventRecord } from "../events/model";

export type DiscoveryGroup = Pick<
  CatalogGroup,
  "id" | "name" | "avatar" | "visual" | "isActive" | "styleState" | "styleLabel"
> & { activity: Pick<CatalogGroup["activity"], "city"> };

export interface DiscoveryCity {
  name: string;
  groupCount: number;
  upcomingCount: number;
  pastCount: number;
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
  return groups.filter((group) => group.isActive).slice(0, Math.max(0, limit));
}

/** 取消、延期仍显示明确状态；日期经过不等于已经举办。 */
export function discoveryEvents(
  events: readonly EventRecord[],
  now: Date,
  limit = 3,
): EventRecord[] {
  return events
    .filter((event) => !eventHasEnded(event, now))
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.startsAt ?? "99:99").localeCompare(b.startsAt ?? "99:99") ||
        a.id.localeCompare(b.id),
    )
    .slice(0, Math.max(0, limit));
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
    if (group.isActive) {
      const city = getCity(group.activity.city);
      if (city) city.groupCount += 1;
    }
  }
  for (const event of events) {
    const city = getCity(event.city);
    if (city) {
      if (!eventHasEnded(event, now)) city.upcomingCount += 1;
      else city.pastCount += 1;
    }
  }
  const score = (city: DiscoveryCity) =>
    city.groupCount + city.upcomingCount + city.pastCount;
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
  if (!city.groupCount && !city.upcomingCount && city.pastCount)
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

export function quickAgenda(
  events: readonly EventRecord[],
  now: Date,
  period: QuickPeriod,
) {
  const { from, to } = calendarWindow(now, period);
  // 取消、延期仍可查到，单列做行程提醒，不能当成可前往的场次。
  const inRange = discoveryEvents(events, now, events.length).filter(
    (event) => event.date >= from && (!to || event.date <= to),
  );
  const stopped = (event: EventRecord) =>
    event.status === "cancelled" || event.status === "postponed";
  return {
    dates: inRange.filter((event) => !stopped(event)),
    warnings: inRange.filter(stopped),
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
