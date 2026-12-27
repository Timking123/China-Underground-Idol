import { normalizeRegionName } from "../catalog/model";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset } from "../events/model";
import events from "../../data/events.v1.json";
import {
  createPreferences,
  PREFERENCES_KEY,
  type FollowType,
  type PreferenceStore,
} from "./model";

declare global {
  interface Window {
    idolPreferences?: PreferenceStore;
    idolPreferenceWrites?: number;
  }
}

// 发布版本由同一批已校验的团体与演出推导，避免重复读取和校验完整档案。
// 独立编译与测试仍使用原来的目录读取路径。
declare const __PUBLISHED_PREFERENCES__: boolean;
declare const __PREFERENCE_INDEX__: {
  group: string[];
  event: string[];
  city: string[];
};
export function publishedGroupIds(): readonly string[] | undefined {
  return typeof __PUBLISHED_PREFERENCES__ === "undefined" ||
    !__PUBLISHED_PREFERENCES__
    ? undefined
    : __PREFERENCE_INDEX__.group;
}
function choices() {
  if (
    typeof __PUBLISHED_PREFERENCES__ !== "undefined" &&
    __PUBLISHED_PREFERENCES__
  ) {
    const { city, group, event } = __PREFERENCE_INDEX__;
    return { group, city: city.map(normalizeRegionName), event };
  } else {
    const catalog = readCatalog();
    const groups = catalog.valid ? catalog.data.groups : [];
    const checked = validateEventDataset(
      events,
      groups.map((group) => group.id),
    );
    const records = checked.valid ? checked.data.events : [];
    return {
      group: groups.map((group) => group.id),
      city: [
        ...groups.map((g) => g.activity.city),
        ...records.map((e) => e.city),
      ]
        .filter((c): c is string => Boolean(c))
        .map(normalizeRegionName),
      event: records.map((e) => e.id),
    };
  }
}
/** 同一页面的独立脚本共用一个状态源，关注信息不发起网络请求。 */
export function getPreferences(): PreferenceStore {
  if (window.idolPreferences) return window.idolPreferences;
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    /* 无痕或禁用存储时暂存。 */
  }
  const store = createPreferences(choices(), storage);
  window.idolPreferences = store;
  window.addEventListener("storage", (event) => {
    if (event.key === PREFERENCES_KEY || event.key === null) store.refresh();
  });
  return store;
}

// 关注与行程各用自己的存储键。排队前固定用户意图，取得写入权后才回读、校验和保存。
// 旧浏览器仍可单页保存。支持锁却明确拒绝写入时，不允许回落到无锁覆盖。
// 回调开始后不论是否抛错都不重放，由完成通知释放导出、恢复等控件。
export function editLocal(
  edit: () => void,
  key = PREFERENCES_KEY,
  completed?: (message?: string) => void,
): void {
  let started = false;
  let done = false;
  let queuedPreference = false;
  const finish = (message?: string) => {
    if (done) return;
    done = true;
    if (queuedPreference)
      window.idolPreferenceWrites = (window.idolPreferenceWrites ?? 1) - 1;
    completed?.(message);
    if (message && !completed) {
      const status =
        document.getElementById("favorites-storage") ??
        document.getElementById("follow-status") ??
        document.getElementById("discover-city-status");
      if (status) {
        status.textContent = message;
        status.scrollIntoView({ block: "nearest" });
      }
    }
  };
  const run = () => {
    if (started || done) return;
    started = true;
    try {
      edit();
    } catch (error) {
      finish("更新遇到问题，请刷新核对本机清单。");
      throw error;
    }
    finish();
  };
  const failed = (error: unknown) => {
    if (started) {
      console.error("本机清单更新异常", error);
      return;
    }
    finish("暂时无法安全保存，本次操作未写入。请关闭其他页面后重试。");
  };
  // 写入中途转暂存时，同页其他入口仍可能有旧请求排队。队列清空后才可直接暂存。
  if (
    key === PREFERENCES_KEY &&
    !window.idolPreferenceWrites &&
    window.idolPreferences?.read().storage === "memory"
  ) {
    run();
    return;
  }
  try {
    const locks = window.navigator?.locks;
    if (locks?.request) {
      if (key === PREFERENCES_KEY) {
        queuedPreference = true;
        window.idolPreferenceWrites = (window.idolPreferenceWrites ?? 0) + 1;
      }
      void locks.request(key, run).catch(failed);
      return;
    }
  } catch (error) {
    if (started) throw error;
    failed(error);
    return;
  }
  run();
}

