import {
  archiveCounts,
  defaultCatalogFilters,
  filterCatalogGroups,
  groupMapTarget,
  isGroupArchive,
  normalizeRegionName,
  type CatalogFilters,
  type CatalogGroup,
  type GroupCatalog,
} from "../catalog/model";
import { readCatalog } from "../catalog/runtime";
import geography from "../../data/geography/cities.v1.json";
import { bindFollowButtons, followButton } from "../preferences/browser";
import { element, imageBlock, link, required, showFailure } from "./dom";
import {
  applyGroupShortcut,
  describeRegion,
  describeStyle,
  displayDate,
  latestObservationDay,
  directoryShortcuts,
  otherActivityCities,
  otherLocalGroups,
  groupHistoryLink,
  matchesGroupShortcut,
  paginateGroups,
  parseGroupListSearch,
  prepareGroupListSubmission,
  sortGroupList,
  type GroupActivityShortcut,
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
  const single = isGroupArchive(group);
  content.append(element("p", single ? describeRegion(region) : "账号档案 · 不计入单团统计"));
  const info = group.profileInfo;
  if (info?.intro) {
    const chars = Array.from(info.intro);
    content.append(element("p",chars.length>72 ? chars.slice(0,72).join("")+"…" : info.intro));
  }
  if (single) {
    const style = element("p", describeStyle(group), "groups-card-style");
    if (info?.styleUrl) style.append(" · ", link("风格依据", info.styleUrl, true));
    content.append(style);
  }
  if (info?.observedAt) {
    const source = group.sources[0];
    const review = element("p","资料核对 · "+displayDate(info.observedAt),"groups-card-style");
    if (source) review.append(" · ",link("查看来源",source.url,true));
    content.append(review);
  }
  content.append(
    element(
      "span",
      group.status,
      single && group.isActive ? "groups-tag" : "groups-tag groups-tag-history",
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
  const map = groupMapTarget(group);
  const actions = element("div", "", "groups-detail-actions");
  actions.append(followButton("group", group.id, group.name), link(map.label, map.href));
  // 城市核实后仍可从名录直接进入该团的场次，不把机构账号当作演出团体。
  if (single)
    actions.append(
      link(
        "查本团场次",
        `events.html?group=${encodeURIComponent(group.id)}&period=all`,
      ),
    );
  content.append(actions);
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
  const preparing = element("option", "筹备中");
  preparing.value = "preparing";
  status.append(preparing);
  const quickRegions = required("groups-quick-regions");
  const otherStatus = required("groups-other-status");
  const related=required<HTMLDetailsElement>("groups-other-cities");
  const regionInfo=required("groups-area-note");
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
  const singles = catalog.groups.filter(isGroupArchive);
  const totals = archiveCounts(catalog.groups);
  const last = latestObservationDay(singles);
  required("groups-archive").textContent =
    `共 ${totals.archives} 份档案 · ${totals.groups} 份团体档案（${totals.active} 份标记存续） · ${totals.accounts} 份账号档案${last ? " · 单团粉丝数最近观察于 " + last : ""} · 各账号观察日期可能不同`;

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
      {
        province: string | null;
        cities: Map<string, string>;
        crossOnly: Set<string>;
      }
    >();
    const primaryProvinces = new Set<string>();
    const provinceNames = new Map(geography.provinces.map(p=>[p.id,p.name]));
    const cityProvinces = new Map(geography.cities.map(c=>[c.name,provinceNames.get(c.provinceId)]));
    for (const group of singles) {
      const region = group[regionRole];
      if (!region.province && !region.city) continue;
      const key = region.province ? normalizeRegionName(region.province) : "";
      if (region.province) primaryProvinces.add(key);
      const item = items.get(key) ?? {
        province: region.province,
        cities: new Map<string, string>(),
        crossOnly: new Set<string>(),
      };
      if (region.city) {
        const name = normalizeRegionName(region.city);
        item.cities.set(name, region.city);
        item.crossOnly.delete(name);
      }
      items.set(key, item);
      if (regionRole === "activity")
        for (const city of otherActivityCities(group)) {
          const name = normalizeRegionName(city);
          const province = cityProvinces.get(city);
          if (!province) continue;
          const target = normalizeRegionName(province);
          const area = items.get(target) ?? {province,cities:new Map<string,string>(),crossOnly:new Set<string>()};
          if (area.cities.has(name)) continue;
          area.cities.set(name, city);
          area.crossOnly.add(name);
          items.set(target,area);
        }
    }
    const appendChoice = (
      parent: HTMLElement,
      kind: "province" | "city",
      value: string,
      crossOnly = false,
    ): void => {
      const label = element("label");
      const input = element("input");
      input.type = "checkbox";
      input.name = kind;
      input.value = value;
      label.append(
        input,
        document.createTextNode(
          kind === "province"
            ? `全省/市 · ${value}`
            : crossOnly
              ? `${value}（仅跨城，单选查看）`
              : value,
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
      if (item.province && primaryProvinces.has(province)) appendChoice(section, "province", item.province);
      for (const city of [...item.cities.values()].sort((a, b) =>
        a.localeCompare(b, "zh-CN"),
      ))
        appendChoice(
          section,
          "city",
          city,
          item.crossOnly.has(normalizeRegionName(city)),
        );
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
    for (const { button, shortcut } of quickButtons)
      button.setAttribute(
        "aria-pressed",
        String(matchesGroupShortcut(filters, shortcut)),
      );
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
    const across = otherLocalGroups(catalog.groups, filters);
    const counts = archiveCounts(matched);
    const regional = !!(filters.city.length || filters.province.length);
    const summary = counts.accounts
      ? `找到 ${counts.archives} 份档案 · ${counts.groups} 份团体档案（${counts.active} 份标记存续） · ${counts.accounts} 份账号档案`
      : `${regional ? "本地" : "找到"} ${counts.groups} 份团体档案${across.length ? " · 另有跨城 " + across.length + " 份" : ""}`;
    count.textContent = summary + (sort === "followers" ? " · 仅按单团账号粉丝观察值排序，不代表现场人气" : "");
    const roleText =
      filters.regionRole === "activity" ? "主要活动城市" : "建团城市";
    const regionsText = [...filters.province, ...filters.city]
      .map(normalizeRegionName)
      .join("、");
    required("groups-filter-summary").textContent =
      `${filters.status === "active" ? "仅存续" : filters.status === "preparing" ? "筹备中" : "全部状态"} · ${roleText}${regionsText ? ` · ${regionsText}` : ""}${filters.style ? ` · ${filters.style}` : ""}`;
    const preset=quickButtons.find(({shortcut})=>matchesGroupShortcut(filters,shortcut))?.shortcut.label;
    related.hidden = !across.length;
    related.open = !!across.length && !visible.total;
    related.replaceChildren();
    if (across.length) {
      const place = normalizeRegionName(filters.city[0]);
      const list = element("ul");
      for (const group of across) {
        const item = element("li");
        const map = groupMapTarget(group);
        item.append(
          link(group.name, `group.html?group=${group.id}`),
          document.createTextNode(
            ` · ${group.activity.city} · ${group.status} · `,
          ),
          link(map.label, map.href),
        );
        list.append(item);
      }
      related.append(
        element(
          "summary",
          `另有 ${across.length} 个跨城团体在${place}有活动记录`,
        ),
        element("p", "以下团体按主要活动地归入其他城市，不重复计入本地团数。"),
        list,
      );
    }
    const scope=preset==="大湾区"?"广东九市与港澳，未确定城市的广东团不计入。":preset==="粤港澳"?"广东全省及港澳，跨城团体只计一次。":"";
    const stats = counts.groups && !counts.accounts && filters.status === "all"
      ? `其中 ${counts.active} 个标记为存续，${counts.groups - counts.active} 个为其他状态。`
      : "";
    regionInfo.textContent=scope+stats;
    regionInfo.hidden=!regionInfo.textContent;
    const history =
      filters.q || !visible.total
        ? groupHistoryLink(filters, sort, catalog)
        : null;
    otherStatus.replaceChildren();
    otherStatus.hidden = !history || !visible.total;
    if (history && visible.total)
      otherStatus.append(link(`另有 ${history.label}，查看全部状态`, history.href));
    // 搜索命中统计范围外的账号时保留直达入口，不把它混进地域或粉丝列表。
    if (filters.q && (regional || sort === "followers" || filters.status === "preparing")) {
      const accounts = filterCatalogGroups(
        catalog.groups.filter((group) => !isGroupArchive(group)),
        { ...defaultCatalogFilters(), status: "all", q: filters.q },
      );
      for (const account of accounts) {
        otherStatus.hidden = false;
        otherStatus.append(
          " 另有匹配的账号档案，不计入单团统计。",
          link(`${account.name} · ${account.status}`, `group.html?group=${account.id}`),
        );
      }
    }
    if (!visible.total) {
      const empty = element("section", "", "groups-empty");
      if (history) {
        const expand = link("查看全部状态", history.href);
        expand.className = "groups-expand-status";
        empty.append(
          element("h2", history.label),
          element("p", "当前仅显示标记为存续的团体。"),
          expand,
        );
      } else if (across.length)
        empty.append(
          element("h2", "没有符合条件的本地团体"),
          element("p", "上方跨城名单列出了在这里有活动记录的外地团体。"),
        );
      else
        empty.append(
          element("h2", "没有符合条件的已收录团体"),
          element(
            "p",
            "这不代表当地没有团体。可以减少筛选条件，或补充可核实的官号资料。",
          ),
        );
      const reset = element("button", "清除筛选", history ? "" : "groups-primary");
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
          groupsOtherCitiesOpen: !related.hidden && related.open,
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

  const applyFilters = (shortcut?: GroupActivityShortcut): void => {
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
      status: status.value === "all" || status.value === "preparing" ? status.value : "active",
      regionRole: role.value === "founding" ? "founding" : "activity",
      province: chosen("province"),
      city: chosen("city"),
      style: style.value,
    };
    const candidateSort =
      sorting.value === "followers" ? "followers" : "archive";
    const prepared = prepareGroupListSubmission(
      shortcut ? applyGroupShortcut(candidate, shortcut) : candidate,
      candidateSort,
      catalog,
    );
    if (!prepared.valid) {
      status.value = filters.status;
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

  const quickButtons = directoryShortcuts(singles).map((shortcut) => {
    const button = element("button", shortcut.label);
    button.type = "button";
    button.addEventListener("click", () => applyFilters(shortcut));
    quickRegions.append(button);
    return { button, shortcut };
  });
  status.addEventListener("change", () => applyFilters());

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
    if (typeof state?.groupsOtherCitiesOpen === "boolean")
      related.open = !related.hidden && state.groupsOtherCitiesOpen;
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
  related.addEventListener("toggle",()=>{
    if(related.open !== (window.history.state?.groupsOtherCitiesOpen===true))savePosition();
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
