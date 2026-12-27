import { beijingLabel } from "../events/facts";
import rawUpdates from "../../data/updates.v1.json";
import { eventUrl } from "../discover/model";
import { lineupChangeMessages } from "../events/revisions";
import { getPreferences, storageMessage } from "../preferences/browser";
import { parseTrips, TRIPS_KEY } from "../preferences/trips";
import {
  categories,
  groupFollowing,
  type Category,
  type FollowingEvent,
} from "./following";
import {
  distinctUpdateSources,
  formatUpdateValue,
  selectUpdates,
  withdrawnEventIds,
  updateFieldLabel,
  validateUpdates,
  type UpdateEntry,
  type FollowSelection,
} from "./model";

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  className = "",
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}
function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`缺少页面元素：${id}`);
  return found as T;
}

function renderEntry(
  entry: UpdateEntry,
  withdrawn: boolean,
  group?: FollowingEvent,
  followed?: FollowSelection,
): HTMLLIElement {
  const row = node("li", "", "updates-entry");
  row.dataset.eventId = entry.eventId;
  const time = node(
    "time",
    beijingLabel(Date.parse(entry.recordedAt), "minute"),
    "updates-time",
  );
  time.dateTime = entry.recordedAt;
  const content = node("article", "", "updates-content");
  const kinds = {
    added: "新增收录",
    changed: "资料修订",
    withdrawn: "资料撤下 · 非取消结论",
    restored: "恢复收录",
  };
  content.append(
    node(
      "span",
      group
        ? categories[group.category] +
            " · " +
            group.history.length +
            " 条相关记录"
        : `${kinds[entry.kind]} · 第 ${entry.sequence} 次修订`,
      "updates-kind",
    ),
  );
  const title = node("h2");
  if (withdrawn) title.textContent = entry.title;
  else {
    const link = node("a", entry.title);
    link.href = eventUrl({ id: entry.eventId });
    title.append(link);
  }
  content.append(
    title,
    ...(group?.messages ?? []).map((text) => node("p", text, "updates-impact")),
    node("p", entry.reason),
  );
  if (group && followed) {
    const matches = entry.scopes
      .filter((scope) =>
        (scope.type === "group" ? followed.groups : followed.cities).includes(
          scope.id,
        ),
      )
      .map((scope) => scope.label);
    if (followed.events.includes(entry.eventId)) matches.unshift("本场");
    content.append(
      node(
        "p",
        "关联关注 · " +
          matches.slice(0, 3).join("、") +
          (matches.length > 3 ? " 等 " + matches.length + " 项" : ""),
      ),
    );
    const review = node("a", "到行程核对这场演出 →", "updates-review");
    review.href = "favorites.html#trip-" + entry.eventId;
    review.setAttribute("aria-label", review.textContent + " · " + entry.title);
    review.hidden = true;
    content.append(review);
  } else
    content.append(
      node("p", entry.scopes.map((scope) => scope.label).join(" · ")),
    );
  for (const revision of group?.history ?? [entry]) {
    const details = node("details");
    const when = group
      ? beijingLabel(Date.parse(revision.recordedAt), "minute") +
        " · " +
        kinds[revision.kind] +
        " · 第 " +
        revision.sequence +
        " 版 · "
      : "";
    details.append(
      node("summary", when + `查看 ${revision.changes.length} 项差异与来源`),
    );
    const expand = () => {
      if (!details.open) return;
      if (group)
        details.append(
          node("p", revision.reason),
          node(
            "p",
            "历次关联范围 · " +
              revision.scopes.map((scope) => scope.label).join(" · "),
            "feeds-muted",
          ),
        );
      appendDetails(details, revision);
      details.removeEventListener("toggle", expand);
    };
    details.addEventListener("toggle", expand);
    content.append(details);
  }
  row.append(time, content);
  return row;
}

function appendDetails(details: HTMLDetailsElement, entry: UpdateEntry): void {
  const changes = node("dl", "", "updates-diff");
  for (const change of entry.changes) {
    const item = node("div");
    // 同名团体须按稳定 ID 对照，同时保留整份前后阵容，便于核对其余出演者。
    const messages: string[] = [];
    if (change.field === "performers") {
      try {
        messages.push(...lineupChangeMessages(change));
      } catch {
        messages.push("阵容差异暂时无法核对，请查看前后记录与来源。");
      }
    }
    item.append(
      node("dt", updateFieldLabel(change.field)),
      ...messages.map((line) => node("dd", line)),
      node(
        "dd",
        `修订前：${formatUpdateValue(change.before, change.field, true)}`,
      ),
      node(
        "dd",
        `修订后：${formatUpdateValue(change.after, change.field, true)}`,
      ),
    );
    changes.append(item);
  }
  const sources = node("ul", "", "updates-sources");
  for (const source of distinctUpdateSources(entry.sources)) {
    const item = node("li");
    const sourceLink = node("a", source.label);
    sourceLink.href = source.url;
    sourceLink.target = "_blank";
    sourceLink.rel = "noopener noreferrer";
    item.append(
      sourceLink,
      document.createTextNode(
        ` · 资料观察时间 ${beijingLabel(Date.parse(source.observedAt), "minute")}`,
      ),
    );
    sources.append(item);
  }
  details.append(
    changes,
    node(
      "p",
      "以下为关联公开资料；字段变更以差异及审核原因为准。撤下记录的旧来源不证明活动取消。",
      "feeds-muted",
    ),
    sources,
    node(
      "p",
      `修订前 SHA-256：${entry.beforeHash ?? "无（新增记录）"}\n修订后 SHA-256：${entry.afterHash}`,
      "updates-hash",
    ),
  );
}