export function storageMessage(): string {
  const mode = getPreferences().read().storage;
  return mode === "persistent"
    ? "关注仅保存在此浏览器，不上传服务器；清除浏览器数据会丢失关注。"
    : mode === "protected"
      ? "原关注数据损坏或版本不兼容，已保留原数据。本次更改仅暂存，关闭页面后可能丢失。"
      : "浏览器存储不可用，关注仅暂存于当前页面，离开或刷新后可能丢失。";
}

export function followButton(
  type: FollowType,
  id: string,
  label: string,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "follow-button";
  button.dataset.followType = type;
  button.dataset.followId = id;
  button.dataset.followLabel = label;
  return button;
}

// 同一对象可能同时出现在多张卡片上。写入仍按锁的顺序执行，回执只跟随最后一次意图。
type FollowIntent = { type: FollowType; id: string; requested: boolean };
const pendingFollows = new Map<string, FollowIntent>();
const followErrors = new WeakMap<
  HTMLElement,
  FollowIntent & { message: string }
>();

function syncFollowReceipts(store: PreferenceStore, status: HTMLElement) {
  // 另一标签页已完成同一操作时，迟到的拒绝不能再覆盖新的结果。
  for (const [key, intent] of pendingFollows) {
    if (store.has(intent.type, intent.id) === intent.requested)
      pendingFollows.delete(key);
  }
  const failed = followErrors.get(status);
  if (!failed) return;
  if (status.textContent !== failed.message) followErrors.delete(status);
  else if (store.has(failed.type, failed.id) === failed.requested) {
    followErrors.delete(status);
    status.textContent = storageMessage();
  }
}

/** A 可直接输出 data-follow-type / data-follow-id，再在渲染完成后调用本函数。 */
export function bindFollowButtons(root: ParentNode = document): () => void {
  const store = getPreferences();
  let status =
    document.getElementById("favorites-storage") ??
    document.getElementById("follow-status");
  if (!status) {
    status = document.createElement("p");
    status.id = "follow-status";
    status.className = "follow-status";
    status.setAttribute("role", "status");
    (document.querySelector("main") ?? document.body).append(status);
  }
  const update = () => {
    if (status) syncFollowReceipts(store, status);
    root
      .querySelectorAll<HTMLButtonElement>(
        "button[data-follow-type][data-follow-id]",
      )
      .forEach((button) => {
        const type = button.dataset.followType as FollowType;
        if (!["group", "city", "event"].includes(type)) return;
        const active = store.has(type, button.dataset.followId ?? "");
        button.textContent = active ? "已关注 · 移除" : "+ 关注";
        button.setAttribute("aria-pressed", String(active));
        button.setAttribute(
          "aria-label",
          `${button.textContent} · ${button.dataset.followLabel ?? button.dataset.followId}`,
        );
        if (button.dataset.followBound) return;
        button.dataset.followBound = "true";
        button.addEventListener("click", () => {
          const id = button.dataset.followId ?? "";
          const requested = button.getAttribute("aria-pressed") !== "true";
          const key = type + ":" + id;
          const intent = { type, id, requested };
          pendingFollows.set(key, intent);
          editLocal(
            () => {
              const result = store.toggle(type, id, requested);
              if (status)
                status.textContent = `${result.message} ${storageMessage()}`;
              const parent = button.parentElement;
              if (!parent) return;
              document.querySelector("[data-local-follow-notice]")?.remove();
              if (store.read().storage !== "persistent") {
                const notice = document.createElement("span");
                notice.className = "trip-feedback";
                notice.dataset.localFollowNotice = "";
                notice.textContent = storageMessage();
                button.after(notice);
              }
            },
            PREFERENCES_KEY,
            (error) => {
              if (pendingFollows.get(key) !== intent) return;
              pendingFollows.delete(key);
              if (!error || !status) return;
              const message = error + " " + storageMessage();
              followErrors.set(status, { ...intent, message });
              status.textContent = message;
              status.scrollIntoView({ block: "nearest" });
            },
          );
        });
      });
  };
  update();
  if (status) status.textContent = storageMessage();
  return store.subscribe(update);
}
