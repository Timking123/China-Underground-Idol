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
// 不支持 Web Locks 的浏览器仍可单页操作。回调一旦开始，任何异常都不得重放该操作。
export function editLocal(edit: () => void, key = PREFERENCES_KEY): void {
  let started = false;
  const run = () => {
    if (started) return;
    started = true;
    edit();
  };
  const unavailable = (error: unknown) => {
    if (started) throw error;
    run();
  };
  try {
    const locks = window.navigator?.locks;
    if (locks?.request) {
      void locks.request(key, run).catch(unavailable);
      return;
    }
  } catch (error) {
    unavailable(error);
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
          editLocal(() => {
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
          });
        });
      });
  };
  update();
  if (status) status.textContent = storageMessage();
  return store.subscribe(update);
}
