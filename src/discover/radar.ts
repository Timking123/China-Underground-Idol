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
export function createRadar(
  refresh: () => void,
  rememberCalendarView?: () => void,
) {
  const preferences = getPreferences();
  let groups = new Set(preferences.read().group);
  let only = false;
  let reviewRequired = false;
  let restoring = false;
  let panel: HTMLElement | undefined;
  const sameGroups = (group: readonly string[]) =>
    group.length === groups.size && group.every((id) => groups.has(id));
  const restore = (resume = false) => {
    try {
      const state = window.history.state;
      const saved = state?.followedOnly;
      // 历史写入受限时，缓存中的页面可能只有内存里的开关。
      const selected =
        resume && typeof saved !== "boolean" ? only : saved === true;
      // storage 可能尚未派送。等读完目标条目再重绘，避免刷新回调覆盖将要恢复的范围。
      if (resume || typeof saved === "boolean") {
        restoring = true;
        preferences.refresh?.();
      }
      only = groups.size > 0 && selected;
      // 只比较原范围，不用历史团号还原用户的关注。旧条目缺少依据时也先核对。
      const scope = state?.followedScope;
      if (selected && rememberCalendarView)
        reviewRequired ||=
          !Array.isArray(scope) ||
          !sameGroups(scope) ||
          new Set(scope).size !== groups.size;
      reviewRequired ||= state?.followedReview === true || (selected && !only);
    } catch {
      // 无法读取历史状态时保留画面上的开关，禁止静默切回全部场次。
      if (only) reviewRequired = true;
    } finally {
      restoring = false;
    }
  };
  const historyFlags = () => ({
    followedOnly: only,
    followedReview: reviewRequired,
    // 仅日历页在本机历史条目保留核对依据，不写进地址、偏好副本或导出文件。
    followedScope:
      rememberCalendarView && only && !reviewRequired ? [...groups] : null,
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
        rememberCalendarView?.();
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
    if (sameGroups(group)) return;
    groups = new Set(group);
    if (restoring) return;
    if (only) {
      reviewRequired = true;
      if (!groups.size) only = false;
      save(false);
    }
    refresh();
  });
  restore();
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    const before = groups;
    const selected = only;
    const pending = reviewRequired;
    restore(true);
    if (before !== groups || selected !== only || pending !== reviewRequired)
      refresh();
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
