/** 局部资料重绘时按稳定目标恢复焦点。条目已离开列表时，回到列表标题。 */
export function keepReadingPlace(root: ParentNode, fallback: string) {
  const current = document.activeElement;
  if (!(current instanceof HTMLElement) || !root.contains(current))
    return () => {};
  const identity = (e: HTMLElement) =>
    e.id
      ? "id:" + e.id
      : e.dataset.tripId
        ? "trip:" + e.dataset.tripId
        : e.dataset.followId
          ? e.dataset.followType + ":" + e.dataset.followId
          : e.hasAttribute("href")
            ? "url:" + e.getAttribute("href")
            : e.tagName === "SUMMARY"
              ? "summary:" + (e.closest("section[id]")?.id ?? e.textContent)
              : null;
  const key = identity(current);
  return () => {
    if (current.isConnected) return;
    const target = key
      ? Array.from(
          root.querySelectorAll<HTMLElement>("[id],a[href],button,summary"),
        ).find(
          (el) =>
            identity(el) === key &&
            !el.closest("[hidden], details:not([open]) > :not(summary)"),
        )
      : undefined;
    const anchor = target ?? document.getElementById(fallback);
    if (!anchor) return;
    if (!target) anchor.tabIndex = -1;
    anchor.focus({ preventScroll: true });
  };
}
