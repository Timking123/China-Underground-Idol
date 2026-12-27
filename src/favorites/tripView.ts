import { checkedVerificationIndex } from "../city/eventPresentation";
import {
  transferBetween,
  transferLinks,
  tripCard,
  tripOutput,
} from "./tripShare";
import { appendEventNotes, eventTiming } from "../city/views";
import type { EventRecord } from "../events/model";
import {
  eventNotePreview,
  preferredEventSource,
  watchEventClock,
} from "../events/facts";
import {
  eventFieldLabel,
  SOURCE_ROLE_LABELS,
  VERIFICATION_LABELS,
  type EventVerificationRecord,
} from "../events/verification";
import { eventUrl, eventWindowNotice } from "../discover/model";
import { element, link, required } from "../groups/dom";
import type { PreferenceStore } from "../preferences/model";
import { MAX_TRIP_BYTES, parseTrips } from "../preferences/trips";
import {
  downloadTrips,
  editTrip,
  tripPending,
  getTripStore,
  mountTripButtons,
  tripStorageMessage,
  withTripNotice,
} from "./trip";
import {
  inactiveWarning,
  reviewTrips,
  statusText,
  tripGroups,
  type TripReview,
} from "./tripPlan";

let checkedTime: Intl.DateTimeFormat | undefined;
function formatCheckedTime(timestamp: string) {
  checkedTime ??= new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return checkedTime.format(new Date(timestamp));
}

function sourceLink(source: EventRecord["sources"][number] | undefined) {
  if (!source) return element("span", "来源待核");
  return link(SOURCE_ROLE_LABELS[source.kind] + "原文 ↗", source.url, true);
}

function summaryText(value: string, other: string) {
  const chars = [...value];
  if (chars.length <= 96) return value;
  const compare = [...other];
  let index = 0;
  while (index < chars.length && chars[index] === compare[index]) index++;
  const start = Math.max(0, index - 32);
  return (
    (start ? "…" : "") +
    chars.slice(start, start + 96).join("") +
    (start + 96 < chars.length ? "…" : "")
  );
}

function previousWarning(saved: TripReview["saved"]) {
  return saved.status === "cancelled" || saved.status === "postponed"
    ? "上次确认" + statusText[saved.status]
    : "请勿按原安排出发";
}

function importantChanges(rows: TripReview[]) {
  const block = element("section", "", "trip-priority");
  const heading = rows.some(
    (row) => row.scheduleWarning || !row.event || inactiveWarning(row.event),
  )
    ? "行程变更提醒"
    : "出发前先核对";
  block.append(element("h3", heading + " · " + rows.length + " 场"));
  const list = element("ul");
  for (const { event, saved, changes, outdated, scheduleWarning } of rows) {
    const item = element("li");
    const title = event?.title ?? saved.title;
    const anchor = link("", "#trip-" + saved.id);
    const summary = element("div");
    const inactive = inactiveWarning(event);
    const warning = inactive ?? scheduleWarning;
    if (warning) summary.append(element("strong", warning, "trip-warning"));
    if (!event)
      summary.append(
        element(
          "strong",
          outdated
            ? "资料版本待核 · " + previousWarning(saved)
            : "当前资料无法核实",
        ),
      );
    const important = changes.filter((change) => change.risk <= 1);
    // 失效场次的原始时刻仅在卡内作记录对照，不在重点区指向一个看似可用的新时段。
    const top = inactive
      ? []
      : important.length
        ? important
        : changes.slice(0, 1);
    for (const change of top)
      summary.append(
        element(
          "strong",
          change.label +
            " · " +
            summaryText(change.before, change.after) +
            " → " +
            summaryText(change.after, change.before),
        ),
      );
    if (inactive) summary.append(element("span", "查看变更记录"));
    else if (changes.length > top.length)
      summary.append(
        element("span", "另有 " + (changes.length - top.length) + " 项变化"),
      );
    anchor.append(
      summary,
      element(
        "span",
        outdated ? title : (event?.date ?? saved.date) + "  " + title,
      ),
    );
    item.append(anchor);
    list.append(item);
  }
  block.append(list);
  return block;
}

