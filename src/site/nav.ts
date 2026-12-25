// 只增强原生菜单的收起方式。与访问统计互不依赖，无需额外网络请求。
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
