// 与访问统计互不依赖。主入口请求失败时，手动刷新仍沿用完整的查询和场次锚点。
function enableEntryReload(): void {
  const help = document.querySelector?.<HTMLElement>(
    "#events-loading-help, #discover-loading-help",
  );
  if (!help) return;
  const old = help.querySelector<HTMLAnchorElement>('a[href=""]');
  let button = help.querySelector<HTMLButtonElement>(
    "button[data-entry-reload]",
  );
  if (!button && old) {
    button = document.createElement("button");
    button.type = "button";
    button.hidden = true;
    button.dataset.entryReload = "";
    button.textContent = "重试当前页";
    if (help.id === "discover-loading-help") button.className = "discover-link";
    old.replaceWith(button);
  } else old?.remove();
  if (!button?.hidden) return;
  button.addEventListener("click", () => window.location.reload());
  button.hidden = false;
  const hint = help.querySelector<HTMLElement>("[data-entry-hint]");
  if (hint) hint.hidden = true;
}

if (typeof document !== "undefined") {
  const prepare = () => {
    enableEntryReload();
    // 旧发现脚本可能晚于导航，且会在启动时追加空地址链接。只在引导仍在时补查一次。
    if (
      document.readyState !== "complete" &&
      document.querySelector?.("#events-loading-help, #discover-loading-help")
    )
      window.addEventListener("load", enableEntryReload, { once: true });
  };
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", prepare, { once: true });
  else prepare();
}

// 增强原生菜单的收起方式。
const menu =
  typeof document === "undefined"
    ? null
    : document.querySelector?.<HTMLDetailsElement>(".site-nav .site-more");
if (menu) {
  document.addEventListener("click", (e) => {
    if (menu.open && e.target instanceof Node && !menu.contains(e.target))
      menu.open = false;
  });
  document.addEventListener("focusin", (e) => {
    if (menu.open && e.target instanceof Node && !menu.contains(e.target))
      menu.open = false;
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu.open) {
      e.preventDefault();
      menu.open = false;
      menu.querySelector("summary")?.focus();
    }
  });
}