function scheduleText(slot: Pick<EventRecord, "date" | "startsAt" | "endsAt">) {
  return (
    slot.date +
    " · 开演 " +
    (slot.startsAt ?? "待核") +
    " · 结束 " +
    (slot.endsAt ?? "未知")
  );
}

function showTimes(
  body: HTMLElement,
  event: EventRecord,
  verification?: EventVerificationRecord,
) {
  const field = (
    key: "opensAt" | "startsAt" | "endsAt" | "venue" | "address",
  ) => eventFieldLabel(event, verification, key);
  const times = element("dl", "", "trip-times");
  for (const [label, key] of [
    ["入场", "opensAt"],
    ["开演", "startsAt"],
    ["结束", "endsAt"],
  ] as const) {
    const item = element("div");
    item.append(element("dt", label), element("dd", field(key)));
    times.append(item);
  }
  body.append(
    times,
    element(
      "p",
      (event.city ??
        (event.province ? event.province + "，城市待核" : "城市待核")) +
        " · " +
        field("venue"),
      "trip-venue",
    ),
    element("p", "地址 · " + field("address")),
  );
  if (!event.startsAt) body.append(element("p", "请勿按入场时间推算开演。"));
  if (event.status === "unconfirmed")
    body.append(element("p", "安排待确认，暂不参与时段比较。"));
}

