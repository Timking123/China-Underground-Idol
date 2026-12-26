import { keepReadingPlace, versionNotice } from "../site/reading";
import { checkedEventRecord } from "./eventPresentation";
import { buildVenueNavigationUrl } from "../events/verification";
import { eventHasEnded, watchEventClock } from "../events/facts";
import { normalizeRegionName } from "../catalog/model";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset } from "../events/model";
import {
  ARCHIVE_PREVIEW_LIMIT,
  chinaToday,
  emptyFilters,
  selectPageEvents,
  weekendDates,
} from "../events/navigation";
import eventInput from "../../data/events.v1.json";
import { discoveryEvents, eventUrl, visibleSchedule } from "../discover/model";
import { element, link, required } from "../groups/dom";
import { bindFollowButtons, followButton } from "../preferences/browser";
import {
  cityGroups,
  citySelection,
  cityVenues,
  cityPeriod,
  knownCityNames,
} from "./model";
import {
  mountTripButtons,
  staleTripIds,
  watchStaleTrips,
} from "../favorites/trip";
import { appendEvents, groupRow, section } from "./views";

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
  const cities = knownCityNames(catalog.data.groups, events);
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
    root.append(
      element(
        "p",
        location.search
          ? "未找到地址对应的已收录城市，请重新选择。"
          : "从已收录的主要活动城市与演出记录开始。",
        "city-note",
      ),
    );
    return;
  }
  required("city-title").textContent = `${city} · 现场与团体`;
  document.title = `${city} · 城市现场 · 地下偶像资料档案`;
  required("city-actions").append(
    followButton("city", city, city),
    link("准备去清单", "favorites.html#trips"),
    link(
      "城市日历订阅",
      `subscriptions.html?${new URLSearchParams({ type: "city", id: city })}`,
    ),
  );
  const allInCity = events.filter(
    (event) => event.city && normalizeRegionName(event.city) === city,
  );
  const selectedPeriod = cityPeriod(location.search);
  let unbind = () => {};
  const draw = () => {
    const now = new Date();
    const today = chinaToday(now);
    unbind();
    const restore = keepReadingPlace(root, "city-upcoming");
    root.replaceChildren();
    const stale = staleTripIds(allInCity);
    const localEvents = stale.size
      ? allInCity.filter((event) => !stale.has(event.id))
      : allInCity;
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
        `city.html?${new URLSearchParams({ city, period })}#city-upcoming`,
      );
      if (period === selectedPeriod) tab.setAttribute("aria-current", "page");
      tabs.append(tab);
    }
    agenda.append(tabs);
    const range = weekendDates(now);
    if (selectedPeriod === "weekend")
      agenda.append(
        element(
          "p",
          `${range.from < today ? today : range.from} 至 ${range.to} · 北京时间，已过场次可在历史中查看。`,
          "city-note",
        ),
      );
    if (!checked.valid)
      agenda.append(
        element(
          "p",
          "演出资料加载失败，请稍后重试。这不表示当地没有演出。",
          "city-note",
        ),
      );
    else {
      const past = () =>
        selectPageEvents(allInCity, { ...emptyFilters(), period: "past" }, now);
      const matches =
        selectedPeriod === "past"
          ? past()
          : selectedPeriod === "weekend"
            ? allInCity
                .filter(
                  (event) =>
                    event.date >= range.from &&
                    event.date <= range.to &&
                    !eventHasEnded(event, now),
                )
                .sort((a, b) => a.date.localeCompare(b.date))
            : discoveryEvents(allInCity, now, allInCity.length);
      const { visible, total, hidden } = visibleSchedule(matches, stale);
      const entries =
        selectedPeriod === "weekend" ? visible : visible.slice(0, 20);
      if (hidden) agenda.append(versionNotice(total, hidden));
      if (entries.length || !total)
        appendEvents(
          agenda,
          entries,
          {
            past: "尚未收录本城历史演出。",
            weekend: "尚未收录本周末活动，继续留意官方公告。",
            upcoming: "尚未收录本城近期演出，这不代表没有活动。",
          }[selectedPeriod],
          today,
          events,
        );
      if (
        selectedPeriod === "upcoming" &&
        !entries.length &&
        localEvents.length
      ) {
        const recent = visibleSchedule(past(), stale).visible.slice(
          0,
          ARCHIVE_PREVIEW_LIMIT,
        );
        const archive = section(
          `最近归档 · ${recent.length} 场`,
          "city-archive",
        );
        archive.append(
          element("p", "原定日期已结束，不代表活动实际举办。", "city-note"),
        );
        if (recent.length) {
          appendEvents(archive, recent, "", today, events);
          main.append(archive);
        }
      }
    }
    agenda.append(
      link(
        "查看本城全部日程",
        `events.html?${new URLSearchParams({ city, period: "all" })}`,
      ),
    );
    const groups = section("在这座城活动的团体", "city-groups");
    const localGroups = cityGroups(
      catalog.data.groups,
      city,
      normalizeRegionName,
    );
    const groupList = element("ul", "", "city-list");
    localGroups.forEach((group) => groupList.append(groupRow(group)));
    groups.append(
      localGroups.length
        ? groupList
        : element("p", "尚未收录主要活动地为本城的存续团体。"),
    );
    const history = cityGroups(
      catalog.data.groups,
      city,
      normalizeRegionName,
      "historical",
    );
    const aside = element("div", "", "city-secondary");
    aside.append(groups);
    if (history.length) {
      const archives = section("历史团体档案", "city-group-history");
      const rows = element("ul", "", "city-list");
      history.forEach((group) => rows.append(groupRow(group)));
      archives.append(rows);
      aside.append(archives);
    }
    const venues = section("有来源的场馆记录", "city-venues");
    venues.append(
      element(
        "p",
        "仅列出场馆和地址均经原文核验的记录。出发前请查看当场公告。",
        "city-note",
      ),
    );
    const candidates = allInCity.filter((event) =>
      buildVenueNavigationUrl(event, checkedEventRecord(event, events)),
    );
    const records = cityVenues(visibleSchedule(candidates, stale).visible);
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
          candidates.length
            ? "相关场次的资料版本待核，场馆记录暂时隐藏。"
            : checked.valid
              ? "尚未收录同时具备可靠来源和地址的场馆记录。"
              : "演出资料不可用，暂不能展示场馆依据。",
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
  };
  draw();
  watchStaleTrips(allInCity, draw);
  watchEventClock(allInCity, draw);
}
if (typeof document !== "undefined" && document.getElementById("city-content"))
  mountCityPage();
