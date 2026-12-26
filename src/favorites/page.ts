import { normalizeRegionName } from "../catalog/model";
import { loadScriptCatalog, readCatalog } from "../catalog/runtime";
import { validateEventDataset } from "../events/model";
import { chinaToday } from "../events/navigation";
import {
  agendaVersions,
  appendAgendaNotice,
  visibleSchedule,
} from "../discover/model";
import { keepReadingPlace, versionNotice } from "../site/reading";
import eventInput from "../../data/events.v1.json";
import { element, link, required } from "../groups/dom";
import {
  bindFollowButtons,
  editLocal,
  followButton,
  getPreferences,
  publishedGroupIds,
  storageMessage,
} from "../preferences/browser";
import { appendEvents, eventRow, groupRow, section } from "../city/views";
import {
  favoriteGroupFromRow,
  followedEvents,
  type DirectoryRow,
  type GroupRow,
} from "./model";
import { getTripStore, mountTripButtons, watchStaleTrips } from "./trip";
import { mountTripReview } from "./tripView";

declare const __INLINE_DIRECTORY__: boolean;
declare const __DIRECTORY_ROWS__: DirectoryRow[];

function mount(groups: GroupRow[] | null): void {
  const root = required("favorites-content");
  const store = getPreferences();
  const byId = new Map(groups?.map((group) => [group.id, group]));
  const checked = groups
    ? validateEventDataset(eventInput, [...byId.keys()])
    : null;
  const records = checked?.valid ? checked.data.events : [];
  mountTripReview(checked?.valid ? records : null, store);
  const trips = getTripStore();
  // 先同步清单，再让关注区核对版本。监听只随页面挂载，切换关注范围时不重复注册。
  const sync = () => {
    if (document.visibilityState !== "hidden") trips.sync();
  };
  window.addEventListener("focus", sync);
  // 历史缓存恢复期间可能错过另一页的关注变更，复用本页目录和已挂载的清单。
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) store.refresh();
  });
  document.addEventListener("visibilitychange", sync);
  let unbind = () => {};
  const render = (fromClock = false) => {
    const state = store.read();
    const total = state.group.length + state.city.length + state.event.length;
    // 空关注的入口不随时间变化。首次挂载和跨页更改仍走完整渲染。
    if (fromClock && !total) return;
    const restore = keepReadingPlace(root, "favorites-title");
    unbind();
    root.replaceChildren();
    root.setAttribute("aria-busy", "false");
    required("favorites-storage").textContent = storageMessage();
    required("favorites-count").textContent = `${total} / 500 项关注`;
    const clear = required<HTMLButtonElement>("favorites-clear");
    clear.disabled = total === 0;
    clear.hidden = total === 0;
    if (!total) {
      required("favorites-confirm").hidden = true;
      const empty = section("还没有关注", "favorites-empty");
      empty.append(
        element(
          "p",
          "在团体、城市或演出旁点「＋ 关注」，就能在这里查看相关日程。",
          "city-note",
        ),
        link("找团体", "groups.html"),
        link("选城市", "city.html"),
        link("查演出", "events.html"),
      );
      root.append(empty);
      restore();
      return;
    }
    const now = new Date();
    const today = chinaToday(now);
    const upcoming = section("与你有关的近期演出", "favorites-upcoming");
    const { stale, incoming } = checked?.valid
      ? agendaVersions(trips, records, { followed: state }, now, "upcoming")
      : { stale: new Set<string>(), incoming: false };
    if (checked?.valid) {
      const related = followedEvents(records, state, now, normalizeRegionName);
      const { visible, total, hidden } = visibleSchedule(related, stale);
      appendAgendaNotice(
        upcoming,
        total,
        hidden,
        incoming,
        undefined,
        "favorites-events-refresh",
      );
      if (visible.length || (!total && !incoming))
        appendEvents(
          upcoming,
          visible,
          "尚未收录与你关注对象相关的近期演出。这不表示他们没有活动。",
          today,
          records,
        );
    } else
      upcoming.append(element("p", "活动资料暂时无法读取，原有关注仍保留。"));
    root.append(upcoming);
    const cities = section("关注的城市", "favorites-cities");
    const cityList = element("ul", "", "city-list");
    for (const city of state.city) {
      const item = element("li", "", "favorite-city-row");
      item.append(
        link(city, `city.html?${new URLSearchParams({ city })}`),
        followButton("city", city, city),
      );
      cityList.append(item);
    }
    cities.append(
      state.city.length ? cityList : element("p", "尚未关注城市。"),
    );
    const groups = section("关注的团体", "favorites-groups");
    const groupList = element("ul", "", "city-list");
    for (const id of state.group) {
      const group = byId.get(id);
      if (group) groupList.append(groupRow(group));
      else {
        const item = element("li", "", "favorite-city-row");
        item.append(
          element("span", `档案暂不可用 · ${id}`),
          followButton("group", id, id),
        );
        groupList.append(item);
      }
    }
    groups.append(
      state.group.length ? groupList : element("p", "尚未关注团体。"),
    );
    const events = section("关注的演出（含历史）", "favorites-events");
    const eventList = element("ul", "", "city-list");
    for (const id of state.event) {
      const event = records.find((item) => item.id === id);
      if (event && stale.has(id)) {
        const row = element("li", "", "favorite-city-row");
        row.dataset.eventId = id;
        row.append(
          element("strong", event.title),
          versionNotice(1, 1, "此处"),
          followButton("event", id, event.title),
        );
        eventList.append(row);
      } else if (event) eventList.append(eventRow(event, today, records));
      else {
        const item = element("li", "", "favorite-city-row");
        item.append(
          element("span", `演出资料暂不可用 · ${id}`),
          followButton("event", id, id),
        );
        eventList.append(item);
      }
    }
    events.append(
      state.event.length ? eventList : element("p", "尚未关注单场演出。"),
    );
    root.append(cities, groups, events);
    // 收藏区和城市页共享 eventRow，按场次只保留一个行程按钮。
    mountTripButtons(root, records);
    unbind = bindFollowButtons();
    restore();
  };
  required("favorites-clear").addEventListener("click", () => {
    required("favorites-confirm").hidden = false;
    required("favorites-confirm-yes").focus();
  });
  required("favorites-confirm-no").addEventListener("click", () => {
    required("favorites-confirm").hidden = true;
    required("favorites-clear").focus();
  });
  required("favorites-confirm-yes").addEventListener("click", () => {
    required("favorites-confirm").hidden = true;
    editLocal(() => {
      store.clear();
      required("favorites-title").focus();
    });
  });
  const onBoundary = () => {
    const restore = keepReadingPlace(required("trip-board"), "trip-title");
    trips.refresh();
    render(true);
    restore();
  };
  let stop = () => {};
  const bind = () => {
    stop();
    stop = watchStaleTrips(records, render, store.read(), onBoundary);
    render();
  };
  store.subscribe(bind);
  bind();
}

export function mountFavoritesPage(): void {
  if (typeof __INLINE_DIRECTORY__ !== "undefined" && __INLINE_DIRECTORY__) {
    // 旧 HTML 可能还加载着另一版全目录。只用与关注、行程同包的完整团号。
    const rows = __DIRECTORY_ROWS__;
    const ids = publishedGroupIds();
    mount(
      ids &&
        rows.length === ids.length &&
        rows.every(([id], i) => id === ids[i])
        ? rows.map(favoriteGroupFromRow)
        : null,
    );
  } else {
    // 独立编译沿用本地目录及完整校验。旧网页自带目录时只等原请求，避免重复加载。
    const start = (catalog: ReturnType<typeof readCatalog>) =>
      mount(catalog.valid ? catalog.data.groups : null);
    if (window.IDOL_GROUPS_DATA !== undefined) start(readCatalog());
    else if (document.querySelector('script[src="assets/groups-data.js"]')) {
      if (document.readyState === "complete") start(readCatalog());
      else
        window.addEventListener("load", () => start(readCatalog()), {
          once: true,
        });
    } else void loadScriptCatalog().then(start, () => mount(null));
  }
}

if (
  typeof document !== "undefined" &&
  document.getElementById("favorites-content")
)
  mountFavoritesPage();
