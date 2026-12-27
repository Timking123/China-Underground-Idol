import rawDataset from "../../data/events.v1.json";
import rawVerificationDataset from "../../data/event-verifications.v1.json";
import rawUpdates from "../../data/updates.v1.json";
import rawState from "../../data/feed-state.v1.json";
import { fieldLabels } from "../content/correction";
import { showComparisons } from "./comparison";
import { enableEntryReload } from "../site/entryReload";
import {
  eventNotePreview,
  eventStartNotice,
  beijingLabel,
  nextEventBoundary,
  preferredEventSource,
  watchEventClock,
} from "./facts";
import { bindFollowButtons, followButton } from "../preferences/browser";
import { createRadar, radarBadge } from "../discover/radar";
import type { Trip } from "../preferences/trips";
import {
  getTripStore,
  mountTripButtons,
  staleTripIds,
} from "../favorites/trip";
import {
  projectPageCalendar,
  readPageCalendar,
  type PageCalendar,
  type PageEntry,
  type PageRevision,
} from "./revisions";
import { loadScriptCatalog } from "../catalog/runtime";
import { normalizeRegionName } from "../catalog/model";
import { knownCityNames } from "../city/model";
import { eventTiming } from "../city/views";
import { eventUrl } from "../discover/model";
import {
  buildCalendarIcs,
  getEventTemporalState,
  isLocalEventPosterPath,
  validateEventDataset,
  type EventDataset,
  type EventRecord,
  type ManualCalendarRevision,
} from "./model";
import {
  ARCHIVE_PREVIEW_LIMIT,
  chinaToday,
  emptyFilters,
  hasControlCharacters,
  invalidFilterScope,
  isNearEvent,
  isValidPageDate,
  parseFilters,
  resolveEventLocation,
  selectPageEvents,
  serializeFilters,
  weekendDates,
  type EventPeriod,
  type FilterOptions,
  type PageFilters,
} from "./navigation";
import {
  buildVenueNavigationUrl,
  eventFieldLabel,
  SOURCE_ROLE_LABELS,
  validateEventVerificationDataset,
  VERIFICATION_FIELD_LABELS,
  VERIFICATION_LABELS,
  type EventVerificationDataset,
  type EventVerificationRecord,
} from "./verification";

export {
  chinaToday,
  emptyFilters,
  isValidPageDate,
  parseFilters,
  resolveEventLocation,
  selectPageEvents,
  serializeFilters,
  weekendDates,
  type FilterOptions,
  type PageFilters,
} from "./navigation";

export interface GroupReference {
  id: string;
  name: string;
  activity?: { city: string | null };
}

declare const __PUBLISHED_EVENT_CALENDAR__: boolean;
declare const __EVENT_CALENDAR__: PageCalendar;

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

/** 新版快照只参与筛选核对。仅返回标识和下次复核时刻，不能作为卡片或 ICS 输入。 */
export function calendarSnapshotScope(
  snapshots: readonly Trip[],
  filters: PageFilters,
  at: Date,
) {
  const rows = snapshots.map((trip) => ({
    ...trip,
    notes: trip.notes ?? "",
    sources: [],
    poster: null,
  }));
  const matched = selectPageEvents(rows, filters, at);
  // 旧目录的时钟不知道新增场次何时归档。历史筛选也要在它进入范围时复核。
  const pending =
    filters.period === "past"
      ? selectPageEvents(rows, { ...filters, period: "upcoming" }, at)
      : matched;
  return {
    ids: new Set(matched.map((event) => event.id)),
    boundary:
      filters.period === "all" || !pending.length
        ? Infinity
        : nextEventBoundary(pending, at.getTime()),
  };
}

/** 只从当前可见的编年列表找目标。已到原定开演点而结束未知的场次保留在原位。 */
export function nextAfterPending(events: readonly EventRecord[], now: Date) {
  const today = chinaToday(now);
  let pending = false;
  for (const event of events) {
    if (event.status !== "scheduled" || !event.startsAt || event.date < today)
      continue;
    const start = Date.parse(event.date + "T" + event.startsAt + ":00+08:00");
    if (start > now.getTime()) return pending ? { event, start } : null;
    if (!pending && eventStartNotice(event, now)) pending = true;
  }
  return null;
}

const STATUS_LABELS: Record<EventRecord["status"], string> = {
  scheduled: "计划举行",
  postponed: "已延期 · 新安排请核对官宣",
  cancelled: "已取消",
  unconfirmed: "待确认 · 请核对官宣",
};

export function monthDates(month: string): (string | null)[] {
  if (!isValidPageDate(`${month}-01`)) return [];
  const start = new Date(`${month}-01T00:00:00Z`);
  const offset = (start.getUTCDay() + 6) % 7;
  const count = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const dates: (string | null)[] = Array.from({ length: offset }, () => null);
  for (let day = 1; day <= count; day++)
    dates.push(`${month}-${String(day).padStart(2, "0")}`);
  while (dates.length % 7) dates.push(null);
  return dates;
}

export function shiftMonth(month: string, offset: number): string {
  if (!isValidPageDate(`${month}-01`)) return month;
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  const shifted = date.toISOString().slice(0, 7);
  return isValidPageDate(`${shifted}-01`) ? shifted : month;
}

