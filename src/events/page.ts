import rawDataset from "../../data/events.v1.json";
import rawVerificationDataset from "../../data/event-verifications.v1.json";
import { bindFollowButtons, followButton } from "../preferences/browser";
import { readCatalog } from "../catalog/runtime";
import { normalizeRegionName } from "../catalog/model";
import { knownCityNames } from "../city/model";
import { eventUrl } from "../discover/model";
import {
  buildCalendarIcs,
  getEventTemporalState,
  isLocalEventPosterPath,
  validateEventDataset,
  type EventDataset,
  type EventRecord,
} from "./model";
import {
  ARCHIVE_PREVIEW_LIMIT,
  chinaToday,
  emptyFilters,
  hasControlCharacters,
  isValidPageDate,
  parseFilters,
  resolveEventLocation,
  selectPageEvents,
  serializeFilters,
  weekendDates,
  type EventPeriod,
  type FilterOptions,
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

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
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
  node.textContent = text;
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

const verificationTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
export function formatVerificationTime(timestamp: string): string {
  return verificationTimeFormatter.format(new Date(timestamp));
}

function eventEntry(
  event: EventRecord,
  now: Date,
  verification?: EventVerificationRecord,
): HTMLElement {
  const article = element("article", "", "events-entry");
  article.id = event.id;
  article.tabIndex = -1;
  const date = element("time", "", "events-date");
  date.dateTime = event.date;
  date.append(
    element("strong", event.date.slice(5).replace("-", ".")),
    element("span", event.date.slice(0, 4)),
  );
  const body = element("div");
  const badges = element("div", "", "events-badges");
  const temporal = getEventTemporalState(event, now);
  if (temporal === "past")
    badges.append(element("span", "日期已过 · 历史归档", "events-badge"));
  else if (temporal === "today")
    badges.append(element("span", "今天", "events-badge"));
  const status = element(
    "span",
    temporal === "past" && event.status === "scheduled"
      ? "原计划举行"
      : STATUS_LABELS[event.status],
    "events-badge",
  );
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
  const title = element("h3", event.title);
  if (temporal === "past") body.append(title, badges);
  else body.append(badges, title);
  if (verification)
    body.append(
      element(
        "p",
        verification.verifiedAt
          ? `核验于 ${formatVerificationTime(verification.verifiedAt)} · 非实时确认`
          : `最近尝试 ${formatVerificationTime(verification.checkedAt)} · 尚未取得充分原文`,
        "events-meta",
      ),
    );
  body.append(
    element(
      "p",
      `${[event.province, event.city].filter(Boolean).join(" · ") || "地区尚未核实"} / ${eventFieldLabel(event, verification, "venue")}`,
    ),
  );
  body.append(
    element(
      "p",
      `整场开演：${eventFieldLabel(event, verification, "startsAt")}${event.startsAt ? "（UTC+8）" : ""}`,
    ),
  );
  const performers = element("div", "", "events-performers");
  performers.append(element("span", "出演："));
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
  const actions = element("div", "", "events-entry-actions");
  actions.append(followButton("event", event.id, event.title));
  const navigation = buildVenueNavigationUrl(event, verification);
  if (navigation) actions.append(externalLink(navigation, "查看场馆地图 ↗"));
  const permalink = element("a", "这场活动的链接");
  permalink.href = eventUrl(event);
  actions.append(permalink);
  body.append(actions);
  const details = element("details", "", "events-detail");
  details.append(element("summary", "展开详情与信息来源"));
  const fillDetails = () => {
    if (!details.open) return;
    details.append(eventDetails(event, verification, navigation));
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
): HTMLElement {
  const detailBody = element("div", "", "events-detail-body");
  detailBody.append(
    element(
      "p",
      `入场：${eventFieldLabel(event, verification, "opensAt")} / 整场开演：${eventFieldLabel(event, verification, "startsAt")} / 结束：${eventFieldLabel(event, verification, "endsAt")}（UTC+8）`,
    ),
  );
  detailBody.append(
    element("p", `地址：${eventFieldLabel(event, verification, "address")}`),
  );
  if (!navigation)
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
        `最近检查：${formatVerificationTime(verification.checkedAt)}（UTC+8）。尚未公布表示原文明示未公布；尚未核实表示本站未取得充分依据。`,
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
  if (event.notes) detailBody.append(element("p", event.notes, "events-notes"));
  if (event.status === "postponed")
    detailBody.append(
      element("p", "此处保留已收录日期；延期后的日期与安排请以最新官宣为准。"),
    );
  const sources = element("ul");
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
    sources.append(item);
  }
  detailBody.append(element("p", "资料来源"), sources);
  const correction = element("a", "补充或纠正这场活动");
  correction.href = `contribute.html?event=${encodeURIComponent(event.id)}&page=events&kind=event`;
  detailBody.append(correction);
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
  const archive = required("events-archive");
  const archiveList = required("events-archive-list");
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
  const regionRoot = required("events-region-options");
  const { options, emptyCities } = eventRegionOptions(dataset.events, groups);
  const compareNames = new Intl.Collator("zh-CN").compare;
  for (const city of [...options.cities].sort(compareNames)) {
    const option = element("option", city);
    option.value = city;
    cityShortcut.append(option);
  }
  for (const item of [...groups].sort((a, b) => compareNames(a.name, b.name))) {
    const option = element("option", item.name);
    option.value = item.id;
    group.append(option);
  }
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
    `资料更新时间：${dataset.updatedAt} · 收录范围：部分活动`;
  let filters = emptyFilters();
  let matches: EventRecord[] = [];
  let view: "list" | "month" = "list";
  let month = today.slice(0, 7);
  let selectedDate = "";
  let unbindFollowButtons: (() => void) | undefined;

  const syncForm = (): void => {
    today = chinaToday(readNow());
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
    const isDefault = !serializeFilters(filters);
    resetButton.hidden = isDefault;
    required("events-empty-reset").hidden = isDefault;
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
    required("events-active-filters").textContent = [
      filters.q ? `关键词：${filters.q}` : "",
      filters.from || filters.to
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
  const render = (at: Date = readNow(), resetMonth = false): void => {
    today = chinaToday(at);
    required("events-today").setAttribute(
      "aria-pressed",
      String(
        filters.period === "all" &&
          filters.from === today &&
          filters.to === today,
      ),
    );
    const weekend = weekendDates(at);
    required("events-weekend").setAttribute(
      "aria-pressed",
      String(
        filters.period === "all" &&
          filters.from === weekend.from &&
          filters.to === weekend.to,
      ),
    );
    // 领域筛选是唯一事实来源；页面仅对月历当前可见日期做展示切片。
    matches = selectPageEvents(dataset.events, filters, at);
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
      !visible.length && filters.period !== "past"
        ? selectPageEvents(
            dataset.events,
            { ...filters, period: "past", from: "", to: "" },
            at,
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
    status.textContent = preview.length
      ? "近期暂无收录"
      : `${rangeLabel} · 共 ${matches.length} 场已收录活动${view === "month" ? `，当前${selectedDate ? "日期" : "月份"} ${visible.length} 场` : ""}`;
    exportButton.disabled = matches.length === 0;
    exportButton.setAttribute(
      "aria-label",
      `下载当前筛选的 ${matches.length} 场活动 ICS`,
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
    const caption = required("events-list-caption");
    caption.hidden = view === "list" && !visible.length;
    caption.textContent =
      view === "month"
        ? selectedDate || `${month} 整月`
        : filters.period === "past"
          ? "最近日期优先 · 日期已过不代表实际举办"
          : "按日期排列 · 状态以已收录官宣为准";
    if (view === "month") renderCalendar();
    unbindFollowButtons?.();
    const entry = (event: EventRecord) =>
      eventEntry(event, at, verificationById.get(event.id));
    list.replaceChildren(...visible.map(entry));
    archiveList.replaceChildren(...preview.map(entry));
    archive.hidden = !preview.length;
    required("events-archive-heading").textContent =
      `最近归档 · ${preview.length} 场`;
    unbindFollowButtons = bindFollowButtons(
      preview.length ? archiveList : list,
    );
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
    required("events-empty").hidden = visible.length > 0;
    required("events-empty-heading").hidden = preview.length > 0;
    required("events-empty-reason").textContent = preview.length
      ? `最晚记录 ${preview[0].date}，不代表此后没有活动。`
      : matches.length && view === "month"
        ? "当前日期或月份暂无结果。可切换月份、显示整月，或切回日程查看全部筛选结果。"
        : "尚未收录不代表没有活动。试试其他日期或城市，也可补充可靠官宣。";
    required("events-empty-history").hidden = !history.length;
  };
  const restore = (): void => {
    const parsed = resolveEventLocation(
      window.location.search,
      window.location.hash,
      options,
      dataset.events,
      readNow(),
    );
    filters = parsed.filters;
    notice.textContent = [
      parsed.ignored ? "链接中部分筛选参数无效，已忽略；有效条件仍保留。" : "",
      parsed.adjusted
        ? "为显示链接中的活动，已切换至全部日期并清除冲突筛选。"
        : "",
      parsed.invalidAnchor
        ? "链接中的活动标识无效或尚未收录，仍可浏览下方日程。"
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (parsed.anchor) view = "list";
    syncForm();
    render(readNow(), true);
    if (parsed.anchor) {
      const target = document.getElementById(parsed.anchor.id);
      target
        ?.querySelector<HTMLDetailsElement>("details")
        ?.setAttribute("open", "");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
    }
  };
  const save = (): void => {
    const search = serializeFilters(filters);
    if (search !== window.location.search || window.location.hash) {
      try {
        window.history.pushState(
          null,
          "",
          `${window.location.pathname}${search}`,
        );
      } catch {
        notice.textContent = "当前浏览器未允许更新地址，筛选仍可使用。";
      }
    }
    syncForm();
    render(readNow(), true);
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
    filters = parsed.filters;
    notice.textContent = parsed.ignored ? "部分筛选内容无效，已忽略。" : "";
    save();
  });
  form.addEventListener("input", () => {
    to.setCustomValidity("");
    resetButton.hidden = !(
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
  cityShortcut.addEventListener("change", () => {
    filters.city = cityShortcut.value ? [cityShortcut.value] : [];
    filters.province = [];
    notice.textContent = "";
    save();
  });
  const choosePeriod = (period: EventPeriod): void => {
    filters.period = period;
    filters.from = "";
    filters.to = "";
    view = "list";
    notice.textContent = "";
    save();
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
  const chooseDates = (range: { from: string; to: string }): void => {
    filters = { ...filters, ...range, period: "all" };
    view = "list";
    notice.textContent = "";
    save();
  };
  required("events-today").addEventListener("click", () => {
    const date = chinaToday(readNow());
    chooseDates({ from: date, to: date });
  });
  required("events-weekend").addEventListener("click", () =>
    chooseDates(weekendDates(readNow())),
  );
  query.addEventListener("search", () => form.requestSubmit());
  const reset = (): void => {
    filters = emptyFilters();
    view = "list";
    notice.textContent = "";
    save();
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
  window.addEventListener("popstate", restore);
  window.addEventListener("hashchange", restore);
  document.addEventListener("visibilitychange", () => {
    const at = readNow();
    if (!document.hidden && today !== chinaToday(at)) render(at);
  });
  exportButton.addEventListener("click", () => {
    // 同一次时刻用于成员、日期标签和 ICS，刷新结果不能回填未提交的表单草稿。
    const at = readNow();
    render(at);
    if (!matches.length) return;
    try {
      const content = buildCalendarIcs(matches, at);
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
      status.textContent = `已生成 ${matches.length} 场活动的 ICS 文件，请手动导入日历应用。`;
    } catch {
      status.textContent = "日历文件生成失败，请重新筛选后再试。";
    }
  });
  restore();
}

function boot(): void {
  try {
    const catalog = readCatalog();
    if (!catalog.valid) throw new Error("团体索引缺失或无效");
    const validation = validateEventDataset(
      rawDataset,
      catalog.data.groups.map((item) => item.id),
    );
    if (!validation.valid) throw new Error("活动资料校验失败");
    const verification = validateEventVerificationDataset(
      rawVerificationDataset,
      validation.data.events,
    );
    mountEventsPage(
      validation.data,
      catalog.data.groups,
      undefined,
      verification.valid ? verification.data : undefined,
    );
  } catch {
    required("events-result-status").textContent =
      "活动资料暂时无法读取，请重新打开完整站点文件，或稍后重试。";
    const verificationStatus = document.getElementById(
      "events-verification-summary",
    );
    if (verificationStatus)
      verificationStatus.textContent = "活动资料暂不可用，核验记录暂停展示。";
    required<HTMLButtonElement>("events-export").disabled = true;
    for (const control of document.querySelectorAll<
      HTMLInputElement | HTMLButtonElement | HTMLSelectElement
    >("#events-filters input, #events-filters button, #events-filters select"))
      control.disabled = true;
  }
}

if (typeof document !== "undefined" && document.getElementById("events-app"))
  boot();
