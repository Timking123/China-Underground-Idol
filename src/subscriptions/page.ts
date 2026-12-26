import rawState from "../../data/feed-state.v1.json";
import rawUpdates from "../../data/updates.v1.json";
import { updatedAt } from "../../data/events.v1.json";
import { validateUpdates } from "../updates/model";
import { checkSubscriptionRevisions } from "../events/revisions";
import { eventUrl } from "../discover/model";
import { eventHasEnded, watchEventClock } from "../events/facts";
import { isNearEvent } from "../events/navigation";
import { readCatalog } from "../catalog/runtime";
import { normalizeRegionName } from "../catalog/model";
import { getPreferences, storageMessage } from "../preferences/browser";
import { createTripGuard } from "../preferences/trips";
import {
  buildFeedManifest,
  buildSubscriptionIcs,
  currentInScope,
  recordsForScope,
  requestedFeedId,
  validateFeedState,
  type FeedManifestEntry,
} from "./model";

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少页面元素：${id}`);
  return node as T;
}

function start(): void {
  const status = element("feeds-load-state");
  try {
    const catalog = readCatalog();
    if (!catalog.valid) throw new Error(catalog.errors.join("；"));
    const state = validateFeedState(rawState);
    const revisions = checkSubscriptionRevisions(
      state,
      validateUpdates(rawUpdates),
    );
    const manifest = buildFeedManifest(catalog.data, state);
    const store = getPreferences();
    // 台账已经包含各场完整快照，只引用同版主档的编辑时间。订阅修订时间不能替代它。
    const events = state.records.map((record) => record.snapshot.event);
    let storage: Storage | undefined;
    try {
      storage = window.localStorage;
    } catch {
      // 未允许站点存储时，仍可使用经过校验的公开订阅。
    }
    const dataTime = Date.parse(updatedAt);
    const trips = createTripGuard(
      storage,
      Number.isFinite(dataTime) ? dataTime : null,
    );
    let conflicts = new Set<string>();
    const type = element<HTMLSelectElement>("feed-type");
    const range = element<HTMLSelectElement>("feed-range");
    const following = element<HTMLInputElement>("feed-following");
    const url = element<HTMLInputElement>("feed-url");
    const download = element<HTMLButtonElement>("feed-download");
    const actionStatus = element("feed-action-status");
    const mode = element("feed-mode");
    mode.setAttribute("role", "status");
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.textContent = "刷新核对";
    refresh.addEventListener("click", () => window.location.reload());
    const manage = document.createElement("a");
    manage.href = "favorites.html#trips";
    manage.textContent = "核对或移除旧行程";
    const protocol = window.location.protocol;
    const isHttp = protocol === "http:" || protocol === "https:";
    let selected: FeedManifestEntry | undefined;
    let records: ReturnType<typeof recordsForScope> = [];
    let desired: string | null = null;
    // 原归属以订阅台账为准，新增及转入的场次还要看新版快照。两边只取并集，不拼接不同版本的 ICS。
    const scopeConflicts = () => {
      const stale = trips.conflicts(events);
      const blocked = new Set(
        records
          .map(({ snapshot }) => snapshot.event.id)
          .filter((id) => stale.has(id)),
      );
      const scope = selected;
      if (scope) {
        for (const entry of trips.newerSnapshots()) {
          const matched =
            scope.type === "city"
              ? !!entry.city && normalizeRegionName(entry.city) === scope.id
              : entry.performers.some((p) => p.groupId === scope.id);
          if (matched) blocked.add(entry.id);
        }
      }
      return blocked;
    };
    // 时间边界只更新计数，不重建用户正在阅读的更正或覆盖已选择的订阅地址。
    const refreshCount = () => {
      const scope = selected;
      const now = new Date();
      const upcoming = records.filter(
        (record) =>
          scope &&
          !conflicts.has(record.snapshot.event.id) &&
          currentInScope(record, scope) &&
          record.snapshot.event.status === "scheduled" &&
          !eventHasEnded(record.snapshot.event, now),
      );
      const near = upcoming.filter((record) =>
        isNearEvent(record.snapshot.event, now),
      ).length;
      element("feed-count").textContent = scope
        ? `共 ${records.length} 条记录，范围内尚未过原定时段的计划场次 ${upcoming.length} 场，其中近 48 小时 ${near} 场（仅计已知开演时间）。保留历史和原归属记录，便于追踪更正。`
        : "可以取消关注筛选，或先到「我的关注」添加范围。";
    };
    const renderRecords = () => {
      const scope = selected;
      download.disabled = !scope || conflicts.size > 0;
      const corrections = element("feed-corrections");
      const list = element("feed-correction-list");
      list.replaceChildren();
      for (const record of records
        .filter(
          (item) =>
            !conflicts.has(item.snapshot.event.id) &&
            (item.sequence > 0 || item.snapshot.event.status !== "scheduled"),
        )
        .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))) {
        const { event, withdrawn } = record.snapshot;
        const row = document.createElement("li");
        const link = document.createElement("a");
        link.href = eventUrl(event);
        link.textContent = event.title + " ↗";
        const change = withdrawn
          ? "资料撤下，不能据此认定取消"
          : event.status === "cancelled"
            ? "整场已取消"
            : event.status === "postponed"
              ? "延期未定，原日期仅占位"
              : scope && !currentInScope(record, scope)
                ? scope.type === "group"
                  ? "当前阵容不再关联该团"
                  : "已不在原城市"
                : event.status === "unconfirmed"
                  ? "安排待确认"
                  : "资料有修订";
        row.append(
          link,
          document.createTextNode(
            " · " +
              change +
              (record.sequence ? "（修订 " + record.sequence + "）" : ""),
          ),
        );
        const summary = revisions.get(event.id)?.summary;
        if (summary && !withdrawn) {
          const note = document.createElement("p");
          note.textContent =
            `重要变化 · 第 ${summary.sequence} 次修订 · ` +
            summary.messages.join(" / ");
          row.append(note);
        }
        list.append(row);
      }
      corrections.hidden = !list.childElementCount;
      refreshCount();
      if (conflicts.size) {
        mode.replaceChildren(
          `本范围有 ${conflicts.size} 场与本机「准备去」的版本冲突，已从计划场次中排除，暂停整份本地 ICS 下载。旧版延期记录可核对后更新。已移除的记录请刷新核对。`,
          isHttp ? "固定订阅地址仍可使用。 " : " ",
          manage,
          " ",
          refresh,
        );
        download.setAttribute("aria-describedby", mode.id);
        return;
      }
      download.removeAttribute("aria-describedby");
      mode.textContent = !isHttp
        ? "当前从本地文件打开。请下载 ICS 后手动导入；file 地址不能作为日历订阅网址。"
        : ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)
          ? "当前是本机预览地址，仅用于本机 HTTP 验证。手机无法通过此地址访问；可先下载手动导入。"
          : "复制固定地址，在日历应用中选择通过网址订阅。客户端自行决定何时刷新。";
    };
    const renderSelection = (push = false): void => {
      selected = manifest.feeds.find(
        (feed) => feed.type === type.value && feed.id === range.value,
      );
      element("feed-http-actions").hidden = !selected || !isHttp;
      element("feed-selected-name").textContent =
        selected?.label ?? "当前没有可选范围";
      records = selected ? recordsForScope(state, selected) : [];
      conflicts = scopeConflicts();
      renderRecords();
      url.value = "";
      element<HTMLAnchorElement>("feed-open").removeAttribute("href");
      if (selected && isHttp) {
        url.value = new URL(selected.path, window.location.href).href;
        element<HTMLAnchorElement>("feed-open").href = url.value;
      }
      actionStatus.textContent = "";
      const next = new URL(window.location.href);
      next.search = "";
      next.searchParams.set("type", type.value);
      if (desired !== null || selected)
        next.searchParams.set("id", desired ?? selected!.id);
      if (following.checked) next.searchParams.set("following", "1");
      try {
        if (next.href !== location.href) {
          if (push) window.history.pushState(null, "", next);
          else window.history.replaceState(null, "", next);
        }
      } catch {
        /* file 或受限上下文保留当前选择。 */
      }
    };
    const renderOptions = (push = false): void => {
      const saved = desired;
      const prefs = store.read();
      const related = (feed: FeedManifestEntry): boolean =>
        (feed.type === "group" && prefs.group.includes(feed.id)) ||
        (feed.type === "city" && prefs.city.includes(feed.id)) ||
        state.records.some(
          (record) =>
            prefs.event.includes(record.snapshot.event.id) &&
            record.scopes.some(
              (scope) => scope.type === feed.type && scope.id === feed.id,
            ),
        );
      const options = manifest.feeds.filter(
        (feed) =>
          feed.type === type.value && (!following.checked || related(feed)),
      );
      range.replaceChildren(
        ...options.map((feed) => new Option(feed.label, feed.id)),
      );
      range.disabled = options.length === 0;
      if (saved !== null && options.some((feed) => feed.id === saved))
        range.value = saved;
      else if (desired !== null) range.selectedIndex = -1;
      status.hidden = desired === null || range.selectedIndex !== -1;
      if (!status.hidden)
        status.textContent =
          "链接中的订阅范围未收录或不在当前筛选中，请重新选择。";
      if (desired === null && range.value) desired = range.value;
      element("feed-range-state").textContent = options.length
        ? `${options.length} 个可选${type.value === "city" ? "城市" : "团体"}。尚未收录演出的范围也有固定地址。`
        : "尚未关注此类范围，或当前范围尚未收录。";
      element("feed-storage").textContent = storageMessage();
      renderSelection(push);
    };
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      type.value = params.get("type") === "group" ? "group" : "city";
      following.checked = params.get("following") === "1";
      desired = requestedFeedId(params);
      renderOptions();
    };
    window.addEventListener("popstate", restore);
    type.addEventListener("change", () => {
      desired = null;
      renderOptions(true);
    });
    following.addEventListener("change", () => renderOptions(true));
    range.addEventListener("change", () => {
      status.hidden = true;
      desired = range.value;
      renderSelection(true);
    });
    store.subscribe(() => renderOptions());
    // 旧归属也会写入 ICS，不能只核对当前计划场次。冲突更新不改选择、固定链接或浏览历史。
    const checkConflicts = () => {
      const next = scopeConflicts();
      const changed =
        next.size !== conflicts.size ||
        [...next].some((id) => !conflicts.has(id));
      conflicts = next;
      if (changed) {
        actionStatus.textContent = "";
        renderRecords();
      }
      return conflicts.size > 0;
    };
    window.addEventListener("storage", (event) => {
      if (trips.observe(event, events)) checkConflicts();
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) checkConflicts();
    });
    element("feed-copy").addEventListener("click", () => {
      if (!selected || !isHttp) return;
      void (async () => {
        try {
          await navigator.clipboard.writeText(url.value);
          actionStatus.textContent =
            "已复制订阅地址。请在日历应用中添加网址订阅。";
        } catch {
          url.focus();
          url.select();
          actionStatus.textContent =
            "浏览器未允许自动复制。地址已选中，可手动复制。";
        }
      })();
    });
    download.addEventListener("click", () => {
      // 标签页之间的存储通知可能还在排队，生成文件前再读取一次。
      if (!selected || checkConflicts()) return;
      const blob = new Blob(
        [buildSubscriptionIcs(selected, state, revisions)],
        {
          type: "text/calendar;charset=utf-8",
        },
      );
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = selected.path.split("/").at(-1) ?? "idol-calendar.ics";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      actionStatus.textContent =
        "已请求下载 ICS 文件。手动导入不会自动跟随以后修订。";
    });
    restore();
    watchEventClock(events, refreshCount);
    element("feeds-workspace").hidden = false;
  } catch {
    status.hidden = false;
    element("feeds-workspace").hidden = true;
    status.textContent =
      "订阅资料读取失败，请刷新重试。当前不能生成可靠日历；仍可到演出页查看来源。";
  }
}
start();
