import { enableEntryReload } from "./entryReload";
import { unpackMapDetail } from "./mapDetailCodec";
import { eventStartNotice } from "../events/facts.ts";
import {
  agendaVersions,
  archiveNotice,
  quickAgenda,
  eventWindowNotice,
  visibleSchedule,
  watchAgendaClock,
} from "../discover/model.ts";
import { keepReadingPlace } from "./reading";
import {
  eventFieldLabel,
  getEventVerification,
  validateEventVerificationDataset,
  type EventVerificationRecord,
} from "../events/verification.ts";
import { createTripGuard } from "../preferences/trips.ts";
import rawDataset from "../../data/events.v1.json";
import rawVerification from "../../data/event-verifications.v1.json";
import followerDataset from "../../data/follower-observations.v1.json";
import scopedFollowerDataset from "../../data/follower-observations.v2.json";
import { overlayCombinedFollowerObservations } from "../catalog/scopedFollowerObservations";
import {
  filterEvents,
  validateEventDataset,
  type EventRecord,
} from "../events/model";

export type GroupLink =
  | { state: "none" }
  | { state: "invalid" }
  | { state: "valid"; groupId: string };

/** 只接受单个已收录团体 ID，畸形链接不影响默认档案口径。 */
export function parseGroupLink(
  search: string,
  knownGroupIds: ReadonlySet<string>,
): GroupLink {
  if (search.length > 2048) return { state: "invalid" };
  const values = new URLSearchParams(search).getAll("group");
  if (values.length === 0) return { state: "none" };
  if (
    values.length !== 1 ||
    !/^g\d{3,8}$/.test(values[0]) ||
    !knownGroupIds.has(values[0])
  ) {
    return { state: "invalid" };
  }
  return { state: "valid", groupId: values[0] };
}

export function groupEventsHref(groupId: string): string {
  return `events.html?group=${encodeURIComponent(groupId)}`;
}

const statuses: Record<EventRecord["status"], string> = {
  scheduled: "计划举行",
  cancelled: "已取消",
  postponed: "已延期，请核对新安排",
  unconfirmed: "安排待确认，请核对官宣",
};

// 发行包和静态详情共用同一核验函数。独立调试保留完整原始核验路径。
declare const __MAP_START_LABELS__: string;
declare const __MAP_END_LABELS__: string;
const mapStarts: Readonly<Record<string, string>> | undefined =
  typeof __MAP_START_LABELS__ === "string"
    ? JSON.parse(__MAP_START_LABELS__)
    : undefined;
const mapEnds: Readonly<Record<string, string>> | undefined =
  typeof __MAP_END_LABELS__ === "string"
    ? JSON.parse(__MAP_END_LABELS__)
    : undefined;

export function mapEventStatus(
  event: EventRecord,
  record: EventVerificationRecord | undefined,
  now: Date,
): string {
  if (event.status === "cancelled" || event.status === "postponed")
    return statuses[event.status] + " · 原安排失效";
  const start =
    mapStarts?.[event.id] ?? eventFieldLabel(event, record, "startsAt");
  const end = event.endsAt
    ? (mapEnds?.[event.id] ?? eventFieldLabel(event, record, "endsAt"))
    : null;
  const pending = eventStartNotice(event, now);
  const timing = `开演 ${start}${event.startsAt ? "（UTC+8）" : ""}`;
  const scheduled = eventWindowNotice(event, now, end);
  const warning =
    event.status === "unconfirmed" ? statuses[event.status] + " · " : "";
  if (scheduled) return `${warning}${timing} · ${scheduled}`;
  return pending
    ? `${warning}入场待核 · ${timing} · ${pending}`
    : `${statuses[event.status]} · ${timing}`;
}