export function renderTrip(
  row: TripReview,
  now: Date,
  verification?: EventVerificationRecord,
  rescheduled?: EventRecord,
) {
  const { event, saved, changes, conflicts } = row;
  const item = element("li", "", "trip-item");
  item.id = "trip-" + saved.id;
  item.tabIndex = -1;
  const date = element("time", event?.date ?? saved.date);
  date.dateTime = date.textContent!;
  const meta = element("div", "", "trip-meta");
  const body = element("div", "", "trip-body");
  const actions = element("div", "", "trip-actions");
  const title = element("h4");
  if (!row.outdated) meta.append(date);
  body.append(title);
  if (event) {
    const inactive = inactiveWarning(event);
    const { notice, status = statusText[event.status] } = eventTiming(
      event,
      now,
      verification,
    );
    meta.append(element("span", status));
    title.append(link(event.title, eventUrl(event)));
    if (inactive) {
      meta.prepend(element("span", "原定日期"));
      body.append(element("p", inactive, "trip-warning"));
    } else {
      if (row.scheduleWarning) {
        body.append(
          element("p", row.scheduleWarning, "trip-warning"),
          element("p", "上次记录（已失效） · " + scheduleText(saved)),
          element(
            "p",
            "更正后" +
              (row.historical ? "（仅供回查）" : "") +
              " · " +
              scheduleText(event),
          ),
        );
      }
      if (notice) body.append(element("p", notice, "trip-warning"));
      else if (row.group === "pending" && !event.startsAt)
        body.append(element("p", "开演时间未知，无法确定是否在 48 小时内。"));
      showTimes(body, event, verification);
    }
    // 说明变动时由下方对照给出全文，确认后继续显示当前版本。
    if (saved.notes === event.notes) appendEventNotes(body, event);
    if (conflicts.length) {
      body.append(element("p", conflicts[0], "trip-warning"));
      if (conflicts.length > 1) {
        const more = element("details");
        more.dataset.tripSection = "conflicts";
        more.append(
          element(
            "summary",
            "另有 " + (conflicts.length - 1) + " 场同日演出需核对",
          ),
        );
        for (const text of conflicts.slice(1))
          more.append(element("p", text, "trip-warning"));
        body.append(more);
      }
    }
    if (changes.length) {
      const diff = element("div", "", "trip-diff");
      diff.append(
        element(
          "strong",
          inactive
            ? "变更记录（原安排已失效）"
            : row.historical
              ? "上次记录 → 更正后记录"
              : "上次记录 → 当前安排",
        ),
      );
      for (const change of changes) {
        const line = element("p");
        line.append(
          element("b", change.label + " "),
          element("span", change.before),
          " → ",
          element("strong", change.after),
        );
        if (
          change.label.startsWith("公开说明") &&
          (eventNotePreview(change.before) !== null ||
            eventNotePreview(change.after) !== null)
        ) {
          const more = element("details", "", "event-notes-detail");
          line.style.whiteSpace = "pre-wrap";
          line.style.overflowWrap = "anywhere";
          more.append(
            element("summary", change.label + " · 查看变更前后全文"),
            line,
          );
          diff.append(more);
        } else diff.append(line);
      }
      if (!row.historical || inactive) {
        const confirm = element("button", "已查看，确认变化");
        confirm.type = "button";
        confirm.dataset.confirmTrip = event.id;
        confirm.setAttribute("aria-label", "已查看，确认变化 · " + event.title);
        confirm.addEventListener("click", () => {
          const report = window.idolTripState?.report?.(
            event.id,
            "确认",
            event.title,
          );
          editTrip(() => {
            const store = getTripStore();
            const result = withTripNotice(() => store.confirm(saved, event));
            const status = required("trip-status");
            const explain = !result.ok || store.mode() !== "persistent";
            const message =
              result.message + (explain ? " " + tripStorageMessage(store) : "");
            if (report) report(message, result.ok);
            else status.textContent = message;
            if (explain) status.scrollIntoView({ block: "nearest" });
          }, report);
        });
        diff.append(confirm);
      }
      body.append(diff);
    }
    body.append(
      element(
        "p",
        verification
          ? (verification.verifiedAt
              ? "原文核验 " +
                formatCheckedTime(verification.verifiedAt) +
                "（" +
                VERIFICATION_LABELS[verification.outcome] +
                "）"
              : "原文尚未核实") +
              " · 最近检查 " +
              formatCheckedTime(verification.checkedAt)
          : "暂无匹配的核对记录",
        "trip-check",
      ),
    );
    const primary = preferredEventSource(event);
    const others = event.sources.filter(
      (source) => source.url !== primary?.url,
    );
    actions.append(sourceLink(primary), link("演出详情", eventUrl(event)));
    if (others.length) {
      const more = element("details");
      more.dataset.tripSection = "sources";
      more.append(element("summary", "其他出处（" + others.length + "）"));
      const list = element("ul");
      for (const source of others) {
        const row = element("li");
        row.append(
          link(
            SOURCE_ROLE_LABELS[source.kind] + " · " + source.label + " ↗",
            source.url,
            true,
          ),
        );
        list.append(row);
      }
      more.append(list);
      actions.append(more);
    }
  } else {
    meta.prepend(element("span", row.outdated ? "版本待核" : "上次记录"));
    title.textContent = saved.title;
    body.append(
      element(
        "p",
        row.outdated
          ? (saved.dataTime === null
              ? "旧清单未记录资料时间，无法确认后续安排。"
              : "本页资料较旧或版本冲突。") +
              previousWarning(saved) +
              (rescheduled
                ? "，请先核对重新定档的原文。"
                : "，请核对最新公告。")
          : "当前资料无法读取或已撤下。请另查公告，不能据此认定取消。",
        "trip-warning",
      ),
    );
    if (rescheduled) {
      const review = element("details");
      review.dataset.tripSection = "rescheduled";
      const upgrade = element("button", "我已核实重新定档，更新旧记录");
      upgrade.type = "button";
      upgrade.dataset.upgradeTrip = saved.id;
      upgrade.setAttribute(
        "aria-label",
        upgrade.textContent + " · " + rescheduled.title,
      );
      upgrade.addEventListener("click", () => {
        const report = window.idolTripState?.report?.(
          saved.id,
          "升级",
          rescheduled.title,
        );
        editTrip(() => {
          const store = getTripStore();
          const result = withTripNotice(() =>
            store.upgradeLegacy(saved, rescheduled),
          );
          const status = required("trip-status");
          const message =
            result.message +
            (store.mode() === "persistent"
              ? ""
              : " " + tripStorageMessage(store));
          if (report) report(message, result.ok);
          else status.textContent = message;
          status.scrollIntoView({ block: "nearest" });
        }, report);
      });
      review.append(
        element("summary", "核对重新定档的公告"),
        element(
          "p",
          "旧版延期记录 · " + saved.date + "。仅在确认原文晚于延期公告后更新。",
        ),
        element(
          "p",
          "本页待核对 · " +
            scheduleText(rescheduled) +
            " · " +
            (rescheduled.venue ?? "场馆待核"),
        ),
      );
      const { notice } = eventTiming(rescheduled, now, verification);
      if (notice) review.append(element("p", notice, "trip-warning"));
      review.append(sourceLink(preferredEventSource(rescheduled)), upgrade);
      body.append(review);
    }
    if (row.outdated) {
      const refresh = element("button", "刷新核对");
      refresh.type = "button";
      refresh.addEventListener("click", () => location.reload());
      actions.append(refresh);
    }
  }
  const remove = element("button", "取消准备去");
  remove.type = "button";
  remove.dataset.tripId = saved.id;
  actions.append(remove);
  body.append(actions);
  item.append(meta, body);
  return item;
}

