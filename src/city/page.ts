import { keepReadingPlace } from "../site/reading";
import { checkedEventRecord, presentedEventField } from "./eventPresentation";
import { buildVenueNavigationUrl } from "../events/verification";
import {
  eventHasEnded,
  eventStartNotice,
  preferredEventSource,
} from "../events/facts";
import {
  defaultCatalogFilters,
  isGroupArchive,
  normalizeRegionName,
} from "../catalog/model";
import { crossCityIndex, directoryHref } from "./directory";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset, type EventRecord } from "../events/model";
import {
  ARCHIVE_PREVIEW_LIMIT,
  chinaToday,
  emptyFilters,
  selectPageEvents,
} from "../events/navigation";
import eventInput from "../../data/events.v1.json";
import {
  admissionTitle,
  archiveNotice,
  admissionSource,
  calendarWindow,
  eventUrl,
  admissionHint,
  quickAgenda,
  agendaVersions,
  appendAgendaNotice,
  watchAgenda,
  visibleSchedule,
} from "../discover/model";
import { element, link, required } from "../groups/dom";
import { bindFollowButtons, followButton } from "../preferences/browser";
import {
  cityGroups,
  cityGroupStatus,
  citySelection,
  cityVenues,
  cityPeriod,
  knownCityNames,
} from "./model";
import { mountTripButtons, getTripStore } from "../favorites/trip";
import { createRadar } from "../discover/radar";
import { appendEvents, groupRow, section } from "./views";

/** 导航地址已核验，场馆清单仍要求官方、主办或场馆来源。先隔离旧版本再按场馆去重。 */
export function cityVenueList(
  allInCity: readonly EventRecord[],
  events: readonly EventRecord[],
  stale: ReadonlySet<string>,
) {
  const candidates = allInCity.filter((event) =>
    buildVenueNavigationUrl(event, checkedEventRecord(event, events)),
  );
  const { visible, hidden } = visibleSchedule(candidates, stale);
  const records = cityVenues(visible);
  if (records.length) return { records, empty: "" };
  const reasons: string[] = [];
  if (hidden && cityVenues(candidates).length)
    reasons.push("相关场次的资料版本待核，场馆记录暂时隐藏。");
  if (visible.length)
    reasons.push(
      "场馆和地址已有核验记录，但缺少官方、主办方或场馆来源，暂不列入。",
    );
  return {
    records,
    empty: reasons.join("") || "尚未收录同时具备可靠来源和地址的场馆记录。",
  };
}

