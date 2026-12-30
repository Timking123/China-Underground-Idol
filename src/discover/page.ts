import { eventChange, changeText } from "../events/summary";
import { enableEntryReload } from "../site/entryReload";
import { keepReadingPlace } from "../site/reading";
import {
  beijingLabel,
  eventStartNotice,
  preferredEventSource,
} from "../events/facts";
import {
  archiveCounts,
  groupMapTarget,
  isGroupArchive,
  normalizeRegionName,
  type CatalogImage,
} from "../catalog/model";
import { loadScriptCatalog, readCatalog } from "../catalog/runtime";
import { validateEventDataset, type EventRecord } from "../events/model";
import eventInput from "../../data/events.v1.json";
import { responsiveImage } from "../media/images";
import { mountTripButtons, getTripStore } from "../favorites/trip";
import { createRadar, radarBadge, type Radar } from "./radar";
import {
  checkedEventRecord,
  presentedEventField,
} from "../city/eventPresentation";
import {
  bindFollowButtons,
  editLocal,
  followButton,
  getPreferences,
} from "../preferences/browser";
import {
  cityUrl,
  discoveryCities,
  calendarWindow,
  discoveryDate,
  quickAgenda,
  eventWindowNotice,
  agendaVersions,
  appendAgendaNotice,
  watchAgenda,
  admissionTitle,
  admissionSource,
  admissionHint,
  quickPeriod,
  visibleSchedule,
  readQuickCity,
  groupsForCity,
  type DiscoveryGroup,
  eventUrl,
  groupUrl,
} from "./model";

const STATUS_LABELS: Record<EventRecord["status"], string> = {
  scheduled: "计划举行",
  postponed: "已延期，请核实新日期",
  cancelled: "已取消",
  unconfirmed: "安排待确认",
};

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(
  text: string,
  href: string,
  className = "discover-link",
): HTMLAnchorElement {
  const node = element("a", className, text);
  node.href = href;
  return node;
}

function sourceLink(text: string, href: string): HTMLAnchorElement {
  const node = link(text, href, "discover-source-link");
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  return node;
}

function imageView(
  image: CatalogImage | null,
  name: string,
  lead: boolean,
): HTMLElement {
  const frame = element("div", lead ? "discover-visual" : "discover-avatar");
  const fallback = element(
    "span",
    "discover-image-fallback",
    lead ? "暂无可用资料图" : name.slice(0, 1),
  );
  frame.append(fallback);
  if (!image) return frame;
  const img = element("img", "");
  img.alt = image.alt;
  img.width = lead ? 720 : 64;
  img.height = lead ? 480 : 64;
  img.loading = lead ? "eager" : "lazy";
  img.decoding = "async";
  fallback.hidden = true;
  img.addEventListener("error", () => {
    img.hidden = true;
    fallback.hidden = false;
    fallback.textContent = lead ? "资料图暂时无法显示" : name.slice(0, 1);
  });
  const media = responsiveImage(image.src, {
    kind: lead ? "detail" : "avatar",
  });
  img.src = media.src;
  if (media.srcset) img.srcset = media.srcset;
  if (media.sizes) img.sizes = media.sizes;
  frame.append(img);
  return frame;
}

function groupRegion(group: DiscoveryGroup): string {
  return group.activity.city
    ? `主要活动地 · ${normalizeRegionName(group.activity.city)}`
    : "主要活动城市尚待核实";
}

function mapLink(group: DiscoveryGroup): HTMLAnchorElement {
  const map = groupMapTarget(group);
  return link(map.label, map.href);
}

