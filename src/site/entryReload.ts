/** 两个入口可以独立执行，也可能乱序到达。用按钮的隐藏状态保证只绑定一次。 */
export function enableEntryReload(help: HTMLElement): void {
  const old = help.querySelector<HTMLAnchorElement>('a[href=""]');
  let button = help.querySelector<HTMLButtonElement>(
    "button[data-entry-reload]",
  );
  if (!button) {
    button = document.createElement("button");
    button.type = "button";
    button.hidden = true;
    button.dataset.entryReload = "";
    button.textContent = "重试当前页";
    if (help.id === "discover-loading-help") button.className = "discover-link";
    help.append(button);
  }
  if (button.hidden) {
    button.addEventListener("click", () => window.location.reload());
    button.hidden = false;
  }
  // 旧网页的空地址会丢失场次锚点。保留正在操作重试链接的键盘用户的焦点。
  if (old && old === document.activeElement)
    button.focus({ preventScroll: true });
  old?.remove();
  const hint = help.querySelector<HTMLElement>("[data-entry-hint]");
  if (hint) hint.hidden = true;
}
