import eventInput from "../../data/events.v1.json";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset, type EventRecord } from "../events/model";
import { editLocal, publishedGroupIds } from "../preferences/browser";
import type { Preferences } from "../preferences/model";
import { eventWindowNotice, watchAgenda } from "../discover/model";
import { eventStartNotice } from "../events/facts";
import {
  canAddTrip,
  createTrips,
  TRIPS_KEY,
  type TripStore,
} from "../preferences/trips";

type Button = HTMLButtonElement;
type Binding = { event: EventRecord | undefined; note?: HTMLElement };
declare global {
  interface Window {
    idolTripState?: {
      store: TripStore;
      bindings: WeakMap<Button, Binding>;
      pending?: number;
      busy?: (value: boolean, error?: string) => void;
      receipt?: { notice: string };
    };
  }
}

let fallback: readonly EventRecord[] | undefined;
const editedAt = Date.parse(eventInput.updatedAt);
const pageTime = Number.isFinite(editedAt) ? editedAt : null;
function checkedEvents(): readonly EventRecord[] {
  if (fallback) return fallback;
  let ids = publishedGroupIds();
  if (!ids) {
    const catalog = readCatalog();
    if (!catalog.valid) return [];
    ids = catalog.data.groups.map((group) => group.id);
  }
  const checked = validateEventDataset(eventInput, ids);
  if (!checked.valid) return [];
  fallback = checked.data.events;
  return fallback;
}

export function tripStorageMessage(store: TripStore): string {
  switch (store.mode()) {
    case "memory":
      return "浏览器无法保存，准备去仅暂存于当前页面。请在离开或刷新前导出备份。";
    case "protected":
      return "原清单损坏或版本不兼容，已保留原数据。更改仅在当前页面有效，请先导出备份。";
    default:
      return "只保存在此浏览器，不上传。清除网站数据会丢失清单和关注。";
  }
}

const selector = "button[data-trip-id]";
export function tripPending(): boolean {
  return Boolean(window.idolTripState?.pending);
}

// 一页可能同时加载多个入口脚本，排队计数与行程仓库共用同一份状态。
export function editTrip(
  action: () => void,
  onError?: (message: string) => void,
): void {
  getTripStore();
  const state = window.idolTripState!;
  // 可能是第一笔写入失败后才转为暂存，后点的移除不能抢在旧的加入请求前面。
  if (!state.pending && state.store.mode() === "memory") {
    action();
    return;
  }
  state.pending = (state.pending ?? 0) + 1;
  if (state.pending === 1) state.busy?.(true);
  editLocal(action, TRIPS_KEY, (error) => {
    state.pending = (state.pending ?? 1) - 1;
    state.busy?.(!!state.pending, error);
    if (error && !state.busy) {
      if (onError) return onError(error);
      const status =
        document.getElementById("trip-status") ??
        document.getElementById("follow-status");
      if (status) {
        status.textContent = error;
        status.scrollIntoView({ block: "nearest" });
      }
    }
  });
}

// 仅收集这一笔实际操作同步重绘产生的提醒。排队等待、下一笔和跨页刷新各自独立。
export function withTripNotice(action: () => ReturnType<TripStore["remove"]>) {
  const state = window.idolTripState!;
  const previous = state.receipt;
  const receipt = { notice: "" };
  state.receipt = receipt;
  try {
    const result = action();
    return receipt.notice
      ? { ...result, message: result.message + " " + receipt.notice }
      : result;
  } finally {
    state.receipt = previous;
  }
}

// 团档可能由慢网预览换成完整页面。按场次在重绘区外报错，不占用关注回执。
function groupTripError(group: HTMLElement, id: string, message?: string) {
  const key = "group-trip-error-" + id;
  let status = document.getElementById(key);
  if (!message) {
    status?.remove();
    return;
  }
  if (!status) {
    status = document.createElement("p");
    status.id = key;
    status.className = "follow-status";
    status.setAttribute("role", "status");
    group.after(status);
  }
  status.textContent = message;
  status.scrollIntoView({ block: "nearest" });
}