function leadGroup(group: DiscoveryGroup): HTMLElement {
  const article = element("article", "discover-lead");
  const image = group.visual ?? group.avatar;
  const figure = element("figure", "discover-figure");
  figure.append(imageView(image, group.name, true));
  if (image) {
    const caption = element(
      "figcaption",
      "discover-image-caption",
      image.label.includes("阵容")
        ? image.label
        : `${image.label} · 资料图不代表当前完整阵容。`,
    );
    if (image.sourceUrl)
      caption.append(" ", sourceLink("图像来源", image.sourceUrl));
    figure.append(caption);
  }
  const text = element("div", "discover-lead-copy");
  const heading = element("h3", "discover-group-name");
  heading.append(link(group.name, groupUrl(group.id), "discover-title-link"));
  text.append(heading, element("p", "discover-region", groupRegion(group)));
  const style =
    group.styleState === "uncertain"
      ? "风格资料尚待核实"
      : `${group.profileInfo?.styleBasis === "official" ? "团体自述" : "编辑分类"} · ${group.styleLabel}`;
  text.append(element("p", "discover-style", style));
  const actions = element("div", "discover-actions");
  actions.append(
    followButton("group", group.id, group.name),
    link("了解这支团", groupUrl(group.id)),
    mapLink(group),
    link(
      "查看相关演出",
      `events.html?${new URLSearchParams({ group: group.id, period: "upcoming" })}`,
    ),
  );
  text.append(actions);
  article.append(figure, text);
  return article;
}

function compactGroup(group: DiscoveryGroup): HTMLElement {
  const item = element("li", "discover-group-item");
  const anchor = link("", groupUrl(group.id), "discover-group-link");
  const copy = element("span", "discover-group-copy");
  copy.append(
    element("span", "discover-group-small-name", group.name),
    element("span", "discover-region", groupRegion(group)),
  );
  anchor.append(imageView(group.avatar, group.name, false), copy);
  const actions = element("div", "discover-actions");
  actions.append(followButton("group", group.id, group.name), mapLink(group));
  item.append(anchor, actions);
  return item;
}

function eventCard(
  event: EventRecord,
  checkedEvents: readonly EventRecord[],
  now: Date,
  followed = false,
): HTMLElement {
  const article = element("article", "discover-event");
  article.dataset.eventId = event.id;
  const record = checkedEventRecord(event, checkedEvents);
  const windowNote = eventWindowNotice(
    event,
    now,
    presentedEventField(event, "endsAt", checkedEvents),
  );
  const dateBlock = element("div", "discover-event-date");
  const date = element("time", "", event.date.slice(5).replace("-", "."));
  date.dateTime = event.date;
  const weekday = "日一二三四五六"[
    new Date(event.date + "T00:00:00Z").getUTCDay()
  ];
  dateBlock.append(
    date,
    element(
      "span",
      "discover-event-year",
      event.date.slice(0, 4) + " · 周" + weekday,
    ),
  );
  const body = element("div", "discover-event-body");
  const heading = element("h3", "discover-event-title");
  heading.append(link(event.title, eventUrl(event), "discover-title-link"));
  const status = element(
    "p",
    "discover-event-status discover-event-status-" + event.status,
    (event.city ? normalizeRegionName(event.city) : "城市待核实") +
      " · " +
      (windowNote && event.status === "scheduled"
        ? "原定时段内"
        : STATUS_LABELS[event.status]),
  );
  if (record?.fields.date !== "verified") status.append(" · 日期待核");
  if (record?.fields.status !== "verified" && event.status === "scheduled")
    status.append(" · 状态待核");
  if (followed) status.append(" ", radarBadge());
  body.append(status, heading);
  const change = eventChange(event.id);
  if (change)
    body.append(link(changeText(change), eventUrl(event), "discover-change"));
  else if (record?.changes.length) {
    const latest = record.changes.reduce((a, b) =>
      Date.parse(a.observedAt) >= Date.parse(b.observedAt) ? a : b,
    );
    const label = {
      date: "日期",
      status: "状态",
      venue: "场地",
      address: "地址",
      opensAt: "开门",
      startsAt: "开演",
      endsAt: "结束",
    }[latest.field];
    const display = (value: string | null) =>
      latest.field === "status" && value && Object.hasOwn(STATUS_LABELS, value)
        ? STATUS_LABELS[value as EventRecord["status"]]
        : value ||
          (record.fields[latest.field] === "unannounced"
            ? "尚未公布"
            : "尚未核实");
    body.append(
      element(
        "p",
        "discover-change",
        label +
          "更新 · " +
          (latest.previous ? display(latest.previous) : "原值未记录") +
          " → " +
          display(latest.current),
      ),
    );
  }
  const times = element("div", "discover-times");
  const field = (name: "opensAt" | "startsAt" | "venue" | "address") =>
    presentedEventField(event, name, checkedEvents);
  times.append(
    element("span", "", "开门 " + field("opensAt")),
    element("strong", "", "开演 " + field("startsAt")),
  );
  const place = element("p", "discover-event-place");
  place.append(link(field("venue"), eventUrl(event), "discover-venue"));
  if (!event.address || record?.fields.address !== "verified")
    place.append(
      " · 地址" +
        (record?.fields.address === "unannounced" ? "待公布" : "待核"),
    );
  body.append(times, place);
  if (windowNote) body.append(element("p", "discover-change", windowNote));
  const performers = element("p", "discover-performers", "出演 · ");
  if (!event.performers.length) performers.append("阵容尚待核实");
  event.performers.slice(0, 4).forEach((performer, index) => {
    if (index) performers.append("、");
    performers.append(
      performer.groupId
        ? link(
            performer.name,
            groupUrl(performer.groupId),
            "discover-performer-link",
          )
        : performer.name,
    );
  });
  if (event.performers.length > 4)
    performers.append(" 等 " + event.performers.length + " 组");
  const proof = element("p", "discover-proof");
  const source = preferredEventSource(event);
  if (source) {
    const label = {
      official: "官宣原文",
      organizer: "主办原文",
      venue: "场馆原文",
      aggregator: "收录原文",
      ticketing: "票务原文",
      wiki: "资料原文",
    }[source.kind];
    const original = sourceLink(label + " ↗", source.url);
    original.title = source.publisher + " · " + source.label;
    proof.append(original, " · ");
  }
  proof.append(
    record?.verifiedAt
      ? (record.outcome === "verified" ? "原文核验" : "原文部分核验") +
          " " +
          beijingLabel(Date.parse(record.verifiedAt), "short")
      : "待核实",
  );
  const actions = element("div", "discover-card-tools");
  const plan = element("button", "trip-button", "准备去");
  plan.type = "button";
  plan.dataset.tripId = event.id;
  actions.append(
    plan,
    link("查看详情", eventUrl(event)),
    followButton("event", event.id, event.title),
  );
  body.append(performers, proof, actions);
  article.append(dateBlock, body);
  return article;
}