export function safeExternalUrl(value: string): string | null {
  if (
    value.length > 2048 ||
    !/^https?:\/\//iu.test(value) ||
    hasControlCharacters(value) ||
    /[\s\\]|%0[ad]/iu.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function safePosterUrl(value: string): string | null {
  if (/^https?:\/\//iu.test(value)) return safeExternalUrl(value);
  return isLocalEventPosterPath(value) ? value : null;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  className = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function required<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少页面节点：${id}`);
  return node as T;
}

function externalLink(url: string, label: string): HTMLElement {
  const safe = safeExternalUrl(url);
  if (!safe) return element("span", `${label}（来源链接不可用）`);
  const link = element("a", label);
  link.href = safe;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function uniqueRegions(values: string[]): string[] {
  const regions = new Map<string, string>();
  for (const value of values) {
    const key = normalizeRegionName(value);
    if (!regions.has(key)) regions.set(key, value);
  }
  return [...regions.values()];
}

export function formatVerificationTime(timestamp: string): string {
  return beijingLabel(Date.parse(timestamp), "minute");
}

function verificationTimes(record: EventVerificationRecord): string {
  const checked = "最近检查 " + formatVerificationTime(record.checkedAt);
  return record.verifiedAt
    ? "原文核验 " +
        formatVerificationTime(record.verifiedAt) +
        " · " +
        checked +
        "（北京时间） · 非实时确认"
    : checked + "（北京时间） · 尚未取得充分原文";
}

export function correctionFields(event: EventRecord): HTMLDetailsElement {
  const menu = element("details", "", "events-corrections");
  const summary = element("summary", "纠错");
  summary.setAttribute("aria-label", "纠错，选择字段 · " + event.title);
  menu.append(summary);
  // 展开后再按投稿页的字段清单生成链接，避免两个入口支持的字段漂移。
  menu.addEventListener("toggle", function fill() {
    if (!menu.open) return;
    menu.removeEventListener("toggle", fill);
    const fields = element("div");
    for (const [field, label] of Object.entries(fieldLabels.event)) {
      const link = element("a", label, "events-correct");
      link.href =
        "contribute.html?" +
        new URLSearchParams({ kind: "event", id: event.id, field });
      link.setAttribute("aria-label", "纠正" + label + " · " + event.title);
      fields.append(link);
    }
    menu.append(element("p", "请选择需要更正的资料", "events-meta"), fields);
  });
  return menu;
}

function changeSummary(
  event: EventRecord,
  verification?: EventVerificationRecord,
  revision?: PageRevision,
) {
  const panel = element("div", "", "events-change");
  const warning = {
    cancelled: "整场已取消，请勿按原安排出发。",
    postponed: "延期未定。下方保留原日期和场地，请等待重新定档。",
    unconfirmed: "整场安排待确认，出发前请核对最新公告。",
    scheduled: "",
  }[event.status];
  if (warning) panel.append(element("strong", warning));
  const summary = revision?.summary;
  const changeEntry =
    summary &&
    revision?.entries.find((entry) => entry.sequence === summary.sequence);
  if (summary) {
    panel.append(
      element(
        "strong",
        "第 " +
          summary.sequence +
          " 次修订 · " +
          formatVerificationTime(summary.recordedAt),
      ),
    );
    for (const message of summary.messages) panel.append(element("p", message));
    if (event.notes && changeEntry?.fields.includes("notes")) {
      const preview = eventNotePreview(event.notes);
      const note = element("p", event.notes, "events-notes");
      if (preview === null) panel.append(note);
      else {
        const more = element("details");
        more.append(
          element("summary", "公开说明 · 查看全文 · " + preview),
          note,
        );
        panel.append(more);
      }
    }
  }
  for (const change of verification?.changes ?? []) {
    if (changeEntry?.fields.includes(change.field)) continue;
    const value = (raw: string | null) =>
      raw === null
        ? "未收录"
        : change.field === "status"
          ? STATUS_LABELS[raw as EventRecord["status"]] || raw
          : raw;
    const row = element(
      "p",
      VERIFICATION_FIELD_LABELS[change.field] +
        " · " +
        value(change.previous) +
        " → " +
        value(change.current) +
        " ",
    );
    row.append(externalLink(change.sourceUrl, "核对原文 ↗"));
    panel.append(row);
  }
  return panel;
}

function withdrawnNotice(entry: PageEntry): HTMLElement {
  const article = element("article", "", "events-change");
  article.id = entry.eventId;
  article.tabIndex = -1;
  article.append(
    element("h3", entry.title),
    element("strong", "资料已撤下，不能据此认定整场取消。请勿按旧安排出发。"),
    element(
      "p",
      formatVerificationTime(entry.recordedAt) + " 记录 · " + entry.reason,
    ),
  );
  for (const source of entry.sources)
    article.append(externalLink(source.url, source.label + " ↗ "));
  const link = element("a", "查看修订历史");
  link.href = "updates.html";
  article.append(link);
  return article;
}

function staleNotice(event?: EventRecord): HTMLElement {
  const article = element("article", "", "events-change events-stale");
  if (event) article.id = event.id;
  article.tabIndex = -1;
  const reload = element("button", "刷新页面复核");
  reload.type = "button";
  reload.addEventListener("click", () => window.location.reload());
  article.append(
    element("h3", event?.title ?? "当前筛选涉及新版场次"),
    element(
      "p",
      event
        ? "本页资料较旧或与本机「准备去」的版本冲突。该场安排和相关操作已暂停，请刷新后核对。"
        : "本页检测到与当前筛选有关的新版行程，场次可能新增或已变更。请刷新页面核对后再下载 ICS。",
    ),
    reload,
  );
  return article;
}

export function eventEntry(
  event: EventRecord,
  now: Date,
  verification?: EventVerificationRecord,
  revision?: PageRevision,
): HTMLElement {
  const article = element("article", "", "events-entry");
  article.id = event.id;
  article.tabIndex = -1;
  const date = element("time", "", "events-date");
  date.dateTime = event.date;
  const inactive = event.status === "cancelled" || event.status === "postponed";
  const weekday = WEEKDAYS[(new Date(event.date).getUTCDay() + 6) % 7];
  date.append(
    element("strong", event.date.slice(5).replace("-", ".")),
    element("span", event.date.slice(0, 4) + " · 周" + weekday),
  );
  const body = element("div");
  const badges = element("div", "", "events-badges");
  const temporal = getEventTemporalState(event, now);
  const {
    ended,
    notice,
    status: label = STATUS_LABELS[event.status],
  } = eventTiming(event, now, verification);
  if (inactive) badges.append(element("span", "原定日期", "events-badge"));
  else if (temporal === "past")
    badges.append(element("span", "日期已过 · 历史归档", "events-badge"));
  else if (ended)
    badges.append(element("span", "原定时段已过 · 历史归档", "events-badge"));
  else if (temporal === "today")
    badges.append(element("span", "今天", "events-badge"));
  else if (isNearEvent(event, now))
    badges.append(element("span", "近 48 小时", "events-badge"));
  const status = element("span", label, "events-badge");
  status.dataset.status = event.status;
  badges.append(status);
  const verificationBadge = element(
    "span",
    verification
      ? VERIFICATION_LABELS[verification.outcome]
      : "尚无本轮核验记录",
    "events-badge events-verification-badge",
  );
  verificationBadge.dataset.verification =
    verification?.outcome || "unverified";
  badges.append(verificationBadge);
  if (notice) badges.append(element("strong", notice, "events-meta"));
  const title = element("h3", event.title);
  title.id = "event-title-" + event.id;
  article.setAttribute("aria-labelledby", title.id);
  const summary = changeSummary(event, verification, revision);
  if (summary.childElementCount) body.append(summary);
  body.append(title, badges);
  const facts = element("dl", "", "events-facts");
  facts.setAttribute(
    "aria-label",
    (inactive ? "已失效的原安排" : "场次安排") + "（北京时间 UTC+8）",
  );
  for (const field of [
    "opensAt",
    "startsAt",
    "endsAt",
    "venue",
    "address",
  ] as const) {
    const label =
      field === "startsAt" ? "整场开演" : VERIFICATION_FIELD_LABELS[field];
    const block = element("div");
    const term = element(
      "dt",
      inactive
        ? (field.endsWith("At") ? "原定" : "原") +
            VERIFICATION_FIELD_LABELS[field]
        : label,
    );
    const text = eventFieldLabel(event, verification, field);
    const value = element("dd", text);
    if (field.endsWith("At") && event[field] && text !== event[field]) {
      value.replaceChildren(
        event[field],
        element("span", "尚未核实", "events-time-check"),
      );
    }
    if (field === "venue") {
      const places = [...new Set([event.province, event.city].filter(Boolean))];
      value.prepend((places.join(" · ") || "地区待核") + " / ");
    }
    block.append(term, value);
    facts.append(block);
  }
  body.append(facts);
  if (verification)
    body.append(element("p", verificationTimes(verification), "events-meta"));
  const performers = element("div", "", "events-performers");
  performers.append(element("span", "收录阵容"));
  if (!event.performers.length)
    performers.append(element("span", "阵容尚未核实"));
  for (const performer of event.performers) {
    if (performer.groupId) {
      const link = element("a", performer.name);
      link.href = `group.html?group=${encodeURIComponent(performer.groupId)}`;
      performers.append(link);
    } else performers.append(element("span", performer.name));
  }
  body.append(performers);
  const primary = preferredEventSource(event);
  if (primary) {
    const source = element("div", "", "events-primary-source");
    source.append(
      externalLink(
        primary.url,
        SOURCE_ROLE_LABELS[primary.kind] + "原文 · " + primary.publisher + " ↗",
      ),
    );
    body.append(source);
  }
  const actions = element("div", "", "events-entry-actions");
  const trip = element("button", "准备去");
  trip.type = "button";
  trip.dataset.tripId = event.id;
  actions.append(trip, followButton("event", event.id, event.title));
  const navigation = buildVenueNavigationUrl(event, verification);
  if (navigation) {
    const label = "查看场馆地图 ↗";
    const map = externalLink(navigation, label);
    const hint = element(
      "span",
      "点击后将城市、场馆和地址交给高德地图。",
      "events-meta",
    );
    hint.id = "event-map-note-" + event.id;
    map.setAttribute(
      "aria-label",
      `${label} · ${event.city} ${event.venue}（${event.address}，在新窗口打开）`,
    );
    map.setAttribute("aria-describedby", hint.id);
    actions.append(map, hint);
  }
  const permalink = element("a", "这场活动的链接");
  permalink.href = eventUrl(event);
  actions.append(permalink, correctionFields(event));
  body.append(actions);
  const details = element("details", "", "events-detail");
  details.append(element("summary", "详情、全部来源与日历"));
  const fillDetails = () => {
    if (!details.open || details.querySelector(".events-detail-body")) return;
    details.append(eventDetails(event, verification, navigation, revision));
    details.removeEventListener("toggle", fillDetails);
  };
  details.addEventListener("toggle", fillDetails);
  body.append(details);
  article.append(date, body);
  return article;
}

function eventDetails(
  event: EventRecord,
  verification: EventVerificationRecord | undefined,
  navigation: string | null,
  revision?: PageRevision,
): HTMLElement {
  const detailBody = element("div", "", "events-detail-body");
  // 卡片上方已完整展示时刻、场馆、地址及其核验状态；展开后直接给出核实依据。
  if (
    !navigation &&
    event.status !== "cancelled" &&
    event.status !== "postponed"
  )
    detailBody.append(
      element(
        "p",
        "地址或当前场馆安排尚未完成核验，暂不提供地图导航。",
        "events-meta",
      ),
    );
  if (verification) {
    const review = element("section", "", "events-verification");
    review.append(
      element("h4", "本轮核验"),
      element("p", verification.summary),
    );
    review.append(
      element(
        "p",
        `${verificationTimes(verification)}。尚未公布表示原文明示未公布；尚未核实表示本站未取得充分依据。`,
        "events-meta",
      ),
    );
    const evidenceList = element("ul");
    for (const evidence of verification.evidence) {
      const item = element("li");
      const result = {
        read: "已回读",
        unavailable: "未能读取原文",
        insufficient: "原文信息不足",
      }[evidence.result];
      item.append(
        externalLink(
          evidence.url,
          `${SOURCE_ROLE_LABELS[evidence.role]} · ${evidence.publisher}`,
        ),
        element(
          "span",
          ` · ${result} · ${formatVerificationTime(evidence.observedAt)}`,
          "events-meta",
        ),
      );
      item.append(element("p", evidence.note));
      evidenceList.append(item);
    }
    review.append(evidenceList);
    if (verification.changes.length) {
      review.append(element("h4", "资料变化"));
      const changes = element("ul");
      for (const change of verification.changes) {
        const label = (value: string | null): string =>
          value === null
            ? "尚未收录"
            : change.field === "status"
              ? STATUS_LABELS[value as EventRecord["status"]] || value
              : value;
        const item = element(
          "li",
          `${VERIFICATION_FIELD_LABELS[change.field]}：${label(change.previous)} → ${label(change.current)}。${change.reason} `,
        );
        item.append(externalLink(change.sourceUrl, "核对变更来源"));
        changes.append(item);
      }
      review.append(changes);
    }
    detailBody.append(review);
  }
  if (revision?.entries.length) {
    const log = element("ol");
    for (const entry of [...revision.entries].reverse()) {
      const kind = {
        added: "首次收录",
        changed: "修订",
        restored: "恢复",
        withdrawn: "撤下",
      }[entry.kind];
      const item = element(
        "li",
        formatVerificationTime(entry.recordedAt) +
          " · " +
          kind +
          " #" +
          entry.sequence,
      );
      for (const line of entry.lines) item.append(element("p", line));
      item.append(element("p", entry.reason));
      for (const source of entry.sources)
        item.append(externalLink(source.url, source.label + " ↗ "));
      log.append(item);
    }
    detailBody.append(element("h4", "本站记录时间与修订历史"), log);
  }
  const sources = element("ul");
  const ticketing = element("ul");
  for (const source of event.sources) {
    const item = element("li");
    item.append(
      externalLink(
        source.url,
        `${SOURCE_ROLE_LABELS[source.kind]} · ${source.label} · ${source.publisher}`,
      ),
    );
    item.append(
      element(
        "span",
        ` · 观察时间：${formatVerificationTime(source.observedAt)}（UTC+8）`,
        "events-meta",
      ),
    );
    (source.kind === "ticketing" ? ticketing : sources).append(item);
  }
  if (sources.childElementCount)
    detailBody.append(element("h4", "资料来源"), sources);
  detailBody.append(element("h4", "票务与日历"));
  if (ticketing.childElementCount) detailBody.append(ticketing);
  else detailBody.append(element("p", "尚未收录票务链接。"));
  detailBody.append(
    element("p", "票务以主办或售票平台为准。售罄不表示演出取消。"),
  );
  const subscribe = element(
    "a",
    event.city ? "订阅" + event.city + "演出" : "按城市或团体订阅",
  );
  subscribe.href = event.city
    ? "subscriptions.html?city=" + encodeURIComponent(event.city)
    : "subscriptions.html";
  const guide = element("a", "查看观演指南");
  guide.href = "guide.html";
  detailBody.append(
    subscribe,
    element(
      "p",
      "订阅可能延迟。手动导入的 ICS 不会自动更新，改期或改场请先核对旧条目。",
      "events-meta",
    ),
    element("h4", "观演须知"),
  );
  if (event.notes) detailBody.append(element("p", event.notes, "events-notes"));
  detailBody.append(
    element(
      "p",
      "单团上台、特典、摄影、分厅和无障碍入口请按本场公告核对，未列信息请向主办确认。",
    ),
    guide,
  );
  if (event.poster) {
    const src = safePosterUrl(event.poster.src);
    if (src) {
      const image = element("img", "", "events-poster");
      image.src = src;
      image.alt = event.poster.alt;
      image.loading = "lazy";
      image.width = 360;
      image.height = 480;
      image.addEventListener(
        "error",
        () =>
          image.replaceWith(element("p", "海报暂时无法显示，请查看原始来源。")),
        { once: true },
      );
      detailBody.append(
        image,
        externalLink(event.poster.sourceUrl, "海报来源"),
      );
    }
  }
  return detailBody;
}

export function eventRegionOptions(
  events: readonly EventRecord[],
  groups: readonly GroupReference[],
) {
  const cities = uniqueRegions(
    events.flatMap((event) => (event.city ? [event.city] : [])),
  );
  const recorded = new Set(cities.map(normalizeRegionName));
  const emptyCities = knownCityNames(groups, []).filter(
    (city) => !recorded.has(city),
  );
  const options: FilterOptions = {
    groupIds: new Set(groups.map((item) => item.id)),
    provinces: new Set(
      uniqueRegions(
        events.flatMap((event) => (event.province ? [event.province] : [])),
      ),
    ),
    cities: new Set([...cities, ...emptyCities]),
  };
  return { options, emptyCities };
}

type DateShortcut = "today" | "weekend";

function shortcutDates(shortcut: DateShortcut, at: Date) {
  if (shortcut === "weekend") return weekendDates(at);
  const date = chinaToday(at);
  return { from: date, to: date };
}

export function mountEventsPage(
  dataset: EventDataset,
  groups: GroupReference[],
  now?: Date,
  verificationDataset?: EventVerificationDataset,
): void {
  const readNow = (): Date => now ?? new Date();
  let today = chinaToday(readNow());
  const form = required<HTMLFormElement>("events-filters");
  const query = required<HTMLInputElement>("events-query");
  const from = required<HTMLInputElement>("events-from");
  const to = required<HTMLInputElement>("events-to");
  const group = required<HTMLSelectElement>("events-group");
  const periodInput = required<HTMLInputElement>("events-period");
  const cityShortcut = required<HTMLSelectElement>("events-city-shortcut");
  const notice = required("events-filter-notice");
  const list = required("events-list");
  const caption = required("events-list-caption");
  const jump = element("button", "", "events-jump-next");
  jump.type = "button";
  let jumpTarget: ReturnType<typeof nextAfterPending> = null;
  let extraTimer: number | undefined;
  const archive = required("events-archive");
  const archiveList = required("events-archive-list");
  const linked = required("events-linked");
  const root = required("events-app");
  const advanced = required<HTMLDetailsElement>("events-advanced");
  const regionsPanel =
    form.querySelector<HTMLDetailsElement>(".events-regions")!;
  let anchor: EventRecord | null = null;
  let withdrawn: PageEntry | undefined;
  let index = new Map<string, PageRevision>();
  let revisions: Map<string, ManualCalendarRevision> | undefined;
  try {
    // 发布包内仅有经同版四源校验的页面数据。独立编译与故障测试仍走完整校验。
    const calendarData =
      typeof __PUBLISHED_EVENT_CALENDAR__ !== "undefined" &&
      __PUBLISHED_EVENT_CALENDAR__
        ? __EVENT_CALENDAR__
        : projectPageCalendar(dataset.events, rawUpdates, rawState);
    ({ index, revisions } = readPageCalendar(dataset.events, calendarData));
  } catch {
    index.clear();
    required("events-revision-warning").hidden = false;
  }
  const resetButton = form.querySelector<HTMLButtonElement>(
    'button[type="reset"]',
  )!;
  const verificationById = new Map(
    verificationDataset?.records.map((record) => [record.eventId, record]),
  );
  const status = required("events-result-status");
  const calendar = required("events-calendar");
  const grid = required("events-month-grid");
  const exportButton = required<HTMLButtonElement>("events-export");
  const confirmScope = element("button");
  confirmScope.id = "events-confirm-scope";
  confirmScope.type = "button";
  confirmScope.setAttribute("aria-describedby", status.id);
  const regionRoot = required("events-region-options");
  const { options, emptyCities } = eventRegionOptions(dataset.events, groups);
  const compareNames = new Intl.Collator("zh-CN").compare;
  for (const city of [...options.cities].sort(compareNames)) {
    const option = element("option", city);
    option.value = city;
    cityShortcut.append(option);
  }
  // 折叠时不构造数百个选项。含团体的深链和历史恢复须在设置表单值之前补齐。
  const fillGroups = () => {
    if (group.options.length > 1) return;
    const choices = [...groups].sort((a, b) => compareNames(a.name, b.name));
    group.append(...choices.map((item) => new Option(item.name, item.id)));
  };
  advanced.addEventListener("toggle", () => {
    if (advanced.open) fillGroups();
  });
  const regions = new Map<string, Set<string>>();
  const provinceByName = new Map(
    [...options.provinces].map((name) => [normalizeRegionName(name), name]),
  );
  const cityByName = new Map(
    [...options.cities].map((name) => [normalizeRegionName(name), name]),
  );
  if (emptyCities.length)
    regions.set("尚无演出记录的城市", new Set(emptyCities));
  for (const event of dataset.events) {
    const province =
      (event.province &&
        provinceByName.get(normalizeRegionName(event.province))) ||
      "省份待核实";
    if (!regions.has(province)) regions.set(province, new Set());
    const city = event.city && cityByName.get(normalizeRegionName(event.city));
    if (city) regions.get(province)?.add(city);
  }
  const checkboxes: HTMLInputElement[] = [];
  const checkbox = (
    name: "province" | "city",
    value: string,
    label: string,
  ): HTMLLabelElement => {
    const wrapper = element("label");
    const input = element("input");
    input.type = "checkbox";
    input.name = name;
    input.value = value;
    checkboxes.push(input);
    wrapper.append(input, document.createTextNode(label));
    return wrapper;
  };
  for (const [province, cities] of [...regions].sort(([a], [b]) =>
    compareNames(a, b),
  )) {
    if (!options.provinces.has(province) && !cities.size) continue;
    const fieldset = element("fieldset");
    fieldset.append(element("legend", province));
    if (options.provinces.has(province))
      fieldset.append(checkbox("province", province, `全部${province}`));
    for (const city of [...cities].sort())
      fieldset.append(checkbox("city", city, city));
    regionRoot.append(fieldset);
  }
  if (!regionRoot.childElementCount)
    regionRoot.append(
      element(
        "p",
        "暂无已核实地区，仍可按日期、团体或关键词筛选。",
        "events-help",
      ),
    );
  required("events-updated").textContent =
    `主档编辑于 ${formatVerificationTime(dataset.updatedAt)}（UTC+8），各场核验、检查与来源观察时间见详情。仅部分收录。`;
  let filters = emptyFilters();
  // 保存离开的历史条目时，filters 已经可能换成下一次选择。只记录上一轮实际展示的范围。
  let displayedPeriod = filters.period;
  // 只有实际点击快捷按钮的历史条目才跟随日历。旧链接和手写日期即使正好是今天也保持绝对日期。
  let shortcut: DateShortcut | null = null;
  let activeUrl = location.href;
  let invalidScope = false;
  let matches: EventRecord[] = [];
  const tripStore = getTripStore();
  const radar = createRadar(
    () => {
      syncActiveFilters();
      refreshClock(readNow(), true);
      remember();
    },
    () => remember(),
  );
  const dataTime = Date.parse(dataset.updatedAt);
  let stale = staleTripIds(dataset.events, dataTime);
  const compareTrips = (at: Date) =>
    showComparisons(
      root,
      dataset.events,
      verificationById,
      tripStore.read().trips,
      at,
      dataTime,
      stale,
    );
  const readNewer = () => (revisions ? tripStore.newerSnapshots() : []);
  let newer = readNewer();
  const newerScope = (at: Date) =>
    calendarSnapshotScope(invalidScope ? [] : radar.filter(newer), filters, at);
  let scoped: ReturnType<typeof calendarSnapshotScope>;
  const currentEvent = (event: EventRecord) => !stale.has(event.id);
  let exportPaused = false;
  let view: "list" | "month" = "list";
  let month = today.slice(0, 7);
  let selectedDate = "";
  let unbindFollowButtons: (() => void) | undefined;

  // 未收录的深链条件也必须成为表单值，否则下一次提交会悄悄扩大范围。
  const extraRegions = element("fieldset");
  regionRoot.prepend(extraRegions);
  const fixedCheckboxes = checkboxes.length;
  const syncForm = (): void => {
    displayedPeriod = filters.period;
    checkboxes.length = fixedCheckboxes;
    extraRegions.replaceChildren(element("legend", "本站暂未收录"));
    for (const node of form.querySelectorAll("[data-unknown]")) node.remove();
    if (advanced.open || filters.group) fillGroups();
    const unknownOption = (select: HTMLSelectElement, value: string) => {
      const option = new Option(value + " · 暂未收录", value);
      option.dataset.unknown = "";
      select.append(option);
    };
    if (filters.group && !options.groupIds.has(filters.group))
      unknownOption(group, filters.group);
    for (const key of ["province", "city"] as const) {
      for (const value of filters[key]) {
        if ((key === "city" ? options.cities : options.provinces).has(value))
          continue;
        extraRegions.append(checkbox(key, value, value));
        if (key === "city") unknownOption(cityShortcut, value);
      }
    }
    extraRegions.hidden = extraRegions.childElementCount === 1;
    query.value = filters.q;
    from.value = filters.from;
    to.value = filters.to;
    group.value = filters.group;
    periodInput.value = filters.period;
    cityShortcut.value =
      filters.province.length || filters.city.length > 1
        ? "__multiple__"
        : filters.city[0] || "";
    const customDates = Boolean(filters.from || filters.to);
    for (const button of form.querySelectorAll<HTMLButtonElement>(
      "[data-period]",
    ))
      button.setAttribute(
        "aria-pressed",
        String(!customDates && button.dataset.period === filters.period),
      );
    to.setCustomValidity("");
    for (const input of checkboxes)
      input.checked = filters[input.name as "province" | "city"].includes(
        input.value,
      );
    const count = filters.province.length + filters.city.length;
    required("events-region-count").textContent = count
      ? `已选 ${count} 项`
      : "不限地区";
    const advancedCount =
      Number(Boolean(filters.from || filters.to)) +
      Number(Boolean(filters.group)) +
      count;
    required("events-advanced-count").textContent = advancedCount
      ? `（${advancedCount}）`
      : "";
    syncActiveFilters();
  };
  const syncActiveFilters = () => {
    const isDefault =
      !invalidScope && !radar.only && !serializeFilters(filters);
    resetButton.hidden = isDefault && !query.value && !from.value && !to.value;
    required("events-empty-reset").hidden = isDefault;
    const activeFilters = required("events-active-filters");
    activeFilters.textContent = [
      radar.only ? "只看关注团体" : "",
      filters.q ? `关键词：${filters.q}` : "",
      filters.from === filters.to
        ? filters.from
        : filters.from || filters.to
          ? `${filters.from || "不限开始"} 至 ${filters.to || "不限结束"}`
          : "",
      filters.group
        ? `团体：${groups.find((item) => item.id === filters.group)?.name || filters.group}`
        : "",
      ...filters.province,
      ...filters.city,
    ]
      .filter(Boolean)
      .join(" · ");
    // 单城名称已在选择框中，含日期、团体或跨地区筛选时再保留完整摘要。
    activeFilters.hidden =
      filters.city.length === 1 &&
      activeFilters.textContent === cityShortcut.value &&
      cityShortcut.value === filters.city[0];
  };
  const updateShortcut = (at: Date) => {
    if (!shortcut) return;
    const range = shortcutDates(shortcut, at);
    if (range.from === filters.from && range.to === filters.to) return;
    // 表单可能正处于尚未提交、甚至首尾日期暂时倒置的编辑中。
    if (
      periodInput.value === "upcoming" &&
      from.value === filters.from &&
      to.value === filters.to
    ) {
      from.value = range.from;
      to.value = range.to;
    }
    Object.assign(filters, range);
    syncActiveFilters();
    if (selectedDate < range.from || selectedDate > range.to) selectedDate = "";
    if (month < range.from.slice(0, 7) || month > range.to.slice(0, 7))
      month = range.from.slice(0, 7);
    // 替换当前条目的日期，不新增历史步骤，不丢失旧链接上的其他条件及场次锚点。
    if (location.href !== activeUrl) return;
    const url = new URL(activeUrl);
    url.searchParams.set("from", range.from);
    url.searchParams.set("to", range.to);
    try {
      const state = window.history.state;
      window.history.replaceState(
        {
          ...state,
          eventsView: {
            ...state?.eventsView,
            url: url.href,
            shortcut,
            month,
            selectedDate,
          },
        },
        "",
        url.href,
      );
      activeUrl = location.href;
    } catch {
      notice.textContent = "当前浏览器未允许更新地址，筛选仍可使用。";
    }
  };
  const renderCalendar = (): void => {
    required("events-month-heading").textContent =
      `${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月`;
    required<HTMLButtonElement>("events-prev-month").disabled =
      month === "1900-01";
    required<HTMLButtonElement>("events-next-month").disabled =
      month === "2100-12";
    grid.replaceChildren();
    for (const day of WEEKDAYS)
      grid.append(element("span", day, "events-weekday"));
    const counts = new Map<string, number>();
    for (const event of matches)
      counts.set(event.date, (counts.get(event.date) || 0) + 1);
    for (const date of monthDates(month)) {
      if (!date) {
        const blank = element("span");
        blank.setAttribute("aria-hidden", "true");
        grid.append(blank);
        continue;
      }
      const count = counts.get(date) || 0;
      const button = element("button", "", "events-day");
      button.type = "button";
      button.dataset.date = date;
      button.dataset.hasEvents = String(count > 0);
      button.setAttribute("aria-label", `${date}，${count} 场已收录活动`);
      button.setAttribute("aria-pressed", String(date === selectedDate));
      if (date === today) button.setAttribute("aria-current", "date");
      button.append(
        element("strong", String(Number(date.slice(8)))),
        element("span", count ? `${count} 场` : "—"),
      );
      button.addEventListener("click", () => {
        selectedDate = date;
        render();
        grid.querySelector<HTMLButtonElement>(`[data-date="${date}"]`)?.focus();
      });
      grid.append(button);
    }
    required("events-show-month").hidden = !selectedDate;
  };
  let boundary = 0;
  const render = (
    at: Date = readNow(),
    resetMonth = false,
    reading?: Map<string, HTMLElement>,
    radarChange = false,
  ): void => {
    const samePeriod =
      (!reading || radarChange) &&
      today === chinaToday(at) &&
      at.getTime() < boundary;
    today = chinaToday(at);
    if (!samePeriod) boundary = nextEventBoundary(dataset.events, at.getTime());
    updateShortcut(at);
    required("events-today").setAttribute(
      "aria-pressed",
      String(shortcut === "today"),
    );
    required("events-weekend").setAttribute(
      "aria-pressed",
      String(shortcut === "weekend"),
    );
    // 领域筛选是唯一事实来源；页面仅对月历当前可见日期做展示切片。
    const controls = radar.controls();
    if (controls && !controls.isConnected) status.before(controls);
    const selected = invalidScope
      ? []
      : radar.filter(selectPageEvents(dataset.events, filters, at));
    // 保留本次筛选命中的冲突场次作明确提示。月历、核验统计和归档不再按旧安排分组。
    const conflicts = stale.size
      ? selected.filter((event) => stale.has(event.id))
      : [];
    // 原归属和新版归属均可能命中。改场只计一次，新增场次不写回旧目录。
    scoped = newerScope(at);
    const conflictCount = new Set([
      ...conflicts.map((event) => event.id),
      ...scoped.ids,
    ]).size;
    exportPaused = conflictCount > 0;
    matches = conflicts.length ? selected.filter(currentEvent) : selected;
    if (resetMonth) {
      month = (
        filters.from ||
        matches.find((event) => event.date >= today)?.date ||
        matches[0]?.date ||
        today
      ).slice(0, 7);
      selectedDate = "";
    }
    const visible =
      view === "list"
        ? matches
        : matches.filter((event) =>
            selectedDate
              ? event.date === selectedDate
              : event.date.startsWith(month),
          );
    // 归档预览与当前结果分开，保留关键词、团体和地区，不影响月历、统计或 ICS。
    const history =
      !invalidScope &&
      !exportPaused &&
      !visible.length &&
      filters.period !== "past"
        ? selectPageEvents(
            dataset.events,
            { ...filters, period: "past", from: "", to: "" },
            at,
          ).filter(
            (event) =>
              currentEvent(event) && (!radar.only || radar.matches(event)),
          )
        : [];
    const preview =
      view === "list" &&
      filters.period === "upcoming" &&
      !filters.from &&
      !filters.to
        ? history.slice(0, ARCHIVE_PREVIEW_LIMIT)
        : [];
    const rangeLabel =
      filters.from || filters.to
        ? "所选日期"
        : { upcoming: "近期", past: "历史", all: "全部日期" }[filters.period];
    const ordered = radar.order(visible, at);
    status.textContent = preview.length
      ? radar.only
        ? "近期暂无关注团体演出"
        : "近期暂无收录"
      : `${rangeLabel} · 共 ${matches.length} 场已收录活动${view === "month" ? `，当前${selectedDate ? "日期" : "月份"} ${visible.length} 场` : ""}`;
    if (exportPaused)
      status.textContent += ` · 另有 ${conflictCount} 场版本冲突，当前筛选的整份 ICS 已暂停下载。`;
    const canExport = !!revisions && !!matches.length && !exportPaused;
    if (radar.reviewRequired) {
      status.textContent += radar.only
        ? " · 关注团体已变化，请重新核对下载范围。"
        : " · 关注团体已变化，下载范围不再限于关注场次，请重新核对。";
      if (canExport) {
        status.textContent += "确认后仍需手动下载 ICS。";
        confirmScope.textContent = `确认当前筛选的 ${matches.length} 场`;
        if (!confirmScope.isConnected) status.after(confirmScope);
      }
    }
    if ((!canExport || !radar.reviewRequired) && confirmScope.isConnected)
      confirmScope.remove();
    exportButton.disabled = !canExport || radar.reviewRequired;
    exportButton.setAttribute(
      "aria-label",
      exportPaused
        ? "当前筛选有版本冲突，暂停下载 ICS"
        : radar.reviewRequired
          ? "下载 ICS 前请确认当前筛选范围"
          : `下载当前筛选的 ${matches.length} 场活动 ICS`,
    );
    calendar.hidden = view !== "month";
    required("events-list-view").setAttribute(
      "aria-pressed",
      String(view === "list"),
    );
    required("events-month-view").setAttribute(
      "aria-pressed",
      String(view === "month"),
    );
    const jumpFocused = document.activeElement === jump;
    jumpTarget = nextAfterPending(visible, at);
    // 只为早于公共时钟的跳转目标或新版场次安排一个补充定时器。
    const next = Math.min(jumpTarget?.start ?? Infinity, scoped.boundary);
    if (extraTimer !== undefined) window.clearTimeout(extraTimer);
    extraTimer =
      !now && next < boundary
        ? window.setTimeout(
            () => refreshIfElapsed(),
            Math.max(1, next - Date.now()),
          )
        : undefined;
    caption.hidden =
      view === "list" && (!visible.length || (!!shortcut && !jumpTarget));
    if (jumpTarget) {
      const { event } = jumpTarget;
      jump.textContent =
        "跳至原定 " + event.date + " " + event.startsAt + " 开演 ↓";
      jump.setAttribute("aria-label", jump.textContent + " · " + event.title);
      jump.setAttribute("aria-controls", event.id);
      if (jump.parentElement !== caption) caption.replaceChildren(jump);
    } else {
      if (jumpFocused)
        required("events-heading").focus({ preventScroll: true });
      caption.textContent =
        view === "month"
          ? selectedDate || `${month} 整月`
          : filters.period === "past"
            ? "最近日期优先 · 原定时段已过不代表实际举办"
            : ordered !== visible
              ? "关注场次优先，其余按日期排列 · 出发前请核对最新公告"
              : "按日期排列 · 出发前请核对最新公告";
    }
    if (view === "month") renderCalendar();
    unbindFollowButtons?.();
    const entry = (event: EventRecord) => {
      const radarKey = radar.matches(event) ? "followed" : "";
      // 仅复用当前列表仍在屏幕文档里的同场节点。时间越界或展开过的卡片按原规则重绘。
      const current = samePeriod && document.getElementById(event.id);
      if (
        current &&
        !reading?.has(event.id) &&
        current.dataset.radarKey === radarKey &&
        list.contains(current) &&
        !current.querySelector(
          "details[open], .events-detail-body, .events-correct, .trip-feedback",
        )
      )
        return current;
      const fresh = eventEntry(
        event,
        at,
        verificationById.get(event.id),
        index.get(event.id),
      );
      fresh.dataset.radarKey = radarKey;
      if (radarKey) fresh.querySelector(".events-badges")!.append(radarBadge());
      const kept = reading?.get(event.id);
      if (!kept) return fresh;
      kept.dataset.radarKey = radarKey;
      // 自动刷新只替换时效标记，保留已展开的来源、纠错菜单及正在操作的节点。
      kept
        .querySelector(".events-badges")!
        .replaceWith(fresh.querySelector(".events-badges")!);
      reading!.delete(event.id);
      return kept;
    };
    linked.replaceChildren();
    if (withdrawn) linked.append(withdrawnNotice(withdrawn));
    if (conflictCount > conflicts.length) linked.append(staleNotice());
    if (stale.size) {
      for (const event of dataset.events) {
        if (currentEvent(event)) continue;
        // 外部深链、已展开的详情也不能绕过冲突隔离，离开筛选的场次不影响本次下载。
        const wasReading = reading?.delete(event.id);
        if (anchor === event || wasReading || conflicts.includes(event))
          linked.append(staleNotice(event));
      }
    }
    if (
      anchor &&
      currentEvent(anchor) &&
      !visible.includes(anchor) &&
      !preview.includes(anchor)
    ) {
      linked.append(
        element(
          "p",
          matches.includes(anchor)
            ? "链接指向的场次 · 不在当前月历视图内"
            : "链接指向的场次 · 不计入当前筛选或下载",
          "events-help",
        ),
        entry(anchor),
      );
    }
    // 置顶只改变卡片展示。月历计数、跳转目标和 ICS 仍取同一份按日期筛选的结果。
    list.replaceChildren(...ordered.map(entry));
    archiveList.replaceChildren(...preview.map(entry));
    if (reading && radar.only)
      for (const event of dataset.events)
        if (!radar.matches(event)) reading.delete(event.id);
    if (reading?.size) {
      linked.append(
        element(
          "p",
          "正在查看的场次已过原定时段，不计入近期筛选或下载。",
          "events-help",
        ),
      );
      for (const event of dataset.events)
        if (reading.has(event.id)) linked.append(entry(event));
    }
    linked.hidden = !linked.childElementCount;
    archive.hidden = !preview.length;
    if (preview.length)
      archive.querySelector(".events-help")!.textContent =
        "原定时段已过，不代表实际举办，不计入近期或下载。";
    required("events-archive-heading").textContent =
      `最近归档 · ${preview.length} 场`;
    unbindFollowButtons = bindFollowButtons(root);
    mountTripButtons(root, dataset.events);
    compareTrips(at);
    const verificationStatus = document.getElementById(
      "events-verification-summary",
    );
    if (verificationStatus) {
      verificationStatus.hidden = Boolean(
        verificationDataset && !matches.length,
      );
      if (verificationDataset) {
        let verified = 0;
        let partial = 0;
        for (const event of matches) {
          const outcome = verificationById.get(event.id)?.outcome;
          if (outcome === "verified") verified++;
          if (outcome === "partial") partial++;
        }
        verificationStatus.textContent = `核心安排已核验 ${verified} 场 · 部分核验 ${partial} 场 · 待核实或无本轮记录 ${matches.length - verified - partial} 场`;
      } else
        verificationStatus.textContent =
          "核验补充资料暂不可用。可继续浏览已收录线索，核验标记与地图导航暂不可用。";
    }
    required("events-empty").hidden =
      visible.length > 0 || (exportPaused && !matches.length);
    required("events-empty-heading").hidden = preview.length > 0;
    required("events-empty-reason").textContent = preview.length
      ? `最晚记录 ${preview[0].date}，不代表此后没有活动。`
      : matches.length && view === "month"
        ? "当前日期或月份暂无结果。可切换月份、显示整月，或切回日程查看全部筛选结果。"
        : radar.only
          ? "当前范围暂无关注团体演出。可关闭「只看关注团体」。"
          : "本站暂未收录符合条件的演出。尚未收录不代表没有活动。试试其他日期或城市，也可补充可靠官宣。";
    required("events-empty-history").hidden = !history.length;
  };
  // 原场次跨过结束点后可能转入链接区或归档预览。同 ID 的撤下、冲突提示不能充当场次卡片。
  const readingCard = (node: Element | null) => {
    const card = node?.closest<HTMLElement>(".events-entry");
    if (
      card &&
      (card.parentElement === list ||
        card.parentElement === linked ||
        card.parentElement === archiveList)
    )
      return card;
  };
  // 屏外卡片尚未排版时，绝对滚动高度会变化。以视口中的场次为准，兼容旧历史的像素位置。
  const readingPosition = (y: number) => {
    if (y <= 0) return;
    const card = readingCard(
      document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2),
    );
    if (card) return { id: card.id, top: card.getBoundingClientRect().top };
  };
  const currentState = (
    y: number,
    position?: ReturnType<typeof readingPosition>,
  ) => ({
    url: location.href,
    period: displayedPeriod,
    shortcut,
    view,
    month,
    selectedDate,
    y,
    position,
    advanced: advanced.open,
    regions: regionsPanel.open,
    expanded: [...root.querySelectorAll(".events-detail[open]")].map(
      (node) => node.closest("article")!.id,
    ),
    corrections: [...root.querySelectorAll(".events-corrections[open]")].map(
      (node) => node.closest("article")!.id,
    ),
    comparisons: [...root.querySelectorAll(".events-comparison details[open]")].map(
      (node) => node.closest("article")!.id,
    ),
    notes: [...root.querySelectorAll(".events-change details[open]")].map(
      (node) => node.closest("article")!.id,
    ),
  });
  const recordView = (
    y: number,
    position?: ReturnType<typeof readingPosition>,
  ) => {
    if (location.href !== activeUrl) return;
    try {
      window.history.replaceState(
        {
          ...window.history.state,
          ...radar.historyFlags(),
          eventsView: currentState(y, position),
        },
        "",
      );
    } catch {
      /* 受限浏览器仍可按 URL 恢复已应用的筛选。 */
    }
  };
  const remember = () => {
    const y = window.scrollY;
    recordView(y, readingPosition(y));
  };
  let visit = 0;
  const restore = (): void => {
    const currentVisit = ++visit;
    const lastUrl = activeUrl;
    activeUrl = location.href;
    const at = readNow();
    const saved = window.history.state?.eventsView as
      ReturnType<typeof currentState> | undefined;
    const previous = saved?.url === activeUrl ? saved : undefined;
    // 原生跳转只定位标题，浏览器可能为它建立没有状态的新历史条目。
    // 保留原表单草稿、展开项和月历；已有历史快照及真正的场次链接仍按原路径恢复。
    if (
      !previous &&
      lastUrl !== activeUrl &&
      ((location.hash === "#events-heading" &&
        lastUrl.split("#", 1)[0] === activeUrl.split("#", 1)[0]) ||
        (!location.hash && lastUrl === activeUrl + "#events-heading"))
    ) {
      refreshIfElapsed(at);
      remember();
      return;
    }
    radar.restore();
    const parsed = resolveEventLocation(
      window.location.search,
      window.location.hash,
      options,
      dataset.events,
      at,
      previous?.period,
    );
    filters = parsed.filters;
    shortcut =
      filters.period === "upcoming" &&
      filters.from &&
      filters.to &&
      (previous?.shortcut === "today" || previous?.shortcut === "weekend")
        ? previous.shortcut
        : null;
    invalidScope =
      parsed.ignored && invalidFilterScope(window.location.search, filters);
    anchor = parsed.anchor;
    const latest = index.get(parsed.requestedId)?.entries.at(-1);
    withdrawn = !anchor && latest?.kind === "withdrawn" ? latest : undefined;
    notice.textContent = [
      invalidScope
        ? "链接中的筛选条件无效，请重新选择或清除筛选。"
        : parsed.ignored
          ? "链接中有无效参数或未收录的团体，保留可用条件和指定范围。"
          : "",
      parsed.adjusted
        ? "为显示链接中的活动，已定位原场次。明确指定的筛选仍保留。"
        : "",
      parsed.invalidAnchor && !withdrawn
        ? "链接中的活动标识无效或尚未收录，仍可浏览下方日程。"
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    view = previous?.view === "month" ? "month" : "list";
    advanced.open = previous?.advanced ?? false;
    regionsPanel.open = previous?.regions ?? false;
    if (previous) {
      month = previous.month;
      selectedDate = previous.selectedDate;
    }
    syncForm();
    render(at, !previous);
    if (previous) {
      const restoredUrl = location.href;
      for (const id of previous.expanded ?? []) {
        const details = document
          .getElementById(id)
          ?.querySelector<HTMLDetailsElement>(".events-detail");
        if (details) {
          details.open = true;
          details.dispatchEvent(new Event("toggle"));
        }
      }
      for (const id of previous.corrections ?? []) {
        const menu = document
          .getElementById(id)
          ?.querySelector<HTMLDetailsElement>(".events-corrections");
        if (menu) {
          menu.open = true;
          menu.dispatchEvent(new Event("toggle"));
        }
      }
      for (const id of previous.comparisons ?? []) {
        const details = document.getElementById(id)
          ?.querySelector<HTMLDetailsElement>(".events-comparison details");
        if (details) details.open = true;
      }
      for (const id of previous.notes ?? []) {
        const notes = document
          .getElementById(id)
          ?.querySelector<HTMLDetailsElement>(".events-change details");
        if (notes) notes.open = true;
      }
      // 两次排版之间，卡片可能已移区或失效。仅在同一次访问中按当前节点对齐。
      const { position } = previous;
      const align = () => {
        if (currentVisit !== visit || restoredUrl !== location.href) return;
        if (!position) {
          window.scrollTo({ top: previous.y ?? 0, behavior: "instant" });
          return;
        }
        const card = readingCard(document.getElementById(position.id));
        if (!card || card.id !== position.id || !Number.isFinite(position.top))
          return;
        const { top, height } = card.getBoundingClientRect();
        if (!height) return;
        // 详情变短或视口缩小后，旧偏移可能让整张卡片落在屏外。
        const offset =
          position.top + height > 0 && position.top < window.innerHeight
            ? position.top
            : 0;
        window.scrollBy({ top: top - offset, behavior: "instant" });
      };
      if (position) align();
      requestAnimationFrame(() => requestAnimationFrame(align));
    } else if (anchor || withdrawn) {
      const target = document.getElementById(parsed.requestedId);
      target
        ?.querySelector<HTMLDetailsElement>(".events-detail")
        ?.setAttribute("open", "");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
      // 即使用户尚未滚动或点击就刷新，也要能区分首次打开历史场次和恢复原来的近期范围。
      if (anchor) remember();
    }
  };
  const save = (
    returnToList = false,
    nextShortcut = shortcut,
    clearRadar = false,
  ): void => {
    visit++;
    // 在改写列表之前读取一次位置。若新列表变短，浏览器的滚动事件会补记实际位置。
    const y = window.scrollY;
    invalidScope = false;
    const search = serializeFilters(filters);
    if (
      search !== window.location.search ||
      window.location.hash ||
      shortcut !== nextShortcut ||
      (clearRadar && radar.only)
    ) {
      recordView(y, readingPosition(y));
      if (clearRadar) radar.clear();
      try {
        window.history.pushState(
          radar.historyFlags(),
          "",
          `${window.location.pathname}${search}`,
        );
        activeUrl = location.href;
        anchor = null;
        withdrawn = undefined;
      } catch {
        notice.textContent = "当前浏览器未允许更新地址，筛选仍可使用。";
      }
    }
    shortcut = nextShortcut;
    if (returnToList) view = "list";
    syncForm();
    render(readNow(), true);
    recordView(y);
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    to.setCustomValidity(
      from.value && to.value && from.value > to.value
        ? "结束日期不能早于开始日期"
        : "",
    );
    if (!form.reportValidity()) return;
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form))
      if (typeof value === "string" && value) params.append(key, value);
    const parsed = parseFilters(params.toString(), options);
    if (
      parsed.ignored &&
      invalidFilterScope(params.toString(), parsed.filters)
    ) {
      notice.textContent =
        "筛选条件无效或超出上限，请减少选项后重试。已保留原结果。";
      return;
    }
    const keepShortcut =
      parsed.filters.period === "upcoming" &&
      parsed.filters.from === filters.from &&
      parsed.filters.to === filters.to;
    filters = parsed.filters;
    notice.textContent = parsed.ignored
      ? "部分筛选无效或团体未收录，保留可用条件和指定范围。"
      : "";
    save(false, keepShortcut ? shortcut : null);
  });
  form.addEventListener("input", (event) => {
    if (event.target === from || event.target === to) periodInput.value = "all";
    to.setCustomValidity("");
    resetButton.hidden = !(
      radar.only ||
      serializeFilters(filters) ||
      query.value ||
      from.value ||
      to.value
    );
  });
  form.addEventListener("change", (event) => {
    // 搜索草稿由搜索按钮或回车提交，失焦到导出按钮不能改变已应用条件。
    if (event.target === cityShortcut || event.target === query) return;
    if (event.target === from || event.target === to) periodInput.value = "all";
    form.requestSubmit();
  });
  const revealQuickResults = () => {
    // 仅显式快选时让首场标题进入手机视区，顶部仍保留日期按钮和城市选择器。
    if (
      !shortcut ||
      view !== "list" ||
      !window.matchMedia?.("(max-width: 520px)").matches
    )
      return;
    const controls = required("events-today").parentElement;
    const first =
      root.querySelector("#events-linked h3, #events-list h3") ??
      required("events-heading");
    if (
      controls &&
      controls.getBoundingClientRect().top > 0 &&
      first.getBoundingClientRect().bottom > window.innerHeight
    )
      controls.scrollIntoView({ block: "start", behavior: "instant" });
  };
  cityShortcut.addEventListener("change", () => {
    filters.city = cityShortcut.value ? [cityShortcut.value] : [];
    filters.province = [];
    // 日历切城只改当前筛选，常看城市由用户在发现页明确保存。
    notice.textContent = "";
    save();
    revealQuickResults();
  });
  const choosePeriod = (period: EventPeriod): void => {
    filters.period = period;
    filters.from = "";
    filters.to = "";
    notice.textContent = "";
    save(true, null);
  };
  for (const button of form.querySelectorAll<HTMLButtonElement>(
    "[data-period]",
  ))
    button.addEventListener("click", () =>
      choosePeriod(button.dataset.period as EventPeriod),
    );
  required("events-empty-history").addEventListener("click", () =>
    choosePeriod("past"),
  );
  const chooseDates = (choice: DateShortcut): void => {
    filters = {
      ...filters,
      ...shortcutDates(choice, readNow()),
      period: "upcoming",
    };
    notice.textContent = "";
    save(true, choice);
    revealQuickResults();
  };
  required("events-today").addEventListener("click", () =>
    chooseDates("today"),
  );
  required("events-weekend").addEventListener("click", () =>
    chooseDates("weekend"),
  );
  query.addEventListener("search", () => form.requestSubmit());
  const reset = (): void => {
    filters = emptyFilters();
    notice.textContent = "";
    save(true, null, true);
  };
  form.addEventListener("reset", (event) => {
    event.preventDefault();
    reset();
  });
  required("events-empty-reset").addEventListener("click", () => {
    reset();
    query.focus();
  });
  required("events-list-view").addEventListener("click", () => {
    view = "list";
    render();
  });
  required("events-month-view").addEventListener("click", () => {
    view = "month";
    render();
  });
  required("events-prev-month").addEventListener("click", () => {
    month = shiftMonth(month, -1);
    selectedDate = "";
    render();
  });
  required("events-next-month").addEventListener("click", () => {
    month = shiftMonth(month, 1);
    selectedDate = "";
    render();
  });
  required("events-current-month").addEventListener("click", () => {
    today = chinaToday(readNow());
    month = today.slice(0, 7);
    selectedDate = "";
    render();
  });
  required("events-show-month").addEventListener("click", () => {
    selectedDate = "";
    render();
    required("events-month-heading").focus();
  });
  if ("scrollRestoration" in window.history)
    window.history.scrollRestoration = "manual";
  document.addEventListener(
    "click",
    (event) => {
      if (event.target instanceof Element && event.target.closest("a"))
        remember();
    },
    true,
  );
  window.addEventListener("pagehide", () => {
    visit++;
    remember();
  });
  window.addEventListener("popstate", restore);
  window.addEventListener("hashchange", () => {
    if (activeUrl !== location.href) restore();
  });
  let scrollTimer = 0;
  let scrollFrame = 0;
  window.addEventListener(
    "scroll",
    () => {
      window.cancelAnimationFrame(scrollFrame);
      window.clearTimeout(scrollTimer);
      scrollTimer = window.setTimeout(remember, 150);
    },
    { passive: true },
  );
  // 点击重载时，pagehide 里的历史写入可能已太晚。支持 scrollend 的浏览器在停止滚动后及时保存。
  // 若连续逐帧翻页，下一次 scroll 会取消待写入的位置，不在滚动过程中逐帧修改历史。
  window.addEventListener("scrollend", () => {
    window.clearTimeout(scrollTimer);
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = window.requestAnimationFrame(remember);
    });
  });
  const refreshClock = (at = readNow(), radarChange = false) => {
    const focus = document.activeElement;
    const focusedId = focus?.closest(".events-entry")?.id;
    const date =
      focus instanceof HTMLButtonElement && grid.contains(focus)
        ? focus.dataset.date
        : undefined;
    const oldFrom = filters.from;
    const reading = new Map<string, HTMLElement>();
    for (const article of root.querySelectorAll<HTMLElement>(".events-entry")) {
      if (article.contains(focus) || article.querySelector("details[open]"))
        reading.set(article.id, article);
    }
    const top =
      focus instanceof HTMLElement && focus.closest(".events-entry")
        ? focus.getBoundingClientRect().top
        : undefined;
    render(at, false, reading, radarChange);
    if (date) {
      // 月历重建后优先回到同一天。快捷范围跨月时，原日期已不在新范围内，跟随新起点。
      const target =
        shortcut &&
        oldFrom !== filters.from &&
        (date < filters.from || date > filters.to)
          ? filters.from
          : date;
      (
        grid.querySelector<HTMLButtonElement>(`[data-date="${target}"]`) ??
        required("events-month-heading")
      ).focus({ preventScroll: true });
    } else if (focusedId && stale.has(focusedId))
      document.getElementById(focusedId)?.focus();
    else if (
      ((focusedId || focus?.id === "radar-only" || focus === confirmScope) &&
        !focus?.isConnected) ||
      (focus === exportButton && exportButton.disabled)
    ) {
      // 只接住刚被移除或停用的控件，不把仍在筛选区或其他场次的焦点拉走。
      status.tabIndex = -1;
      status.focus();
    } else if (
      top !== undefined &&
      focus instanceof HTMLElement &&
      focus.isConnected
    ) {
      const target = focus.matches(":disabled")
        ? focus.closest<HTMLElement>(".events-entry")
        : focus;
      if (!target) return;
      target.focus({ preventScroll: true });
      window.scrollBy({
        top: target.getBoundingClientRect().top - top,
        behavior: "instant",
      });
    }
  };
  const refreshIfElapsed = (at = readNow()) => {
    if (
      at.getTime() >= boundary ||
      at.getTime() >= scoped.boundary ||
      today !== chinaToday(at) ||
      (jumpTarget && at.getTime() >= jumpTarget.start)
    )
      refreshClock(at);
  };
  const checkConflicts = (at = readNow()) => {
    // 旧目录没有新增场次的 ID。即使当前范围不变，也保留新证据供切换筛选时使用。
    const next = staleTripIds(dataset.events, dataTime);
    newer = readNewer();
    const scope = newerScope(at);
    if (
      next.size === stale.size &&
      [...next].every((id) => stale.has(id)) &&
      scope.boundary === scoped.boundary &&
      scope.ids.size === scoped.ids.size &&
      [...scope.ids].every((id) => scoped.ids.has(id))
    )
      return;
    stale = next;
    refreshClock(at);
  };
  if (!now) {
    // 休眠恢复时，先核对本机已确认的新安排，再按同一时刻判断是否需要更新日期。
    // 刚因版本变化重绘过的页面已经换过边界，不必再重建一遍。
    const resume = () => {
      tripStore.sync();
      const at = readNow();
      checkConflicts(at);
      refreshIfElapsed(at);
    };
    watchEventClock(dataset.events, resume, resume);
  }
  tripStore.subscribe(() => {
    const at = readNow();
    checkConflicts(at);
    compareTrips(at);
  });
  jump.addEventListener("click", () => {
    const expected = jumpTarget;
    if (!expected) return;
    // 存储通知、定时器可能还在排队；改绑后不将本次按键悄悄跳到另一场。
    checkConflicts();
    refreshIfElapsed();
    if (jumpTarget?.event !== expected.event) return;
    const card = document.getElementById(expected.event.id);
    if (!card || !list.contains(card)) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "start", behavior: "instant" });
  });
  confirmScope.addEventListener("click", () => {
    // 确认时若跨过时间边界或再有改动，先保留新范围供核对。确认本身不生成文件。
    const displayed = matches;
    const at = readNow();
    checkConflicts(at);
    refreshIfElapsed(at);
    if (matches !== displayed || !radar.confirmScope()) return;
    refreshClock(at, true);
  });
  exportButton.addEventListener("click", () => {
    if (radar.changedBeforeExport()) return;
    // 另一标签刚写入时，storage 通知可能还未到达。先同步复核，再决定整批能否导出。
    // 同一次时刻用于成员、日期标签和 ICS，刷新结果不能回填未提交的表单草稿。
    const at = readNow();
    checkConflicts(at);
    refreshIfElapsed(at);
    if (exportPaused || !matches.length || !revisions) return;
    try {
      const content = buildCalendarIcs(matches, at, revisions);
      const url = URL.createObjectURL(
        new Blob([content], { type: "text/calendar;charset=utf-8" }),
      );
      const link = element("a");
      link.href = url;
      link.download = `idol-events-${today}.ics`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      status.textContent = `已生成 ${matches.length} 场活动的 ICS 文件。手动导入不会自动更新，请先核对旧条目，避免重复。`;
    } catch {
      status.textContent = "日历文件生成失败，请重新筛选后再试。";
    }
  });
  restore();
}

declare const __INLINE_DIRECTORY__: boolean;
declare const __DIRECTORY_ROWS__: [string, string, string | null][];

// 旧页面可能没有静态引导，共用导航脚本也可能被拦截。挂载失败时保留原场次入口。
function showEventRecovery(help: HTMLElement | null): void {
  if (!help) {
    const shell = document.querySelector?.(".events-shell");
    if (!shell) return;
    help = element("aside", "", "site-fallback");
    help.id = "events-loading-help";
    const archive = element("a", "演出静态档案");
    archive.href = "events/index.html";
    help.append("可在演出档案选场次，查看已收录的公告原文。", archive);
    shell.before(help);
  }
  help.hidden = false;
  enableEntryReload(help);
}

// 移动端长列表先保证首屏。只在空闲帧逐张排好随后几场，用户开始阅读或设备忙即停止。
function prepareNearbyEntries(): void {
  const list = document.getElementById("events-list");
  if (
    !list ||
    list.childElementCount < 12 ||
    typeof window.requestIdleCallback !== "function" ||
    !window.matchMedia?.("(max-width: 520px)").matches
  ) return;
  let index = 3;
  const schedule = () =>
    window.requestAnimationFrame(() => window.requestIdleCallback(prepare));
  const prepare = (idle: IdleDeadline) => {
    if (
      window.scrollY ||
      document.hidden ||
      !list.isConnected ||
      list.childElementCount < 12 ||
      idle.timeRemaining() < 6
    ) return;
    list.children[index++]?.classList.add("events-prepared");
    if (index < 8) schedule();
  };
  schedule();
}

function boot(groups: GroupReference[] | null): void {
  const loadingHelp = document.getElementById("events-loading-help");
  try {
    if (!groups) throw new Error("团体索引缺失或无效");
    const validation = validateEventDataset(
      rawDataset,
      groups.map((item) => item.id),
    );
    if (!validation.valid) throw new Error("活动资料校验失败");
    const verification = validateEventVerificationDataset(
      rawVerificationDataset,
      validation.data.events,
    );
    // 挂载时会同步定位深链。先让静态入口退出布局，避免定位后再移除导致偏移。
    const previousFocus = document.activeElement;
    const wasReadingHelp = loadingHelp?.contains?.(previousFocus);
    const wasSkipping = previousFocus?.matches?.(".entry-archive-skip");
    if (loadingHelp) loadingHelp.hidden = true;
    mountEventsPage(
      validation.data,
      groups,
      undefined,
      verification.valid ? verification.data : undefined,
    );
    loadingHelp?.remove();
    // 如果深链已把焦点交给具体场次，不再跳回列表标题。
    if (
      document.activeElement === document.body ||
      document.activeElement === previousFocus
    ) {
      if (wasSkipping) document.querySelector<HTMLElement>(".skip-link")?.focus();
      else if (wasReadingHelp) document.getElementById("events-heading")?.focus();
    }
    prepareNearbyEntries();
  } catch {
    showEventRecovery(loadingHelp);
    const status = document.getElementById("events-result-status");
    if (status) status.textContent = "活动资料暂时无法读取，请查看档案或重试。";
    const verificationStatus = document.getElementById(
      "events-verification-summary",
    );
    if (verificationStatus)
      verificationStatus.textContent = "活动资料暂不可用，核验记录暂停展示。";
    const download = document.getElementById(
      "events-export",
    ) as HTMLButtonElement | null;
    if (download) download.disabled = true;
    for (const control of document.querySelectorAll<
      HTMLInputElement | HTMLButtonElement | HTMLSelectElement
    >("#events-filters input, #events-filters button, #events-filters select"))
      control.disabled = true;
  }
}

function startEventsPage(): void {
  if (!document.getElementById("events-app")) return;
  if (typeof __INLINE_DIRECTORY__ !== "undefined" && __INLINE_DIRECTORY__) {
    boot(
      __DIRECTORY_ROWS__.map(([id, name, city]) => ({
        id,
        name,
        activity: { city },
      })),
    );
  } else
    void loadScriptCatalog().then(
      (catalog) => boot(catalog.valid ? catalog.data.groups : null),
      () => boot(null),
    );
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", startEventsPage, {
      once: true,
    });
  else startEventsPage();
}
