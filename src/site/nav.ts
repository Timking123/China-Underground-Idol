import { enableEntryReload } from "./entryReload";

// 主入口请求失败时，独立导航仍可提供手动刷新。与访问统计互不依赖。
if (typeof document !== "undefined") {
  const prepare = () => {
    const help = document.querySelector?.<HTMLElement>(
      "#events-loading-help, #discover-loading-help, #map-loading-help",
    );
    if (!help) return;
    enableEntryReload(help);
    // 旧发现脚本可能晚于导航，且会在启动时追加空地址链接。只在引导仍在时补查一次。
    if (document.readyState !== "complete")
      window.addEventListener(
        "load",
        () => {
          if (document.getElementById(help.id) === help)
            enableEntryReload(help);
        },
        { once: true },
      );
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
