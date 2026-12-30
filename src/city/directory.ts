import {
  isGroupArchive,
  normalizeRegionName,
  serializeCatalogFilters,
  type CatalogFilters,
  type CatalogGroup,
  type GroupCatalog,
} from "../catalog/model";
import { otherActivityCities, parseGroupListSearch } from "../groups/model";

/** 只采纳公开名录标注的跨城活动。按城市与团号去重，主要活动地永远单列。 */
export function crossCityIndex(groups: readonly CatalogGroup[]) {
  const index = new Map<string, CatalogGroup[]>();
  for (const group of groups) {
    if (!isGroupArchive(group)) continue;
    const primary = normalizeRegionName(group.activity.city ?? "");
    const names = new Set(otherActivityCities(group).map(normalizeRegionName));
    for (const name of names) {
      if (!name || name === primary) continue;
      const entries = index.get(name) ?? [];
      entries.push(group);
      index.set(name, entries);
    }
  }
  return index;
}

/** 名录未收录的空省市不能跳到被悄悄放宽为全国的结果。两种状态都显式传递。 */
export function directoryHref(
  filters: CatalogFilters,
  catalog: GroupCatalog,
): string | null {
  const params = new URLSearchParams(serializeCatalogFilters(filters));
  params.set("status", filters.status);
  const search = "?" + params;
  return parseGroupListSearch(search, catalog).ignored
    ? null
    : "groups.html" + search;
}
