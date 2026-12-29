import { beijingLabel, eventHasEnded } from "../events/facts.ts";
import {
  defaultCatalogFilters,
  filterCatalogGroups,
  normalizeRegionName,
  parseCatalogFilters,
  serializeCatalogFilters,
  type CatalogFilters,
  type CatalogGroup,
  type CatalogRegion,
  type GroupCatalog,
} from "../catalog/model";
import type { EventRecord } from "../events/model";

export const GROUPS_PAGE_SIZE = 24;
export type GroupListSort = "archive" | "followers";
const MAX_GROUP_LIST_SEARCH_LENGTH = 4096;

export type GroupActivityShortcut = Pick<CatalogFilters, "province" | "city"> & {
  label: string;
};

/** 快选只按主要活动地，广东全省与两个特别行政区各自独立。 */
export const groupActivityShortcuts: GroupActivityShortcut[] = [
  { label: "粤港澳", province: ["广东", "香港", "澳门"], city: [] },
  { label: "广东全省", province: ["广东"], city: [] },
  { label: "深圳", province: [], city: ["深圳"] },
  { label: "广州", province: [], city: ["广州"] },
  { label: "香港", province: ["香港"], city: [] },
  { label: "澳门", province: ["澳门"], city: [] },
];

/** 只把确有归属的城市写进可分享链接。全省档案中城市未定或落在粤东等地的团，不计入大湾区。 */
export function directoryShortcuts(groups:CatalogGroup[]):GroupActivityShortcut[] {
  const present=new Set(groups.filter(g=>g.activity.province==="广东省"&&g.activity.city).map(g=>normalizeRegionName(g.activity.city!)));
  const nine=["广州","深圳","珠海","佛山","惠州","东莞","中山","江门","肇庆"];
  const city=nine.filter(value=>present.has(value));
  const shortcuts=[...groupActivityShortcuts];
  if (present.has("珠海"))shortcuts.splice(4,0,{label:"珠海",province:[],city:["珠海"]});
  if(city.length && ["香港","澳门"].every(name=>groups.some(g=>g.activity.province&&normalizeRegionName(g.activity.province)===name)))shortcuts.splice(1,0,{label:"大湾区",province:["香港","澳门"],city});
  return shortcuts;
}

/** 仅识别区域复核发布的同省跨城标签，表单和分享地址使用同一组选项。 */
export function otherActivityCities(group: CatalogGroup): string[] {
  if (!group.activity.city || !group.activity.province) return [];
  const cities: string[] = [];
  for (const tag of group.tags ?? []) {
    const city = /^跨城活动 · (\p{Script=Han}{2,}市)$/u.exec(tag)?.[1];
    if (
      city &&
      normalizeRegionName(city) !== normalizeRegionName(group.activity.city)
    )
      cities.push(city);
  }
  return cities;
}

/** 跨城记录只在查看单个活动城市时补充展示。不污染主列表、统计、分页与导出。 */
export function otherLocalGroups(
  groups: CatalogGroup[],
  filters: CatalogFilters,
) {
  if (
    filters.regionRole !== "activity" ||
    filters.province.length ||
    filters.city.length !== 1
  )
    return [];
  const city = normalizeRegionName(filters.city[0]);
  return filterCatalogGroups(
    groups.filter((g) =>
      otherActivityCities(g).some((v) => normalizeRegionName(v) === city),
    ),
    { ...filters, city: [] },
  );
}

export function matchesGroupShortcut(
  filters: CatalogFilters,
  shortcut: GroupActivityShortcut,
): boolean {
  return (
    filters.regionRole === "activity" &&
    (["province", "city"] as const).every(
      (key) =>
        shortcut[key].length === filters[key].length &&
        filters[key].every((name) =>
          shortcut[key].includes(normalizeRegionName(name)),
        ),
    )
  );
}

export function applyGroupShortcut(
  filters: CatalogFilters,
  shortcut: GroupActivityShortcut,
): CatalogFilters {
  return {
    ...filters,
    regionRole: "activity",
    status: "all",
    province: [...shortcut.province],
    city: [...shortcut.city],
  };
}