export function getGroupActivitySummary(
  events: readonly EventRecord[],
  groupId: string,
  now: Date,
  stale?: ReadonlySet<string>,
  incoming = false,
): {
  total: number;
  hiddenCount: number;
  upcomingCount: number;
  upcoming: EventRecord[];
  message: string;
} {
  const all = filterEvents(events, { group: groupId });
  // 先移除旧安排，再计算数量及前三项，避免空位和失效的深链。
  const { visible: related, hidden: hiddenCount } = visibleSchedule(all, stale);
  const {
    dates,
    pending: waiting,
    warnings: notices,
  } = quickAgenda(related, now, "upcoming");
  const upcoming = [...dates, ...waiting];
  const pending = upcoming
    .slice(3)
    .filter((event) => eventStartNotice(event, now));
  let message = "";
  if (upcoming.length)
    message = `近期收录 ${upcoming.length} 条活动资料，以下最多显示 3 条。资料为部分收录，出发前请核对官宣及变更。`;
  else if (notices.length) {
    if (!incoming) message = "暂无可列出的近期安排。";
  } else if (related.length) {
    message = `当前可见 ${related.length} 条历史活动资料。${archiveNotice(related, now)}`;
    if (!hiddenCount && !incoming) message += "尚未收录近期安排。";
  } else if (hiddenCount)
    message = `已收录 ${all.length} 条活动资料，全部暂时隐藏。`;
  else if (!incoming) message = "尚未收录相关活动，不代表该团没有活动。";
  if (incoming) message += "本机清单中有新版资料待核，请刷新页面并核对官宣。";
  return {
    total: related.length,
    hiddenCount,
    upcomingCount: upcoming.length,
    upcoming: upcoming.slice(0, 3),
    message:
      message +
      (pending.length
        ? ` 另有 ${pending.length} 场已到原定开演时间，入场待核。`
        : "") +
      (notices.length
        ? ` 另有 ${notices.length} 场取消或延期，请在全部活动中核对变更。`
        : ""),
  };
}

type MapImage = readonly [hash: string, thumbnail: number, detail: number];
declare const __MAP_MEDIA__: {
  tiles: readonly MapImage[];
  paths: Readonly<Record<string, MapImage>>;
};
declare const __MAP_ATLAS__: {
  file: string;
  side: number;
  columns: number;
  positions: Record<string, number>;
} | null;
declare const __MAP_PREVIEW__: string;
declare const __MAP_REVISIONS__: MapGroup[];
declare const __DIRECTORY_ONLY__: string[];

// 离线完整档案与在线详情应用相同的状态修订，不移动历史图位。
function withCurrentStatus(groups: MapGroup[]): MapGroup[] {
  if (typeof __MAP_REVISIONS__ === "undefined") return groups;
  const revisions = new Map(__MAP_REVISIONS__.map((r) => [r.id, r]));
  return groups.map((group) => ({ ...group, ...revisions.get(group.id) }));
}
const atlas = typeof __MAP_ATLAS__ === "undefined" ? null : __MAP_ATLAS__;
const media = typeof __MAP_MEDIA__ === "undefined" ? null : __MAP_MEDIA__;

// 零宽表示此用途仍用原图。仅在实际请求某个尺寸时还原已校验的变体路径。
function mapImage(path: string, size: 1 | 2): string | null {
  if (!media) return null;
  const image =
    atlas && Object.hasOwn(atlas.positions, path)
      ? media.tiles[atlas.positions[path]]
      : Object.hasOwn(media.paths, path)
        ? media.paths[path]
        : null;
  return image?.[size]
    ? `assets/media-optimized/${image[0]}-${image[size]}.webp`
    : null;
}

function mapThumbnail(path: string): string | null {
  return mapImage(path, 1);
}

function detailPreview(path: string): string | null {
  return mapImage(path, 2);
}

interface MapGroup {
  id: string;
  name?: string;
  x?: number;
  y?: number;
  mapSummary?: boolean;
  mapDigest?: string;
  strictSnapshot?: unknown;
  sourceOrder?: number;
}
type MapData = { groups: MapGroup[] };

// 地域下的成立地、活动地等也能被单独修改，展开后各团不能共享可变引用。
const { isArray } = Array;
function copyPlacement(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isArray(value)) return value.map(copyPlacement);
  const copy: Record<string, unknown> = { ...value };
  for (const key in copy)
    if (typeof copy[key] === "object") copy[key] = copyPlacement(copy[key]);
  return copy;
}

