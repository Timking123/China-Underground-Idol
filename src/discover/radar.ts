import type { EventRecord } from "../events/model";
import { eventHasEnded } from "../events/facts";
import { getPreferences } from "../preferences/browser";

type Lineup = Pick<EventRecord, "performers">;

/** 只认出演关联的团号。关注城市、单场或同名但未关联的出演都不命中。 */
export function followedLineup(row: Lineup, groups: ReadonlySet<string>) {
  return (
    groups.size > 0 &&
    row.performers.some(
      ({ groupId }) => groupId !== null && groups.has(groupId),
    )
  );
}

/** 从当前日期范围内的可选演出稳定提取至多四场。保留其余场次原序，不改源数组和日历。 */
export function radarOrder(
  events: EventRecord[],
  groups: ReadonlySet<string>,
  now: Date,
) {
  if (!groups.size) return events;
  const first: EventRecord[] = [];
  for (const event of events) {
    if (
      event.status !== "scheduled" ||
      !followedLineup(event, groups) ||
      eventHasEnded(event, now)
    )
      continue;
    if (
      event.startsAt &&
      Date.parse(event.date + "T" + event.startsAt + ":00+08:00") <=
        now.getTime()
    )
      continue;
    first.push(event);
    if (first.length === 4) break;
  }
  return first.length
    ? [...first, ...events.filter((event) => !first.includes(event))]
    : events;
}

export type Radar = ReturnType<typeof createRadar>;

/** 本页开关只跟随历史条目。读写历史受限时仍可在当前页面切换。 */
export function createRadar(refresh: () => void, remember?: () => void) {
  const preferences = getPreferences();
  let groups = new Set(preferences.read().group);
  let only = false;
  let reviewRequired = false;
  let panel: HTMLElement | undefined;
  const restore = () => {
    try {
      const state = window.history.state;
      const selected = state?.followedOnly === true;
      only = groups.size > 0 && selected;
      // 返回旧条目时，已经无法还原的关注筛选也不能直接扩大导出范围。
      reviewRequired ||= state?.followedReview === true || (selected && !only);
    } catch {
      only = false;
    }
  };
  restore();
  const historyFlags = () => ({
    followedOnly: only,
    followedReview: reviewRequired,
  });
  const save = (push: boolean) => {
    try {
      const state = { ...window.history.state, ...historyFlags() };
      if (push) window.history.pushState(state, "");
      else window.history.replaceState(state, "");
    } catch {
      // 限制历史写入时不重定向，不把关注信息写入地址。
    }
  };
  const matches = (row: Lineup) => followedLineup(row, groups);
  const controls = () => {
    if (!groups.size) {
      panel?.remove();
      return;
    }
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "follow-radar";
      const button = document.createElement("button");
      button.type = "button";
      button.id = "radar-only";
      button.textContent = "只看关注团体";
      button.addEventListener("click", () => {
        remember?.();
        only = !only;
        save(true);
        refresh();
        button.focus({ preventScroll: true });
      });
      panel.append(button, document.createElement("span"));
    }
    panel.firstElementChild!.setAttribute("aria-pressed", String(only));
    panel.lastElementChild!.textContent = only
      ? "已筛选 · 再按显示全部"
      : "关注团体的近期场次优先展示，最多 4 场";
    return panel;
  };
  preferences.subscribe(({ group }) => {
    if (group.length === groups.size && group.every((id) => groups.has(id)))
      return;
    groups = new Set(group);
    if (only) {
      reviewRequired = true;
      if (!groups.size) only = false;
      save(false);
    }
    refresh();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) preferences.refresh();
  });
  return {
    get only() {
      return only;
    },
    get reviewRequired() {
      return reviewRequired;
    },
    historyFlags,
    restore,
    // 通知先到和下载前补读都进入同一暂停状态。重复点击下载不会代替确认。
    changedBeforeExport: () => {
      if (only || reviewRequired) preferences.refresh();
      return reviewRequired;
    },
    confirmScope: () => {
      if (!reviewRequired) return false;
      const previous = groups;
      preferences.refresh();
      if (previous !== groups) return false;
      reviewRequired = false;
      save(false);
      return true;
    },
    clear: () => {
      only = false;
    },
    controls,
    matches,
    filter: <T extends Lineup>(rows: T[]) =>
      only ? rows.filter(matches) : rows,
    order: (events: EventRecord[], now: Date) =>
      only ? events : radarOrder(events, groups, now),
  };
}

export function radarBadge() {
  const badge = document.createElement("span");
  badge.className = "radar-badge";
  badge.textContent = "关注团体出演";
  return badge;
}