function start(): void {
  const status = element("updates-status");
  try {
    const data = validateUpdates(rawUpdates);
    const unavailable = withdrawnEventIds(data.entries);
    const store = getPreferences();
    const following = element<HTMLInputElement>("updates-following");
    following.checked =
      new URLSearchParams(window.location.search).get("following") === "1";
    const list = element("updates-list");
    const more = element("updates-more");
    const filters = node("div", "", "updates-categories");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "按关注场次的修订类型筛选");
    const buttons = new Map<Category, HTMLButtonElement>();
    let category: Category = "important";
    for (const key of Object.keys(categories) as Category[]) {
      const button = node("button");
      button.type = "button";
      button.addEventListener("click", () => {
        category = key;
        render();
      });
      buttons.set(key, button);
      filters.append(button);
    }
    element("updates-controls").after(filters);
    let entries: UpdateEntry[] = [];
    let groups: FollowingEvent[] | undefined;
    let followed: FollowSelection;
    const syncTrips = () => {
      let warning = "";
      const saved = new Set<string>();
      if (following.checked) {
        try {
          const raw = window.localStorage.getItem(TRIPS_KEY);
          const trips = raw === null ? [] : parseTrips(raw);
          if (trips) for (const trip of trips) saved.add(trip.id);
          else warning = " 行程版本不兼容或数据损坏，请到「我的」核对。";
        } catch {
          warning = " 无法读取本机行程。";
        }
        for (const button of list.querySelectorAll<HTMLAnchorElement>(
          ".updates-review",
        )) {
          const hasTrip = saved.has(button.closest("li")!.dataset.eventId!);
          if (!hasTrip && button === document.activeElement)
            following.focus({ preventScroll: true });
          button.hidden = !hasTrip;
        }
      }
      element("updates-storage").textContent = storageMessage() + warning;
    };
    const appendPage = (): void => {
      const offset = list.childElementCount;
      list.append(
        ...entries
          .slice(offset, offset + 20)
          .map((entry, index) =>
            renderEntry(
              entry,
              unavailable.has(entry.eventId),
              groups?.[offset + index],
              followed,
            ),
          ),
      );
      more.hidden = entries.length <= list.childElementCount;
      syncTrips();
    };
    const render = (): void => {
      const prefs = store.read();
      followed = {
        groups: prefs.group,
        cities: prefs.city,
        events: prefs.event,
      };
      const selected = selectUpdates(data, followed, following.checked);
      filters.hidden = !following.checked || !selected.length;
      const grouped = following.checked ? groupFollowing(selected) : undefined;
      groups = grouped?.[category];
      entries = groups ? groups.map((item) => item.latest) : selected;
      if (grouped)
        for (const [key, button] of buttons) {
          button.setAttribute("aria-pressed", String(key === category));
          button.replaceChildren(
            categories[key],
            node("span", grouped[key].length + " 场"),
          );
        }
      if (
        list.contains(document.activeElement) ||
        (filters.hidden && filters.contains(document.activeElement))
      )
        following.focus({ preventScroll: true });
      list.replaceChildren();
      appendPage();
      element("updates-empty").hidden = entries.length !== 0;
      element("updates-empty-heading").textContent =
        grouped && selected.length
          ? "暂无" + categories[category]
          : following.checked && data.entries.length
            ? "关注范围内尚无新修订"
            : "尚无可追溯的新修订";
      element("updates-empty-copy").textContent =
        grouped && selected.length
          ? "可切换上方分类查看其他记录。新增收录与取消、改期、换馆等变更分开显示。"
          : following.checked && data.entries.length
            ? "关注团体、城市或演出后，相关变化会汇集在这里。也可以取消筛选查看全部记录。"
            : "更新记录从本次启用开始保留。已有资料不补记为刚刚新增，有真实变更后才会显示在这里。";
      status.textContent = groups
        ? categories[category] +
          " " +
          groups.length +
          " 场 · 含历史修订，同场合并。行程变化需在「我的」手动确认。"
        : entries.length +
          " 条修订 · 从 " +
          beijingLabel(Date.parse(data.initializedAt), "minute") +
          " 开始记录";
      const url = new URL(window.location.href);
      url.search = following.checked ? "?following=1" : "";
      try {
        window.history.replaceState(null, "", url);
      } catch {
        /* 受限 file 上下文仍可筛选。 */
      }
    };
    following.addEventListener("change", () => {
      category = "important";
      render();
    });
    more.addEventListener("click", appendPage);
    // 从详情页返回时浏览器会恢复阅读位置。关注范围没有改变就保留原节点、分页和焦点。
    store.subscribe((prefs) => {
      const same = (a: readonly string[], b: readonly string[]) =>
        a.length === b.length && a.every((id) => b.includes(id));
      if (
        following.checked !== Boolean(groups) ||
        (following.checked &&
          (!same(prefs.group, followed.groups) ||
            !same(prefs.city, followed.cities) ||
            !same(prefs.event, followed.events)))
      )
        render();
      else syncTrips();
    });
    window.addEventListener("storage", (event) => {
      if (event.key === TRIPS_KEY) syncTrips();
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) store.refresh();
    });
    element("updates-controls").hidden = false;
    render();
  } catch {
    status.textContent =
      "更新记录读取失败，请刷新重试。无法校验的记录不会显示为正常空列表。";
  }
}
start();