export function downloadTrips(store: TripStore): void {
  if (tripPending()) return;
  const url = URL.createObjectURL(
    new Blob([store.backup()], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "chikaidol-trips.json";
  try {
    anchor.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// 所有入口都在原定开演点停止新增。开演时间未知时不推测，已有行程仍可核对、移除。
function admissionNotice(event: EventRecord, now: Date) {
  return event.endsAt
    ? eventWindowNotice(event, now)
    : eventStartNotice(event, now);
}

function paint(button: Button, binding: Binding, store: TripStore) {
  const { event } = binding;
  const active = store.has(button.dataset.tripId ?? "");
  const now = new Date();
  button.disabled =
    !active &&
    (!event ||
      !canAddTrip(event, now) ||
      !!admissionNotice(event, now) ||
      store.isStale(event.id));
  button.hidden = button.disabled;
  button.classList.add("trip-button");
  button.setAttribute("aria-pressed", String(active));
  const label = active
    ? "取消准备去"
    : button.disabled
      ? "暂不可加入"
      : "准备去";
  button.textContent =
    active && !button.closest("#trips") ? "已准备去 · 移除" : label;
  button.setAttribute(
    "aria-label",
    button.textContent + " · " + (event?.title ?? button.dataset.tripId),
  );
}

/** 放在筛选结果的重绘范围之外，跨页前始终可以导出当页记录。 */
function showTemporaryTrips(store: TripStore) {
  const id = "trip-temporary";
  let panel = document.getElementById(id);
  const trips = store.mode() === "persistent" ? [] : store.read().trips;
  if (!trips.length) {
    panel?.remove();
    return;
  }
  if (!panel) {
    panel = document.createElement("aside");
    panel.id = id;
    panel.setAttribute("aria-label", "本页暂存的准备去");
    const message = document.createElement("p");
    message.textContent =
      tripStorageMessage(store) + " 备份含行程，请妥善保管。";
    const details = document.createElement("details");
    details.append(
      document.createElement("summary"),
      document.createElement("ul"),
    );
    const backup = document.createElement("button");
    backup.type = "button";
    backup.textContent = "导出当页清单";
    backup.addEventListener("click", () => {
      if (tripPending()) {
        message.textContent = "行程还在保存，请稍后再导出当页清单。";
        return;
      }
      message.textContent =
        tripStorageMessage(store) + " 备份含行程，请妥善保管。";
      downloadTrips(store);
    });
    panel.append(message, details, backup);
    const nav = document.querySelector("body > .site-nav");
    if (nav) nav.after(panel);
    else document.body.prepend(panel);
  }
  panel.querySelector("summary")!.textContent =
    "本页暂存 · " + trips.length + " 场";
  panel.querySelector("ul")!.replaceChildren(
    ...trips.map((trip) => {
      const row = document.createElement("li");
      row.textContent =
        (store.isStale(trip.id) ? "版本待核" : trip.date) + " · " + trip.title;
      return row;
    }),
  );
}

/** 同页面不同脚本共用清单。弱引用使被替换的卡片可以回收。 */
export function getTripStore(): TripStore {
  if (window.idolTripState) return window.idolTripState.store;
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    // 禁用站点存储时保留当页操作。
  }
  const store = createTrips(storage, pageTime);
  const bindings = new WeakMap<Button, Binding>();
  window.idolTripState = { store, bindings };
  store.subscribe(() => {
    showTemporaryTrips(store);
    document.querySelectorAll<Button>(selector).forEach((button) => {
      const binding = bindings.get(button);
      if (binding) {
        binding.note?.remove();
        paint(button, binding, store);
      }
    });
  });
  window.addEventListener("storage", (e) => {
    if (e.key === TRIPS_KEY || e.key === null)
      store.receive(e, checkedEvents());
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) store.refresh();
  });
  return store;
}

/** 同一标签页已确认资料过时后，移除行程也不能让旧安排重新出现。 */
export function staleTripIds(
  events: readonly EventRecord[],
  dataTime: number | null = pageTime,
): Set<string> {
  return getTripStore().conflicts(
    events,
    Number.isFinite(dataTime) ? dataTime : null,
  );
}

/** 关注范围变化时由页面重新绑定。普通加入、移除及无关通知不重建列表。 */
export function watchStaleTrips(
  events: readonly EventRecord[],
  render: () => void,
  followed?: Preferences,
  onBoundary = render,
): () => void {
  return watchAgenda(
    getTripStore(),
    events,
    followed ? { followed } : {},
    render,
    onBoundary,
  );
}

export function staleTripNotice(): HTMLElement {
  const notice = document.createElement("p");
  notice.className = "trip-warning";
  notice.setAttribute("role", "status");
  notice.textContent = "部分场次的资料版本待核，已暂时隐藏。";
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.textContent = "刷新核对";
  refresh.addEventListener("click", () => location.reload());
  const manage = document.createElement("a");
  manage.href = "favorites.html#trips";
  manage.textContent = "核对或移除旧行程";
  notice.append(" ", refresh, " ", manage);
  return notice;
}

/** 可重复挂载。传入页面已校验的 events 时直接复用事件对象。 */
export function mountTripButtons(
  root: ParentNode,
  events?: readonly EventRecord[],
): void {
  const buttons =
    root instanceof HTMLButtonElement && root.matches(selector)
      ? [root]
      : root.querySelectorAll<Button>(selector);
  if (!buttons.length) return;
  const store = getTripStore();
  const { bindings } = window.idolTripState!;
  const byId = new Map(
    (events ?? checkedEvents()).map((event) => [event.id, event]),
  );
  for (const button of buttons) {
    const event = byId.get(button.dataset.tripId ?? "");
    let binding = bindings.get(button);
    if (!binding) {
      binding = { event };
      bindings.set(button, binding);
      button.type = "button";
      button.addEventListener("click", () => {
        const current = bindings.get(button)!;
        const id = button.dataset.tripId ?? "";
        if (current.event && current.event.id !== id) return;
        const remove = button.getAttribute("aria-pressed") === "true";
        if (!remove && !current.event) return;
        const inReview = button.closest("#trip-board") !== null;
        const record = current.event;
        const group = button.closest<HTMLElement>("#group-main");
        let started = false;
        const onError = group
          ? (error: string) => {
              // 较早请求的拒绝通知可能晚于同场下一笔成功；不得重新挂出失效的失败提示。
              if (started || store.has(id) === remove)
                groupTripError(
                  group,
                  id,
                  (record?.title ?? id) + " · " + error,
                );
            }
          : undefined;
        editTrip(() => {
          started = true;
          const focused = document.activeElement === button;
          // 点击后排队期间可能跨过开演点，使用写入时的时间复核。
          const now = new Date();
          const notice = !remove && admissionNotice(record!, now);
          const update = () =>
            remove
              ? store.remove(id, record)
              : notice
                ? { ok: false, message: notice }
                : store.add(record!, now);
          const result = inReview ? withTripNotice(update) : update();
          if (group && result.ok) groupTripError(group, id);
          if (!remove && !result.ok) paint(button, current, store);
          const status = document.getElementById("trip-status");
          if (status && inReview) {
            // 已开演按钮被同步禁用时，浏览器可能先把焦点退回正文。
            if (
              focused &&
              remove &&
              result.ok &&
              (!document.activeElement ||
                document.activeElement === document.body)
            ) {
              document
                .getElementById("trip-title")
                ?.focus({ preventScroll: true });
            }
            status.textContent =
              result.message +
              (store.mode() === "persistent"
                ? ""
                : " " + tripStorageMessage(store));
            if (!result.ok || store.mode() !== "persistent")
              status.scrollIntoView({ block: "nearest" });
            return;
          }
          const note = current.note ?? document.createElement("span");
          current.note = note;
          note.className = "trip-feedback";
          note.setAttribute("role", "status");
          button.after(note);
          note.textContent =
            result.message +
            " " +
            (store.mode() === "persistent"
              ? result.ok && !remove
                ? "仅保存在本机。"
                : ""
              : tripStorageMessage(store));
          if (store.mode() === "persistent" && result.ok && !remove) {
            const link = document.createElement("a");
            link.href = status ? "#trips" : "favorites.html#trips";
            link.textContent = "查看清单";
            note.append(" ", link);
          } else if (document.getElementById("trip-temporary")) {
            const link = document.createElement("a");
            link.href = "#trip-temporary";
            link.textContent = "查看与导出";
            note.append(" ", link);
          }
          if (focused && button.hidden && button.isConnected) {
            const target = button.closest<HTMLElement>(".events-entry") ?? note;
            target.tabIndex = -1;
            target.focus({ preventScroll: true });
          }
        }, onError);
      });
    } else {
      binding.note?.remove();
      binding.event = event;
    }
    paint(button, binding, store);
  }
}