function setStatus(id: string, text: string, error = false): void {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
  node.setAttribute("role", error ? "alert" : "status");
  node.classList.toggle("discover-error", error);
}

export function renderDiscovery(
  catalog: DiscoveryCatalog,
  rawEvents: unknown,
  now: Date,
  params = new URLSearchParams(window.location.search),
  verified?: ReturnType<typeof validateEventDataset>,
  radar?: Radar,
  agendaOnly = false,
): boolean {
  const feature = document.getElementById("discover-feature");
  const groupsList = document.getElementById("discover-group-list");
  const agenda = document.getElementById("discover-agenda");
  const cityList = document.getElementById("discover-city-list");
  if (!feature || !groupsList || !agenda || !cityList) {
    setStatus(
      "discover-event-status",
      "页面内容不完整，请重试或查看静态档案。",
      true,
    );
    return false;
  }
  const previous = document.getElementById(
    "discover-pending",
  ) as HTMLDetailsElement | null;
  const readingId =
    document.activeElement?.closest<HTMLElement>("[data-event-id]")?.dataset
      .eventId;
  for (const node of agendaOnly
    ? [agenda]
    : [feature, groupsList, agenda, cityList])
    node.replaceChildren();
  document.getElementById("discover-warnings")?.replaceChildren();
  const update = document.getElementById("discover-events-updated");
  if (update) update.textContent = "";
  if (!catalog.valid) {
    setStatus(
      "discover-group-status",
      "团体资料暂时无法读取，请稍后重试，或通过投稿纠错告知我们。",
      true,
    );
    setStatus(
      "discover-event-status",
      "演出关联资料暂时无法读取，可打开活动日历继续查阅。",
      true,
    );
    setStatus(
      "discover-city-status",
      "城市入口暂时无法读取，可前往团体列表查找。",
      true,
    );
    return false;
  }
  const activeCity = readQuickCity(
    params,
    getPreferences().read().activeCity,
    normalizeRegionName,
  );
  const period = quickPeriod(params.get("when"));
  const chosen = groupsForCity(catalog.data.groups, activeCity);
  if (!agendaOnly) {
    const counts = archiveCounts(
      activeCity
        ? catalog.data.groups.filter(
            (group) =>
              isGroupArchive(group) &&
              group.activity.city &&
              normalizeRegionName(group.activity.city) === activeCity,
          )
        : catalog.data.groups,
    );
    const scope = activeCity
      ? activeCity
      : `全国共 ${counts.archives} 份档案，含 ${counts.accounts} 份账号档案`;
    setStatus(
      "discover-group-status",
      `${scope} · ${counts.groups} 份团体档案中，${counts.active} 份标记存续。` +
        (chosen.length
          ? `按档案顺序展示其中 ${chosen.length} 份。`
          : "可在全部档案中查阅历史资料。"),
    );
    if (chosen[0]) feature.append(leadGroup(chosen[0]));
    for (const group of chosen.slice(1)) groupsList.append(compactGroup(group));
  }

  const checkedEvents =
    verified ??
    validateEventDataset(
      rawEvents,
      catalog.data.groups.map((group) => group.id),
    );
  const events = checkedEvents.valid ? checkedEvents.data.events : [];
  const local = activeCity
    ? events.filter(
        (event) => event.city && normalizeRegionName(event.city) === activeCity,
      )
    : events;
  const { stale, incoming, newerInArea } = checkedEvents.valid
    ? agendaVersions(
        getTripStore(),
        events,
        { city: activeCity, lineup: radar?.only ? radar.matches : undefined },
        now,
        period,
        Date.parse(checkedEvents.data.updatedAt),
      )
    : { stale: new Set<string>(), incoming: false, newerInArea: false };
  if (!checkedEvents.valid) {
    setStatus(
      "discover-event-status",
      "活动资料暂时无法读取，不能据此判断近期是否有演出。请稍后重试或补充官宣。",
      true,
    );
  } else {
    const control = radar?.controls();
    if (control && !control.isConnected)
      document.getElementById("discover-event-status")?.before(control);
    const {
      dates: ordered,
      warnings,
      pending,
      total,
      hidden,
    } = quickAgenda(radar?.filter(local) ?? local, now, period, stale);
    const dates = radar?.order(ordered, now) ?? ordered;
    appendAgendaNotice(
      agenda,
      total,
      hidden,
      incoming,
      undefined,
      "discover-events-refresh",
    );
    const { from, to } = calendarWindow(now, period);
    const currentRange = to
      ? from === to
        ? from.slice(5).replace("-", ".")
        : from.slice(5).replace("-", ".") +
          " – " +
          to.slice(5).replace("-", ".")
      : "近期";
    const rangeLabel = (activeCity || "全国") + " · " + currentRange;
    const headline = document.getElementById("discover-events-heading");
    if (headline)
      headline.textContent =
        {
          upcoming: "近期",
          today: "今天",
          tomorrow: "明天",
          weekend: "本周末",
        }[period] + "演出";
    const maxShown = period === "upcoming" ? 6 : dates.length;
    const count = dates.length;
    const dateHint = count
      ? count > maxShown
        ? "共 " + count + " 场，先看前 " + maxShown + " 场"
        : count + " 场"
      : incoming
        ? "有新版资料待核"
        : hidden && hidden === total
          ? "所选场次版本待核"
          : pending.length || warnings.length
            ? "暂无其他可选场次"
            : radar?.only
              ? "当前范围暂无关注团体演出"
              : period === "upcoming"
                ? "本站尚未收录近期活动"
                : "本站暂未收录这段时间的演出";
    setStatus(
      "discover-event-status",
      rangeLabel +
        " · " +
        dateHint +
        (pending.length ? ` · ${pending.length} 场入场待核` : "") +
        (count || pending.length
          ? "。出发前请核对原文。"
          : hidden || incoming
            ? "。请刷新核对。"
            : "。试试其他城市或日期。"),
    );
    const warnArea = document.getElementById("discover-warnings");
    if (warnArea) {
      warnArea.hidden = !warnings.length;
      for (const e of warnings)
        warnArea.append(
          link(
            STATUS_LABELS[e.status] + " · " + e.date.slice(5) + " " + e.title,
            eventUrl(e),
            "discover-warning",
          ),
        );
    }
    for (const e of dates.slice(0, maxShown))
      agenda.append(eventCard(e, events, now, radar?.matches(e)));
    const reviewRow = (event: EventRecord, windowNote?: string) => {
      const row = element("p", "discover-event-place");
      row.dataset.eventId = event.id;
      const detail = link(
        `${event.date} ${presentedEventField(event, "startsAt", events)} · ${event.city || "城市待核实"} · ${event.title}`,
        eventUrl(event),
      );
      detail.id = "discover-review-" + event.id;
      row.append(detail, " · " + admissionHint(event, windowNote));
      const source = preferredEventSource(event);
      if (source) {
        const proof = sourceLink(admissionSource(source.kind), source.url);
        proof.id = "discover-proof-" + event.id;
        row.append(" ", proof);
      }
      return row;
    };
    // 原定时段内的场次让出首屏推荐位后仍保留查证链接和已知结束时间。
    for (const event of dates.slice(maxShown)) {
      if (!event.endsAt) continue;
      const hint = eventWindowNotice(
        event,
        now,
        presentedEventField(event, "endsAt", events),
      );
      if (hint) agenda.append(reviewRow(event, hint));
    }
    if (pending.length) {
      // 这些场次仍可核实原文，但不再作为“准备去”的推荐卡。
      const review = element(
        "details",
        "discover-pending site-evidence-details",
      );
      review.id = "discover-pending";
      const scope = JSON.stringify([activeCity, period, from]);
      review.dataset.scope = scope;
      review.open =
        previous?.dataset.scope === scope ? previous.open : period === "today";
      const summary = element("summary", "", admissionTitle(pending.length));
      summary.id = "discover-pending-title";
      review.append(
        summary,
        element("p", "discover-status", eventStartNotice(pending[0], now)),
      );
      for (const event of pending) {
        if (event.id === readingId) review.open = true;
        review.append(reviewRow(event));
      }
      agenda.append(review);
    }
    mountTripButtons(agenda, events);
    if (update)
      update.textContent =
        "均为北京时间。整场开演与单团上台时间不同。活动资料编辑于 " +
        discoveryDate(new Date(checkedEvents.data.updatedAt)) +
        "。";
  }

  if (agendaOnly) return checkedEvents.valid;
  const cities = discoveryCities(
    catalog.data.groups,
    visibleSchedule(events, stale).visible,
    now,
    normalizeRegionName,
  );
  const selectedCity = cities.find((city) => city.name === activeCity);
  const pendingCity =
    !selectedCity &&
    (newerInArea || local.some((event) => stale.has(event.id)));
  const historical =
    activeCity &&
    !selectedCity &&
    catalog.data.groups.some(
      (group) =>
        isGroupArchive(group) &&
        !group.isActive &&
        group.activity.city &&
        normalizeRegionName(group.activity.city) === activeCity,
    );
  for (const period of ["all", "past"]) {
    const link = document.getElementById("discover-" + period + "-dates");
    if (link instanceof HTMLAnchorElement) {
      const params = new URLSearchParams({ period });
      if (activeCity) params.set("city", activeCity);
      link.href = "events.html?" + params;
    }
  }
  const select = document.getElementById(
    "discover-active-city",
  ) as HTMLSelectElement | null;
  if (select) {
    select.replaceChildren();
    const all = element("option", "", "全国 · 不限定城市");
    all.value = "";
    select.append(all);
    for (const city of cities) {
      const option = element("option", "", city.name);
      option.value = city.name;
      select.append(option);
    }
    if (activeCity && !selectedCity) {
      const missing = element(
        "option",
        "",
        `${activeCity}（${pendingCity ? "场次版本待核" : historical ? "历史档案" : "资料暂不可用"}）`,
      );
      missing.value = activeCity;
      select.append(missing);
    }
    select.value = activeCity ?? "";
  }
  const quick = document.getElementById("discover-quick");
  if (quick) quick.hidden = false;
  for (const b of document.querySelectorAll<HTMLButtonElement>(
    "button[data-when]",
  )) {
    b.setAttribute("aria-pressed", String(b.dataset.when === period));
  }
  const picks = document.getElementById("discover-picks");
  if (picks) {
    const suggested = cities
      .filter((c) => c.upcomingCount > 0)
      .sort((a, b) => b.upcomingCount - a.upcomingCount);
    const top = (
      suggested.length
        ? suggested
        : cities.filter((city) => city.groupCount || city.pastCount)
    )
      .slice(0, 4)
      .map((c) => c.name);
    if (activeCity && selectedCity && !top.includes(activeCity))
      top.splice(3, 1, activeCity);
    const names = ["", ...top];
    if (JSON.stringify(names) !== picks.dataset.choices) {
      picks.replaceChildren();
      for (const name of names) {
        const button = element("button", "", name || "全国");
        button.type = "button";
        button.dataset.pickCity = name;
        picks.append(button);
      }
      picks.dataset.choices = JSON.stringify(names);
    }
    for (const b of picks.querySelectorAll<HTMLButtonElement>("button"))
      b.setAttribute(
        "aria-pressed",
        String((activeCity || "") === b.dataset.pickCity),
      );
  }
  const context = document.getElementById("discover-city-context");
  const preferences = getPreferences().read();
  if (context) {
    context.textContent =
      activeCity && pendingCity
        ? activeCity + " · 演出资料版本待核。"
        : activeCity && !selectedCity && !historical
          ? activeCity + " · 本站暂未收录这个城市。"
          : (activeCity || "全国") +
            " · " +
            (preferences.storage !== "persistent"
              ? "浏览器无法记住选择"
              : activeCity === preferences.activeCity
                ? activeCity
                  ? "已记住常看城市"
                  : "不使用定位"
                : "仅本次查看");
  }
  if (context && activeCity && !chosen.length && (selectedCity || historical))
    context.append(
      " ",
      link(
        "查看城市档案",
        selectedCity
          ? cityUrl(selectedCity)
          : `city.html?${new URLSearchParams({ city: activeCity })}`,
      ),
    );
  setStatus(
    "discover-city-status",
    cities.length
      ? "按存续团体数与已收录演出数之和排列，演出含历史记录。"
      : "尚无可核实的城市入口，请在完整档案浏览或补充资料。",
  );
  for (const city of cities) {
    const item = element("li", "discover-city-item");
    const anchor = link("", cityUrl(city), "discover-city-link");
    anchor.append(
      element("span", "discover-city-name", city.name),
      element(
        "span",
        "discover-city-kind",
        city.groupCount > 0
          ? "查团体"
          : city.upcomingCount > 0
            ? "看近期演出"
            : city.reviewCount
              ? "核对演出安排"
              : "看历史活动",
      ),
    );
    item.append(anchor);
    cityList.append(item);
  }
  return checkedEvents.valid;
}

