import {
  defaultCatalogFilters,
  filterCatalogGroups,
  normalizeRegionName,
  type CatalogFilters,
  type CatalogGroup,
  type GroupCatalog,
} from "../catalog/model";
import { readCatalog } from "../catalog/runtime";
import { bindFollowButtons, followButton } from "../preferences/browser";
import { element, imageBlock, link, required, showFailure } from "./dom";
import {
  describeRegion,
  describeStyle,
  displayDate,
  latestObservationDay,
  groupHistoryLink,
  paginateGroups,
  parseGroupListSearch,
  prepareGroupListSubmission,
  sortGroupList,
  type GroupListSort,
} from "./model";

function storedPage(value: unknown): number {
  if (!value || typeof value !== "object" || !("groupsPage" in value)) return 1;
  return typeof value.groupsPage === "number" ? value.groupsPage : 1;
}

function makeCard(
  group: CatalogGroup,
  filters: CatalogFilters,
  first: boolean,
  sort: GroupListSort,
): HTMLElement {
  const card = element("article", "", "groups-card");
  card.dataset.groupId = group.id;
  card.append(imageBlock(group.avatar, group.name, false, first));
  const content = element("div");
  const title = element("h3");
  title.append(
    link(group.name, `group.html?group=${encodeURIComponent(group.id)}`),
  );
  content.append(title);
  const region =
    filters.regionRole === "activity" ? group.activity : group.founding;
  content.append(element("p", describeRegion(region)));
  content.append(element("p", describeStyle(group), "groups-card-style"));
  content.append(
    element(
      "span",
      group.status,
      group.isActive ? "groups-tag" : "groups-tag groups-tag-history",
    ),
  );
  if (sort === "followers")
    content.append(
      element(
        "p",
        group.followers
          ? `账号粉丝 ${group.followers.display} · 观察于 ${displayDate(group.followers.observedAt)}`
          : "账号粉丝观察值待核实",
        "groups-card-style",
      ),
    );
  content.append(followButton("group", group.id, group.name));
  if (!group.activity.city)
    content.append(
      link(
        "查本团场次",
        `events.html?group=${encodeURIComponent(group.id)}&period=all`,
      ),
    );
  card.append(content);
  return card;
}