export function mountCityPage(): void {
  const root = required("city-content");
  const catalog = readCatalog();
  root.replaceChildren();
  root.setAttribute("aria-busy", "false");
  if (!catalog.valid) {
    root.append(
      element(
        "p",
        "城市资料暂时无法读取，不能据此判断当地是否有活动。",
        "city-note",
      ),
    );
    return;
  }
  const checked = validateEventDataset(
    eventInput,
    catalog.data.groups.map((group) => group.id),
  );
  const events = checked.valid ? checked.data.events : [];
  // 演出校验保留全部历史 ID，团体名单和城市入口只用单团档案。
  const groupArchives = catalog.data.groups.filter(isGroupArchive);
  const cross = crossCityIndex(groupArchives);
  const cities = knownCityNames(groupArchives, events, cross.keys());
  const groupStatus = cityGroupStatus(location.search);
  required<HTMLInputElement>("city-status").value = groupStatus;
  const city = citySelection(location.search, cities, normalizeRegionName);
  const select = required<HTMLSelectElement>("city-select");
  for (const item of cities) {
    const option = element("option", item);
    option.value = item;
    select.append(option);
  }
  if (city) select.value = city;
  if (!city) {
    required("city-title").textContent = "选择一座城市";
    const requested =
      location.search.length <= 8192
        ? new URLSearchParams(location.search).getAll("city")
        : [];
    const name =
      requested.length === 1 && requested[0].length <= 64
        ? normalizeRegionName(requested[0])
        : "";
    const drawMissing = () => {
      root.replaceChildren();
      // 地址中的新城市不加入正式目录，也不回显来自本机清单的地点。
      if (
        name &&
        checked.valid &&
        agendaVersions(
          getTripStore(),
          [],
          { city: name },
          new Date(),
          cityPeriod(location.search),
        ).incoming
      ) {
        appendAgendaNotice(root, 0, 0, true);
        return;
      }
      root.append(
        element(
          "p",
          location.search
            ? "未找到地址对应的已收录城市，请重新选择。"
            : "选择城市查看本地团体、跨城活动记录和演出日程。",
          "city-note",
        ),
      );
    };
    drawMissing();
    if (name && checked.valid)
      watchAgenda(getTripStore(), [], { city: name }, drawMissing);
    return;
  }
  required("city-title").textContent = `${city} · 现场与团体`;
  document.title = `${city} · 城市现场 · 地下偶像资料档案`;
  const localGroups = cityGroups(
    groupArchives,
    city,
    normalizeRegionName,
    groupStatus,
  );
  const across = (cross.get(city) ?? []).filter(
    (group) => groupStatus === "all" || group.isActive,
  );
  const counts = `本地 ${localGroups.length} 支 · 跨城 ${across.length} 支`;
  const directory = directoryHref(
    { ...defaultCatalogFilters(), status: groupStatus, city: [city] },
    catalog.data,
  );
  const actions = required("city-actions");
  // 仅有跨城活动的城市不一定有日历或关注索引，不能生成无效操作。
  const hasScheduleScope = knownCityNames(groupArchives, events).includes(city);
  if (hasScheduleScope) actions.append(followButton("city", city, city));
  actions.append(
    link(counts + " ↓", "#city-groups"),
    link("准备去清单", "favorites.html#trips"),
  );
  if (hasScheduleScope)
    actions.append(
      link(
        "城市日历订阅",
        `subscriptions.html?${new URLSearchParams({ type: "city", id: city })}`,
      ),
    );
  const allInCity = events.filter(
    (event) => event.city && normalizeRegionName(event.city) === city,
  );
  let selectedPeriod = cityPeriod(location.search);
  const radar = createRadar(() => draw(true));
  let unbind = () => {};
  const draw = (agendaOnly = false) => {
    const now = new Date();
    const today = chinaToday(now);
    unbind();
    const previous = document.getElementById(
      "city-pending",
    ) as HTMLDetailsElement | null;
    const reading = document.activeElement
      ?.closest(".city-event-row")
      ?.querySelector<HTMLElement>('[data-follow-type="event"]')
      ?.dataset.followId;
    const readingSource =
      document.activeElement?.getAttribute("target") === "_blank";
    const restore = keepReadingPlace(root, "city-upcoming");
    const previousAgenda = agendaOnly
      ? root.querySelector(".city-primary")
      : null;
    if (!previousAgenda) root.replaceChildren();
    const { stale, incoming } = checked.valid
      ? agendaVersions(
          getTripStore(),
          allInCity,
          { city, lineup: radar.only ? radar.matches : undefined },
          now,
          selectedPeriod,
        )
      : { stale: new Set<string>(), incoming: false };
    const main = element("div", "", "city-primary");
    const agenda = section(
      { upcoming: "近期演出", weekend: "本周末演出", past: "历史演出" }[
        selectedPeriod
      ],
      "city-upcoming",
    );
    main.append(agenda);
    const tabs = element("nav", "", "city-agenda-tabs");
    tabs.setAttribute("aria-label", "城市演出时间范围");
    for (const [period, title] of [
      ["upcoming", "近期"],
      ["weekend", "本周末"],
      ["past", "历史"],
    ]) {
      const tab = link(
        title,
        `city.html?${new URLSearchParams({ city, period, status: groupStatus })}#city-upcoming`,
      );
      if (period === selectedPeriod) tab.setAttribute("aria-current", "page");
      tab.addEventListener("click", (event) => {
        if (
          !radar.only ||
          event.button ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        try {
          window.history.pushState({ followedOnly: true }, "", tab.href);
        } catch {
          return;
        }
        event.preventDefault();
        selectedPeriod = cityPeriod(location.search);
        draw(true);
        document
          .querySelector<HTMLElement>('.city-agenda-tabs [aria-current="page"]')
          ?.focus({ preventScroll: true });
      });
      tabs.append(tab);
    }
    agenda.append(tabs);
    const controls = radar.controls();
    if (controls) agenda.append(controls);
    if (selectedPeriod === "weekend") {
      const range = calendarWindow(now, "weekend");
      agenda.append(
        element(
          "p",
          `${range.from} 至 ${range.to} · 北京时间，已过场次可在历史中查看。`,
          "city-note",
        ),
      );
    }
    if (!checked.valid)
      agenda.append(
        element(
          "p",
          "演出资料加载失败，请稍后重试。这不表示当地没有演出。",
          "city-note",
        ),
      );
    else {
      const scope = radar.filter(allInCity);
      const past = () => {
        const archived = selectPageEvents(
          scope,
          { ...emptyFilters(), period: "past" },
          now,
        );
        const { visible, total, hidden } = visibleSchedule(archived, stale);
        return { dates: visible, total, hidden, pending: [], warnings: [] };
      };
      const { dates, pending, warnings, total, hidden } =
        selectedPeriod === "past"
          ? past()
          : quickAgenda(scope, now, selectedPeriod, stale);
      const ordered = radar.order(dates, now);
      const entries =
        selectedPeriod === "weekend" ? ordered : ordered.slice(0, 20);
      appendAgendaNotice(
        agenda,
        total,
        hidden,
        incoming,
        undefined,
        "city-events-refresh",
      );
      if (entries.length || (!total && !incoming))
        appendEvents(
          agenda,
          entries,
          radar.only
            ? "当前范围暂无关注团体演出。可关闭「只看关注团体」。"
            : {
                past: "尚未收录本城历史演出。",
                weekend: "尚未收录本周末活动，继续留意官方公告。",
                upcoming: "尚未收录本城近期演出，这不代表没有活动。",
              }[selectedPeriod],
          today,
          events,
          now,
          radar.matches,
        );
      if (pending.length) {
        const review = element("details", "", "site-evidence-details");
        review.id = "city-pending";
        review.open = previous?.dataset.day === today ? previous.open : true;
        review.dataset.day = today;
        const summary = element("summary", admissionTitle(pending.length));
        summary.id = "city-pending-title";
        review.append(
          summary,
          element("p", eventStartNotice(pending[0], now), "city-note"),
        );
        for (const event of pending) {
          const row = element("p", "", "city-note");
          row.dataset.eventId = event.id;
          const detail = link(
            `${event.date} ${presentedEventField(event, "startsAt", events)} · ${event.title}`,
            eventUrl(event),
          );
          detail.id = "city-review-" + event.id;
          row.append(detail, " · " + admissionHint(event));
          if (event.id === reading) review.open = true;
          const source = preferredEventSource(event);
          if (source) {
            const proof = link(admissionSource(source.kind), source.url, true);
            proof.id = "city-proof-" + event.id;
            row.append(" ", proof);
          }
          review.append(row);
        }
        agenda.append(review);
      }
      if (warnings.length) {
        const alerts = element("div");
        alerts.append(element("h3", "已取消或延期 · 原安排失效"));
        for (const event of warnings) {
          const row = element("p", "", "city-note");
          const label = event.status === "cancelled" ? "已取消" : "已延期";
          row.append(
            link(`${label} · ${event.date} · ${event.title}`, eventUrl(event)),
          );
          alerts.append(row);
        }
        agenda.append(alerts);
      }
      if (
        selectedPeriod === "upcoming" &&
        !entries.length &&
        !pending.length &&
        !warnings.length
      ) {
        const recent = past().dates.slice(0, ARCHIVE_PREVIEW_LIMIT);
        const archive = section(
          `最近归档 · ${recent.length} 场`,
          "city-archive",
        );
        if (recent.length) {
          archive.append(element("p", archiveNotice(recent, now), "city-note"));
          appendEvents(archive, recent, "", today, events, now);
          main.append(archive);
        }
      }
    }
    if (hasScheduleScope)
      agenda.append(
        link(
          "查看本城全部日程",
          `events.html?${new URLSearchParams({ city, period: "all" })}`,
        ),
      );
    // 本机筛选只影响日程，不重新下载侧栏头像、替换团体按钮或重置侧栏阅读位置。
    if (previousAgenda) {
      previousAgenda.replaceWith(main);
      for (const tab of root.querySelectorAll<HTMLAnchorElement>(
        "[data-group-status]",
      )) {
        const url = new URL(tab.href);
        url.searchParams.set("period", selectedPeriod);
        tab.href = url.href;
      }
      unbind = bindFollowButtons();
      mountTripButtons(main, events);
      restore();
      return;
    }
    const groups = section("团体名录", "city-groups");
    const statuses = element("nav", "", "city-agenda-tabs");
    statuses.setAttribute("aria-label", "团体状态");
    for (const status of ["all", "active"] as const) {
      const tab = link(
        status === "all" ? "全部状态" : "存续团体",
        `city.html?${new URLSearchParams({ city, status, period: selectedPeriod })}#city-groups`,
      );
      tab.dataset.groupStatus = status;
      if (status === groupStatus) tab.setAttribute("aria-current", "page");
      statuses.append(tab);
    }
    const scopeNote = element(
      "p",
      "仅统计单团。事务所和企划账号可在",
      "city-note",
    );
    scopeNote.append(link("全部档案", "groups/index.html"), "中查阅。");
    groups.append(
      statuses,
      element("p", counts, "city-group-counts"),
      scopeNote,
    );
    if (directory) {
      const links = element("div", "", "city-directory-links");
      links.append(
        link("查看完整名单 →", directory),
        link(
          "在地图查看",
          `geography.html?${new URLSearchParams({ city, status: groupStatus })}`,
        ),
      );
      groups.append(links);
    }
    if (across.length) {
      const details = element("details", "", "city-cross");
      details.id = "city-cross";
      details.open = !localGroups.length;
      const rows = element("ul", "", "city-list");
      across.forEach((group) => rows.append(groupRow(group)));
      details.append(
        element("summary", `跨城活动 · ${across.length} 支`),
        element(
          "p",
          "下列团体的主要活动地在其他城市，不计入本地团数。",
          "city-note",
        ),
        rows,
      );
      groups.append(details);
    }
    const groupList = element("ul", "", "city-list");
    groupList.id = "city-local";
    localGroups.forEach((group) => groupList.append(groupRow(group)));
    groups.append(
      element("h3", `本地团体 · ${localGroups.length} 支`),
      localGroups.length
        ? groupList
        : element("p", "当前条件下，本地团体暂无已核实记录。资料仍在补充中。"),
    );
    const aside = element("div", "", "city-secondary");
    aside.append(groups);
    const venues = section("有来源的场馆记录", "city-venues");
    venues.append(
      element(
        "p",
        "仅列出场馆和地址均经原文核验，且有官方、主办方或场馆来源的记录。出发前请查看当场公告。",
        "city-note",
      ),
    );
    const { records, empty } = cityVenueList(allInCity, events, stale);
    for (const venue of records) {
      const item = element("article", "", "city-venue");
      item.append(
        element("h3", venue.name),
        element("p", venue.address),
        element(
          "p",
          `活动日期 ${venue.event.date}${eventHasEnded(venue.event, now) ? " · 历史记录" : ""}`,
        ),
        link("查看活动与来源", eventUrl(venue.event)),
        link(
          "补充或纠正地址",
          `contribute.html?${new URLSearchParams({ kind: "event", id: venue.event.id, field: "address" })}`,
        ),
      );
      venues.append(item);
    }
    if (!records.length)
      venues.append(
        element(
          "p",
          checked.valid ? empty : "演出资料不可用，暂不能展示场馆依据。",
        ),
      );
    const guide = section("出发之前", "city-guide");
    guide.append(
      element(
        "p",
        "日程只覆盖已收录资料。取消、延期和待确认仍保留展示，请在出发前查看详情及官宣。",
      ),
      link("第一次观演指南", "guide.html"),
      link(
        "补充本城资料或纠错",
        `contribute.html?${new URLSearchParams({ kind: "city", id: city, field: "name" })}`,
      ),
    );
    aside.append(venues, guide);
    root.append(main, aside);
    unbind = bindFollowButtons();
    mountTripButtons(root, events);
    restore();
    if (reading)
      document
        .getElementById(
          (readingSource ? "city-proof-" : "city-review-") + reading,
        )
        ?.focus({ preventScroll: true });
  };
  draw();
  window.addEventListener("popstate", () => {
    selectedPeriod = cityPeriod(location.search);
    radar.restore();
    draw(true);
  });
  watchAgenda(getTripStore(), allInCity, { city }, draw);
}
if (typeof document !== "undefined" && document.getElementById("city-content"))
  mountCityPage();
