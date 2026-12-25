import verificationInput from "../../data/event-verifications.v1.json";
import type { EventRecord } from "../events/model";
import {
  eventFieldLabel,
  SOURCE_ROLE_LABELS,
  VERIFICATION_LABELS,
  validateEventVerificationDataset,
  type EventVerificationRecord,
} from "../events/verification";
import { eventUrl } from "../discover/model";
import { element, link, required } from "../groups/dom";
import type { PreferenceStore } from "../preferences/model";
import { MAX_TRIP_BYTES } from "../preferences/trips";
import {
  downloadTrips,
  getTripStore,
  mountTripButtons,
  tripStorageMessage,
} from "./trip";
import {
  reviewTrips,
  statusText,
  tripGroups,
  type TripReview,
} from "./tripPlan";

const checkedTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function sourceLink(event: EventRecord) {
  const source =
    event.sources.find(
      (s) => s.kind === "organizer" || s.kind === "official",
    ) ?? event.sources[0];
  return link(SOURCE_ROLE_LABELS[source.kind] + "原文 ↗", source.url, true);
}

function importantChanges(rows: TripReview[]) {
  const block = element("section", "", "trip-priority");
  block.append(element("h3", "出发前先核对 · " + rows.length + " 场"));
  const list = element("ul");
  for (const { event, saved, changes } of rows) {
    const item = element("li");
    const title = event?.title ?? saved.title;
    const anchor = link("", "#trip-" + saved.id);
    const summary = element("div");
    if (!event) summary.append(element("strong", "当前资料无法核实"));
    const important = changes.filter((change) => change.risk <= 1);
    const top = important.length ? important : changes.slice(0, 1);
    for (const change of top)
      summary.append(
        element(
          "strong",
          change.label + " · " + change.before + " → " + change.after,
        ),
      );
    if (changes.length > top.length)
      summary.append(
        element("span", "另有 " + (changes.length - top.length) + " 项变化"),
      );
    anchor.append(
      summary,
      element("span", (event?.date ?? saved.date) + "  " + title),
    );
    item.append(anchor);
    list.append(item);
  }
  block.append(list);
  return block;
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

function renderTrip(row: TripReview, verification?: EventVerificationRecord) {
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
  meta.append(date);
  body.append(title);
  if (event) {
    const inactive =
      event.status === "cancelled" || event.status === "postponed";
    meta.append(element("span", statusText[event.status]));
    title.append(link(event.title, eventUrl(event)));
    if (inactive) {
      meta.prepend(element("span", "原定日期"));
      body.append(
        element("p", "请勿按原安排出发，详情以最新公告为准。", "trip-warning"),
      );
    } else {
      showTimes(body, event, verification);
      if (row.group === "pending")
        body.append(element("p", "开演时间未知，无法确定是否在 48 小时内。"));
    }
    if (conflicts.length) {
      body.append(element("p", conflicts[0], "trip-warning"));
      if (conflicts.length > 1) {
        const more = element("details");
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
      diff.append(element("strong", "上次记录 → 当前安排"));
      for (const change of changes) {
        const line = element("p");
        line.append(
          element("b", change.label + " "),
          element("span", change.before),
          " → ",
          element("strong", change.after),
        );
        diff.append(line);
      }
      const confirm = element("button", "已查看，确认变化");
      confirm.type = "button";
      confirm.dataset.confirmTrip = event.id;
      confirm.setAttribute("aria-label", "已查看，确认变化 · " + event.title);
      confirm.addEventListener("click", () => {
        const store = getTripStore();
        const result = store.confirm(saved, event);
        const status = required("trip-status");
        status.textContent = result.message;
        if (!result.ok || store.mode() !== "persistent") {
          status.textContent += " " + tripStorageMessage(store);
          status.scrollIntoView({ block: "nearest" });
        }
      });
      diff.append(confirm);
      body.append(diff);
    }
    body.append(
      element(
        "p",
        verification
          ? VERIFICATION_LABELS[verification.outcome] +
              " · 最近核对 " +
              checkedTime.format(new Date(verification.checkedAt))
          : "暂无匹配的核对记录",
        "trip-check",
      ),
    );
    actions.append(sourceLink(event), link("演出详情", eventUrl(event)));
  } else {
    meta.prepend(element("span", "上次记录"));
    title.textContent = saved.title;
    body.append(
      element(
        "p",
        "当前资料无法读取或已撤下。请另查公告，不能据此认定取消。",
        "trip-warning",
      ),
    );
  }
  const remove = element("button", "取消准备去");
  remove.type = "button";
  remove.dataset.tripId = saved.id;
  actions.append(remove);
  body.append(actions);
  item.append(meta, body);
  return item;
}

export function mountTripReview(
  events: readonly EventRecord[] | null,
  preferences: PreferenceStore,
): void {
  const store = getTripStore();
  const board = required("trip-board");
  const backup = required<HTMLButtonElement>("trip-export");
  const restore = required<HTMLInputElement>("trip-import");
  const feedback = required("trip-backup-status");
  let verification: Map<string, EventVerificationRecord> | undefined;
  const known = new Set(events?.map((event) => event.id));
  let lastReview = 0;
  function render() {
    const focused = board.contains(document.activeElement)
      ? document.activeElement?.closest<HTMLElement>(".trip-item")?.id
      : undefined;
    const { trips, mode } = store.read();
    const now = new Date();
    lastReview = now.getTime();
    const { rows, priority } = reviewTrips(
      trips,
      events ?? [],
      preferences.read().group,
      now,
    );
    required("trip-count").textContent = trips.length + " 场";
    required("trip-status").textContent = "";
    feedback.textContent = "";
    const storage = required("trip-storage");
    storage.textContent = tripStorageMessage(store);
    storage.classList.toggle("trip-warning", mode !== "persistent");
    backup.disabled = !trips.length;
    restore.disabled = !events;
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
      board.append(
        element(
          "p",
          "在演出旁点「准备去」，下次来这里核对改期、改场和阵容变化。关注团体不会自动加入行程。",
          "trip-empty",
        ),
      );
    } else {
      if (!verification) {
        const checked = events
          ? validateEventVerificationDataset(verificationInput, events)
          : null;
        verification = new Map(
          checked?.valid ? checked.data.records.map((r) => [r.eventId, r]) : [],
        );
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
        for (const row of group === "ended" ? items.reverse() : items)
          list.append(renderTrip(row, verification.get(row.saved.id)));
        section.append(list);
        board.append(section);
      }
    }
    mountTripButtons(board, events ?? []);
    board.setAttribute("aria-busy", "false");
    if (focused)
      (document.getElementById(focused) ?? required("trip-title")).focus({
        preventScroll: true,
      });
  }
  required("trip-backup-link").addEventListener("click", () => {
    required<HTMLDetailsElement>("trip-backup").open = true;
  });
  backup.addEventListener("click", () => downloadTrips(store));
  restore.addEventListener("change", async () => {
    const file = restore.files?.[0];
    restore.value = "";
    if (!file) return;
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
      feedback.textContent = "无法读取 UTF-8 备份文件，清单未更改。";
      return;
    }
    const result = store.restore(raw, known);
    feedback.textContent = result.message + " " + tripStorageMessage(store);
  });
  store.subscribe(render);
  preferences.subscribe(render);
  document.addEventListener("visibilitychange", () => {
    if (
      !document.hidden &&
      Math.floor(Date.now() / 60000) !== Math.floor(lastReview / 60000)
    )
      store.refresh();
  });
  render();
}