let detailBase = "";
function readMapPreview(text: string): MapData {
  const { placements, ...preview } = JSON.parse(text) as {
    placements?: Record<string, unknown[]>;
    groups: (MapGroup & Record<string, unknown>)[];
  };
  // 首屏整档不参与位置字典替换。页面可能在交互中修改对象，提前保留原序列化值。
  const first = preview.groups.find((g) => !g.mapSummary);
  detailBase = first ? JSON.stringify(first) : "";
  if (!placements) return preview;
  for (const [field, values] of Object.entries(placements)) {
    for (const group of preview.groups) {
      const index = group[field];
      if (group.mapSummary && typeof index === "number")
        group[field] = copyPlacement(values[index]);
    }
  }
  return preview;
}

const detailCache = new Map<string, Promise<MapGroup>>();
let offlineArchive: Promise<Map<string, MapGroup>> | undefined;
function fullArchive() {
  if (!offlineArchive)
    offlineArchive = new Promise<Map<string, MapGroup>>((resolve, reject) => {
      const original = window as unknown as { IDOL_MAP_DATA: MapData };
      const preview = original.IDOL_MAP_DATA;
      const fallback = document
        .querySelector<HTMLTemplateElement>("#offline-map-source")
        ?.content.querySelector("script");
      if (fallback?.getAttribute("src") !== "data.js") {
        reject(new Error("离线源缺失"));
        return;
      }
      const script = document.createElement("script");
      script.src = "data.js";
      const timer = window.setTimeout(() => {
        script.remove();
        reject(new Error("档案读取超时"));
      }, 15000);
      script.onerror = () => {
        clearTimeout(timer);
        script.remove();
        reject(new Error("档案读取失败"));
      };
      script.onload = () => {
        clearTimeout(timer);
        script.remove();
        const full = original.IDOL_MAP_DATA;
        original.IDOL_MAP_DATA = preview;
        try {
          if (full === preview) throw Error("档案数据不完整");
          const complete = overlayCombinedFollowerObservations(
            full.groups,
            followerDataset,
            scopedFollowerDataset,
            new Date(),
            "archive",
          );
          resolve(
            new Map(
              withCurrentStatus(complete).map((group) => [group.id, group]),
            ),
          );
        } catch (error) {
          reject(error);
        }
      };
      document.head.append(script);
    }).catch((error) => {
      offlineArchive = undefined;
      throw error;
    });
  return offlineArchive;
}
function mapDetail(group: MapGroup): Promise<MapGroup> {
  if (!/^g\d{3,8}$/.test(group.id))
    return Promise.reject(new Error("团体编号无效"));
  const cached = detailCache.get(group.id);
  if (cached) return cached;
  function matches(detail?: MapGroup): detail is MapGroup {
    return (
      !!detail &&
      !detail.mapSummary &&
      detail.sourceOrder === group.sourceOrder &&
      Number.isInteger(detail.sourceOrder) &&
      detail.id === group.id &&
      detail.name === group.name &&
      detail.x === group.x &&
      detail.y === group.y
    );
  }
  const request = (async () => {
    async function intact(detail: MapGroup) {
      const bytes = new TextEncoder().encode(JSON.stringify(detail));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      return (
        Array.from(new Uint8Array(hash), (n) =>
          n.toString(16).padStart(2, "0"),
        ).join("") === group.mapDigest
      );
    }
    if (location.protocol !== "file:") {
      if (!globalThis.crypto?.subtle) throw Error("当前浏览器无法校验分包");
      for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 3000);
        try {
          const response = await fetch(
            "assets/page-data/groups/" + group.id + ".json",
            {
              credentials: "omit",
              signal: controller.signal,
              cache: attempt ? "reload" : "default",
            },
          );
          if (response.ok) {
            const record = await response.json();
            if (record?.schemaVersion === "idol-group-page-v1") {
              const detail = unpackMapDetail(
                record.mapDetail,
                detailBase,
              ) as MapGroup;
              if (matches(detail) && (await intact(detail))) return detail;
            }
          }
        } catch {
          /* 只重试该团体，弱网时保留摘要和独立档案入口。 */
        } finally {
          clearTimeout(timer);
        }
      }
      throw Error("分包未读到或资料已换版");
    }
    const detail = (await fullArchive()).get(group.id);
    if (!matches(detail)) throw Error("团体版本不一致");
    const checked = { ...detail };
    delete checked.strictSnapshot;
    if (globalThis.crypto?.subtle && !(await intact(checked))) {
      offlineArchive = undefined;
      throw Error("档案已更新，请刷新页面。");
    }
    return checked;
  })().catch((error) => {
    detailCache.delete(group.id);
    throw error;
  });
  detailCache.set(group.id, request);
  return request;
}
// 源数据和团体数组在同一页内不变。切换档案时复用校验结果，日期仍实时计算。
let lastGroups: { id: string }[] | undefined;
let checked: ReturnType<typeof validateEventDataset> | undefined;
let verification:
  ReturnType<typeof validateEventVerificationDataset> | undefined;