type DiscoveryCatalog =
  { valid: true; data: { groups: DiscoveryGroup[] } } | { valid: false };
declare const __INLINE_DIRECTORY__: boolean;
type DirectoryBase = [
  id: string,
  name: string,
  city: string | null,
  identity: [isActive: boolean, status: string],
];
type DirectoryRow =
  | DirectoryBase
  | [...DirectoryBase, avatar: CatalogImage | null]
  | [
      ...DirectoryBase,
      styleLabel: string,
      styleState: DiscoveryGroup["styleState"] | "official",
      avatar: CatalogImage | null,
      visual: CatalogImage | null,
    ];
declare const __DIRECTORY_ROWS__: DirectoryRow[];

/** 仅主卡读取分类和资料图。其余行用空值适配同一选择器，不写回团体档案。 */
export function discoveryGroupFromRow(row: DirectoryRow): DiscoveryGroup {
  const lead = row.length === 8;
  return {
    id: row[0],
    name: row[1],
    activity: { city: row[2] },
    isActive: row[3][0],
    status: row[3][1],
    styleLabel: lead ? row[4] : "",
    styleState: lead
      ? row[5] === "official"
        ? "editorial"
        : row[5]
      : "uncertain",
    ...(lead && row[5] === "official"
      ? { profileInfo: { styleBasis: "official" as const } }
      : {}),
    avatar: lead ? row[6] : row.length === 5 ? row[4] : null,
    visual: lead ? row[7] : null,
  };
}
function start(input: DiscoveryCatalog): void {
  let unbind = () => {};
  let explicit: URLSearchParams | undefined;
  const preferences = getPreferences();
  const radar = createRadar(() => {
    const restore = keepReadingPlace(document, "discover-agenda");
    render(true);
    restore();
  });

  const checked = input.valid
    ? validateEventDataset(
        eventInput,
        input.data.groups.map((group) => group.id),
      )
    : undefined;
  let renderedScope: string | undefined;
  const render = (radarChange = false) => {
    unbind();
    // 仅切换本机关注时保留团体图与城市入口，避免重复请求和打断正在操作的关注按钮。
    const scope = JSON.stringify([
      explicit?.toString() ?? location.search,
      preferences.read().activeCity,
    ]);
    const ready = renderDiscovery(
      input,
      eventInput,
      new Date(),
      explicit,
      checked,
      radar,
      radarChange && renderedScope === scope,
    );
    renderedScope = scope;
    unbind = bindFollowButtons();
    return ready;
  };
  const select = document.getElementById(
    "discover-active-city",
  ) as HTMLSelectElement | null;
  const choose = (
    city: string | null,
    when: string | null,
    remember: boolean,
  ) => {
    const url = new URL(location.href);
    const canonical = readQuickCity(
      new URLSearchParams({ city: city || "" }),
      null,
      normalizeRegionName,
    );
    url.searchParams.set("city", canonical || "");
    url.searchParams.set("when", quickPeriod(when));
    url.hash = "";
    try {
      history.replaceState({ ...history.state, discoverY: 0 }, "", url);
      explicit = undefined;
    } catch {
      explicit = url.searchParams;
    }
    if (remember) {
      editLocal(() => {
        preferences.setActiveCity(canonical);
        render();
      });
    } else render();
  };
  const selectedPeriod = () =>
    document.querySelector<HTMLElement>(
      'button[data-when][aria-pressed="true"]',
    )?.dataset.when || null;
  const chooseOption = () =>
    choose(select?.value || null, selectedPeriod(), true);
  select?.addEventListener("change", () =>
    choose(select.value, selectedPeriod(), false),
  );
  document
    .getElementById("discover-city-preference")
    ?.addEventListener("submit", (event) => {
      event.preventDefault();
      chooseOption();
    });
  document
    .getElementById("discover-find-city")
    ?.addEventListener("submit", (event) => {
      event.preventDefault();
      const field = document.getElementById(
        "discover-city-query",
      ) as HTMLInputElement;
      if (!field.value.trim()) {
        field.focus();
        return;
      }
      choose(field.value, selectedPeriod(), false);
      const parent = field.closest("details");
      if (parent) {
        parent.open = false;
        parent.querySelector("summary")?.focus({ preventScroll: true });
      }
    });
  document
    .getElementById("discover-quick")
    ?.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest("button");
      if (!button) return;
      const { pickCity, when } = button.dataset;
      if (pickCity !== undefined) {
        choose(pickCity, selectedPeriod(), false);
        if (!button.isConnected) select?.focus({ preventScroll: true });
      } else if (when) choose(select?.value || null, when, false);
    });
  const rememberPosition = () => {
    if (!select || !document.getElementById("discover-quick") || explicit)
      return;
    try {
      const url = new URL(location.href);
      url.searchParams.set("city", select.value);
      url.searchParams.set("when", quickPeriod(selectedPeriod()));
      history.replaceState(
        { ...history.state, discoverY: window.scrollY },
        "",
        url,
      );
    } catch {
      /* 受限浏览器沿用原生历史。 */
    }
  };
  document.addEventListener(
    "click",
    (event) => {
      const a =
        event.target instanceof Element ? event.target.closest("a") : null;
      if (
        a &&
        !a.target &&
        a.pathname !== location.pathname &&
        !event.defaultPrevented &&
        !event.metaKey &&
        !event.ctrlKey
      )
        rememberPosition();
    },
    true,
  );
  window.addEventListener("popstate", () => {
    explicit = undefined;
    radar.restore();
    render(true);
  });
  if (checked?.valid) {
    const refresh = () => {
      const active =
        document.activeElement?.closest<HTMLElement>(".discover-event");
      const proof = document.activeElement?.getAttribute("target") === "_blank";
      const restore = keepReadingPlace(document, "discover-agenda");
      render();
      restore();
      // 关注按钮或标题刚从主列转入次区时，原控件已经离开 DOM。
      if (active)
        document
          .getElementById(
            (proof ? "discover-proof-" : "discover-review-") +
              active.dataset.eventId,
          )
          ?.focus({ preventScroll: true });
    };
    watchAgenda(getTripStore(), checked.data.events, {}, refresh);
  }
  window.addEventListener("pageshow", (event) => {
    const y = history.state?.discoverY;
    if (!event.persisted && Number.isFinite(y) && y > 0 && !location.hash)
      requestAnimationFrame(() =>
        window.scrollTo({ top: y, behavior: "instant" }),
      );
  });
  if (render()) {
    const help = document.getElementById("discover-loading-help");
    const wasSkipping = document.activeElement?.matches?.(
      ".entry-archive-skip",
    );
    const wasReadingHelp = help?.contains(document.activeElement);
    help?.remove();
    if (wasSkipping) document.querySelector<HTMLElement>(".skip-link")?.focus();
    else if (wasReadingHelp)
      document.getElementById("discover-events-heading")?.focus();
    else if (document.activeElement?.id === "discover-query")
      document.activeElement.scrollIntoView({ block: "nearest" });
  }
}