/** 与共享查询合同的每类地区64项上限一致；拒绝提交时不改动草稿。 */
export function groupFilterSelectionError(
  filters: Pick<CatalogFilters, "province" | "city">,
): string | null {
  if (filters.province.length <= 64 && filters.city.length <= 64) return null;
  return `省份和城市各最多选择 64 项（当前省份 ${filters.province.length} 项、城市 ${filters.city.length} 项）。请减少选择后再应用；已保留本次选择，原筛选结果未改变。`;
}

export function parseGroupListSearch(search: string, catalog: GroupCatalog) {
  const fullSearch = !search || search.startsWith("?") ? search : `?${search}`;
  if (fullSearch.length > MAX_GROUP_LIST_SEARCH_LENGTH)
    return {
      filters: defaultCatalogFilters(),
      sort: "archive" as GroupListSort,
      ignored: true,
    };
  // URLSearchParams 会容错解码；须在剥离 sort、重新编码之前保留原串校验。
  try {
    decodeURIComponent(fullSearch.replace(/\+/gu, " "));
  } catch {
    return {
      filters: defaultCatalogFilters(),
      sort: "archive" as GroupListSort,
      ignored: true,
    };
  }
  const params = new URLSearchParams(fullSearch);
  const values = params.getAll("sort");
  const validSort =
    values.length <= 1 &&
    (values.length === 0 ||
      values[0] === "archive" ||
      values[0] === "followers");
  const sort: GroupListSort =
    validSort && values[0] === "followers" ? "followers" : "archive";
  params.delete("sort");
  const parsed = parseCatalogFilters(
    params.toString(),
    catalog,
    otherActivityCities,
  );
  return { ...parsed, sort, ignored: parsed.ignored || !validSort };
}

/** 提交与历史记录共用完整查询串；只有可恢复的候选才能成为已应用状态。 */
export function prepareGroupListSubmission(
  filters: CatalogFilters,
  sort: GroupListSort,
  catalog: GroupCatalog,
):
  | {
      valid: true;
      filters: CatalogFilters;
      sort: GroupListSort;
      search: string;
    }
  | { valid: false; message: string } {
  const proposed = validateGroupAddress(filters, sort, catalog);
  if (!proposed.valid) return proposed;
  const restored = proposed.filters;
  // 同名风格或地区可能恢复为更长的别名，先验证最终可分享的地址再更新结果。
  const unchanged =
    filters.q === restored.q &&
    filters.style === restored.style &&
    (["province", "city"] as const).every(
      (key) =>
        filters[key].length === restored[key].length &&
        filters[key].every((value, i) => value === restored[key][i]),
    );
  return unchanged ? proposed : validateGroupAddress(restored, proposed.sort, catalog);
}

function validateGroupAddress(
  filters: CatalogFilters,
  sort: GroupListSort,
  catalog: GroupCatalog,
): ReturnType<typeof prepareGroupListSubmission> {
  const selectionError = groupFilterSelectionError(filters);
  if (selectionError) return { valid: false, message: selectionError };
  const invalid = {
    valid: false as const,
    message: "筛选条件无效，请检查后再应用；已保留本次输入，原筛选结果未改变。",
  };
  const filterSearch = serializeCatalogFilters(filters);
  // 空串只可代表合法默认条件，不能把共享序列化器的失败当作重置。
  if (
    !filterSearch &&
    (filters.q.trim() ||
      filters.status !== "active" ||
      filters.regionRole !== "activity" ||
      filters.province.length ||
      filters.city.length ||
      filters.style)
  )
    return invalid;
  const params = new URLSearchParams(filterSearch);
  if (sort !== "archive") params.set("sort", sort);
  const query = params.toString();
  const search = query ? `?${query}` : "";
  if (search.length > MAX_GROUP_LIST_SEARCH_LENGTH)
    return {
      valid: false,
      message:
        "筛选条件组合过长，请缩短查询或减少地区选择后再应用；已保留本次输入，原筛选结果未改变。",
    };
  const restored = parseGroupListSearch(search, catalog);
  if (restored.ignored) return invalid;
  return {
    valid: true,
    filters: restored.filters,
    sort: restored.sort,
    search,
  };
}

