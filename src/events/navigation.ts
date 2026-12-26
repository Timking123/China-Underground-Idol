import { normalizeRegionName } from "../catalog/model";
import { filterEvents, type EventRecord } from "./model";
import { eventHasEnded } from "./facts";

export type EventPeriod = "upcoming" | "past" | "all";
export const ARCHIVE_PREVIEW_LIMIT = 5;

export interface PageFilters {
  q: string;
  from: string;
  to: string;
  group: string;
  province: string[];
  city: string[];
  period: EventPeriod;
}

export interface FilterOptions {
  groupIds: ReadonlySet<string>;
  provinces: ReadonlySet<string>;
  cities: ReadonlySet<string>;
}

export function emptyFilters(): PageFilters {
  return {
    q: "",
    from: "",
    to: "",
    group: "",
    province: [],
    city: [],
    period: "upcoming",
  };
}

export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

export function isValidPageDate(value: string): boolean {
  if (!/^(19|20|21)\d{2}-\d{2}-\d{2}$/u.test(value)) return false;
  if (value < "1900-01-01" || value > "2100-12-31") return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export function chinaToday(now = new Date()): string {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

/** 原定开演点已到而结束时间未知时，只提示核实，不再列为临近。 */
export function isNearEvent(event: EventRecord, now: Date): boolean {
  if (event.status !== "scheduled" || !event.startsAt) return false;
  const start = Date.parse(event.date + "T" + event.startsAt + ":00+08:00");
  return (
    start <= now.getTime() + 48 * 3600000 &&
    (event.endsAt ? !eventHasEnded(event, now) : start > now.getTime())
  );
}

/** 按中国当地周末剩余日期速查。历史周六仍可通过明确日期访问。 */
export function weekendDates(now = new Date()): { from: string; to: string } {
  const date = new Date(`${chinaToday(now)}T00:00:00Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  if (mondayOffset === 6) return { from: chinaToday(now), to: chinaToday(now) };
  date.setUTCDate(date.getUTCDate() + 5 - mondayOffset);
  const from = date.toISOString().slice(0, 10);
  date.setUTCDate(date.getUTCDate() + 1);
  return { from, to: date.toISOString().slice(0, 10) };
}

export function parseFilters(
  search: string,
  options: FilterOptions,
): { filters: PageFilters; ignored: boolean } {
  const filters = emptyFilters();
  if (search.length > 8192) return { filters, ignored: true };
  const params = new URLSearchParams(search);
  let ignored = false;
  const single = (key: string, valid: (value: string) => boolean): string => {
    const values = params.getAll(key);
    if (!values.length) return "";
    if (values.length !== 1 || !valid(values[0] ?? "")) {
      ignored = true;
      return "";
    }
    return (values[0] ?? "").trim();
  };
  filters.q = single(
    "q",
    (value) => value.length <= 120 && !hasControlCharacters(value),
  );
  filters.from = single(
    "from",
    (value) => value === "" || isValidPageDate(value),
  );
  filters.to = single("to", (value) => value === "" || isValidPageDate(value));
  filters.group = single(
    "group",
    (value) =>
      value === "" || options.groupIds.has(value) || /^g\d{3,8}$/u.test(value),
  );
  // 兼容原页面的异常范围提示，同时保留合法 ID，避免无结果时改查全部团体。
  if (filters.group && !options.groupIds.has(filters.group)) ignored = true;
  const multiple = (key: string, allowed: ReadonlySet<string>): string[] => {
    const values = params.getAll(key);
    if (values.length > 32) {
      ignored = true;
      return [];
    }
    const accepted: string[] = [];
    for (const value of values) {
      if (!value.trim() || value.length > 64 || hasControlCharacters(value)) {
        ignored = true;
        continue;
      }
      const match = [...allowed].find(
        (item) => normalizeRegionName(item) === normalizeRegionName(value),
      );
      // 未收录的有效地名仍是用户明确选择的范围，空数组会错误地查到全国。
      accepted.push(match ?? value.trim());
    }
    return [...new Set(accepted)].sort();
  };
  filters.province = multiple("province", options.provinces);
  filters.city = multiple("city", options.cities);
  if (filters.from && filters.to && filters.from > filters.to) {
    filters.from = "";
    filters.to = "";
    ignored = true;
  }
  const period = single("period", (value) =>
    ["upcoming", "past", "all"].includes(value),
  );
  // 一期显式日期链接继续按日期查询，不能暗加“今天以后”的限制。
  filters.period = period
    ? (period as EventPeriod)
    : filters.from || filters.to
      ? "all"
      : "upcoming";
  for (const key of params.keys()) {
    if (
      ![
        "q",
        "from",
        "to",
        "group",
        "province",
        "city",
        "period",
        "event",
      ].includes(key)
    )
      ignored = true;
  }
  return { filters, ignored };
}

/** 对已超限或无法解析的明确范围停止展示，不把错误的单项链接放宽到全国。 */
export function invalidFilterScope(
  search: string,
  filters: PageFilters,
): boolean {
  if (search.length > 8192) return true;
  const params = new URLSearchParams(search);
  return (["province", "city", "group", "from", "to", "q"] as const).some(
    (key) =>
      params.getAll(key).some((value) => value.trim()) && !filters[key].length,
  );
}

export function serializeFilters(filters: PageFilters): string {
  const params = new URLSearchParams();
  for (const key of ["q", "from", "to", "group"] as const) {
    if (filters[key]) params.set(key, filters[key]);
  }
  if (filters.period !== "upcoming" || filters.from || filters.to)
    params.set("period", filters.period);
  for (const key of ["province", "city"] as const) {
    for (const value of [...new Set(filters[key])].sort())
      params.append(key, value);
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

export function selectPageEvents(
  events: readonly EventRecord[],
  filters: PageFilters,
  now = new Date(),
): EventRecord[] {
  // 只为匹配扩充同名后缀，不改写活动原文，也不推断未知地区。
  const regionValues = (key: "province" | "city"): string[] => {
    if (!filters[key].length) return [];
    const normalized = new Set(filters[key].map(normalizeRegionName));
    return [
      ...new Set(
        events.flatMap((event) => {
          const value = event[key];
          return value !== null && normalized.has(normalizeRegionName(value))
            ? [value]
            : [];
        }),
      ),
    ];
  };
  const province = regionValues("province");
  const city = regionValues("city");
  if (
    (filters.province.length || filters.city.length) &&
    !province.length &&
    !city.length
  )
    return [];
  return filterEvents(events, { ...filters, province, city })
    .filter(
      (event) =>
        filters.period === "all" ||
        (filters.period === "past") === eventHasEnded(event, now),
    )
    .sort(
      (a, b) =>
        (filters.period === "past"
          ? b.date.localeCompare(a.date)
          : a.date.localeCompare(b.date)) ||
        (a.startsAt || "99:99").localeCompare(b.startsAt || "99:99") ||
        a.id.localeCompare(b.id),
    );
}

export function resolveEventLocation(
  search: string,
  hash: string,
  options: FilterOptions,
  events: readonly EventRecord[],
  now = new Date(),
  savedPeriod?: EventPeriod,
): ReturnType<typeof parseFilters> & {
  anchor: EventRecord | null;
  requestedId: string;
  adjusted: boolean;
  invalidAnchor: boolean;
} {
  const parsed = parseFilters(search, options);
  let id = "";
  let invalidAnchor = false;
  // 旧订阅日历将活动 ID 写入查询串；显式页内锚点始终优先。
  if (hash) {
    try {
      if (hash.length > 256) invalidAnchor = true;
      else id = decodeURIComponent(hash.replace(/^#/u, ""));
    } catch {
      invalidAnchor = true;
    }
  } else if (search.length <= 8192) {
    const ids = new URLSearchParams(search).getAll("event");
    if (ids.length === 1 && ids[0]?.startsWith("e-") && ids[0].length <= 255)
      id = ids[0];
    else if (ids.length) invalidAnchor = true;
  }
  const anchor = /^e-[a-z0-9-]+$/u.test(id)
    ? (events.find((event) => event.id === id) ?? null)
    : null;
  if (id.startsWith("e-") && !anchor) invalidAnchor = true;
  const adjusted = Boolean(
    anchor &&
    !selectPageEvents(events, parsed.filters, now).some(
      (event) => event.id === anchor.id,
    ),
  );
  // 标题替换了旧场次锚点。仅同一历史条目可沿用自动展开的全部日期，不重新定位场次。
  const keepAll =
    hash === "#events-heading" &&
    savedPeriod === "all" &&
    (!parsed.ignored || !invalidFilterScope(search, parsed.filters));
  return {
    ...parsed,
    // 初次打开历史深链才自动放宽。上次查看时尚未结束的场次仍可单独定位，不能扩大原近期导出。
    filters:
      ((adjusted && savedPeriod !== "upcoming") || keepAll) &&
      !serializeFilters(parsed.filters) &&
      !new URLSearchParams(search).has("period")
        ? { ...emptyFilters(), period: "all" }
        : parsed.filters,
    requestedId: /^e-[a-z0-9-]+$/u.test(id) ? id : "",
    anchor,
    adjusted,
    invalidAnchor,
  };
}
