/** 版本有冲突不代表安排一定变动。计数按当前筛选范围，早于首屏数量限制。 */
export function versionNotice(
  total: number,
  hidden: number,
  scope = "当前范围",
  buttonId?: string,
) {
  const notice = document.createElement("p");
  notice.className = "trip-warning";
  notice.setAttribute("role", "status");
  const pending = hidden === total ? "全部场次" : `其中 ${hidden} 场`;
  notice.textContent = `${scope}已收录 ${total} 场活动。${pending}版本待核，已暂时隐藏。`;
  const refresh = document.createElement("button");
  if (buttonId) refresh.id = buttonId;
  refresh.type = "button";
  refresh.textContent = "刷新核对";
  refresh.addEventListener("click", () => window.location.reload());
  notice.append(" ", refresh);
  return notice;
}

const rows = "[data-event-id], .city-event-row, .trip-item";

/** 同场演出可能同时列在关注页的近期和历史区。用所在栏目和稳定场次 ID 区分。 */
function rowKey(node: HTMLElement) {
  const row = node.closest<HTMLElement>(rows);
  if (!row) return "";
  const id =
    row.dataset.eventId ||
    row.id ||
    row.querySelector<HTMLElement>('[data-follow-type="event"]')?.dataset
      .followId;
  const scope = row.closest("section[id]")?.id;
  return id ? (scope?.startsWith("favorites-") ? scope + "/" : "") + id : "";
}

function detailKey(node: HTMLElement) {
  const detail = node.closest("details");
  if (!detail) return "";
  // 数量和摘要可能随时间更新，仍应回到同一条目的同一种说明。
  return (
    detail.id ||
    detail.dataset.tripSection ||
    detail
      .querySelector("summary")
      ?.textContent?.split(/[（·\d]/u)[0]
      .trim() ||
    ""
  );
}

function identity(node: HTMLElement) {
  if (node.id) return "id:" + node.id;
  if (node.dataset.upgradeTrip) return "upgrade:" + node.dataset.upgradeTrip;
  const key = node.dataset.tripId
    ? "trip:" + node.dataset.tripId
    : node.dataset.followId
      ? node.dataset.followType + ":" + node.dataset.followId
      : node.dataset.confirmTrip
        ? "confirm:" + node.dataset.confirmTrip
        : node.dataset.pickCity !== undefined
          ? "pick:" + node.dataset.pickCity
          : node.hasAttribute("href")
            ? "url:" + node.getAttribute("href")
            : node.tagName === "SUMMARY"
              ? "summary"
              : node.closest(".trip-warning")
                ? "notice"
                : null;
  return (
    key &&
    JSON.stringify([
      rowKey(node) || node.closest("section[id]")?.id,
      detailKey(node),
      key,
    ])
  );
}

/** 重绘前记住展开的说明和阅读位置。条目已离开列表时，焦点回到所在栏目。 */
export function keepReadingPlace(
  root: ParentNode,
  fallback: string,
  align = true,
) {
  const current = document.activeElement;
  const focus =
    current && current instanceof HTMLElement && root.contains(current)
      ? current
      : null;
  const key = focus && identity(focus);
  const section = focus?.closest("section[id]")?.id;
  const open = new Set<string>();
  for (const node of root.querySelectorAll?.<HTMLElement>("details[open]") ??
    []) {
    const summary = node.querySelector("summary");
    if (summary && rowKey(node)) open.add(identity(summary)!);
  }
  // 键盘焦点可在视口外，优先保持正在阅读的第一张可见卡。团档预览另有锚点恢复。
  const cards = () =>
    Array.from(root.querySelectorAll?.<HTMLElement>(rows) ?? []);
  const inView = (node: HTMLElement) => {
    const rect = node.getBoundingClientRect();
    return rect.bottom > 72 && rect.top < window.innerHeight;
  };
  const focusedRow = focus?.closest<HTMLElement>(rows);
  const reading =
    align && window.scrollY > 0
      ? focusedRow && inView(focusedRow)
        ? focusedRow
        : cards().find(inView)
      : undefined;
  const position = reading && {
    key: rowKey(reading),
    top: reading.getBoundingClientRect().top,
  };
  return () => {
    if (open.size)
      for (const summary of root.querySelectorAll<HTMLElement>(
        "details > summary",
      )) {
        if (open.has(identity(summary) ?? ""))
          summary.closest("details")!.open = true;
      }
    if (position?.key && !reading?.isConnected) {
      const next = cards().find((node) => rowKey(node) === position.key);
      if (next) {
        const top = next.getBoundingClientRect().top - position.top;
        if (top) window.scrollBy({ top, behavior: "instant" });
      }
    }
    if (!focus || focus.isConnected) return;
    // 行程板等内层组件已恢复到新控件或原卡片时，外层只对齐读屏位置，不再抢焦点。
    const active = document.activeElement;
    if (
      active?.isConnected &&
      active !== focus &&
      active !== document.body &&
      active !== document.documentElement &&
      root.contains(active)
    )
      return;
    const matches = key
      ? Array.from(
          root.querySelectorAll<HTMLElement>("[id],a[href],button,summary"),
        ).filter(
          (node) =>
            identity(node) === key &&
            !node.closest("[hidden], details:not([open]) > :not(summary)"),
        )
      : [];
    const target =
      matches.find((node) => node.className === focus.className) ?? matches[0];
    const anchor =
      target ??
      (section && document.getElementById(section)) ??
      document.getElementById(fallback);
    if (!anchor) return;
    if (!target) anchor.tabIndex = -1;
    anchor.focus({ preventScroll: true });
  };
}
