import type { CatalogGroup, CatalogImage } from "../catalog/model";
import type { EventRecord } from "../events/model";
import { eventHasEnded } from "../events/facts.ts";
import type { Preferences } from "../preferences/model";

/** 城市和关注共用的团体行只读展示字段，不用占位内容冒充完整档案。 */
export type GroupRow = Pick<CatalogGroup, "id" | "name" | "status"> & {
  activity: Pick<CatalogGroup["activity"], "city">;
  avatar: Pick<CatalogImage, "src" | "alt"> | null;
};

export type DirectoryRow = [
  id: string,
  name: string,
  city: string | null,
  status: string,
  avatar: [src: string, alt: string] | null,
];

export function favoriteGroupFromRow([
  id,
  name,
  city,
  status,
  avatar,
]: DirectoryRow): GroupRow {
  return {
    id,
    name,
    activity: { city },
    status,
    avatar: avatar && { src: avatar[0], alt: avatar[1] },
  };
}

/** 合并团体、城市和单场关注；稳定 ID 去重，不从名称猜测出演关系。 */
export function followedEvents(
  events: readonly EventRecord[],
  preferences: Preferences,
  when: Date | string,
  normalize: (value: string) => string,
): EventRecord[] {
  const now =
    typeof when === "string" ? new Date(when + "T00:00:00+08:00") : when;
  return events
    .filter(
      (event) =>
        !eventHasEnded(event, now) &&
        (preferences.event.includes(event.id) ||
          (event.city !== null &&
            preferences.city.includes(normalize(event.city))) ||
          event.performers.some(
            (performer) =>
              performer.groupId !== null &&
              preferences.group.includes(performer.groupId),
          )),
    )
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.startsAt ?? "99:99").localeCompare(b.startsAt ?? "99:99") ||
        a.id.localeCompare(b.id),
    );
}