/** 搜索时同时提示被存续筛选隐藏的其他状态，不替用户改动已应用条件。 */
export function groupHistoryLink(
  filters: CatalogFilters,
  sort: GroupListSort,
  catalog: GroupCatalog,
) {
  if (filters.status !== "active") return null;
  const candidate = prepareGroupListSubmission(
    { ...filters, status: "all" },
    sort,
    catalog,
  );
  if (!candidate.valid) return null;
  const hidden = filterCatalogGroups(catalog.groups, candidate.filters).filter(
    (group) => !group.isActive,
  );
  if (!hidden.length) {
    const other = otherLocalGroups(catalog.groups, candidate.filters).filter(
      (group) => !group.isActive,
    );
    if (!other.length) return null;
    return {
      href: `groups.html${candidate.search}`,
      count: other.length,
      label: `${other.length} 份其他状态的跨城档案`,
    };
  }
  return {
    href: `groups.html${candidate.search}`,
    count: hidden.length,
    label:
      hidden.length === 1
        ? `${hidden[0].name} · ${hidden[0].status}`
        : `${hidden.length} 份其他状态的匹配档案`,
  };
}

/** 按已记录账号观察值排序，未知值置后；相同值保留原归档顺序。 */
export function sortGroupList(
  groups: readonly CatalogGroup[],
  sort: GroupListSort,
): CatalogGroup[] {
  if (sort === "archive") return [...groups];
  return [...groups].sort(
    (a, b) => (b.followers?.value ?? -1) - (a.followers?.value ?? -1),
  );
}

/** 每次只呈现一页；记录数扩大时不把全部图片和节点塞进首屏。 */
export function paginateGroups<T>(
  records: readonly T[],
  requestedPage: number,
): { items: T[]; page: number; pages: number; total: number } {
  const pages = Math.max(1, Math.ceil(records.length / GROUPS_PAGE_SIZE));
  const page = Math.min(
    pages,
    Math.max(1, Number.isSafeInteger(requestedPage) ? requestedPage : 1),
  );
  return {
    items: records.slice(
      (page - 1) * GROUPS_PAGE_SIZE,
      page * GROUPS_PAGE_SIZE,
    ),
    page,
    pages,
    total: records.length,
  };
}

export function describeRegion(region: CatalogRegion): string {
  if (!region.city) {
    return region.province ? `${region.province} · 城市待核实` : "城市待核实";
  }
  if (!region.province || region.city === region.province) return region.city;
  const province = region.province.replace(/市$/, "");
  const city = region.city.replace(/市$/, "");
  return province === city
    ? region.city
    : `${region.province} · ${region.city}`;
}

/** 只显示日期，不把编辑或浏览日期用作来源观察时间。 */
export function displayDate(value: string | null): string {
  if (!value) return "观察日期未记录";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "观察日期未记录";
  return beijingLabel(date.getTime(), "date").replaceAll("/", "-");
}

/** 观察记录可能混用纯日期、UTC 与带偏移的时间戳。按时间比较，按北京时间展示。 */
export function latestObservationDay(
  groups: readonly Pick<CatalogGroup, "followers">[],
): string | null {
  let latest = -Infinity;
  let last: string | null = null;
  for (const { followers } of groups) {
    const stamp = followers?.observedAt;
    if (!stamp || stamp === last) continue;
    const time = Date.parse(stamp);
    if (time > latest) {
      last = stamp;
      latest = time;
    }
  }
  return last ? displayDate(last) : null;
}

export function describeStyle(group: CatalogGroup): string {
  return group.styleState === "uncertain"
    ? "风格待核实"
    : `编辑分类 · ${group.styleLabel || "未分类"}`;
}

/** 身份关联仅凭稳定 ID，不能用同名或尚未绑定的出演名称补造关联。 */
export function relatedEvents(
  events: readonly EventRecord[],
  groupId: string,
  today: string,
  now?: Date,
): { upcoming: EventRecord[]; past: EventRecord[] } {
  const matched = events.filter((event) =>
    event.performers.some((performer) => performer.groupId === groupId),
  );
  const ascending = (a: EventRecord, b: EventRecord): number =>
    a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
  return {
    upcoming: matched.filter((event) => now ? !eventHasEnded(event, now) : event.date >= today).sort(ascending),
    past: matched
      .filter((event) => now ? eventHasEnded(event, now) : event.date < today)
      .sort(ascending)
      .reverse(),
  };
}

export function todayInChina(now = new Date()): string {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

export function eventStatusText(event: EventRecord): string {
  const labels: Record<EventRecord["status"], string> = {
    scheduled: "计划举行",
    postponed: "已延期，请核实新日期",
    cancelled: "已取消",
    unconfirmed: "安排待确认",
  };
  return labels[event.status];
}