/** 同一链接可能出现在多场、标题和详情中。先恢复各场独立的折叠区，再返回原控件。 */
function rememberTripReading(board: HTMLElement) {
  const key = (node: Element) => {
    const section = node.closest("details");
    return JSON.stringify([
      node.closest(".trip-item")?.id,
      node.id,
      section ? (section.dataset.tripSection ?? "notes") : null,
      node.tagName,
      node.getAttribute("href"),
      !!node.closest("h4"),
      node.getAttribute("data-trip-id"),
      node.getAttribute("data-confirm-trip"),
      node.getAttribute("data-upgrade-trip"),
    ]);
  };
  const opened = new Set(
    Array.from(board.querySelectorAll("details[open]"), key),
  );
  const active = document.activeElement;
  const focused = active && board.contains(active) ? key(active) : null;
  const cardId = focused ? active?.closest(".trip-item")?.id : undefined;
  return () => {
    if (opened.size)
      for (const section of board.querySelectorAll("details"))
        if (opened.has(key(section))) section.open = true;
    if (!focused) return;
    const card = cardId ? document.getElementById(cardId) : null;
    const target = Array.from(
      (card ?? board).querySelectorAll<HTMLElement>(
        "a[href],summary,button,textarea",
      ),
    ).find(
      (node) =>
        key(node) === focused &&
        !node.closest("[hidden],details:not([open]) > :not(summary)"),
    );
    (target ?? card ?? required("trip-title")).focus({ preventScroll: true });
  };
}