let stopDetailClock: (() => void) | undefined;
let redrawDetail: (() => void) | undefined;
let guard: ReturnType<typeof createTripGuard> | undefined;

// 版本证据属于整个图谱页，切团时不能丢失。详情的时钟和重绘回调只保留当前团体的。
function mapTripGuard(dataTime: number) {
  if (guard) return guard;
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    // 禁用站点存储时仍显示已校验的公开活动。
  }
  const current = createTripGuard(storage, dataTime);
  guard = current;
  if (storage && typeof window.addEventListener === "function") {
    window.addEventListener("storage", (change) => {
      if (!checked?.valid) return;
      const events = checked.data.events;
      if (!current.observe(change, events)) return;
      redrawDetail?.();
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) redrawDetail?.();
    });
  }
  return current;
}

export function clearGroupEvents(): void {
  stopDetailClock?.();
  stopDetailClock = undefined;
  redrawDetail = undefined;
}

export function renderGroupEvents(groupId: string): void {
  clearGroupEvents();
  const section = document.querySelector<HTMLElement>("#group-events");
  const link = document.querySelector<HTMLAnchorElement>("#group-events-link");
  const summary = document.querySelector<HTMLElement>("#group-events-summary");
  const list = document.querySelector<HTMLUListElement>("#group-events-list");
  if (!section || !link || !summary || !list) return;
  section.hidden = false;
  link.href = `${groupEventsHref(groupId)}&period=all`;
  const profile = document.querySelector<HTMLAnchorElement>(
    "#group-profile-link",
  );
  const correction = document.querySelector<HTMLAnchorElement>(
    "#group-correction-link",
  );
  if (profile) profile.href = `group.html?group=${encodeURIComponent(groupId)}`;
  if (correction)
    correction.href = `contribute.html?${new URLSearchParams({ kind: "group", id: groupId, field: "name" })}`;
  list.replaceChildren();
  list.hidden = true;
  const groups = (
    window as unknown as { IDOL_MAP_DATA?: { groups?: { id: string }[] } }
  ).IDOL_MAP_DATA?.groups;
  if (!checked || lastGroups !== groups) {
    checked = validateEventDataset(rawDataset, [
      ...(groups?.map((group) => group.id) ?? []),
      ...(typeof __DIRECTORY_ONLY__ === "undefined" ? [] : __DIRECTORY_ONLY__),
    ]);
    // 图谱不加载团体目录。只对同版完整主档核验一次，缺失或错代均标为尚未核实。
    if (
      typeof __MAP_START_LABELS__ === "undefined" ||
      typeof __MAP_END_LABELS__ === "undefined"
    )
      verification = checked.valid
        ? validateEventVerificationDataset(rawVerification, checked.data.events)
        : undefined;
    lastGroups = groups;
  }
  const validation = checked;
  if (!validation.valid) {
    summary.textContent =
      "活动资料校验失败，暂时不能显示摘要；请进入活动日历查看状态。";
    return;
  }
  const { events, updatedAt } = validation.data;
  const trips = mapTripGuard(Date.parse(updatedAt));
  const related = filterEvents(events, { group: groupId });
  summary.setAttribute("role", "status");
  const area = { groupId };
  const render = () => {
    if (section.hidden) return;
    const now = new Date();
    const { stale, incoming } = agendaVersions(
      trips,
      related,
      area,
      now,
      "upcoming",
    );
    const result = getGroupActivitySummary(
      related,
      groupId,
      now,
      stale,
      incoming,
    );
    // 切团时列表已清空，没有可对齐的旧场次。仍保留焦点恢复，后续重绘再跟随可见行。
    const restore = keepReadingPlace(
      section,
      "group-events-link",
      !list.hidden,
    );
    summary.textContent = result.message;
    if (result.hiddenCount || incoming) {
      const refresh = document.createElement("button");
      refresh.id = "map-group-events-refresh";
      refresh.type = "button";
      refresh.textContent = "刷新核对";
      refresh.addEventListener("click", () => window.location.reload());
      if (result.hiddenCount)
        summary.append(
          ` 有 ${result.hiddenCount} 场资料版本待核，已暂时隐藏。`,
        );
      summary.append(" ", refresh);
    }
    list.replaceChildren();
    for (const event of result.upcoming) {
      const item = document.createElement("li");
      item.setAttribute("data-event-id", event.id);
      const eventLink = document.createElement("a");
      eventLink.href = `${groupEventsHref(groupId)}&period=all#${encodeURIComponent(event.id)}`;
      eventLink.textContent = `${event.date} · ${event.title}`;
      const note = document.createElement("p");
      const record = verification?.valid
        ? getEventVerification(verification.data, event.id)
        : undefined;
      note.textContent = mapEventStatus(event, record, now);
      item.append(eventLink, note);
      list.append(item);
    }
    list.hidden = result.upcoming.length === 0;
    restore();
  };
  if (
    typeof document.addEventListener === "function" &&
    typeof window.addEventListener === "function"
  ) {
    const clock = watchAgendaClock(trips, related, area, render);
    redrawDetail = clock.check;
    stopDetailClock = clock.dispose;
  } else redrawDetail = render;
  render();
}