// 旧网页只在 noscript 中保留档案链接；脚本已执行时也要能直接看原文。
function ensureLoadingHelp(): void {
  let help = document.getElementById("discover-loading-help");
  if (!help) {
    help = element("aside", "site-fallback");
    help.id = "discover-loading-help";
    help.append(
      "列表未显示？可在演出档案选场次，查看已收录的公告原文。",
      document.createElement("br"),
      link("演出静态档案", "events/index.html"),
      link("团体静态档案", "groups/index.html"),
    );
    const shell = document.querySelector(".discover-shell");
    if (shell) shell.before(help);
    else document.body.prepend(help);
  }
  enableEntryReload(help);
}

async function boot(): Promise<void> {
  ensureLoadingHelp();
  if (typeof __INLINE_DIRECTORY__ !== "undefined" && __INLINE_DIRECTORY__) {
    const groups = __DIRECTORY_ROWS__.map(discoveryGroupFromRow);
    start({ valid: true, data: { groups } });
  } else {
    // 独立开发脚本遇到旧网页自带的目录时，不要在加载失败后再次请求同一文件。
    const included = document.querySelector(
      'script[src="assets/groups-data.js"]',
    );
    if (
      included &&
      window.IDOL_GROUPS_DATA === undefined &&
      document.readyState !== "complete"
    )
      await new Promise<void>((resolve) =>
        window.addEventListener("load", () => resolve(), { once: true }),
      );
    start(included ? readCatalog() : await loadScriptCatalog());
  }
}

if (typeof document !== "undefined") {
  const run = () =>
    void boot().catch(() => {
      setStatus(
        "discover-event-status",
        "列表暂时无法打开，请重试或查看静态档案。",
        true,
      );
    });
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", run, { once: true });
  else run();
}