export function mountGroupsPage(): void {
  const result = readCatalog();
  const results = required("groups-results");
  const count = required("groups-count");
  // 慢网时可能已用键盘走到静态入口。只在该链接即将被替换时接续焦点。
  const archiveFocused = document.activeElement?.matches(
    "#groups-results .groups-loading a",
  );
  results.setAttribute("aria-busy", "false");
  if (!result.valid) {
    count.textContent = "资料加载失败";
    showFailure(
      results,
      "暂时无法读取团体资料",
      "资料文件缺失或未通过校验，请稍后重试。这不表示没有收录团体。",
    );
    const directory = link("打开静态团体目录", "groups/index.html");
    results.append(directory);
    if (archiveFocused) directory.focus();
    return;
  }
  const catalog: GroupCatalog = result.data;
  const form = required<HTMLFormElement>("groups-filters");
  const query = required<HTMLInputElement>("groups-query");
  const status = required<HTMLSelectElement>("groups-status");
  const role = required<HTMLSelectElement>("groups-region-role");
  const style = required<HTMLSelectElement>("groups-style");
  const sorting = required<HTMLSelectElement>("groups-sort");
  const regions = required("groups-region-options");
  const notice = required("groups-notice");
  const pagination = required("groups-pagination");
  const advanced = required<HTMLDetailsElement>("groups-advanced");
  const previous = required<HTMLButtonElement>("groups-prev");
  const next = required<HTMLButtonElement>("groups-next");
  let filters: CatalogFilters = defaultCatalogFilters();
  let page = 1;
  let sort: GroupListSort = "archive";
  let unbindFollowing = () => {};
  form.hidden = false;
  const last = latestObservationDay(catalog.groups);
  required("groups-archive").textContent =
    `收录 ${catalog.groups.length} 份档案${last ? " · 最近一次关注数观察 " + last : ""} · 各账号观察日期可能不同`;

  for (const label of [
    ...new Set(catalog.groups.map((group) => group.styleLabel).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b, "zh-CN"))) {
    const option = element("option", label);
    option.value = label;
    style.append(option);
  }

  const setNotice = (message: string): void => {
    notice.textContent = message;
    notice.hidden = !message;
  };

  const drawRegions = (regionRole: CatalogFilters["regionRole"]): void => {
    regions.replaceChildren();
    regions.dataset.regionRole = regionRole;
    const items = new Map<
      string,
      { province: string | null; cities: Map<string, string> }
    >();
    for (const group of catalog.groups) {
      const region = group[regionRole];
      if (!region.province && !region.city) continue;
      const key = region.province ? normalizeRegionName(region.province) : "";
      const item = items.get(key) ?? {
        province: region.province,
        cities: new Map<string, string>(),
      };
      if (region.city)
        item.cities.set(normalizeRegionName(region.city), region.city);
      items.set(key, item);
    }
    const appendChoice = (
      parent: HTMLElement,
      kind: "province" | "city",
      value: string,
    ): void => {
      const label = element("label");
      const input = element("input");
      input.type = "checkbox";
      input.name = kind;
      input.value = value;
      label.append(
        input,
        document.createTextNode(
          kind === "province" ? `全省/市 · ${value}` : value,
        ),
      );
      parent.append(label);
    };
    for (const [province, item] of [...items.entries()].sort(([a], [b]) =>
      a.localeCompare(b, "zh-CN"),
    )) {
      const section = element("details");
      // 空省名对应“其他已知城市”。口径不同，即使同名也不共用展开状态。
      section.dataset.regionKey = `${regionRole}:${province}`;
      section.append(element("summary", item.province ?? "其他已知城市"));
      if (item.province) appendChoice(section, "province", item.province);
      for (const city of [...item.cities.values()].sort((a, b) =>
        a.localeCompare(b, "zh-CN"),
      ))
        appendChoice(section, "city", city);
      regions.append(section);
    }
    if (!items.size)
      regions.append(
        element("p", "当前资料尚无可筛选的已知地区。", "groups-help"),
      );
  };

  const syncForm = (openRegions?: unknown): void => {
    query.value = filters.q;
    status.value = filters.status;
    role.value = filters.regionRole;
    style.value = filters.style;
    sorting.value = sort;
    // 同一口径的选项只建一次。勾选仍按本次校验后的条件回填，包括不同省份下的同名城市。
    if (regions.dataset.regionRole !== filters.regionRole)
      drawRegions(filters.regionRole);
    for (const kind of ["province", "city"] as const) {
      const selected = new Set(filters[kind].map(normalizeRegionName));
      const selector = `input[name="${kind}"]${selected.size ? "" : ":checked"}`;
      for (const input of regions.querySelectorAll<HTMLInputElement>(
        selector,
      )) {
        const checked =
          selected.size > 0 && selected.has(normalizeRegionName(input.value));
        if (input.checked !== checked) input.checked = checked;
      }
    }
    // 旧版按序号保存的布尔数组没有口径和省名，无法可靠对应当前目录。
    const opened = new Set(Array.isArray(openRegions) ? openRegions : []);
    regions.querySelectorAll("details").forEach((section) => {
      const open = opened.has(section.dataset.regionKey);
      if (section.open !== open) section.open = open;
    });
  };

  const render = (): void => {
    const matched = sortGroupList(
      filterCatalogGroups(catalog.groups, filters),
      sort,
    );
    const visible = paginateGroups(matched, page);
    page = visible.page;
    results.replaceChildren();
    count.textContent = `找到 ${visible.total} 条 · 共 ${catalog.groups.length} 条档案${sort === "followers" ? " · 按账号观察值排序，不代表现场人气" : ""}`;
    const roleText =
      filters.regionRole === "activity" ? "主要活动城市" : "建团城市";
    const regionsText = [...filters.province, ...filters.city].join("、");
    required("groups-filter-summary").textContent =
      `${filters.status === "active" ? "存续" : "含历史"} · ${roleText}${regionsText ? ` · ${regionsText}` : ""}${filters.style ? ` · ${filters.style}` : ""}`;
    if (!visible.total) {
      const empty = element("section", "", "groups-empty");
      const history = groupHistoryLink(filters, sort, catalog);
      if (history)
        empty.append(
          element("h2", "没有符合条件的存续团体"),
          link(`查看 ${history.count} 条匹配的历史档案`, history.href),
        );
      else
        empty.append(
          element("h2", "没有符合条件的已收录团体"),
          element(
            "p",
            "这不代表当地没有团体。可以减少筛选条件，或补充可核实的官号资料。",
          ),
        );
      const reset = element("button", "清除筛选", "groups-primary");
      reset.type = "button";
      reset.addEventListener("click", () => {
        resetFilters();
        query.focus();
      });
      empty.append(reset, link("补充资料", "contribute.html"));
      results.append(empty);
    } else {
      visible.items.forEach((group, index) =>
        results.append(makeCard(group, filters, index < 3, sort)),
      );
    }
    pagination.hidden = visible.pages === 1;
    previous.disabled = page <= 1;
    next.disabled = page >= visible.pages;
    required("groups-page-info").textContent =
      `第 ${page} / ${visible.pages} 页`;
    unbindFollowing();
    unbindFollowing = bindFollowButtons(results);
  };

  const remember = (
    push: boolean,
    prepared = prepareGroupListSubmission(filters, sort, catalog),
  ): void => {
    if (!prepared.valid) {
      setNotice(prepared.message);
      return;
    }
    const address = `${window.location.pathname}${prepared.search}`;
    try {
      const state = { groupsPage: page, groupsAdvanced: advanced.open };
      if (push) window.history.pushState(state, "", address);
      else
        window.history.replaceState(
          { ...window.history.state, ...state, groupsScroll: undefined },
          "",
          address,
        );
    } catch {
      setNotice(
        "筛选已应用；当前浏览器无法保存地址，请使用支持静态页面历史记录的浏览器分享条件。",
      );
    }
  };

  // 位置只属于当前历史项。刷新、前进和后退均不会串用另一份筛选的页码。
  const savePosition = (): void => {
    try {
      const state = window.history.state;
      window.history.replaceState(
        {
          ...state,
          groupsPage: page,
          groupsScroll: window.scrollY,
          groupsAdvanced: advanced.open,
          // 新口径在提交前只是草稿，不覆盖当前历史项中原口径的展开记录。
          groupsRegions:
            regions.dataset.regionRole === filters.regionRole
              ? Array.from(
                  regions.querySelectorAll<HTMLDetailsElement>("details[open]"),
                  (section) => section.dataset.regionKey,
                )
              : state?.groupsRegions,
        },
        "",
      );
    } catch {
      // 禁止改写历史时仍保留地址中的已应用条件。
    }
  };

  const resetFilters = (): void => {
    savePosition();
    filters = defaultCatalogFilters();
    sort = "archive";
    page = 1;
    setNotice("");
    syncForm();
    render();
    remember(true);
  };

  const applyFilters = (): void => {
    const chosen = (kind: "province" | "city"): string[] => {
      // 跨省同名城市可能同时回填多个勾选框，按共享地址的地区口径计一次，仍交原值校验。
      const values = new Map<string, string>();
      for (const input of regions.querySelectorAll<HTMLInputElement>(
        `input[name="${kind}"]:checked`,
      ))
        values.set(normalizeRegionName(input.value), input.value);
      return [...values.values()];
    };
    const candidate: CatalogFilters = {
      q: query.value.trim(),
      status: status.value === "all" ? "all" : "active",
      regionRole: role.value === "founding" ? "founding" : "activity",
      province: chosen("province"),
      city: chosen("city"),
      style: style.value,
    };
    const candidateSort =
      sorting.value === "followers" ? "followers" : "archive";
    const prepared = prepareGroupListSubmission(
      candidate,
      candidateSort,
      catalog,
    );
    if (!prepared.valid) {
      setNotice(prepared.message);
      return;
    }
    savePosition();
    filters = prepared.filters;
    sort = prepared.sort;
    page = 1;
    setNotice("");
    syncForm();
    render();
    remember(true, prepared);
  };

  const restore = (): void => {
    const parsed = parseGroupListSearch(window.location.search, catalog);
    filters = parsed.filters;
    sort = parsed.sort;
    const state = window.history.state;
    page = storedPage(state);
    syncForm(state?.groupsRegions);
    advanced.open = state?.groupsAdvanced === true;
    setNotice(parsed.ignored ? "地址中含无效或不支持的条件，已安全忽略。" : "");
    render();
    if (Number.isFinite(state?.groupsScroll) && state.groupsScroll >= 0)
      window.scrollTo({ top: state.groupsScroll, behavior: "instant" });
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    applyFilters();
  });
  form.addEventListener("reset", (event) => {
    event.preventDefault();
    resetFilters();
  });
  role.addEventListener("change", () => {
    if (regions.dataset.regionRole === filters.regionRole) savePosition();
    drawRegions(role.value === "founding" ? "founding" : "activity");
    setNotice("已切换地域口径并清除地区选择；点击应用筛选确认。");
  });
  // 同文档回退可能早于原生 toggle 通知。在下一次导航前保存展开变化，跳过历史恢复产生的回写。
  new MutationObserver((changes) => {
    if (regions.dataset.regionRole !== filters.regionRole) return;
    const saved = window.history.state?.groupsRegions;
    for (const { target } of changes) {
      if (!(target instanceof HTMLDetailsElement) || !regions.contains(target))
        continue;
      const wasOpen =
        Array.isArray(saved) && saved.includes(target.dataset.regionKey);
      if (target.open !== wasOpen) {
        savePosition();
        break;
      }
    }
  }).observe(regions, {
    subtree: true,
    attributes: true,
    attributeFilter: ["open"],
  });
  const movePage = (direction: number): void => {
    page += direction;
    render();
    remember(false);
    results
      .querySelector<HTMLAnchorElement>("h3 a")
      ?.focus({ preventScroll: true });
    required("groups-results-title").scrollIntoView({ block: "start" });
  };
  previous.addEventListener("click", () => movePage(-1));
  next.addEventListener("click", () => movePage(1));
  document.addEventListener(
    "click",
    (event) => {
      if (event.target instanceof Element && event.target.closest("a[href]"))
        savePosition();
    },
    true,
  );
  window.addEventListener("pagehide", savePosition);
  window.addEventListener("popstate", restore);
  restore();
  if (archiveFocused) required("groups-heading").focus();
}

if (typeof document !== "undefined" && document.getElementById("groups-app"))
  mountGroupsPage();