declare global {
  interface Window {
    IDOL_SITE: {
      atlas: typeof atlas;
      mapDetail: typeof mapDetail;
      forgetDetail: (id: string) => void;
      detailPreview: typeof detailPreview;
      mapThumbnail: typeof mapThumbnail;
      parseGroupLink: typeof parseGroupLink;
      groupEventsHref: typeof groupEventsHref;
      renderGroupEvents: typeof renderGroupEvents;
      clearGroupEvents: typeof clearGroupEvents;
    };
  }
}

if (typeof window !== "undefined") {
  // 图表脚本或独立导航未到达时，当前入口也能保留深链接重试。
  if (typeof document !== "undefined") {
    const help = document.getElementById?.("map-loading-help");
    if (help) enableEntryReload(help);
  }
  const holder = window as unknown as {
    IDOL_MAP_DATA?: { groups: { id: string }[] };
    IDOL_FOLLOWER_LAYER_ERROR?: boolean;
  };
  if (holder.IDOL_MAP_DATA?.groups) {
    try {
      // 图位与主粉丝值仍保持归档口径，新观察仅在详情中独立呈现。
      holder.IDOL_MAP_DATA = {
        ...holder.IDOL_MAP_DATA,
        groups: withCurrentStatus(
          overlayCombinedFollowerObservations(
            holder.IDOL_MAP_DATA.groups,
            followerDataset,
            scopedFollowerDataset,
            new Date(),
            "archive",
          ),
        ),
      };
    } catch {
      holder.IDOL_FOLLOWER_LAYER_ERROR = true;
    }
  } else if (typeof __MAP_PREVIEW__ !== "undefined") {
    holder.IDOL_MAP_DATA = readMapPreview(__MAP_PREVIEW__);
  }
  window.IDOL_SITE = {
    atlas,
    mapDetail,
    forgetDetail: (id) => {
      detailCache.delete(id);
    },
    mapThumbnail,
    detailPreview,
    parseGroupLink,
    groupEventsHref,
    renderGroupEvents,
    clearGroupEvents,
  };
}