export function mountTripReview(
  events: readonly EventRecord[] | null,
  preferences: PreferenceStore,
): void {
  const store = getTripStore();
  const board = required("trip-board");
  // 打印时连同父级的导航和关注栏一起排除，兼容没有 :has() 的浏览器。
  board.ownerDocument?.body.classList.add("trip-page");
  const backup = required<HTMLButtonElement>("trip-export");
  const restore = required<HTMLInputElement>("trip-import");
  const feedback = required("trip-backup-status");
  const emptyBackup = "本机清单已同步，当前「准备去」为空，未下载备份。";
  const emptyOutput = "行程已变化，当前没有可输出的场次。";
  const panel = required<HTMLDetailsElement>("trip-backup");
  // 同批操作按场次和意图区分。拒锁回调晚于目标达成时，不能撤销已经给出的成功回执。
  const results = new Map<
    string,
    {
      id: string;
      kind: string;
      label: string;
      text: string;
      ok?: boolean;
      retired?: boolean;
    }
  >();
  let restoring = false;
  let foldedResult = "";
  const changedOutput = "行程已变化，请重新核对后再复制、分享或打印。";
  let pendingNotice = "";
  function resetResults() {
    results.clear();
    foldedResult = pendingNotice = "";
  }
  function announce() {
    const status = required("trip-status");
    const lines = Array.from(results.values())
      .filter((item) => item.text)
      .map((item) =>
        results.size > 1 ? item.label + " · " + item.text : item.text,
      );
    const text = [...lines, foldedResult, pendingNotice]
      .filter(Boolean)
      .join(" ");
    if (status.textContent !== text) status.textContent = text;
  }
  window.idolTripState!.report = (id, kind, title) => {
    if (!tripPending()) resetResults();
    const key = kind + "/" + id;
    let item = results.get(key);
    if (!item || item.retired) {
      item = { id, kind, label: kind + "「" + title + "」", text: "" };
      results.set(key, item);
    }
    return (text, ok) => {
      if (
        results.get(key) !== item ||
        (ok === undefined && (item.ok !== undefined || item.retired))
      )
        return;
      if (ok && item.ok && kind === "移除") return;
      // 同一确认按钮再次真正执行，沿用仓库的版本保护结果，不重播旧的预览提醒。
      if (ok === false && item.ok && results.size === 1) pendingNotice = "";
      item.ok = ok;
      item.text = text;
      announce();
    };
  };
  // 行程操作合并成一次播报。跨页刷新和另有回执区的备份恢复直接提示。
  function outputNotice(message: string) {
    const reviewing = window.idolTripState?.reviewing;
    if (!tripPending() && !restoring && !reviewing) resetResults();
    if (message) pendingNotice = message;
    if (!restoring && !reviewing) announce();
  }
  let stopOriginalClock: (() => void) | undefined;
  // 仅旧版延期复核和备份恢复需要按编号查原主档。
  let index: Map<string, EventRecord> | undefined;
  const knownEvents = () =>
    (index ??= new Map(events?.map((event) => [event.id, event])));
  let lastView: string | undefined;
  function render() {
    const { trips, mode } = store.read();
    const now = new Date();
    const followed = preferences.read().group;
    // 清单暂无条目时也要核对尚未送达的跨页变化，只省去分组和建立索引。
    const stale = store.conflicts(events ?? []);
    const { rows: reviewed, priority } = trips.length
      ? reviewTrips(trips, events ?? [], followed, now, store.dataTime, stale)
      : { rows: [], priority: [] };
    // 仅调整展示分组。开演点后仍保留时段冲突、改期提醒和用户主动操作，不再列作临近开演。
    const rows = reviewed.map((row) =>
      row.group === "soon" && row.event && eventWindowNotice(row.event, now)
        ? { ...row, group: "pending" as const }
        : row,
    );
    const rescheduled = new Map<string, EventRecord>();
    for (const row of rows) {
      if (!row.outdated) continue;
      const current = knownEvents().get(row.saved.id);
      if (current && store.canUpgradeLegacy(row.saved, current, now))
        rescheduled.set(row.saved.id, current);
    }
    // 主档在本页内固定。其他场次跨过边界时，保留当前节点、焦点和读屏位置。
    const view = JSON.stringify([
      mode,
      followed,
      rows.map((row) => [
        row.saved,
        row.group,
        row.historical,
        row.outdated,
        rescheduled.has(row.saved.id),
        rescheduled.has(row.saved.id) &&
          !!eventTiming(rescheduled.get(row.saved.id)!, now).notice,
        row.scheduleWarning,
        row.event && !!eventTiming(row.event, now).notice,
      ]),
    ]);
    if (view === lastView) return;
    // 保留已经达成过的事实。即使另一标签又导入旧记录，前一笔拒锁也不能复活。
    if (tripPending())
      for (const item of results.values()) {
        if (item.retired) continue;
        if (
          !store.has(item.id) ||
          (item.kind === "确认" &&
            !rows.some(
              (row) => row.saved.id === item.id && row.changes.length,
            )) ||
          (item.kind === "升级" && !rescheduled.has(item.id))
        ) {
          item.retired = true;
          if (item.ok === undefined) item.text = "";
        }
      }
    const restoreReading = rememberTripReading(board);
    const previous =
      board.querySelector<HTMLTextAreaElement>("#trip-output-text");
    const expanded = previous?.parentElement?.hidden === false;
    const readingOutput =
      expanded || document.activeElement?.closest(".trip-output");
    // 主档时钟只认识更正后的时间。旧时段有明确终点时，提醒要在该点自动退出。
    // 原结束未知时由页面已有的北京时间跨日刷新处理，不补造旧开演时刻。
    stopOriginalClock?.();
    const originalEnds = priority.flatMap(
      ({ event, saved, scheduleWarning }) =>
        event && scheduleWarning && saved.endsAt
          ? [
              {
                ...event,
                date: saved.date,
                startsAt: null,
                endsAt: saved.endsAt,
              },
            ]
          : [],
    );
    stopOriginalClock = originalEnds.length
      ? watchEventClock(originalEnds, render)
      : undefined;
    required("trip-count").textContent = trips.length + " 场";
    let notice = "";
    const storage = required("trip-storage");
    storage.textContent = tripStorageMessage(store, !trips.length);
    storage.classList.toggle("trip-warning", mode !== "persistent");
    backup.disabled = !trips.length || tripPending();
    if (trips.length && feedback.textContent === emptyBackup)
      feedback.textContent = "";
    restore.disabled = !events || tripPending();
    board.replaceChildren();
    if (!events)
      board.append(
        element(
          "p",
          "演出主档暂不可用，已保留清单。请稍后重试恢复和复核。",
          "trip-warning",
        ),
      );
    if (priority.length) board.append(importantChanges(priority));
    if (!rows.length) {
      if (readingOutput) notice = emptyOutput;
      board.append(
        element(
          "p",
          "在演出旁点「准备去」，下次来这里核对改期、改场和阵容变化。关注团体不会自动加入行程。",
          "trip-empty",
        ),
      );
    } else {
      const verification = events
        ? checkedVerificationIndex(events)
        : new Map<string, EventVerificationRecord>();
      // 跨页通知和时钟可能尚未送达。列表在点击时发生变化，就先让用户重新确认内容。
      const current = () => {
        if (tripPending()) {
          // 拒绝旧预览和换场链接时，保留本批已经完成的回执。
          if (!required("trip-status").textContent) showSaving();
          return false;
        }
        const before = lastView;
        store.sync();
        render();
        if (lastView === view) return true;
        const status = required("trip-status");
        // 本次同步可能已给出更具体的预览提醒。旧控件触发时不能沿用上次回执。
        if (before === lastView || !status.textContent)
          status.textContent = "行程已变化，请核对后重新操作。";
        status.scrollIntoView({ block: "nearest" });
        return false;
      };
      const transfers = new Map<
        string,
        NonNullable<ReturnType<typeof transferBetween>>
      >();
      for (let i = 1; i < rows.length; i++) {
        const transfer = transferBetween(
          rows[i - 1],
          rows[i],
          verification,
          now,
        );
        if (transfer) transfers.set(rows[i - 1].saved.id, transfer);
      }
      const output = tripCard(rows, verification, now);
      const controls = tripOutput(output, current, expanded);
      board.append(controls);
      // 同批操作或跨页同步可能先清空再恢复可分享场次。只播报当前输出状态。
      if (output.items.length && pendingNotice === emptyOutput)
        notice = changedOutput;
      if (previous && readingOutput) {
        if (!output.items.length) notice = emptyOutput;
        else if (previous.value !== output.text) {
          notice = changedOutput;
        } else if (expanded) {
          const next = controls.querySelector("textarea");
          if (next) {
            next.setSelectionRange(
              previous.selectionStart,
              previous.selectionEnd,
            );
            next.scrollTop = previous.scrollTop;
          }
        }
      }
      board.append(
        element(
          "p",
          "北京时间 UTC+8 · 仅比较整场时间，未计交通。下载的日历不会自动更新，订阅也可能延迟。",
          "trip-note",
        ),
      );
      for (const [group, name] of Object.entries(tripGroups)) {
        const items = rows.filter((row) => row.group === group);
        if (!items.length) continue;
        const section = element("section", "", "trip-group");
        section.dataset.tripGroup = group;
        section.append(element("h3", name + " · " + items.length));
        if (group === "ended")
          section.append(
            element("p", "按日期或已知结束时间归档，不代表实际举办。"),
          );
        const list = element("ul");
        for (const row of group === "ended" ? items.reverse() : items) {
          const card = renderTrip(
            row,
            now,
            verification.get(row.saved.id),
            rescheduled.get(row.saved.id),
          );
          const transfer = transfers.get(row.saved.id);
          if (transfer)
            card
              .querySelector(".trip-body")
              ?.append(transferLinks(transfer, current));
          list.append(card);
        }
        section.append(list);
        board.append(section);
      }
    }
    outputNotice(notice);
    mountTripButtons(board, events ?? []);
    board.setAttribute("aria-busy", "false");
    if (tripPending()) busy(true);
    lastView = view;
    restoreReading();
  }
  required("trip-backup-link").addEventListener("click", () => {
    panel.open = true;
  });
  backup.addEventListener("click", () => {
    if (tripPending()) return;
    const raw = store.backupForDownload();
    if (raw === null) {
      feedback.textContent = emptyBackup;
      feedback.scrollIntoView({ block: "nearest" });
      return;
    }
    // 复用下载器，但不再读盘，以免在检查之后又取到另一份清单。
    downloadTrips({ ...store, backup: () => raw });
  });
  const preview = element("div", "", "trip-preview");
  preview.hidden = true;
  feedback.before(preview);
  // 只有清单变更确实完成，才允许把它作为新的快照导出或继续恢复。
  const saving = "正在保存行程，请稍候。";
  // 展开的备份面板已有自己的实时回执区，行程区只补面板不可见时的提示。
  function backupProgressVisible() {
    return restoring && panel.open;
  }
  function showSaving() {
    const status = required("trip-status");
    if (!backupProgressVisible() && status.textContent !== saving)
      status.textContent = saving;
  }
  let waiting = false;
  let suspendedPaper: { paper: HTMLElement; lines: Element[] } | undefined;
  function busy(value: boolean, error?: string) {
    backup.disabled = value || !store.read().trips.length;
    restore.disabled = value || !events;
    for (const button of board.querySelectorAll<HTMLButtonElement>("button")) {
      if (button.id?.startsWith("trip-output-")) button.disabled = value;
    }
    const text = board.querySelector<HTMLTextAreaElement>("#trip-output-text");
    if (text) text.disabled = value;
    for (const button of preview.querySelectorAll("button"))
      button.disabled = value;
    // 系统打印不经过页面按钮。换下旧正文，重绘后只恢复最后一份有效内容。
    const paper = board.querySelector<HTMLElement>(".trip-paper");
    if (value && paper && paper !== suspendedPaper?.paper) {
      suspendedPaper = { paper, lines: Array.from(paper.children) };
      paper.textContent = "行程正在保存，请稍后重新打印。";
    } else if (!value && suspendedPaper) {
      if (paper === suspendedPaper.paper)
        paper.replaceChildren(...suspendedPaper.lines);
      suspendedPaper = undefined;
    }
    // 所有回执都已播报后只清理本批记录，避免下一次从关注列表操作时带回旧提示。
    const status = required("trip-status");
    if (error) {
      status.textContent = [error, pendingNotice].filter(Boolean).join(" ");
    } else if (value && (!waiting || !status.textContent)) showSaving();
    else if (!value && status.textContent === saving) status.textContent = "";
    if (!value) resetResults();
    waiting = value;
  }
  window.idolTripState!.busy = busy;
  let pendingRead = 0;
  function dismiss() {
    preview.hidden = true;
    preview.replaceChildren();
  }
  async function previewBackup() {
    if (!events || tripPending()) {
      restore.value = "";
      return;
    }
    const file = restore.files?.[0];
    restore.value = "";
    if (!file) return;
    const readId = ++pendingRead;
    dismiss();
    feedback.textContent = "";
    if (file.size > MAX_TRIP_BYTES) {
      feedback.textContent = "文件超过 1 MB，清单未更改。";
      return;
    }
    let raw: string;
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      );
    } catch {
      if (readId !== pendingRead) return;
      if (tripPending()) {
        feedback.textContent = "行程正在保存，请在保存完成后重新选择备份。";
        return;
      }
      feedback.textContent = "无法读取 UTF-8 备份文件，清单未更改。";
      return;
    }
    if (readId !== pendingRead) return;
    if (tripPending()) {
      feedback.textContent = "行程正在保存，请在保存完成后重新选择备份。";
      return;
    }
    const entries = parseTrips(raw);
    if (!entries?.length) {
      feedback.textContent = "备份格式、版本或内容无效，清单未更改。";
      return;
    }
    store.refresh();
    const known = knownEvents();
    const { eligible, blocked } = store.restoreCandidates(entries, known);
    const legacyIds = new Set(
      store.legacyCandidates(blocked, known).map((entry) => entry.id),
    );
    const previewIds = new Set(eligible.map((entry) => entry.id));
    const unknown = eligible.filter((entry) => !known.has(entry.id));
    const available = eligible.length - unknown.length;
    if (!eligible.length && !blocked.length) {
      feedback.textContent = "这些场次已在清单中，保留本机记录。";
      return;
    }
    preview.append(
      element("strong", "恢复预览"),
      element(
        "p",
        "可核对 " +
          available +
          " 场 · 未收录 " +
          unknown.length +
          " 场 · 本机已有 " +
          (entries.length - eligible.length - blocked.length) +
          " 场。已有记录不会覆盖。",
      ),
    );
    if (blocked.length) {
      preview.append(
        element(
          "p",
          blocked.length +
            " 场版本冲突，不能直接恢复为出发行程。请保留原备份，刷新后核对最新安排。",
          "trip-warning",
        ),
      );
      const list = element("ul");
      for (const trip of blocked)
        list.append(
          element(
            "li",
            trip.title +
              "（" +
              trip.id +
              "）" +
              (legacyIds.has(trip.id) ? " · 可保留延期记录待核对" : ""),
          ),
        );
      preview.append(list);
    }
    if (unknown.length) {
      preview.append(
        element(
          "p",
          "未收录的场次只保留上次记录，单列为待核实，不参与行程比较。若只恢复已收录的场次，请保留原文件。",
        ),
      );
      const list = element("ul");
      for (const trip of unknown)
        list.append(
          element("li", trip.date + " · " + trip.title + "（" + trip.id + "）"),
        );
      preview.append(list);
    }
    function action(
      label: string,
      selection: "all" | "known" | "legacy" | "cancel",
    ) {
      const button = element("button", label);
      button.type = "button";
      button.dataset.tripRestore = selection;
      button.addEventListener("click", () => {
        if (tripPending() || readId !== pendingRead || preview.hidden) return;
        if (selection === "cancel")
          feedback.textContent = eligible.length
            ? "已取消恢复，清单未更改。"
            : "版本冲突，清单未更改。请保留原备份，刷新后核对。";
        else {
          resetResults();
          restoring = true;
          feedback.textContent = saving;
          const finish = (message: string) => {
            restoring = false;
            if (readId !== pendingRead) return;
            feedback.textContent = message;
            if (!panel.open) foldedResult = "备份恢复 · " + message;
            announce();
          };
          editTrip(() => {
            const result = store.restore(
              raw,
              known,
              selection,
              selection === "legacy" ? legacyIds : previewIds,
            );
            finish(result.message + " " + tripStorageMessage(store));
          }, finish);
        }
        dismiss();
        if (restore.disabled) {
          feedback.setAttribute("tabindex", "-1");
          feedback.focus?.({ preventScroll: true });
        } else restore.focus({ preventScroll: true });
      });
      preview.append(button);
    }
    if (eligible.length) {
      action(
        blocked.length
          ? "恢复其余 " + eligible.length + " 场"
          : unknown.length
            ? "全部恢复，未收录场次待核"
            : "确认恢复",
        "all",
      );
      if (unknown.length && available)
        action(
          blocked.length
            ? "仅恢复可核对的 " + available + " 场"
            : "仅恢复已收录的场次",
          "known",
        );
    }
    if (legacyIds.size)
      action("仅保留 " + legacyIds.size + " 场旧版延期记录待核对", "legacy");
    action(eligible.length || legacyIds.size ? "取消" : "关闭", "cancel");
    preview.hidden = false;
    preview.querySelector("button")?.focus();
  }
  restore.addEventListener("change", previewBackup);
  // 旧缓存页可能在脚本接管前就选好了备份，只补预览，仍由本人确认恢复。
  if (restore.files?.length) void previewBackup();
  store.subscribe(render);
  preferences.subscribe(render);
  window.addEventListener("beforeprint", () => {
    store.sync();
    render();
  });
  render();
}
