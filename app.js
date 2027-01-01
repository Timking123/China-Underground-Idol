(() => {
  "use strict";

  // 新入口缺名录时保留重试和静态索引，避免把历史子集误标成全国图。
  const catalog = window.IDOL_GROUPS_DATA;
  const archive = window.IDOL_MAP_DATA;
  const data =
    catalog || document.getElementById?.("nation-catalog")
      ? buildCatalogMap(catalog, archive)
      : archive;
  const mapHelp = document.querySelector("#map-loading-help");
  if (!Array.isArray(data?.groups) || !data.groups.length) {
    // 兼容旧版页面，保留导航、静态档案与备案入口。
    if (!mapHelp) {
      const notice = document.querySelector("#group-link-status");
      if (notice) {
        notice.textContent =
          "风格图未能载入。请刷新当前页，或使用页尾的静态索引。";
        notice.hidden = false;
      }
    }
    return;
  }

  if (data.catalog) window.IDOL_MAP_DATA = data;
  const defaultScope = data.catalog ? "all" : "active";
  const preferredGroup =
    data.groups.find((g) => g.name === "惑星VORTEX") ||
    data.groups.find((g) => g.isActive) ||
    data.groups[0];

  function isGroupRecord(record) {
    return record.status !== "事务所账号" && record.status !== "企划账号";
  }

  function catalogStyle(record) {
    if (!isGroupRecord(record))
      return {
        basis: "account",
        basisLabel: "不适用",
        label: "非单团档案",
        lane: "机构企划",
        source: null,
      };
    const { profileInfo, styleLabel, styleState, sources } = record;
    const source = profileInfo
      ? profileInfo.styleUrl
      : sources?.find((s) => s.label === "编辑风格参考")?.url;
    // 新版名录已按证据定性。旧版只能用明确带来源的编辑分类，绝不从团名、简介或城市猜测。
    let basis =
      profileInfo?.styleBasis ??
      (styleState === "editorial" && safeHttpsUrl(source)
        ? "editorial"
        : "unknown");
    if (
      !["official", "editorial"].includes(basis) ||
      !styleLabel?.trim() ||
      // 与名录一致，只拦完整的待核占位语。自述中的“未知的可能性”是概念的一部分。
      /^(?:音乐)?(?:风格)?(?:暂未判定|未判定|未确定|待判定|待核实|待核|未知|不详|未分类|暂无|unknown|不明|无法判断)(?:\(猜测\))?$/iu.test(
        styleLabel.normalize("NFKC").replace(/\s+/gu, ""),
      )
    )
      basis = "unknown";
    const label = basis === "unknown" ? "风格待核" : styleLabel;
    let lane = "其他风格";
    if (basis === "unknown") lane = "风格待核";
    else if (!/轴外/u.test(label)) {
      if (/重型|硬核|金属|朋克|metal|hardcore|punk/iu.test(label))
        lane = "重型";
      else if (/摇滚|搖滾|实验|rock/iu.test(label)) lane = "摇滚实验";
      else if (/主题|企划|中性/u.test(label)) lane = "主题企划";
      else if (/梦幻|治愈/u.test(label)) lane = "梦幻治愈";
      else if (/王道|甜美|元气/u.test(label)) lane = "王道元气";
    }
    const basisLabel = {
      official: "官方自述",
      editorial: "编辑分类",
      unknown: "依据不足",
    }[basis];
    return {
      basis,
      basisLabel,
      label,
      lane,
      source: basis === "unknown" ? null : source,
    };
  }

  function buildCatalogMap(catalog, archive) {
    if (
      catalog?.schemaVersion !== "idol-catalog-v1" ||
      !Array.isArray(catalog.groups) ||
      !catalog.groups.length
    )
      return null;
    const seen = new Set();
    for (const record of catalog.groups) {
      if (
        !/^g\d{3,8}$/u.test(record?.id) ||
        seen.has(record.id) ||
        typeof record.name !== "string" ||
        !record.name.trim() ||
        !Array.isArray(record.aliases) ||
        !Array.isArray(record.tags) ||
        typeof record.isActive !== "boolean"
      )
        return null;
      seen.add(record.id);
    }
    const old = new Map(
      Array.isArray(archive?.groups)
        ? archive.groups.map((group) => [group.id, group])
        : [],
    );
    const groups = catalog.groups.map((record, index) => {
      const {
        id,
        name,
        handle,
        activity,
        founding,
        followers,
        visual,
        avatar,
        status,
        isActive,
      } = record;
      const retiredAccount = handle === "原账号用途已变";
      const historical = retiredAccount ? null : old.get(id);
      const isAccount = !isGroupRecord(record);
      const style = catalogStyle(record);
      const value = followers?.value;
      const followersKnown =
        !retiredAccount && Number.isSafeInteger(value) && value >= 0;
      const letters = Array.from(name);
      const kind = isAccount
        ? "axis_out"
        : style.basis === "unknown"
          ? "unresolved"
          : style.lane === "其他风格"
            ? "axis_out"
            : "verified_axis";
      return {
        id,
        name,
        handle,
        status,
        isAccount,
        isActive: !isAccount && isActive,
        retiredAccount,
        record,
        historical,
        style,
        sourceOrder: index + 1,
        initials: letters[0],
        shortName:
          letters.length > 5 ? letters.slice(0, 4).join("") + "…" : name,
        regionPlacement: { ...activity, activity, founding },
        secondaryTags: record.tags,
        followersKnown,
        followersValue: followersKnown ? value : null,
        followersText: followersKnown
          ? followers.display || String(value)
          : "待核实",
        stylePlacement: {
          kind,
          label: style.lane,
          lane: style.lane,
          comparable: false,
        },
        editorialStyle: {
          displayLabel: style.label,
          epistemicStatus: style.basis,
        },
        candidateEvidence: historical?.candidateEvidence,
        preferredVisual:
          !retiredAccount && visual
            ? {
                state: "selected",
                assetPath: visual.src,
                sourceUrl: visual.sourceUrl,
                label: visual.label,
              }
            : null,
        avatarSourcePage: avatar?.sourceUrl,
        profileUrl: record.officialUrl,
      };
    });
    return {
      catalog,
      groups,
      detail320: archive?.detail320,
      ...layoutCatalog(groups),
    };
  }

  function layoutCatalog(groups) {
    // 粉丝量是离散区间。格数跟随实际数据分布，未知量单列，0 是有效观测值。
    const bands = [
      "重型",
      "摇滚实验",
      "主题企划",
      "梦幻治愈",
      "王道元气",
      "其他风格",
      "风格待核",
    ].map((label) => ({ label, count: 0 }));
    const ranges = [
      { label: "待核", limit: 0 },
      { label: "0–99", limit: 100 },
      { label: "100+", limit: 300 },
      { label: "300+", limit: 1000 },
      { label: "1千+", limit: 3000 },
      { label: "3千+", limit: 10000 },
      { label: "1万+", limit: 30000 },
      { label: "3万+", limit: Infinity },
    ].map((range) => ({ ...range, cells: bands.map(() => []), count: 0 }));
    const accounts = groups
      .filter((g) => g.isAccount)
      .sort((a, b) => a.id.localeCompare(b.id, "en"));
    for (const group of groups) {
      if (group.isAccount) continue;
      const index = bands.findIndex((band) => band.label === group.style.lane);
      const range = group.followersKnown
        ? ranges.find((item) => group.followersValue < item.limit)
        : ranges[0];
      range.cells[index].push(group);
      range.count++;
      bands[index].count++;
    }
    // 每个区间独立扩列，单一风格或同值极端集中时仍接近横屏比例。先分栏再分行，无碰撞迭代。
    const pitch = 108;
    const columns = ranges.filter((item) => item.count);
    const scale = Math.sqrt((groups.length - accounts.length) * 3.6);
    const weight = columns.reduce(
      (sum, item) => sum + Math.sqrt(item.count),
      0,
    );
    let x = 500;
    for (const col of columns) {
      col.left = x;
      col.slots = Math.max(
        3,
        Math.round((scale * Math.sqrt(col.count)) / weight),
      );
      col.width = col.slots * pitch + 32;
      x += col.width;
    }
    let y = 156;
    bands.forEach((band, index) => {
      if (!band.count) return;
      const rows = Math.max(
        ...columns.map((col) => Math.ceil(col.cells[index].length / col.slots)),
      );
      band.top = y;
      band.bottom = y + Math.max(210, rows * pitch + 48);
      for (const col of columns) {
        const items = col.cells[index];
        if (!items.length) continue;
        items.sort(
          (a, b) =>
            a.followersValue - b.followersValue ||
            a.id.localeCompare(b.id, "en"),
        );
        const depth = Math.ceil(items.length / col.slots);
        const across = Math.ceil(items.length / depth);
        const dx = Math.min(pitch * 1.35, (col.width - 32) / across);
        items.forEach((group, i) => {
          const cx =
            col.left +
            col.width / 2 +
            (Math.floor(i / depth) - (across - 1) / 2) * dx;
          const cy =
            (band.top + band.bottom) / 2 +
            ((i % depth) - (depth - 1) / 2) * pitch -
            10;
          group.x = group.baseX = cx;
          group.y = group.baseY = cy;
        });
      }
      y = band.bottom;
    });
    // 机构及企划的图位与两根轴隔开。按编号排布，账号粉丝量不决定位置。
    let accountZone = null;
    if (accounts.length) {
      const left = 500;
      x = Math.max(x, left + pitch * 4);
      const slots = Math.floor((x - left - 32) / pitch);
      const top = y + 72;
      y = top + Math.max(210, Math.ceil(accounts.length / slots) * pitch + 48);
      accountZone = {
        top,
        bottom: y,
        label: "机构企划",
        count: accounts.length,
        isAccount: true,
      };
      accounts.forEach((group, index) => {
        group.x = group.baseX = left + 72 + (index % slots) * pitch;
        group.y = group.baseY = top + 92 + Math.floor(index / slots) * pitch;
      });
    }
    return {
      accountZone,
      world: { width: x + 32, height: y + 52 },
      bands: bands.filter((b) => b.count),
      columns: columns.map(({ label, left, width, count, limit }) => ({
        label,
        left,
        width,
        count,
        unknown: limit === 0,
      })),
    };
  }

  function renderCatalogGrid() {
    const { columns, bands, world } = data;
    const bottom = bands.at(-1)?.bottom;
    const start = columns[0]?.left ?? 500;
    elements.svg.classList.add("catalog-map");
    const rows = data.accountZone ? [...bands, data.accountZone] : bands;
    rows.forEach((band, index) => {
      const fill = band.isAccount
        ? "account-zone-fill"
        : band.label === "风格待核"
          ? "unresolved-style-fill"
          : band.label === "其他风格"
            ? "axis-out-style-fill"
            : `band-fill${index % 2 ? " band-alternate" : ""}`;
      elements.bandLayer.append(
        svgElement("rect", {
          x: start,
          y: band.top,
          width: world.width - start - 32,
          height: band.bottom - band.top,
          class: fill,
        }),
      );
      elements.bandLayer.append(
        svgElement("line", {
          x1: 32,
          y1: band.top,
          x2: world.width - 32,
          y2: band.top,
          class: "band-rule",
        }),
      );
      const center = (band.top + band.bottom) / 2;
      appendSvgText(elements.bandLayer, band.label, {
        x: start - 48,
        y: center,
        class: "map-row-title",
        "text-anchor": "end",
      });
      appendSvgText(
        elements.bandLayer,
        `${band.count} ${band.isAccount ? "份" : "团"}`,
        {
          x: start - 48,
          y: center + 68,
          class: "map-row-total",
          "text-anchor": "end",
        },
      );
    });
    if (!columns.length) return;
    appendSvgText(elements.axisLayer, "粉丝量 →", {
      x: start - 48,
      y: 103,
      class: "map-axis-title",
      "text-anchor": "end",
    });
    columns.forEach((col) => {
      if (col.unknown)
        elements.bandLayer.append(
          svgElement("rect", {
            x: col.left,
            y: bands[0].top,
            width: col.width,
            height: bottom - bands[0].top,
            class: "unknown-followers-fill",
          }),
        );
      elements.axisLayer.append(
        svgElement("line", {
          x1: col.left,
          x2: col.left,
          y1: 36,
          y2: bottom,
          class: "axis-tick",
        }),
      );
      appendSvgText(elements.axisLayer, col.label, {
        x: col.left + col.width / 2,
        y: 103,
        class: "map-axis-title",
        "text-anchor": "middle",
      });
    });
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  const UNRESOLVED_CITY_KEY = "__city_unresolved__";
  const prefersReducedMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)",
  );
  const touchControls = window.matchMedia(
    "(max-width: 860px), (any-pointer: coarse)",
  );
  const groupsById = new Map(data.groups.map((group) => [group.id, group]));
  const activeGroupCount = data.groups.filter((group) => group.isActive).length;
  const accountCount = data.groups.filter((group) => group.isAccount).length;
  const nodeElements = new Map();
  const tetherElements = new Map();

  const elements = {
    groupLinkStatus: document.querySelector("#group-link-status"),
    svg: document.querySelector("#idol-map"),
    chartCanvas: document.querySelector(".chart-canvas"),
    chartGrid: document.querySelector(".chart-grid"),
    bandLayer: document.querySelector("#band-layer"),
    axisLayer: document.querySelector("#axis-layer"),
    tetherLayer: document.querySelector("#tether-layer"),
    nodeLayer: document.querySelector("#node-layer"),
    selectionRing: document.querySelector("#selection-ring"),
    chartLive: document.querySelector("#chart-live"),
    coverageLine: document.querySelector("#coverage-line"),
    publicCoverageLine: document.querySelector("#public-coverage-line"),
    evidenceSelectionNote: document.querySelector("#evidence-selection-note"),
    scopeActiveCount: document.querySelector("#scope-active-count"),
    scopeTotalCount: document.querySelector("#scope-total-count"),
    methodActiveCount: document.querySelector("#method-active-count"),
    methodTotalCount: document.querySelector("#method-total-count"),
    searchInput: document.querySelector("#idol-search"),
    searchPanel: document.querySelector("#search-panel"),
    searchResults: document.querySelector("#search-results"),
    catalogResults: document.querySelector("#catalog-results"),
    catalogStatus: document.querySelector("#catalog-search-status"),
    catalogLink: document.querySelector("#catalog-search-link"),
    clearSearch: document.querySelector("#clear-search"),
    regionFilter: document.querySelector(".region-filter"),
    regionFilterToggle: document.querySelector("#region-filter-toggle"),
    regionFilterSummary: document.querySelector("#region-filter-summary"),
    regionFilterPopover: document.querySelector("#region-filter-popover"),
    regionScopeInputs: [
      ...document.querySelectorAll('input[name="region-scope"]'),
    ],
    regionFilterTree: document.querySelector("#region-filter-tree"),
    regionMatchCount: document.querySelector("#region-match-count"),
    regionDirectoryLinks: document.querySelectorAll(".region-directory-link"),
    regionChipsBar: document.querySelector("#region-chips-bar"),
    regionChips: document.querySelector("#region-chips"),
    clearRegionFilter: document.querySelector("#clear-region-filter"),
    clearRegionPopover: document.querySelector("#clear-region-popover"),
    evidenceFilterButtons: [
      ...document.querySelectorAll("[data-evidence-filter]"),
    ],
    clearEvidenceFilter: document.querySelector("#clear-evidence-filter"),
    apiCoverageLine: document.querySelector("#api-coverage-line"),
    scopeButtons: [...document.querySelectorAll("[data-scope]")],
    statusSelect: document.getElementById?.("map-status"),
    zoomIn: document.querySelector("#zoom-in"),
    zoomOut: document.querySelector("#zoom-out"),
    zoomFit: document.querySelector("#zoom-fit"),
    mapTouch: document.querySelector("#map-touch"),
    viewportNote: document.querySelector("#viewport-note"),
    detailPanel: document.querySelector("#detail-panel"),
    jump: document.getElementById?.("map-jump"),
    selectionSummary: document.querySelector("#map-selection"),
    detailIndex: document.querySelector("#detail-index"),
    detailStatus: document.querySelector("#detail-status"),
    posterStage: document.querySelector(".poster-stage"),
    detailPoster: document.querySelector("#detail-poster"),
    posterFallback: document.querySelector("#poster-fallback"),
    posterInitials: document.querySelector("#poster-initials"),
    posterLabel: document.querySelector("#poster-label"),
    detailName: document.querySelector("#detail-name"),
    detailHandle: document.querySelector("#detail-handle"),
    detailFollowers: document.querySelector("#detail-followers"),
    detailFoundingRegion: document.querySelector("#detail-region"),
    detailActivityRegion: document.querySelector("#detail-activity-region"),
    detailStyle: document.querySelector("#detail-style"),
    detailBand: document.querySelector("#detail-band"),
    detailEditorialStyle: document.querySelector("#detail-editorial-style"),
    detailEditorialStatus: document.querySelector("#detail-editorial-status"),
    detailProfileSupplementRow: document.querySelector(
      "#detail-profile-supplement-row",
    ),
    detailProfileSupplement: document.querySelector(
      "#detail-profile-supplement",
    ),
    detailDate: document.querySelector("#detail-date"),
    detailTags: document.querySelector("#detail-tags"),
    detailNote: document.querySelector("#detail-note"),
    reviewUpdate: document.querySelector("#review-update"),
    reviewUpdateHeading: document.querySelector("#review-update-heading"),
    reviewUpdateSummary: document.querySelector("#review-update-summary"),
    reviewUpdateLinks: document.querySelector("#review-update-links"),
    profileLink: document.querySelector("#profile-link"),
    evidenceLink: document.querySelector("#evidence-link"),
    styleSourceLink: document.querySelector("#style-source-link"),
    editorialSourceLink: document.querySelector("#editorial-source-link"),
    wikiLink: document.querySelector("#wiki-link"),
    profileSupplementLink: document.querySelector("#profile-supplement-link"),
    avatarSourceLink: document.querySelector("#avatar-source-link"),
    posterSourceLink: document.querySelector("#poster-source-link"),
    profileObserved: document.querySelector("#profile-observed"),
    candidateEvidence: document.querySelector("#candidate-evidence"),
    candidateEvidenceState: document.querySelector("#candidate-evidence-state"),
    candidateProfileState: document.querySelector("#candidate-profile-state"),
    candidateProfileAvatar: document.querySelector("#candidate-profile-avatar"),
    candidateProfileAvatarFallback: document.querySelector(
      "#candidate-profile-avatar-fallback",
    ),
    candidateProfileAvatarState: document.querySelector(
      "#candidate-profile-avatar-state",
    ),
    candidateProfileAvatarNote: document.querySelector(
      "#candidate-profile-avatar-note",
    ),
    candidateProfileGate: document.querySelector("#candidate-profile-gate"),
    candidateProfileName: document.querySelector("#candidate-profile-name"),
    candidateProfileFollowers: document.querySelector(
      "#candidate-profile-followers",
    ),
    candidateProfileObserved: document.querySelector(
      "#candidate-profile-observed",
    ),
    candidateProfileBio: document.querySelector("#candidate-profile-bio"),
    candidateProfileLink: document.querySelector("#candidate-profile-link"),
    candidateTimelineState: document.querySelector("#candidate-timeline-state"),
    candidateTimelineList: document.querySelector("#candidate-timeline-list"),
    candidateSearchState: document.querySelector("#candidate-search-state"),
    candidateSearchList: document.querySelector("#candidate-search-list"),
  };

  elements.scopeActiveCount.textContent = String(activeGroupCount);
  elements.scopeTotalCount.textContent = String(data.groups.length);
  elements.methodActiveCount.textContent = String(activeGroupCount);
  elements.methodTotalCount.textContent = String(data.groups.length);
  if (data.catalog) {
    populateStatusSelect();
    document.querySelector("#method-group-count").textContent = String(
      data.groups.length - accountCount,
    );
    document.querySelector("#method-account-count").textContent =
      String(accountCount);
  }

  const overview = {
    x: -120,
    y: -100,
    width: data.world.width + 240,
    height: data.world.height + 200,
  };
  const state = {
    scope: defaultScope,
    regionScope: "any",
    selectedProvinces: new Set(),
    selectedCities: new Set(),
    selectedEvidenceFilters: new Set(),
    visibleGroups: new Set(data.groups),
    expandedProvinces: new Set(),
    selectedId: null,
    linkedGroup: null,
    emptyFilterSelection: false,
    searchMatches: [],
    activeSearchIndex: -1,
    animationFrame: null,
    aspect: null,
    view: overview,
    fitted: true,
    touchMode: false,
    drag: null,
    dragMoved: false,
  };
  // 页面使用同一份静态快照。地域、证据和素材可用性只在建表时解析。
  const regionKeys = new Map();
  const categories = elements.evidenceFilterButtons.map(
    (button) => button.dataset.evidenceFilter,
  );
  const cityProvinces = new Map();
  if (data.catalog)
    for (const { activity, founding } of data.catalog.groups.filter(
      isGroupRecord,
    )) {
      for (const slot of [activity, founding]) {
        if (!slot?.city || !slot.province) continue;
        const key = regionKey(slot.city);
        const prior = cityProvinces.get(key);
        cityProvinces.set(
          key,
          prior === undefined || regionKey(prior) === regionKey(slot.province)
            ? slot.province
            : null,
        );
      }
    }
  const filterRows = data.groups.map((group) => {
    const founding = normalizedRegionSlot(group, "founding");
    const activity = normalizedRegionSlot(group, "activity");
    const any = [founding, activity].filter(Boolean);
    // 仅“任一”纳入额外活动地。跨省时按名录唯一明确归属查省，不能一律套用主场省份。
    if (group.record && activity?.city) {
      for (const tag of group.record.tags) {
        const city = /^跨城活动 · (\p{Script=Han}{2,}市)$/u.exec(tag)?.[1];
        const province = city && cityProvinces.get(regionKey(city));
        if (province && regionKey(city) !== activity.cityKey)
          any.push(normalizedPlacement({ province, city }));
      }
    }
    const region = normalizedGroupRegion(group);
    return {
      group,
      region,
      regions: group.isAccount
        ? { any: [], founding: [], activity: [] }
        : {
            any: any.length ? any : [region],
            founding: founding ? [founding] : [],
            activity: activity ? [activity] : [],
          },
      evidence: categories.filter((key) =>
        groupMatchesEvidenceCategory(group, key),
      ),
      hasAvatar: Boolean(preferredAvatarPath(group)),
      hasCover: group.record
        ? Boolean(group.preferredVisual)
        : Boolean(safeAssetPath(group.profileCoverPath, "profile-covers")),
    };
  });
  const allRegionCatalog = buildRegionCatalog("any");
  const regionCatalogs = new Map([["any", allRegionCatalog]]);
  let regionCatalog = allRegionCatalog;
  let searchIndex;
  let searchRows = new Map();
  let catalogIndex;
  let catalogSearchVersion = 0;

  function svgElement(tagName, attributes = {}) {
    const element = document.createElementNS(SVG_NS, tagName);
    Object.entries(attributes).forEach(([name, value]) => {
      if (value !== null && value !== undefined) {
        element.setAttribute(name, String(value));
      }
    });
    return element;
  }

  function appendSvgText(parent, text, attributes = {}) {
    const element = svgElement("text", attributes);
    element.textContent = text;
    parent.append(element);
    return element;
  }

  function regionLabel(value) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  function standardProvinceLabel(value) {
    const label = regionLabel(value) || "省份待核实";
    if (
      /(?:省|市|特别行政区|自治区)$/u.test(label) ||
      ["全国", "省份待核实", "未明确", "其他"].includes(label)
    ) {
      return label;
    }
    const specialLabels = {
      北京: "北京市",
      天津: "天津市",
      上海: "上海市",
      重庆: "重庆市",
      广西: "广西壮族自治区",
      宁夏: "宁夏回族自治区",
      新疆: "新疆维吾尔自治区",
      内蒙古: "内蒙古自治区",
      香港: "香港特别行政区",
      澳门: "澳门特别行政区",
    };
    return specialLabels[label] || `${label}省`;
  }

  function standardCityLabel(value) {
    const label = regionLabel(value);
    return label?.replace(/市$/u, "") || null;
  }

  function regionKey(value) {
    const raw = String(value || "");
    if (regionKeys.has(raw)) return regionKeys.get(raw);
    const key = raw
      .normalize("NFKC")
      .trim()
      .replace(/(?:壮族|回族|维吾尔)自治区$/u, "")
      .replace(/(?:特别行政区|自治区|省|市)$/u, "")
      .replace(/\s+/g, "")
      .toLocaleLowerCase("zh-CN");
    regionKeys.set(raw, key);
    return key;
  }

  function regionResolutionState(group) {
    return (
      group.regionPlacement?.resolutionState ||
      (typeof group.regionNormalized === "object"
        ? group.regionNormalized?.resolutionState
        : null) ||
      null
    );
  }

  function reliableNormalizedCity(normalized) {
    if (!normalized?.city || normalized.cityKey === UNRESOLVED_CITY_KEY)
      return false;
    const resolutionState = normalized.resolutionState;
    if (!resolutionState) return true;
    return [
      "resolved",
      "verified",
      "city_resolved",
      "city_verified",
      "exact_city",
      "city_exact",
      "direct_municipality",
      "evidence_text",
    ].includes(resolutionState);
  }

  function reliableNormalizedProvince(normalized) {
    return Boolean(
      normalized?.province &&
      normalized.resolutionState !== "unknown" &&
      !/待核实/u.test(normalized.province) &&
      normalized.provinceKey !== regionKey("省份待核实"),
    );
  }

  function normalizedPlacement(placement, fallback = {}) {
    const source = placement && typeof placement === "object" ? placement : {};
    let province = regionLabel(
      source.province ||
        source.provinceName ||
        source.provinceLabel ||
        fallback.province,
    );
    const city = standardCityLabel(
      source.city || source.cityName || source.cityLabel || fallback.city,
    );
    province = standardProvinceLabel(province || "省份待核实");
    return {
      province,
      provinceKey: regionKey(province),
      city,
      cityKey: city ? regionKey(city) : UNRESOLVED_CITY_KEY,
      resolutionState:
        source.resolutionState || fallback.resolutionState || null,
      conflict: source.conflict ?? false,
      manualReview: source.manualReview ?? false,
    };
  }

  function normalizedGroupRegion(group) {
    const placement =
      group.regionPlacement && typeof group.regionPlacement === "object"
        ? group.regionPlacement
        : {};
    const normalized =
      group.regionNormalized && typeof group.regionNormalized === "object"
        ? group.regionNormalized
        : {};
    let province = regionLabel(
      placement.province ||
        placement.provinceName ||
        placement.provinceLabel ||
        normalized.province ||
        normalized.provinceName ||
        normalized.provinceLabel,
    );
    let city = standardCityLabel(
      placement.city ||
        placement.cityName ||
        placement.cityLabel ||
        normalized.city ||
        normalized.cityName ||
        normalized.cityLabel,
    );

    if (!province && typeof group.regionNormalized === "string") {
      const parts = group.regionNormalized
        .split(/[／/·>|]/u)
        .map((part) => part.trim())
        .filter(Boolean);
      province = regionLabel(parts[0]);
      city = regionLabel(parts[1]);
      city = standardCityLabel(city);
    }
    return normalizedPlacement(placement, {
      province: province || regionLabel(group.region),
      city,
      resolutionState: regionResolutionState(group),
    });
  }

  function rawRegionSlot(group, role) {
    const placement =
      group.regionPlacement && typeof group.regionPlacement === "object"
        ? group.regionPlacement
        : null;
    if (!placement) return null;
    if (placement[role] && typeof placement[role] === "object") {
      return placement[role];
    }
    return placement.primaryRole === role ? placement : null;
  }

  function normalizedRegionSlot(group, role) {
    const slot = rawRegionSlot(group, role);
    return slot ? normalizedPlacement(slot) : null;
  }

  function regionResolutionLabel(normalized) {
    const stateValue = normalized.resolutionState;
    const labels = {
      resolved: "城市已可靠解析",
      verified: "城市已可靠解析",
      city_resolved: "城市已可靠解析",
      city_verified: "城市已可靠解析",
      exact_city: "城市已可靠解析",
      city_exact: "城市已可靠解析",
      direct_municipality: "直辖市标准化",
      evidence_text: "公开文本解析",
      city_unresolved: "城市待核实",
      province_only: "仅解析到省级",
      unresolved: "地域待核实",
      unknown: "地域待核实",
      ambiguous: "城市存在歧义",
    };
    if (labels[stateValue]) return labels[stateValue];
    if (!normalized.city) return "仅解析到省级";
    return reliableNormalizedCity(normalized) ? null : "城市待核实";
  }

  function needsRegionManualReview(normalized) {
    const conflict = normalized?.conflict;
    const hasConflict =
      conflict === true ||
      (Array.isArray(conflict) && conflict.length > 0) ||
      (typeof conflict === "string" &&
        !["", "none", "false", "resolved"].includes(
          conflict.trim().toLocaleLowerCase("zh-CN"),
        ));
    return normalized?.manualReview === true || hasConflict;
  }

  function regionCaption(province, city, separator = " · ") {
    if (city && province === `${city}市`) return province;
    return `${province}${separator}${city || "城市待核实"}`;
  }

  function formatRegionSlot(group, role) {
    if (group.record) {
      const slot = group.record[role];
      if (!slot?.city)
        return slot?.province ? slot.province + " · 城市待核实" : "暂无记录";
      if (!slot.province || regionKey(slot.province) === regionKey(slot.city))
        return slot.city;
      return slot.province + " · " + slot.city;
    }
    const normalized = normalizedRegionSlot(group, role);
    if (!normalized) return "待核实（未提供该城市资料）";
    const cityReliable = reliableNormalizedCity(normalized);
    const resolutionLabel = regionResolutionLabel(normalized);
    const qualifiers = [];
    if (!cityReliable) qualifiers.push(resolutionLabel || "城市待核实");
    if (needsRegionManualReview(normalized)) {
      qualifiers.push("存在冲突，待人工复核");
    }
    const caption = regionCaption(
      normalized.province,
      cityReliable ? normalized.city : null,
    );
    return `${caption}${qualifiers.length ? `（${[...new Set(qualifiers)].join("；")}）` : ""}`;
  }

  function buildRegionCatalog(scope = "any") {
    const provinces = new Map();
    const ensureProvince = (label) => {
      const safeLabel = standardProvinceLabel(label);
      const key = regionKey(safeLabel);
      if (!provinces.has(key)) {
        provinces.set(key, {
          key,
          label: safeLabel,
          count: 0,
          cities: new Map(),
        });
      }
      return provinces.get(key);
    };
    const addCity = (province, cityLabel) => {
      const safeLabel = standardCityLabel(cityLabel);
      if (!safeLabel) return;
      const key = regionKey(safeLabel);
      if (!province.cities.has(key)) {
        province.cities.set(key, { key, label: safeLabel, count: 0 });
      }
      return province.cities.get(key);
    };

    filterRows.forEach(({ regions }) => {
      const seenProvinces = new Set();
      const seenCities = new Set();
      regions[scope].forEach((normalized) => {
        if (!reliableNormalizedProvince(normalized)) return;
        const province = ensureProvince(normalized.province);
        if (!seenProvinces.has(province.key)) {
          province.count += 1;
          seenProvinces.add(province.key);
        }
        if (!reliableNormalizedCity(normalized)) return;
        const city = addCity(province, normalized.city);
        const selectionKey = citySelectionKey(province.key, city.key);
        if (!seenCities.has(selectionKey)) {
          city.count += 1;
          seenCities.add(selectionKey);
        }
      });
    });

    return [...provinces.values()]
      .map((province) => ({
        ...province,
        cities: [...province.cities.values()].sort((a, b) =>
          a.label.localeCompare(b.label, "zh-CN"),
        ),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  }

  function safeHttpsUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value);
      // 历史图保留原始文字，已跳转门户、误指同名剧集的两个旧链接停止跳转。
      if (
        url.href === "https://www.sina.cn/news/detail/5323208208425079.html" ||
        url.href === "https://www.sina.cn/news/detail/5331516628666453.html"
      )
        return null;
      return url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.port
        ? url.href
        : null;
    } catch {
      return null;
    }
  }

  function safeCandidateWeiboUrl(value) {
    const safeUrl = safeHttpsUrl(value);
    if (!safeUrl) return null;
    const hostname = new URL(safeUrl).hostname.toLowerCase();
    return hostname === "weibo.com" || hostname === "www.weibo.com"
      ? safeUrl
      : null;
  }

  function safeCandidateAvatarPath(value, groupId) {
    const match = String(value ?? "").match(
      /^assets\/weibo-api-avatar-candidates\/(g\d{3})\.(?:jpg|png|webp)$/u,
    );
    return match?.[1] === groupId ? value : null;
  }

  function safeAssetPath(value, folder) {
    if (!value) return null;
    const pattern = new RegExp(
      `^assets/${folder}/[a-z0-9_-]+\\.(?:jpe?g|png|webp)$`,
      "i",
    );
    return pattern.test(value) ? value : null;
  }

  function preferredAvatarPath(group) {
    if (group.record) {
      const src = group.record.avatar?.src;
      return group.retiredAccount
        ? null
        : safeAssetPath(src, "avatars") ||
            safeAssetPath(src, "weibo-avatars") ||
            safeAssetPath(src, "weibo-api-avatar-candidates") ||
            safeVisualAssetPath(src);
    }
    return (
      safeAssetPath(group.weiboAvatarPath, "weibo-avatars") ||
      safeAssetPath(group.weiboAvatarPath, "weibo-api-avatar-candidates") ||
      safeAssetPath(group.avatarPath, "avatars") ||
      safeAssetPath(group.avatarPath, "weibo-avatars")
    );
  }

  function safeVisualAssetPath(value) {
    return (
      safeAssetPath(value, "group-visuals") ||
      safeAssetPath(value, "posters") ||
      safeAssetPath(value, "profile-covers") ||
      safeAssetPath(value, "weibo-cached-visuals")
    );
  }

  function normalizedStylePlacement(group) {
    const placement = group.stylePlacement;
    if (
      placement &&
      ["verified_axis", "axis_out", "unresolved"].includes(placement.kind)
    ) {
      return {
        kind: placement.kind,
        lane: placement.lane || null,
        label: placement.label || group.styleBand || "未判定／阻塞",
        comparable: Boolean(placement.comparable),
        score: Number.isFinite(placement.score) ? placement.score : null,
      };
    }

    const editorial = group.editorialStyle;
    if (editorial && typeof editorial === "object") {
      const label = editorial.layoutBand || group.styleBand;
      if (editorial.axisBand === "axis_out") {
        return {
          kind: "axis_out",
          lane: "axis_out",
          label: label || "轴外编辑风格",
          comparable: false,
          score: null,
        };
      }
      if (editorial.axisBand === "unresolved") {
        return {
          kind: "unresolved",
          lane: "unresolved",
          label: label || "未判定",
          comparable: false,
          score: null,
        };
      }
      if (
        Number.isFinite(editorial.score) ||
        Number.isFinite(group.styleScore)
      ) {
        return {
          kind: "verified_axis",
          lane: editorial.axisBand || label,
          label: label || "宽口径编辑风格",
          comparable: true,
          score: Number.isFinite(editorial.score)
            ? editorial.score
            : group.styleScore,
        };
      }
    }

    const sourceState = group.fieldEvidence?.style?.state;
    if (
      sourceState === "verified" ||
      (Number.isFinite(group.styleScore) && group.styleBand !== "风格未判定")
    ) {
      return {
        kind: "verified_axis",
        lane: group.styleBand,
        label: group.styleBand || "宽口径编辑风格",
        comparable: true,
        score: Number.isFinite(group.styleScore) ? group.styleScore : null,
      };
    }
    if (sourceState === "axis_out") {
      return {
        kind: "axis_out",
        lane: "axis_out",
        label: "轴外编辑风格",
        comparable: false,
        score: null,
      };
    }
    return {
      kind: "unresolved",
      lane: sourceState === "blocked" ? "blocked" : "unresolved",
      label: sourceState === "blocked" ? "身份阻塞／未判定" : "未判定",
      comparable: false,
      score: null,
    };
  }

  function normalizedEditorialStyle(group) {
    if (group.editorialStyle && typeof group.editorialStyle === "object") {
      return {
        displayLabel:
          group.editorialStyle.displayLabel ||
          group.editorialStyle.conclusion ||
          "未形成宽口径结论",
        conclusion: group.editorialStyle.conclusion || null,
        epistemicStatus: group.editorialStyle.epistemicStatus || "unreviewed",
        confidence: group.editorialStyle.confidence || null,
        axisBand: group.editorialStyle.axisBand || null,
        rationale: group.editorialStyle.rationale || null,
        evidenceSummary: group.editorialStyle.evidenceSummary || null,
        sourceUrl: group.editorialStyle.sourceUrl || null,
      };
    }

    const legacyLabel =
      group.originalPrimaryStyle && group.originalPrimaryStyle !== "无法判断"
        ? group.originalPrimaryStyle
        : null;
    return {
      displayLabel: legacyLabel || "尚无宽口径风格结论",
      conclusion: null,
      epistemicStatus: legacyLabel ? "legacy_editorial" : "unreviewed",
      confidence: null,
      axisBand: null,
      rationale: null,
      evidenceSummary: null,
      sourceUrl: null,
    };
  }

  function epistemicStatusLabel(value) {
    const labels = {
      fact: "公开事实",
      inference: "编辑推断",
      guess: "编辑猜测",
      uncertain: "证据不确定",
      verified: "证据充分",
      strong: "强证据",
      moderate: "中等证据",
      weak: "弱证据线索",
      tentative: "暂定线索",
      inferred: "编辑性归纳",
      legacy_editorial: "旧档案编辑口径",
      not_found: "未取得证据",
      blocked: "身份阻塞",
      unreviewed: "尚未核对",
      unresolved: "未判定",
    };
    return labels[value] || String(value || "尚未核对").replaceAll("_", " ");
  }

  function confidenceLabel(value) {
    const labels = { high: "高", medium: "中", low: "低" };
    return labels[value] || (value ? String(value) : "未标注");
  }

  function strictMusicLabel(group) {
    const strictMusic =
      group.strictMusicAxisV2 && typeof group.strictMusicAxisV2 === "object"
        ? group.strictMusicAxisV2
        : {};
    const styleEvidence = group.fieldEvidence?.style;
    const strictState = strictMusic.state || styleEvidence?.state;
    const strictLabel =
      strictMusic.primaryStyle ||
      styleEvidence?.assignedStyle ||
      (strictMusic.styleBand && strictMusic.styleBand !== "风格未判定"
        ? strictMusic.styleBand
        : null);
    if (strictState === "verified") return strictLabel || "已验证音乐定位";
    if (strictState === "axis_out") return strictLabel || "轴外音乐定位";
    if (strictState === "blocked") return "身份阻塞，未进行音乐判定";
    if (strictState === "not_found") return "未取得严格整团音乐定位";
    if (strictLabel) return strictLabel;
    return "严格音乐定位尚未判定";
  }

  function normalizedProfileSupplement(group) {
    const raw =
      group.editorialProfile ||
      group.profileSupplement ||
      group.editorialProfileSupplement;
    if (!raw) return null;
    if (typeof raw === "string") {
      const url = safeHttpsUrl(raw);
      return url
        ? {
            label: "补充公开主页候选",
            url,
            appliedFields: [],
            rationale: null,
          }
        : null;
    }
    if (typeof raw !== "object") return null;
    const url = safeHttpsUrl(
      raw.profileUrl || raw.pageUrl || raw.url || raw.sourceUrl,
    );
    const label =
      raw.displayName ||
      raw.handle ||
      raw.label ||
      raw.title ||
      "补充公开主页候选";
    return {
      label,
      url,
      appliedFields: Array.isArray(raw.appliedFields)
        ? raw.appliedFields.filter((field) =>
            [
              "identity",
              "followers",
              "displayName",
              "profileBio",
              "avatar",
            ].includes(field),
          )
        : [],
      rationale:
        raw.rationale || raw.reason || raw.note || raw.identityReason || null,
    };
  }

  function isSupersededProfileWarning(warning, group, profileSupplement) {
    if (!profileSupplement) return false;
    const appliedFields = new Set(profileSupplement.appliedFields || []);
    const message = String(warning || "");
    if (/^粉丝量未取得/u.test(message)) {
      return (
        appliedFields.has("followers") &&
        group.followersKnown &&
        Number.isFinite(group.followersValue)
      );
    }
    if (/^头像未取得/u.test(message)) {
      return appliedFields.has("avatar") && Boolean(group.weiboAvatarPath);
    }
    if (
      /^(?:身份定向复核未取得|候选 UID 的展示名与团名不匹配)/u.test(message)
    ) {
      return (
        appliedFields.has("identity") &&
        Boolean(group.weiboUid && safeHttpsUrl(group.profileUrl))
      );
    }
    return false;
  }

  function placementClassName(kind) {
    return {
      verified_axis: "is-verified-axis",
      axis_out: "is-axis-out",
      unresolved: "is-unresolved",
    }[kind];
  }

  let axisFormatter;
  function compactNumber(value) {
    axisFormatter ??= new Intl.NumberFormat("zh-CN", {
      notation: "compact",
      maximumFractionDigits: 1,
    });
    return axisFormatter.format(value);
  }

  function followersLabel(group) {
    if (group.record)
      return group.retiredAccount ? "账号已变更" : group.followersText;
    if (group.retiredAccount) return "历史图位 · 账号已变更";
    if (!group.followersKnown) return group.followersText;
    return group.uidConfidence === "medium"
      ? `候选${group.followersText}（UID 中置信）`
      : group.followersText;
  }

  function normalizeSearch(value) {
    return String(value || "")
      .normalize("NFKC")
      .toLocaleLowerCase("zh-CN")
      .replace(/[\s@·・_\-—–/\\()[\]【】（）.]+/g, "");
  }

  function isSubsequence(query, candidate) {
    let queryIndex = 0;
    for (const character of candidate) {
      if (character === query[queryIndex]) queryIndex += 1;
      if (queryIndex === query.length) return true;
    }
    return false;
  }

  function searchFields(group, region) {
    if (group.record) {
      const { name, handle, aliases, activity, founding, status, tags } =
        group.record;
      return [
        name,
        handle,
        ...aliases,
        group.id,
        ...(group.isAccount
          ? []
          : [
              activity?.city,
              activity?.province,
              founding?.city,
              founding?.province,
            ]),
        group.style.label,
        group.style.lane,
        status,
        ...tags,
      ].filter(Boolean);
    }
    return [
      group.name,
      group.handle,
      group.handleKey,
      group.profileDisplayName,
      group.primaryStyle,
      group.styleBand,
      group.editorialStyle?.displayLabel,
      group.editorialStyle?.conclusion,
      group.editorialStyle?.axisBand,
      group.editorialStyle?.evidenceSummary,
      group.stylePlacement?.label,
      group.stylePlacement?.lane,
      region.province,
      region.city,
      ...(group.secondaryTags || []),
      ...(group.publicReview?.aliases || []),
      ...(group.priorLabels || []),
    ].filter(Boolean);
  }

  function prepareSearchIndex() {
    if (searchIndex) return;
    const normalized = new Map();
    const entries = new Map();
    filterRows.forEach(({ group, region }, index) => {
      searchFields(group, region).forEach((field, position) => {
        if (!normalized.has(field))
          normalized.set(field, normalizeSearch(field));
        const text = normalized.get(field);
        if (!text) return;
        if (!entries.has(text)) entries.set(text, []);
        // 同一团体的重复字段只保留最早出现的权重。前三项按过滤空值后的原顺序计算。
        const targets = entries.get(text);
        if (targets.at(-1)?.index !== index) {
          const bonus = group.record
            ? position === 0
              ? 100
              : position <= group.record.aliases.length + 1
                ? 60
                : 0
            : position < 3
              ? 40
              : 0;
          targets.push({ index, bonus });
        }
      });
    });
    // 旧规则的子序列必含首字，模糊匹配则可能只含中间的相邻字对。
    // 两类命中取并集，仍按 UTF-16 切分字对，兼容原有的补充平面字符。
    searchIndex = new Map();
    for (const [text, targets] of entries) {
      const entry = { text, targets };
      const tokens = new Set();
      for (let i = 0; i < text.length; i += 1) {
        tokens.add(text[i]);
        if (i > 0) tokens.add(text.slice(i - 1, i + 1));
      }
      for (const token of tokens) {
        if (!searchIndex.has(token)) searchIndex.set(token, []);
        searchIndex.get(token).push(entry);
      }
    }
  }

  function scoreCandidate(candidate, query, similarity) {
    if (candidate === query) return 1000;
    const offset = candidate.indexOf(query);
    if (offset === 0)
      return 820 - Math.min(candidate.length - query.length, 80);
    if (offset > 0) return 650 - offset * 4;
    if (query.length === 1) return 0;
    if (similarity >= 0.34) return 330 + similarity * 180;
    if (candidate.length >= query.length && isSubsequence(query, candidate))
      return 260 - candidate.length;
    return 0;
  }

  function searchGroups(rawQuery) {
    const query = normalizeSearch(rawQuery);
    if (!query) return [];
    prepareSearchIndex();
    const candidates = new Set(searchIndex.get(query[0]));
    const similarities = new Map();
    // 两字查询若未直接命中，唯一的字对也必然不命中。
    if (query.length > 2) {
      const bigrams = new Set();
      for (let i = 1; i < query.length; i += 1) {
        bigrams.add(query.slice(i - 1, i + 1));
      }
      const overlaps = new Map();
      for (const pair of bigrams) {
        for (const entry of searchIndex.get(pair) || []) {
          overlaps.set(entry, (overlaps.get(entry) || 0) + 1);
        }
      }
      for (const [entry, count] of overlaps) {
        const similarity = count / bigrams.size;
        if (similarity < 0.34) continue;
        candidates.add(entry);
        similarities.set(entry, similarity);
      }
    }
    const scores = new Float64Array(data.groups.length);
    for (const entry of candidates) {
      const score = scoreCandidate(
        entry.text,
        query,
        similarities.get(entry) || 0,
      );
      if (score <= 0) continue;
      for (const { index, bonus } of entry.targets) {
        scores[index] = Math.max(scores[index], score + bonus);
      }
    }
    const matches = [];
    data.groups.forEach((group, index) => {
      if (scores[index] && groupIsVisible(group)) {
        matches.push({ group, score: scores[index] });
      }
    });
    return matches
      .sort(
        (a, b) =>
          b.score - a.score || a.group.sourceOrder - b.group.sourceOrder,
      )
      .slice(0, 10)
      .map((entry) => entry.group);
  }

  function bandPlacementKind(band) {
    if (["verified_axis", "axis_out", "unresolved"].includes(band.kind)) {
      return band.kind;
    }
    if (
      ["verified_axis", "axis_out", "unresolved"].includes(band.placementKind)
    ) {
      return band.placementKind;
    }
    if (/轴外/u.test(band.label || "")) return "axis_out";
    if (/未判定|阻塞|待核/u.test(band.label || "")) return "unresolved";
    return "verified_axis";
  }

  function renderBands() {
    if (data.catalog) return renderCatalogGrid();
    const { world } = data;
    data.bands.forEach((band, index) => {
      const placementKind = bandPlacementKind(band);
      const isComparable =
        placementKind === "verified_axis" && band.comparable !== false;
      const fill = svgElement("rect", {
        x: isComparable ? world.knownXStart - 55 : 120,
        y: band.top,
        width: isComparable
          ? world.knownXEnd - world.knownXStart + 110
          : world.width - 240,
        height: band.bottom - band.top,
        class:
          placementKind === "axis_out"
            ? "axis-out-style-fill"
            : placementKind === "unresolved"
              ? "unresolved-style-fill"
              : `band-fill${index % 2 === 1 ? " band-alternate" : ""}`,
      });
      elements.bandLayer.append(fill);

      elements.bandLayer.append(
        svgElement("line", {
          x1: isComparable ? world.knownXStart - 55 : 120,
          y1: band.bottom,
          x2: isComparable ? world.knownXEnd + 55 : world.width - 120,
          y2: band.bottom,
          class: `band-rule${isComparable ? "" : " is-categorical"}`,
        }),
      );

      const labelY = band.top + 28;
      appendSvgText(elements.bandLayer, band.label, {
        x: world.followerUnknownXEnd + 82,
        y: labelY,
        class: "band-label",
        "text-anchor": "end",
      });
      appendSvgText(
        elements.bandLayer,
        band.description ||
          (isComparable
            ? styleBandCaption(band.label)
            : placementKind === "axis_out"
              ? "宽口径轴外编辑风格 · 带内纵向不表示程度"
              : "未判定或身份阻塞 · 不参与纵轴比较"),
        {
          x: world.followerUnknownXEnd + 82,
          y: labelY + 24,
          class: "band-sublabel",
          "text-anchor": "end",
        },
      );
    });

    elements.bandLayer.append(
      svgElement("rect", {
        x: world.followerUnknownXStart,
        y: 120,
        width: world.followerUnknownXEnd - world.followerUnknownXStart,
        height:
          Math.max(
            world.unknownStyleBottom || 0,
            ...data.bands.map((band) => band.bottom),
          ) - 120,
        class: "unknown-followers-fill",
      }),
    );
  }

  function configureWorld() {
    [elements.chartCanvas, elements.chartGrid].forEach((rectangle) => {
      rectangle.setAttribute("width", String(data.world.width));
      rectangle.setAttribute("height", String(data.world.height));
    });
    // 首帧使用 SVG 自带的 xMidYMid meet，浏览器在排版时就能居中显示完整图。
    elements.svg.classList.add("is-overview");
    const { x, y, width, height } = overview;
    elements.svg.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
  }

  function styleBandCaption(label) {
    const captions = {
      强摇滚: "重型 · 朋克 · 核",
      "偏摇滚／实验": "另类 · 暗黑 · 实验",
      "中性／主题企划": "主题 · 综合 · 电子",
      "偏王道／梦幻治愈": "梦幻 · 治愈 · 轻甜",
      强王道: "传统王道 · 元气",
    };
    return captions[label] || "编辑性风格分带";
  }

  function renderAxes() {
    if (data.catalog) return;
    const { world, followerDomain } = data;
    elements.axisLayer.append(
      svgElement("line", {
        x1: world.knownXStart,
        y1: world.axisY,
        x2: world.knownXEnd,
        y2: world.axisY,
        class: "axis-line",
      }),
      svgElement("line", {
        x1: world.followerUnknownXEnd + 100,
        y1: 100,
        x2: world.followerUnknownXEnd + 100,
        y2: world.unknownStyleBottom,
        class: "unknown-divider",
      }),
    );

    followerDomain.ticks.forEach((tick) => {
      elements.axisLayer.append(
        svgElement("line", {
          x1: tick.x,
          y1: 105,
          x2: tick.x,
          y2: world.axisY + 16,
          class: "axis-tick",
        }),
      );
      appendSvgText(elements.axisLayer, compactNumber(tick.value), {
        x: tick.x,
        y: world.axisY + 42,
        class: "axis-label",
        "text-anchor": "middle",
      });
    });

    appendSvgText(elements.axisLayer, "历史粉丝量（对数轴）  →", {
      x: world.knownXEnd,
      y: world.axisY + 78,
      class: "axis-title",
      "text-anchor": "end",
    });
    appendSvgText(elements.axisLayer, "粉丝量待核实", {
      x: world.followerUnknownXStart + 24,
      y: 92,
      class: "band-label",
    });
    appendSvgText(elements.axisLayer, "独立区域 · 不参与横轴排序", {
      x: world.followerUnknownXStart + 24,
      y: 118,
      class: "unknown-label",
    });
    appendSvgText(
      elements.axisLayer,
      `已知范围 ${compactNumber(followerDomain.minimum)}—${compactNumber(followerDomain.maximum)}`,
      {
        x: world.knownXStart,
        y: world.axisY + 78,
        class: "unknown-label",
      },
    );
  }

  const atlas = window.IDOL_SITE?.atlas;
  const tiles = new Map();
  let tileTimer;
  function loadAvatar(visual, avatarPath, previous) {
    const thumbnail = window.IDOL_SITE?.mapThumbnail?.(avatarPath);
    const image = svgElement("image", {
      href: thumbnail || avatarPath,
      x: -25,
      y: -25,
      width: 50,
      height: 50,
      class: "avatar-image",
      "clip-path": "url(#avatar-clip)",
      preserveAspectRatio: "xMidYMid slice",
    });
    image.addEventListener("error", () => {
      if (thumbnail && image.getAttribute("href") !== avatarPath)
        image.setAttribute("href", avatarPath);
      else image.classList.add("is-broken");
    });
    if (previous)
      image.addEventListener("load", () => previous.remove(), { once: true });
    visual.append(image);
  }
  let atlasUnavailable = false;
  function updateAvatarResolution() {
    if (!tiles.size) return;
    clearTimeout(tileTimer);
    tileTimer = setTimeout(() => {
      const { x, y, width, height } = state.view;
      const size = (elements.svg.clientWidth * 50) / width;
      if (size < 14) return;
      for (const [group, upgrade] of tiles) {
        if (
          group.x < x - 30 ||
          group.x > x + width + 30 ||
          group.y < y - 30 ||
          group.y > y + height + 30 ||
          !groupIsVisible(group)
        )
          continue;
        if (
          upgrade.tiled &&
          !atlasUnavailable &&
          size * (window.devicePixelRatio || 1) <=
            Math.floor(atlas.side / atlas.columns)
        )
          continue;
        upgrade();
        tiles.delete(group);
      }
    }, 120);
  }

  function renderNodes() {
    if (atlas) {
      const shared = svgElement("image", {
        id: "map-avatar-atlas",
        href: atlas.file,
        width: atlas.side,
        height: atlas.side,
      });
      shared.addEventListener(
        "error",
        () => {
          atlasUnavailable = true;
          updateAvatarResolution();
        },
        { once: true },
      );
      elements.svg.querySelector("defs").append(shared);
    }
    const tetherFragment = document.createDocumentFragment();
    const nodeFragment = document.createDocumentFragment();

    data.groups.forEach((group) => {
      const placement = normalizedStylePlacement(group);
      const editorialStyle = normalizedEditorialStyle(group);
      const displacement = Math.hypot(
        group.x - group.baseX,
        group.y - group.baseY,
      );
      if (displacement > 7) {
        const tether = svgElement("line", {
          x1: group.baseX,
          y1: group.baseY,
          x2: group.x,
          y2: group.y,
          class: `tether${group.isActive ? "" : " is-non-active"}`,
          "data-id": group.id,
        });
        tetherElements.set(group.id, tether);
        tetherFragment.append(tether);
      }

      const node = svgElement("g", {
        class: `idol-node ${placementClassName(placement.kind)}${group.isActive ? "" : " is-non-active"}${group.uidConfidence === "medium" ? " is-medium-identity" : ""}`,
        transform: `translate(${group.x} ${group.y})`,
        tabindex: "-1",
        role: "button",
        "data-id": group.id,
        "aria-label": group.record
          ? `${group.name}，${group.status}，${formatRegionSlot(group, "activity")}，粉丝量${followersLabel(group)}，${group.style.basisLabel}，${group.style.label}`
          : `${group.name}，${followersLabel(group)}，宽口径编辑风格：${editorialStyle.displayLabel}，图上位置：${placement.label}`,
      });
      const title = svgElement("title");
      title.textContent = `${group.name}｜${followersLabel(group)}｜${placement.label}｜${editorialStyle.displayLabel}`;
      node.append(title);

      const visual = svgElement("g", { class: "node-visual" });
      visual.append(
        svgElement("circle", { r: 30, class: "node-focus" }),
        svgElement("circle", { r: 25, class: "node-disc" }),
      );

      const initials = appendSvgText(visual, group.initials || "?", {
        x: 0,
        y: 7,
        class: "node-initials",
      });
      initials.setAttribute("aria-hidden", "true");

      const avatarPath = preferredAvatarPath(group);
      if (group.isAccount) node.classList.add("is-account");
      if (group.record && avatarPath) node.classList.add("has-avatar");
      if (avatarPath) {
        const index = atlas?.positions[avatarPath];
        if (Number.isInteger(index)) {
          const tile = Math.floor(atlas.side / atlas.columns);
          const viewport = svgElement("svg", {
            x: -25,
            y: -25,
            width: 50,
            height: 50,
            viewBox: [
              (index % atlas.columns) * tile + 1,
              Math.floor(index / atlas.columns) * tile + 1,
              tile - 2,
              tile - 2,
            ].join(" "),
            overflow: "hidden",
          });
          viewport.append(svgElement("use", { href: "#map-avatar-atlas" }));
          const clipped = svgElement("g", {
            "clip-path": "url(#avatar-clip)",
            class: "avatar-image",
          });
          clipped.append(viewport);
          visual.append(clipped);
          const upgrade = () => loadAvatar(visual, avatarPath, clipped);
          upgrade.tiled = true;
          tiles.set(group, upgrade);
        } else if (group.record)
          tiles.set(group, () => loadAvatar(visual, avatarPath));
        else loadAvatar(visual, avatarPath);
      }

      appendSvgText(visual, group.shortName || group.name, {
        x: 0,
        y: 45,
        class: "node-name",
      });
      node.append(visual);

      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectGroup(group.id, { focus: true, scrollDetail: true });
          return;
        }
        const directionByKey = {
          ArrowLeft: "left",
          ArrowRight: "right",
          ArrowUp: "up",
          ArrowDown: "down",
        };
        const direction = directionByKey[event.key];
        if (direction) {
          event.preventDefault();
          const nextGroup = findDirectionalGroup(group, direction);
          if (nextGroup) {
            selectGroup(nextGroup.id);
            revealKeyboardTarget(nextGroup);
            nodeElements.get(nextGroup.id)?.focus();
          }
        }
      });

      nodeElements.set(group.id, node);
      nodeFragment.append(node);
    });

    elements.tetherLayer.append(tetherFragment);
    elements.nodeLayer.append(nodeFragment);
  }

  function findDirectionalGroup(currentGroup, direction) {
    const horizontal = direction === "left" || direction === "right";
    const sign = direction === "left" || direction === "up" ? -1 : 1;
    let best = null;
    let bestScore = Number.POSITIVE_INFINITY;

    data.groups.forEach((candidate) => {
      if (candidate.id === currentGroup.id) return;
      if (!groupIsVisible(candidate)) return;
      const deltaX = candidate.x - currentGroup.x;
      const deltaY = candidate.y - currentGroup.y;
      const primaryDelta = horizontal ? deltaX : deltaY;
      const crossDelta = horizontal ? deltaY : deltaX;
      if (primaryDelta * sign <= 1) return;
      const score = Math.abs(primaryDelta) + Math.abs(crossDelta) * 1.35;
      if (score < bestScore) {
        best = candidate;
        bestScore = score;
      }
    });
    return best;
  }

  function setLink(element, href, label, unavailableLabel = "暂无可用链接") {
    const safeHref = safeHttpsUrl(href);
    if (safeHref) {
      element.href = safeHref;
      element.textContent = label;
      element.classList.remove("is-disabled");
      element.removeAttribute("aria-disabled");
      element.tabIndex = 0;
    } else {
      element.removeAttribute("href");
      element.textContent = unavailableLabel;
      element.classList.add("is-disabled");
      element.setAttribute("aria-disabled", "true");
      element.tabIndex = -1;
    }
  }

  function fallbackProfileUrl(group) {
    if (!group.handleKey) return null;
    return `https://weibo.com/n/${encodeURIComponent(group.handleKey)}`;
  }

  let observationFormatter;
  function formatObservedDate(value) {
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    observationFormatter ??= new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return observationFormatter.format(date);
  }

  function sourceKind(url) {
    const safeUrl = safeHttpsUrl(url);
    if (!safeUrl) return "不可用来源";
    const hostname = new URL(safeUrl).hostname.toLowerCase();
    if (hostname === "weibo.com" || hostname.endsWith(".weibo.com")) {
      return "微博官号";
    }
    if (hostname === "sina.cn" || hostname.endsWith(".sina.cn")) {
      return "新浪公开页";
    }
    if (
      hostname === "chinaidols.fandom.com" ||
      hostname.endsWith(".chinaidols.fandom.com")
    ) {
      return "China Idols Wiki";
    }
    if (hostname === "idol.schoid.cn") return "团体资料目录";
    return hostname;
  }

  function wikiLinkConfig(group) {
    const wikiCandidate = group.wiki || group.wikiReview;
    const wiki =
      wikiCandidate && typeof wikiCandidate === "object" ? wikiCandidate : {};
    const stateAliases = {
      matched: "exact_page",
      exact_page: "exact_page",
      candidate: "candidate",
      not_found: "searched_not_found",
      searched_not_found: "searched_not_found",
      unreviewed: "unreviewed",
      not_checked: "unreviewed",
    };
    const state = stateAliases[wiki.state] || "unreviewed";
    const exactPageUrl = safeHttpsUrl(wiki.pageUrl);
    if (state === "exact_page" && exactPageUrl) {
      const kind = sourceKind(exactPageUrl);
      return {
        href: exactPageUrl,
        label: wiki.title
          ? `${kind}：${wiki.title} ↗`
          : `打开${kind}精确团体条目 ↗`,
        unavailableLabel: "精确团体条目不可用",
      };
    }

    const labels = {
      candidate: "Wiki 候选未绑定 · 打开安全搜索入口 ↗",
      searched_not_found: "Wiki 暂无精确条目 · 打开安全搜索入口 ↗",
      unreviewed: "Wiki 尚未核对 · 打开安全搜索入口 ↗",
    };
    const unavailableLabels = {
      candidate: "Wiki 候选未绑定 · 暂无安全搜索入口",
      searched_not_found: "Wiki 暂无精确条目",
      unreviewed: "Wiki 尚未核对",
    };
    return {
      href: safeHttpsUrl(wiki.searchUrl),
      label: labels[state],
      unavailableLabel: unavailableLabels[state],
    };
  }

  function preferredVisualLabel(visual) {
    const labels = {
      full_roster_art_poster: "完整团体艺术海报（未逐人核验，按展示口径采用）",
      full_roster_poster: "团体海报（未逐人核验，按展示口径采用）",
      group_photo_candidate: "候选团体合照（未逐人核验）",
      brand_visual: "品牌视觉（非成员海报）",
      banner: "团体横幅视觉",
      profile_cover: "官号背景图",
      official_profile_cover: "官号背景图（按展示口径采用）",
      official_group_artwork: "官方团体视觉（按展示口径采用）",
      wiki_group_artwork: "Wiki 团体视觉（按展示口径采用）",
      third_party_cover: "第三方团体资料封面",
    };
    return labels[visual.kind] || "团体视觉素材（按展示口径采用）";
  }

  function visualUsesContain(visual) {
    return (
      /poster|art/u.test(visual.kind || "") ||
      visual.groupScope === "full_roster" ||
      visual.groupScope === "full_group_art" ||
      visual.path?.startsWith("assets/group-visuals/")
    );
  }

  function clearPreview(image) {
    image.onerror = null;
    image.removeAttribute("src");
    image.removeAttribute("srcset");
    image.removeAttribute("sizes");
  }

  // 只从已核验的高清路径派生同源中档。浏览器随视口和 DPR 切换，失败再逐级回原图。
  function loadPreview(image, path, onFailure, avatar = false) {
    const high = window.IDOL_SITE?.detailPreview?.(path);
    const match =
      data.detail320 &&
      high?.match(/^(assets\/media-optimized\/[a-f0-9]{20}-)(\d+)\.webp$/u);
    const medium =
      match && Number(match[2]) > 320 ? `${match[1]}320.webp` : null;
    const thumbnail = avatar && window.IDOL_SITE?.mapThumbnail?.(path);
    clearPreview(image);
    let fallback = medium ? high : high ? path : null;
    image.onerror = () => {
      if (!fallback) return onFailure();
      if (fallback === high && !image.currentSrc?.endsWith(medium))
        fallback = path;
      const next = fallback;
      fallback = next === high ? path : null;
      image.removeAttribute("srcset");
      image.removeAttribute("sizes");
      image.src = next;
    };
    if (medium) {
      image.sizes = avatar
        ? "64px"
        : "(max-width: 860px) calc(100vw - 36px), 320px";
      image.srcset = [
        ...(thumbnail ? [`${thumbnail} 96w`] : []),
        `${medium} 320w`,
        `${high} ${match[2]}w`,
      ].join(", ");
    }
    image.src = high || path;
  }

  function renderPoster(group) {
    elements.posterInitials.textContent = group.initials || "?";
    const candidates = [];
    const addCandidate = (candidate) => {
      const path = candidate?.avatarFallback
        ? preferredAvatarPath(group)
        : safeVisualAssetPath(candidate?.path);
      if (!path || candidates.some((item) => item.path === path)) return;
      candidates.push({ ...candidate, path });
    };

    if (group.preferredVisual && typeof group.preferredVisual === "object") {
      addCandidate({
        path: group.preferredVisual.assetPath,
        kind: group.preferredVisual.kind || "profile_cover",
        groupScope: group.preferredVisual.groupScope || null,
        label: group.record
          ? group.preferredVisual.label || "名录资料图"
          : preferredVisualLabel(group.preferredVisual),
        sourceUrl: group.preferredVisual.sourceUrl || null,
        rationale: group.preferredVisual.rationale || null,
      });
    }

    const profileCoverPath = safeAssetPath(
      group.profileCoverPath,
      "profile-covers",
    );
    const legacyPosterPath = safeAssetPath(group.posterPath, "posters");
    const confirmedProfilePoster =
      group.profileCoverPosterConfirmed &&
      group.profileCoverKind === "full_roster_poster";

    if (group.posterConfirmed) {
      addCandidate({
        path: legacyPosterPath,
        kind: "full_roster_art_poster",
        groupScope: "full_roster",
        label: "完整团体艺术海报（未逐人核验，按展示口径采用）",
        sourceUrl: group.posterSourcePage,
      });
    }
    if (confirmedProfilePoster) {
      addCandidate({
        path: profileCoverPath,
        kind: "full_roster_poster",
        groupScope: "full_roster",
        label: "微博官号背景图 · 团体海报（按展示口径采用）",
        sourceUrl:
          group.fieldEvidence?.profileCover?.sourceUrl ||
          group.profileCoverSourcePage,
      });
    }
    if (profileCoverPath) {
      addCandidate({
        path: profileCoverPath,
        kind: group.profileCoverKind || "profile_cover",
        groupScope: null,
        label:
          group.profileCoverKind === "brand_visual"
            ? "微博官号背景图 · 品牌视觉（非成员海报）"
            : group.profileCoverKind === "group_photo_candidate"
              ? "微博官号背景图 · 候选团体合照（未逐人核验）"
              : "微博官号背景图（海报完整性未核验）",
        sourceUrl:
          group.fieldEvidence?.profileCover?.sourceUrl ||
          group.profileCoverSourcePage,
      });
    }
    addCandidate({
      path: legacyPosterPath,
      kind: "third_party_cover",
      groupScope: null,
      label: group.posterLabel || "团体资料封面（未逐人核验）",
      sourceUrl: group.posterSourcePage,
    });
    addCandidate({
      path: preferredAvatarPath(group),
      kind: "official_profile_avatar_fallback",
      groupScope: "profile_identity_only",
      label: group.record
        ? "名录头像"
        : "官号头像兜底（尚未找到可核验团体海报）",
      sourceUrl:
        group.fieldEvidence?.avatar?.sourceUrl ||
        group.avatarSourcePage ||
        group.profileUrl,
      rationale:
        "完整团体海报、官方艺术图、背景图与资料封面均不可用，暂以已绑定官号头像保持详情可辨识；不计作团体海报。",
      avatarFallback: true,
    });

    const showFallback = (label) => {
      clearPreview(elements.detailPoster);
      elements.detailPoster.hidden = true;
      elements.posterFallback.hidden = false;
      elements.posterStage.classList.remove(
        "is-poster-art",
        "is-cover-visual",
        "is-avatar-visual",
      );
      elements.posterLabel.textContent = label;
      setLink(
        elements.posterSourceLink,
        null,
        "查看当前图像来源 ↗",
        "暂无图像来源",
      );
    };

    if (candidates.length === 0) {
      showFallback("暂无可核验图像");
      return;
    }

    let candidateIndex = 0;
    const showCandidate = () => {
      const candidate = candidates[candidateIndex];
      if (!candidate) {
        showFallback("图像载入失败 · 已回退首字母");
        return;
      }
      const contain = visualUsesContain(candidate);
      elements.posterStage.classList.toggle("is-poster-art", contain);
      elements.posterStage.classList.toggle("is-cover-visual", !contain);
      elements.posterStage.classList.toggle(
        "is-avatar-visual",
        candidate.avatarFallback === true,
      );
      elements.detailPoster.hidden = false;
      elements.posterFallback.hidden = true;
      const caption = group.retiredAccount
        ? "历史图像 · " + candidate.label
        : candidate.label;
      elements.detailPoster.alt = `${group.name}的${caption}`;
      elements.posterLabel.textContent = caption;
      setLink(
        elements.posterSourceLink,
        group.retiredAccount ? null : candidate.sourceUrl,
        `当前图像来源（${sourceKind(candidate.sourceUrl)}） ↗`,
        "暂无图像来源",
      );
      loadPreview(elements.detailPoster, candidate.path, () => {
        candidateIndex += 1;
        showCandidate();
      });
    };
    showCandidate();
  }

  function candidateGateLabel(value) {
    const labels = {
      strict_uid_match: "严格 UID 一致",
      strict_rejected: "严格主档已拒绝",
      strict_uid_conflict: "与严格 UID 冲突",
      source_conflict: "候选来源相互冲突",
      conflict: "身份冲突",
      manual_required: "候选待人工确认",
      unbound_keyword_hit: "关键词命中 · 未绑定",
      no_candidate: "未取得候选",
      not_returned: "接口未返回",
      not_queried: "尚未查询",
      query_failed: "查询失败",
      unavailable: "证据不可用",
    };
    return labels[value] || String(value || "未载入").replaceAll("_", " ");
  }

  function candidateSourceStateLabel(value) {
    const labels = {
      collected: "正式接口缓存",
      partial_trial_bounded: "体验采集缓存",
      partial_trial_recovered: "体验时间线缓存",
      cached: "本地缓存",
      candidate: "候选记录",
      rejected_by_strict_master: "严格主档已拒绝",
      conflict: "候选冲突",
      no_usable_candidate: "没有可用候选",
      not_collected: "尚未采集",
      blocked: "能力门阻塞",
      not_returned: "接口未返回",
      not_queried: "尚未查询",
      query_failed: "查询失败",
      unavailable: "暂无可用证据",
    };
    return labels[value] || String(value || "未载入").replaceAll("_", " ");
  }

  function candidateEvidenceFor(group) {
    const evidence = group?.candidateEvidence;
    return evidence && typeof evidence === "object" ? evidence : {};
  }

  function candidateSummaries(section) {
    return Array.isArray(section?.summaries)
      ? section.summaries.slice(0, 3)
      : [];
  }

  function renderCandidatePostList(element, section, emptyLabel) {
    element.replaceChildren();
    const summaries = candidateSummaries(section);
    if (summaries.length === 0) {
      const empty = document.createElement("li");
      empty.className = "candidate-list-empty";
      empty.textContent = emptyLabel;
      element.append(empty);
      return;
    }

    summaries.forEach((summary) => {
      const item = document.createElement("li");
      const copy = document.createElement("p");
      copy.textContent = summary.text || "博文正文摘要未返回";
      item.append(copy);

      const meta = document.createElement("p");
      meta.className = "candidate-item-meta";
      const author = [summary.authorName, summary.authorUid]
        .filter(Boolean)
        .join(" · UID ");
      const createdAt = formatObservedDate(summary.createdAt);
      meta.textContent =
        [author, createdAt].filter(Boolean).join(" · ") || "时间未记录";
      item.append(meta);

      const postUrl = safeCandidateWeiboUrl(summary.postUrl);
      if (postUrl) {
        const link = document.createElement("a");
        link.href = postUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "查看对应微博（候选证据） ↗";
        item.append(link);
      }
      element.append(item);
    });
  }

  function renderCandidateEvidence(group) {
    if (group.retiredAccount) {
      clearCandidateEvidence("原账号用途已变，已停用旧主页入口。");
      return;
    }
    const evidence = candidateEvidenceFor(group);
    const profile = evidence.profile || {};
    const timeline = evidence.timeline || {};
    const search = evidence.search || {};
    const profileSummary = candidateSummaries(profile)[0] || null;
    const profileGate = profile.gateState || "unavailable";
    const timelineCount = candidateSummaries(timeline).length;
    const searchCount = candidateSummaries(search).length;
    const acceptedProfile =
      group.editorialProfileSupplement?.state === "accepted_candidate"
        ? group.editorialProfileSupplement
        : null;
    const acceptedFields = new Set(acceptedProfile?.appliedFields || []);
    const acceptedProfileMatchesCandidate = Boolean(
      acceptedProfile &&
      profileSummary &&
      String(profileSummary.uid || "") === String(acceptedProfile.uid || ""),
    );

    const containsManualReview = [
      "manual_required",
      "strict_rejected",
      "strict_uid_conflict",
      "source_conflict",
      "conflict",
    ].includes(profileGate);
    elements.candidateEvidenceState.textContent =
      acceptedProfileMatchesCandidate
        ? "身份已接受 · 展示层采用"
        : profileGate === "strict_uid_match"
          ? "严格 UID 一致 · 原始候选"
          : containsManualReview
            ? "含待复核线索 · 未应用"
            : timelineCount + searchCount > 0
              ? "有缓存线索 · 未应用"
              : "暂无可用候选";
    elements.candidateProfileState.textContent = candidateSourceStateLabel(
      profile.sourceState,
    );
    const candidateAvatarPath = safeCandidateAvatarPath(
      profileSummary?.candidateAvatarPath,
      group.id,
    );
    const candidateAvatarApplied = Boolean(
      acceptedProfileMatchesCandidate &&
      acceptedFields.has("avatar") &&
      candidateAvatarPath &&
      candidateAvatarPath === group.weiboAvatarPath &&
      candidateAvatarPath === acceptedProfile.avatarAssetPath,
    );
    if (candidateAvatarPath) {
      elements.candidateProfileAvatar.hidden = false;
      elements.candidateProfileAvatarFallback.hidden = true;
      elements.candidateProfileAvatar.alt = candidateAvatarApplied
        ? `${group.name}经独立身份接受的官号头像（展示层已采用）`
        : `${group.name}的候选官号头像（未应用）`;
      elements.candidateProfileAvatarState.textContent = candidateAvatarApplied
        ? "本地已校验 · 展示层已采用"
        : "本地已校验 · 未应用";
      elements.candidateProfileAvatarNote.textContent = candidateAvatarApplied
        ? "经独立身份接受后作为本页展示头像；严格主档未改写"
        : "仅作候选证据预览，未替换主头像";
      loadPreview(
        elements.candidateProfileAvatar,
        candidateAvatarPath,
        () => {
          clearPreview(elements.candidateProfileAvatar);
          elements.candidateProfileAvatar.hidden = true;
          elements.candidateProfileAvatarFallback.hidden = false;
          elements.candidateProfileAvatarState.textContent =
            "本地候选头像载入失败";
          elements.candidateProfileAvatarNote.textContent =
            "素材路径仍保留在证据记录中";
        },
        true,
      );
    } else {
      elements.candidateProfileAvatar.hidden = true;
      clearPreview(elements.candidateProfileAvatar);
      elements.candidateProfileAvatar.alt = "";
      elements.candidateProfileAvatarFallback.hidden = false;
      elements.candidateProfileAvatarState.textContent = "暂无本地候选头像";
      elements.candidateProfileAvatarNote.textContent =
        "当前缓存没有通过本地素材校验的头像";
    }
    elements.candidateProfileGate.textContent = candidateGateLabel(profileGate);
    elements.candidateProfileName.textContent = profileSummary
      ? [
          profileSummary.displayName,
          profileSummary.uid && `UID ${profileSummary.uid}`,
        ]
          .filter(Boolean)
          .join(" · ") || "未返回账号名称"
      : "未取得候选账号";
    elements.candidateProfileFollowers.textContent = profileSummary
      ? profileSummary.followersDisplay ||
        (Number.isFinite(profileSummary.followersValue)
          ? `${profileSummary.followersValue.toLocaleString("zh-CN")} 人`
          : "未返回")
      : "—";
    elements.candidateProfileObserved.textContent =
      formatObservedDate(profileSummary?.observedAt) || "未记录";
    elements.candidateProfileBio.textContent = profileSummary?.bio
      ? `账号简介：${profileSummary.bio}`
      : "未取得可展示的账号简介。";

    const profileLinkBlocked = [
      "strict_rejected",
      "strict_uid_conflict",
      "source_conflict",
      "conflict",
    ].includes(profileGate);
    const candidateProfileUrl = profileLinkBlocked
      ? null
      : safeCandidateWeiboUrl(profileSummary?.profileUrl);
    elements.candidateProfileLink.hidden = !candidateProfileUrl;
    setLink(
      elements.candidateProfileLink,
      candidateProfileUrl,
      acceptedProfileMatchesCandidate
        ? "打开已接受的展示主页 ↗"
        : "打开候选主页（未应用） ↗",
      "候选主页不可用",
    );

    elements.candidateTimelineState.textContent = `${candidateSourceStateLabel(
      timeline.sourceState,
    )} · ${timelineCount} 条摘要`;
    renderCandidatePostList(
      elements.candidateTimelineList,
      timeline,
      "当前缓存没有可安全绑定到该团的官号动态。",
    );
    elements.candidateSearchState.textContent = `${candidateSourceStateLabel(
      search.sourceState,
    )} · ${searchCount} 条线索`;
    renderCandidatePostList(
      elements.candidateSearchList,
      search,
      "当前缓存没有该团的关键词搜索线索。",
    );
  }

  function clearCandidateEvidence(message) {
    elements.candidateEvidenceState.textContent = message || "当前筛选无结果";
    elements.candidateProfileState.textContent = "—";
    clearPreview(elements.candidateProfileAvatar);
    elements.candidateProfileAvatar.hidden = true;
    elements.candidateProfileAvatar.alt = "";
    elements.candidateProfileAvatarFallback.hidden = false;
    elements.candidateProfileAvatarState.textContent = "暂无本地候选头像";
    elements.candidateProfileAvatarNote.textContent =
      message || "当前筛选范围内没有团体。";
    elements.candidateProfileGate.textContent = "—";
    elements.candidateProfileName.textContent = "—";
    elements.candidateProfileFollowers.textContent = "—";
    elements.candidateProfileObserved.textContent = "—";
    elements.candidateProfileBio.textContent =
      message || "当前筛选范围内没有团体。";
    elements.candidateProfileLink.hidden = true;
    setLink(elements.candidateProfileLink, null, "", "当前筛选无候选主页");
    elements.candidateTimelineState.textContent = "—";
    renderCandidatePostList(
      elements.candidateTimelineList,
      null,
      message || "当前筛选范围内没有团体。",
    );
    elements.candidateSearchState.textContent = "—";
    renderCandidatePostList(
      elements.candidateSearchList,
      null,
      message || "当前筛选范围内没有团体。",
    );
  }

  function renderHistory(group) {
    const history = group.historical;
    if (!history || !elements.candidateEvidence.open) return;
    if (!history.mapSummary) return renderCandidateEvidence(history);
    clearCandidateEvidence("正在读取历史资料…");
    window.IDOL_SITE.mapDetail(history)
      .then((detail) => {
        if (state.selectedId === group.id && elements.candidateEvidence.open)
          renderCandidateEvidence(detail);
      })
      .catch(() => {
        window.IDOL_SITE.forgetDetail(group.id);
        if (state.selectedId === group.id)
          clearCandidateEvidence("历史资料暂不可用，收起后再展开可重试。");
      });
  }

  function updateCatalogDetails(group) {
    const { record, style } = group;
    const { profileInfo, followers, sources = [], aliases } = record;
    const observed = group.followersKnown
      ? formatObservedDate(followers.observedAt)
      : null;
    const historySource = group.isAccount
      ? sources.find((s) => s.label.startsWith("补充复核说明"))
      : null;
    // 生成器已将独立依据排首位。兼容旧缓存时也不能把易变账号当成收录原文。
    const source = sources.find(
      ({ url, label }) =>
        url !== record.officialUrl &&
        !/^https:\/\/(?:(?:[^/]+\.)?sina\.cn\/media(?:\/|$)|space\.bilibili\.com\/|(?:[^/]+\.)?weibo\.(?:com|cn)\/(?!(?:2\/)?detail\/\d+$))/iu.test(
          url,
        ) &&
        (url === record.wikiUrl ||
          [
            "收录依据",
            "近况复核",
            "资料补证",
            "相关公开记录",
            "原始清单资料来源",
          ].includes(label)),
    );
    const followerSource = sources.find((s) => s.label === "粉丝独立观察来源");
    const profileSource = sources.find((s) => s.url === record.officialUrl);
    const reviewed = profileInfo?.observedAt || profileSource?.observedAt;
    elements.detailIndex.textContent = group.id.toUpperCase();
    elements.detailStatus.textContent = group.status;
    elements.detailStatus.classList.toggle("is-active", group.isActive);
    elements.detailName.textContent = group.name;
    elements.detailHandle.textContent = group.handle || "暂无公开账号";
    elements.detailFollowers.textContent = followersLabel(group);
    elements.detailDate.textContent = observed
      ? `${observed}（北京时间）`
      : group.followersKnown
        ? "时间未记录"
        : "暂无记录";
    elements.detailFoundingRegion.textContent = formatRegionSlot(
      group,
      "founding",
    );
    elements.detailActivityRegion.textContent = formatRegionSlot(
      group,
      "activity",
    );
    elements.detailStyle.textContent = style.label;
    elements.detailBand.textContent = group.isAccount
      ? "机构与企划独立区"
      : `${style.lane} · ${group.followersKnown ? "粉丝量 " + group.followersText : "粉丝量待核区"}`;
    elements.detailEditorialStyle.textContent = style.basisLabel;
    elements.detailEditorialStatus.textContent =
      aliases.join("、") || "暂无记录";
    elements.detailProfileSupplementRow.hidden = true;
    elements.detailTags.replaceChildren();
    for (const tag of record.tags.length ? record.tags : ["暂无补充标签"]) {
      const item = document.createElement("span");
      item.textContent = tag;
      elements.detailTags.append(item);
    }
    elements.reviewUpdate.hidden = !source?.note;
    elements.reviewUpdateHeading.textContent = source
      ? [source.label, formatObservedDate(source.observedAt)]
          .filter(Boolean)
          .join(" · ")
      : "";
    elements.reviewUpdateSummary.textContent = source?.note || "";
    const accountNote = document.querySelector("#account-note");
    accountNote.hidden = !group.isAccount;
    accountNote.textContent = group.isAccount
      ? [
          group.status + " · 地域和粉丝记录仅对应本账号，不计入单团统计。",
          historySource?.note || profileInfo?.intro,
        ]
          .filter(Boolean)
          .join(" ")
      : "";
    document.querySelector("#activity-label").textContent = group.isAccount
      ? "账号关联地"
      : "主要活动城市";
    document.querySelector("#followers-label").textContent = group.isAccount
      ? "账号粉丝量"
      : "粉丝量";
    document.querySelector("#group-profile-link").textContent = group.isAccount
      ? "查看独立账号档案 →"
      : "查看独立团体档案 →";
    elements.reviewUpdateLinks.replaceChildren();
    elements.detailNote.textContent = [
      !group.isAccount && profileInfo?.intro,
      !group.isAccount && (profileInfo?.styleNote || record.styleNote),
    ]
      .filter(Boolean)
      .join(" ");
    renderPoster(group);
    setLink(
      elements.profileLink,
      group.retiredAccount ? null : record.officialUrl,
      "打开收录账号 ↗",
      "暂无可用账号主页",
    );
    setLink(
      elements.evidenceLink,
      source?.url,
      source?.label === "资料补证" || source?.label === "相关公开记录"
        ? "查看补充资料 ↗"
        : "查看收录依据 ↗",
      "暂无独立收录依据",
    );
    setLink(
      elements.styleSourceLink,
      style.source,
      "查看风格依据 ↗",
      "暂无直接风格依据",
    );
    const website = group.retiredAccount
      ? null
      : safeHttpsUrl(profileInfo?.website);
    elements.profileSupplementLink.hidden = !website;
    setLink(elements.profileSupplementLink, website, "查看官方网站 ↗");
    elements.editorialSourceLink.hidden =
      !group.followersKnown || !safeHttpsUrl(followerSource?.url);
    setLink(
      elements.editorialSourceLink,
      group.followersKnown ? followerSource?.url : null,
      "查看粉丝量来源 ↗",
    );
    setLink(
      elements.wikiLink,
      record.wikiUrl,
      "社区资料页 ↗",
      "暂无已核对的资料页",
    );
    setLink(
      elements.avatarSourceLink,
      group.retiredAccount ? null : record.avatar?.sourceUrl,
      "查看头像来源 ↗",
      "暂无头像来源",
    );
    elements.profileObserved.textContent = reviewed
      ? `资料观察时间 ${formatObservedDate(reviewed)}（北京时间）`
      : "资料观察时间未记录";
    elements.candidateEvidence.hidden = !group.historical;
    clearCandidateEvidence(
      group.historical ? "展开查看早期存档" : "暂无历史候选资料",
    );
    renderHistory(group);
    const card = elements.selectionSummary;
    if (card) {
      card.hidden = false;
      card.textContent = group.isAccount
        ? `${group.name} · ${group.status} · 机构与企划独立区`
        : `${group.name} · ${formatRegionSlot(group, "activity")} · ${group.status} · ${style.label} · ${group.followersKnown ? group.followersText + " 粉丝" : "粉丝量待核"}`;
    }
  }

  function updateDetails(group) {
    if (group.record) return updateCatalogDetails(group);
    const placement = normalizedStylePlacement(group);
    const editorialStyle = normalizedEditorialStyle(group);
    elements.detailIndex.textContent = `NO. ${String(group.sourceOrder).padStart(3, "0")}`;
    elements.detailStatus.textContent =
      group.status || (group.isActive ? "确认存续" : "状态待核实");
    elements.detailStatus.classList.toggle("is-active", group.isActive);
    elements.detailName.textContent = group.name;
    elements.detailHandle.textContent = group.retiredAccount
      ? "原账号用途已变"
      : [group.handle, group.profileDisplayName]
          .filter(Boolean)
          .filter((value, index, array) => array.indexOf(value) === index)
          .join(" · ");
    elements.detailFollowers.textContent = group.retiredAccount
      ? "仅保留历史图位"
      : group.followersKnown
        ? followersLabel(group)
        : "待核实（不参与横轴排序）";
    elements.detailFoundingRegion.textContent = formatRegionSlot(
      group,
      "founding",
    );
    elements.detailActivityRegion.textContent = formatRegionSlot(
      group,
      "activity",
    );
    elements.detailStyle.textContent = strictMusicLabel(group);
    elements.detailBand.textContent = placement.comparable
      ? `${placement.label} · 可纵向比较`
      : `${placement.label} · 仅分类`;
    elements.detailEditorialStyle.textContent = editorialStyle.displayLabel;
    elements.detailEditorialStatus.textContent = `${epistemicStatusLabel(
      editorialStyle.epistemicStatus,
    )} · 置信${confidenceLabel(editorialStyle.confidence)}`;
    const profileSupplement = normalizedProfileSupplement(group);
    const profileAppliedFields = new Set(
      profileSupplement?.appliedFields || [],
    );
    elements.detailProfileSupplementRow.hidden = !profileSupplement;
    elements.detailProfileSupplement.textContent = profileSupplement
      ? `补充公开主页候选／展示口径：${profileSupplement.label}`
      : "—";
    const evidenceAfterCutoff = Boolean(
      group.evidenceDate && group.evidenceDate > data.meta.archiveCutoffDate,
    );
    elements.detailDate.textContent = group.evidenceDate
      ? `${group.evidenceDate}${evidenceAfterCutoff ? "（晚于截点，见来源）" : ""}`
      : "未记录";

    elements.detailTags.replaceChildren();
    const tags = [...(group.secondaryTags || [])];
    const confidence =
      group.publicReview?.profile || group.reviewEvidence
        ? null
        : group.confidenceNormalized;
    if (confidence?.status) tags.push(`存续信心：${confidence.status}`);
    if (confidence?.style) tags.push(`风格信心：${confidence.style}`);
    if (confidence?.overall) tags.push(`判定信心：${confidence.overall}`);
    if (group.weiboUid && !group.retiredAccount)
      tags.push(
        `UID 匹配：${group.uidConfidence === "medium" ? "中（候选）" : "高"}`,
      );
    if (group.fieldEvidence?.profileIdentity?.state === "blocked")
      tags.push(
        group.publicReview?.profile
          ? "历史单团身份：阻塞；企划账号已复核"
          : "身份：阻塞",
      );
    if (group.fieldEvidence?.profileIdentity?.state === "not_found")
      tags.push(
        group.publicReview?.profile
          ? "历史单团身份：未取得 UID；事务所账号已复核"
          : profileAppliedFields.has("identity")
            ? "严格主档身份：未取得 UID（展示已补充）"
            : "身份复核：未取得 UID",
      );
    tags.push(
      placement.comparable
        ? "图上位置：宽口径编辑风格主带"
        : placement.kind === "axis_out"
          ? "图上位置：宽口径轴外分类带"
          : "图上位置：未判定分类带",
    );
    const wikiState = (group.wiki || group.wikiReview)?.state;
    if (["matched", "exact_page"].includes(wikiState))
      tags.push("资料页：精确条目已绑定");
    if (wikiState === "candidate") tags.push("资料页：候选未绑定");
    if (profileSupplement) tags.push("主页：补充公开候选／展示口径");
    if (tags.length === 0) tags.push("暂无补充标签");
    tags.forEach((tag) => {
      const element = document.createElement("span");
      element.textContent = tag;
      elements.detailTags.append(element);
    });

    const publicReview = group.reviewEvidence
      ? {
          ...group.publicReview,
          reviewedAt: formatObservedDate(group.reviewEvidence.observedAt),
          summary: group.reviewEvidence.note,
          links: [
            { label: "查看本次复核依据", url: group.reviewEvidence.url },
            ...(group.retiredAccount ? [] : group.publicReview?.links || []),
          ],
        }
      : group.publicReview;
    elements.reviewUpdate.hidden = !publicReview;
    elements.reviewUpdateLinks.replaceChildren();
    elements.reviewUpdateSummary.textContent = publicReview?.summary || "";
    elements.reviewUpdateHeading.textContent = publicReview
      ? `补充复核 · ${publicReview.reviewedAt}`
      : "补充复核";
    for (const source of publicReview?.links || []) {
      const link = document.createElement("a");
      link.className = "secondary-link";
      setLink(link, source.url, `${source.label} ↗`);
      elements.reviewUpdateLinks.append(link);
    }
    const notes = [];
    if (group.profileBio) notes.push(`官号简介：${group.profileBio}`);
    if (group.notes && !publicReview?.profile && !group.reviewEvidence)
      notes.push(`既有归档备注：${group.notes}`);
    if (group.strictMusicAxisV2?.styleReviewNote)
      notes.push(`严格音乐轴复核：${group.strictMusicAxisV2.styleReviewNote}`);
    if (!group.editorialStyle && group.styleReviewNote)
      notes.push(`既有风格复核：${group.styleReviewNote}`);
    if (editorialStyle.conclusion)
      notes.push(`宽口径风格结论：${editorialStyle.conclusion}`);
    if (editorialStyle.evidenceSummary)
      notes.push(`宽口径证据摘要：${editorialStyle.evidenceSummary}`);
    if (editorialStyle.rationale)
      notes.push(`宽口径判定理由：${editorialStyle.rationale}`);
    if (group.preferredVisual?.rationale)
      notes.push(`首选视觉说明：${group.preferredVisual.rationale}`);
    if (profileSupplement?.rationale)
      notes.push(`补充公开主页候选说明：${profileSupplement.rationale}`);
    if (profileSupplement) {
      const appliedFieldLabels = {
        identity: "UID／主页",
        followers: "粉丝量",
        displayName: "账号名称",
        profileBio: "账号简介",
        avatar: "微博官号头像",
      };
      const appliedLabels = profileSupplement.appliedFields
        .map((field) => appliedFieldLabels[field])
        .filter(Boolean);
      notes.push(
        `严格主档保留补充前原值；本页仅将${appliedLabels.join("、") || "已列字段"}按独立展示补充呈现。`,
      );
    }
    (group.dataWarnings || [])
      .filter(
        (warning) =>
          !isSupersededProfileWarning(warning, group, profileSupplement),
      )
      .forEach((warning) => notes.push(`数据提示：${warning}`));
    if (!group.weiboUid)
      notes.push(
        "未取得数字 UID，主页按钮使用按官号名生成的备用路径，跳转结果需人工复核。",
      );
    if (group.uidConfidence === "medium")
      notes.push(
        "数字 UID 为中置信候选；对应粉丝量、头像和主页应在外部使用前人工复核。",
      );
    if (
      group.fieldEvidence?.followers?.decisionNote &&
      group.fieldEvidence.followers.browserRawDisplay !==
        group.fieldEvidence.followers.rawDisplay
    ) {
      const followerReviewLabel = publicReview?.profile
        ? "历史严格单团粉丝量复核（企划账号已补充）"
        : profileAppliedFields.has("followers")
          ? "严格主档粉丝量复核（补充前）"
          : "粉丝量复核";
      notes.push(
        `${followerReviewLabel}：${group.fieldEvidence.followers.decisionNote}`,
      );
    }
    if (evidenceAfterCutoff && !publicReview?.status)
      notes.push(
        "该日期晚于归档截点，通常表示截点前已公开的未来行程；请结合备注与来源判断，不应解释为截点后采集。",
      );
    if (group.profileCoverPath) {
      notes.push(
        group.profileCoverReviewNote ||
          "当前图像来自微博官号背景，海报完整性尚待核验。",
      );
    } else if (
      group.fieldEvidence?.profileCover?.state === "not_found" &&
      group.profileCoverReviewNote
    ) {
      notes.push(group.profileCoverReviewNote);
    } else if (group.posterPath && !group.posterConfirmed) {
      notes.push("当前图像是团体资料封面，尚未逐人确认是否为完整成员海报。");
    }
    elements.detailNote.textContent = notes.join(" ") || "暂无补充说明。";

    renderPoster(group);
    renderCandidateEvidence(group);
    if (group.retiredAccount)
      elements.detailNote.textContent =
        "原账号用途已变。图中照片、数字和位置仅供查阅历史资料。";
    const profileIdentityBlocked =
      group.fieldEvidence?.profileIdentity?.state === "blocked" &&
      !publicReview?.profile;
    setLink(
      elements.profileLink,
      profileIdentityBlocked || group.retiredAccount
        ? null
        : group.profileUrl || fallbackProfileUrl(group),
      publicReview?.profile
        ? "打开企划／事务所账号 ↗"
        : group.weiboUid
          ? "打开团体主页 ↗"
          : "按官号打开备用主页 ↗",
      profileIdentityBlocked ? "身份阻塞 · 暂不提供主页跳转" : "暂无可用主页",
    );
    setLink(
      elements.evidenceLink,
      group.reviewEvidence?.url || group.evidenceUrl,
      "查看存续／一般判定来源 ↗",
    );
    const styleEvidence = group.fieldEvidence?.style;
    setLink(
      elements.styleSourceLink,
      group.retiredAccount ? null : styleEvidence?.sourceUrl,
      styleEvidence?.state === "blocked"
        ? `查看风格阻塞证据（${sourceKind(styleEvidence.sourceUrl)}） ↗`
        : `风格证据（${sourceKind(styleEvidence?.sourceUrl)}） ↗`,
      "暂无直接风格证据",
    );
    setLink(
      elements.editorialSourceLink,
      group.retiredAccount ? null : editorialStyle.sourceUrl,
      `宽口径风格依据（${sourceKind(editorialStyle.sourceUrl)}） ↗`,
      "暂无独立宽口径风格依据",
    );
    const wikiLink = wikiLinkConfig(group);
    setLink(
      elements.wikiLink,
      wikiLink.href,
      wikiLink.label,
      wikiLink.unavailableLabel,
    );
    elements.profileSupplementLink.hidden = !profileSupplement?.url;
    setLink(
      elements.profileSupplementLink,
      profileSupplement?.url,
      `补充公开主页候选（展示口径，${sourceKind(profileSupplement?.url)}） ↗`,
      "补充公开主页候选暂无安全链接",
    );
    const avatarEvidence = group.fieldEvidence?.avatar;
    const avatarSourceUrl =
      avatarEvidence?.state === "verified"
        ? avatarEvidence.sourceUrl || group.avatarSourcePage
        : group.avatarSourcePage;
    setLink(
      elements.avatarSourceLink,
      group.retiredAccount ? null : avatarSourceUrl,
      `头像来源（${sourceKind(avatarSourceUrl)}） ↗`,
      avatarEvidence?.state === "blocked" ? "头像身份阻塞" : "暂无头像来源",
    );
    const observed = formatObservedDate(group.profileObservedAt);
    const batchObserved = formatObservedDate(data.meta.profileObservedAt);
    const coverObserved = formatObservedDate(group.profileCoverObservedAt);
    const profileBasis = group.weiboUid
      ? `数字 UID ${group.uidConfidence === "medium" ? "中置信候选" : "高置信定位"}`
      : "按官号名生成备用路径 · 未验证最终可达";
    const coverObservedSuffix = coverObserved
      ? ` · 官号背景观察：${coverObserved}`
      : "";
    elements.profileObserved.textContent = observed
      ? `主页公开资料观察：${observed}（中国标准时间） · ${profileBasis}`
      : `未取得单团主页观察时间 · 采集批次：${batchObserved || "未记录"}（中国标准时间） · ${profileBasis}`;
    elements.profileObserved.textContent += coverObservedSuffix;
    if (group.retiredAccount)
      elements.profileObserved.textContent = "已暂停当前账号与粉丝量展示。";
    const followerObservation = group.retiredAccount
      ? null
      : group.followerObservation;
    if (followerObservation) {
      const latest = document.createElement("span");
      latest.textContent = ` · 粉丝独立观察：${followerObservation.followersDisplay} 人（${formatObservedDate(followerObservation.followersObservedAt)}，中国标准时间）；图位与图中主值仍为归档时点。`;
      const source = document.createElement("a");
      source.href = safeHttpsUrl(followerObservation.sourceUrl);
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      source.textContent = "粉丝来源 ↗";
      elements.profileObserved.append(latest, source);
    } else if (window.IDOL_FOLLOWER_LAYER_ERROR) {
      elements.profileObserved.textContent +=
        " · 粉丝独立观察层校验失败，当前仍显示归档粉丝值。";
    }
  }

  function selectGroup(id, options = {}) {
    const group = groupsById.get(id);
    if (!group) return;
    if (!groupMatchesScope(group)) applyScope("all");

    if (state.selectedId && nodeElements.has(state.selectedId)) {
      const previous = nodeElements.get(state.selectedId);
      previous.classList.remove("is-selected");
      previous.removeAttribute("aria-current");
      previous.setAttribute("tabindex", "-1");
    }

    state.selectedId = id;
    state.emptyFilterSelection = false;
    syncGroupLinkStatus();
    const selectedNode = nodeElements.get(id);
    selectedNode.classList.add("is-selected");
    selectedNode.setAttribute("aria-current", "true");
    selectedNode.setAttribute("tabindex", "0");
    elements.nodeLayer.append(selectedNode);
    elements.selectionRing.style.transform = `translate(${group.x}px, ${group.y}px)`;
    elements.selectionRing.classList.add("is-visible");
    const panel = elements.detailPanel;
    if (group.mapSummary) {
      resetDetailFields("正在读取档案…");
      elements.detailName.textContent = group.name;
      elements.detailIndex.textContent =
        "NO. " + String(group.sourceOrder).padStart(3, "0");
      elements.detailHandle.textContent = group.retiredAccount
        ? "原账号用途已变"
        : group.handle || "";
      elements.detailStatus.textContent = "读取中";
      elements.detailNote.textContent = "正在载入公开档案…";
      elements.profileObserved.textContent = "";
      elements.posterLabel.textContent = group.name;
      panel.setAttribute("aria-busy", "true");
      window.IDOL_SITE.mapDetail(group)
        .then((detail) => {
          if (state.selectedId !== id) return;
          panel.removeAttribute("aria-busy");
          updateDetails(detail);
        })
        .catch(() => {
          if (state.selectedId !== id) return;
          panel.removeAttribute("aria-busy");
          window.IDOL_SITE.forgetDetail(id);
          clearCandidateEvidence("暂时无法读取档案。");
          elements.detailStatus.textContent = "加载失败";
          elements.detailNote.textContent =
            "请重新选择该团体重试，或查看独立团体档案。";
        });
    } else {
      panel.removeAttribute("aria-busy");
      updateDetails(group);
    }
    window.IDOL_SITE?.renderGroupEvents(group.id);
    const placement = normalizedStylePlacement(group);
    const editorialStyle = normalizedEditorialStyle(group);
    elements.chartLive.textContent = group.record
      ? `已选择${group.name}，${group.status}，${formatRegionSlot(group, "activity")}，粉丝量${followersLabel(group)}，${group.style.basisLabel}，${group.style.label}。`
      : `已选择${group.name}，${group.retiredAccount ? "" : "历史粉丝量"}${followersLabel(group)}，宽口径编辑风格${editorialStyle.displayLabel}，图上位置${placement.label}${placement.comparable ? "，可纵向比较" : "，仅作分类"}。严格音乐定位请在团体详情查看。`;

    if (options.focus) focusGroup(group);
    if (
      options.scrollDetail &&
      window.matchMedia("(max-width: 860px)").matches
    ) {
      elements.detailPanel.scrollIntoView({
        behavior: prefersReducedMotion.matches ? "auto" : "smooth",
        block: "start",
      });
    }
  }

  function citySelectionKey(provinceKey, cityKey) {
    return `${provinceKey}/${cityKey}`;
  }

  function selectedRegionCount() {
    return state.selectedProvinces.size + state.selectedCities.size;
  }

  function groupMatchesRegion(regions) {
    return regions[state.regionScope].some(
      (normalized) =>
        state.selectedProvinces.has(normalized.provinceKey) ||
        (reliableNormalizedCity(normalized) &&
          state.selectedCities.has(
            citySelectionKey(normalized.provinceKey, normalized.cityKey),
          )),
    );
  }

  function groupHasDataGap(group) {
    if (group.record)
      return (
        !group.followersKnown ||
        group.style.basis === "unknown" ||
        !group.record.activity?.city ||
        !preferredAvatarPath(group) ||
        !group.record.officialUrl
      );
    const editorial = normalizedEditorialStyle(group);
    const unresolvedStyle = [
      "guess",
      "uncertain",
      "weak",
      "tentative",
      "not_found",
      "blocked",
      "unreviewed",
      "unresolved",
    ].includes(editorial.epistemicStatus);
    const roleRegions = [
      group.regionPlacement?.founding,
      group.regionPlacement?.activity,
    ].filter(Boolean);
    const hasResolvedCity = roleRegions.some(reliableNormalizedCity);
    const visualMissing = group.preferredVisual?.state !== "selected";
    return (
      group.retiredAccount ||
      !group.followersKnown ||
      unresolvedStyle ||
      !hasResolvedCity ||
      visualMissing
    );
  }

  function groupMatchesEvidenceCategory(group, category) {
    if (group.record) {
      if (group.isAccount) return category === "account";
      if (category === "unknown_followers") return !group.followersKnown;
      if (category === "unknown_style") return group.style.basis === "unknown";
      if (category === "official" || category === "editorial")
        return group.style.basis === category;
    }
    const evidence = candidateEvidenceFor(group);
    const profileGate = evidence.profile?.gateState;
    if (category === "strict_uid_match") {
      return profileGate === "strict_uid_match";
    }
    if (category === "manual_review") {
      return (
        [
          "manual_required",
          "strict_rejected",
          "strict_uid_conflict",
          "source_conflict",
          "conflict",
        ].includes(profileGate) ||
        evidence.search?.gateState === "unbound_keyword_hit"
      );
    }
    if (category === "timeline_available") {
      return candidateSummaries(evidence.timeline).length > 0;
    }
    if (category === "data_gap") return groupHasDataGap(group);
    return false;
  }

  function renderEvidenceFilterControls(counts) {
    elements.evidenceFilterButtons.forEach((button) => {
      const category = button.dataset.evidenceFilter;
      const selected = state.selectedEvidenceFilters.has(category);
      button.setAttribute("aria-pressed", String(selected));
      const countElement = button.querySelector("[data-filter-count]");
      if (countElement)
        countElement.textContent = String(counts[category] || 0);
    });
    elements.clearEvidenceFilter.hidden =
      state.selectedEvidenceFilters.size === 0;
  }

  function renderApiCoverage() {
    const singleGroups = data.groups.filter((g) => !g.isAccount);
    const profileCount = singleGroups.filter(
      (group) =>
        candidateSummaries(candidateEvidenceFor(group).profile).length > 0,
    ).length;
    const avatarMaterialCount = singleGroups.filter((group) => {
      const summary = candidateSummaries(
        candidateEvidenceFor(group).profile,
      )[0];
      return Boolean(
        safeCandidateAvatarPath(summary?.candidateAvatarPath, group.id),
      );
    }).length;
    const timelineCount = singleGroups.filter(
      (group) =>
        candidateSummaries(candidateEvidenceFor(group).timeline).length > 0,
    ).length;
    const searchCount = singleGroups.filter(
      (group) =>
        candidateSummaries(candidateEvidenceFor(group).search).length > 0,
    ).length;
    elements.apiCoverageLine.textContent = `微博 API 候选层 · 缓存快照／非实时 · 档案 ${profileCount} 团 · 本地头像 ${avatarMaterialCount} 团 · 官号动态 ${timelineCount} 团 · 搜索线索 ${searchCount} 团 · 不改写主档与图上坐标`;
  }

  function groupIsVisible(group) {
    return state.visibleGroups.has(group);
  }

  function renderRegionTree() {
    elements.regionFilterTree.replaceChildren();
    if (regionCatalog.length === 0) {
      const empty = document.createElement("p");
      empty.className = "region-tree-empty";
      empty.textContent = "此口径暂无可用地域资料";
      elements.regionFilterTree.append(empty);
      return;
    }
    regionCatalog.forEach((province, provinceIndex) => {
      const provinceItem = document.createElement("section");
      provinceItem.className = "region-province";
      const provinceRow = document.createElement("div");
      provinceRow.className = "region-province-row";
      const provinceLabel = document.createElement("label");
      provinceLabel.className = "region-option";
      const provinceCheckbox = document.createElement("input");
      provinceCheckbox.type = "checkbox";
      provinceCheckbox.id = `region-province-${provinceIndex}`;
      provinceCheckbox.checked = state.selectedProvinces.has(province.key);
      provinceCheckbox.addEventListener("change", () => {
        if (provinceCheckbox.checked) state.selectedProvinces.add(province.key);
        else state.selectedProvinces.delete(province.key);
        renderRegionChips();
        applyFilters();
      });
      const provinceName = document.createElement("span");
      provinceName.textContent = province.label;
      const provinceCount = document.createElement("small");
      provinceCount.textContent = `${province.count} 图位`;
      provinceLabel.append(provinceCheckbox, provinceName, provinceCount);
      provinceRow.append(provinceLabel);

      const cityList = document.createElement("div");
      cityList.className = "region-city-list";
      cityList.id = `region-cities-${provinceIndex}`;
      const expanded = state.expandedProvinces.has(province.key);
      cityList.hidden = !expanded;
      if (province.cities.length > 0) {
        const expandButton = document.createElement("button");
        expandButton.type = "button";
        expandButton.className = "region-expand-button";
        expandButton.setAttribute("aria-expanded", String(expanded));
        expandButton.setAttribute("aria-controls", cityList.id);
        expandButton.setAttribute(
          "aria-label",
          `${expanded ? "收起" : "展开"}${province.label}城市`,
        );
        expandButton.textContent = expanded ? "−" : "+";
        expandButton.addEventListener("click", () => {
          if (expanded) state.expandedProvinces.delete(province.key);
          else state.expandedProvinces.add(province.key);
          renderRegionTree();
          const updatedButton = elements.regionFilterTree.querySelector(
            `[aria-controls="${cityList.id}"]`,
          );
          updatedButton?.focus();
        });
        provinceRow.append(expandButton);
      }
      provinceItem.append(provinceRow);

      province.cities.forEach((city, cityIndex) => {
        const cityLabel = document.createElement("label");
        cityLabel.className = "region-option region-city-option";
        const cityCheckbox = document.createElement("input");
        cityCheckbox.type = "checkbox";
        cityCheckbox.id = `region-city-${provinceIndex}-${cityIndex}`;
        const selectionKey = citySelectionKey(province.key, city.key);
        cityCheckbox.checked = state.selectedCities.has(selectionKey);
        cityCheckbox.addEventListener("change", () => {
          if (cityCheckbox.checked) state.selectedCities.add(selectionKey);
          else state.selectedCities.delete(selectionKey);
          renderRegionChips();
          applyFilters();
        });
        const cityName = document.createElement("span");
        cityName.textContent = city.label;
        const cityCount = document.createElement("small");
        cityCount.textContent = `${city.count} 图位`;
        cityLabel.append(cityCheckbox, cityName, cityCount);
        cityList.append(cityLabel);
      });
      provinceItem.append(cityList);
      elements.regionFilterTree.append(provinceItem);
    });
  }

  function renderRegionChips() {
    elements.regionChips.replaceChildren();
    const chips = [];
    allRegionCatalog.forEach((province) => {
      if (state.selectedProvinces.has(province.key)) {
        chips.push({
          label: province.label,
          filter: ["province", province.label],
          remove: () => state.selectedProvinces.delete(province.key),
        });
      }
      province.cities.forEach((city) => {
        const selectionKey = citySelectionKey(province.key, city.key);
        if (state.selectedCities.has(selectionKey)) {
          const label = regionCaption(province.label, city.label);
          chips.push({
            label: label === province.label ? `${label}（城市）` : label,
            filter: ["city", city.label],
            remove: () => state.selectedCities.delete(selectionKey),
          });
        }
      });
    });
    chips.forEach((chip) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "region-chip";
      button.setAttribute("aria-label", `移除地域条件：${chip.label}`);
      button.textContent = `${chip.label} ×`;
      button.addEventListener("click", () => {
        chip.remove();
        renderRegionTree();
        renderRegionChips();
        applyFilters();
        elements.regionFilterToggle.focus();
      });
      elements.regionChips.append(button);
    });
    elements.regionChipsBar.hidden = chips.length === 0;
    elements.clearRegionPopover.disabled = chips.length === 0;
    // 名录按单一地域口径筛选。地图选“任一”时明示链接指向主要活动地。
    const founding = state.regionScope === "founding";
    const target = founding ? "founding" : "activity";
    const params = new URLSearchParams({ status: "all" });
    if (founding) params.set("regionRole", "founding");
    for (const { filter } of chips) params.append(...filter);
    // 旧图的“任一”会合并两种口径。缺少目标口径时不能跳转成全国或少掉某个地区。
    const unavailable =
      chips.length > 64 ||
      params.toString().length >= 4096 ||
      chips.some(
        ({ filter: [field, value] }) =>
          !data.groups.some((g) => {
            const actual = !g.isAccount && g.regionPlacement?.[target]?.[field];
            return actual && regionKey(actual) === regionKey(value);
          }),
      );
    for (const link of elements.regionDirectoryLinks) {
      link.hidden = unavailable;
      if (link.hidden) {
        link.removeAttribute("href");
        continue;
      }
      const place = !chips.length
        ? "全国"
        : chips.length === 1
          ? chips[0].filter[1]
          : "所选地区";
      link.href = `groups.html?${params}`;
      link.textContent = `${place}团体名录 · ${founding ? "建团地" : "活动地"} · 全部状态 ↗`;
    }
  }

  function setRegionPopover(open) {
    if (open) closeSearchResults();
    elements.regionFilterPopover.hidden = !open;
    elements.regionFilterToggle.setAttribute("aria-expanded", String(open));
    if (open) {
      const firstInput = elements.regionFilterPopover.querySelector(
        'input[name="region-scope"]:checked',
      );
      firstInput?.focus();
    }
  }

  function applyRegionScope(scope) {
    if (!["any", "founding", "activity"].includes(scope)) return;
    state.regionScope = scope;
    if (!regionCatalogs.has(scope))
      regionCatalogs.set(scope, buildRegionCatalog(scope));
    regionCatalog = regionCatalogs.get(scope);
    elements.regionScopeInputs.forEach((input) => {
      input.checked = input.value === scope;
    });
    renderRegionTree();
    renderRegionChips();
    applyFilters();
  }

  function clearRegionSelection() {
    state.selectedProvinces.clear();
    state.selectedCities.clear();
    renderRegionTree();
    renderRegionChips();
    applyFilters();
  }

  function clearFilteredSelection() {
    window.IDOL_SITE?.clearGroupEvents?.();
    const groupEvents = document.querySelector("#group-events");
    if (groupEvents) groupEvents.hidden = true;
    const selected = nodeElements.get(state.selectedId);
    selected?.classList.remove("is-selected");
    selected?.removeAttribute("aria-current");
    selected?.setAttribute("tabindex", "-1");
    state.selectedId = null;
    state.emptyFilterSelection = true;
    elements.selectionRing.classList.remove("is-visible");
    elements.detailPanel.removeAttribute("aria-busy");
    if (elements.selectionSummary) elements.selectionSummary.hidden = true;
    elements.chartLive.textContent = "当前筛选无匹配团体";
    resetDetailFields();
  }
  function resetDetailFields(message) {
    if (data.catalog) {
      const note = document.querySelector("#account-note");
      note.hidden = true;
      note.textContent = "";
      document.querySelector("#activity-label").textContent = "主要活动城市";
      document.querySelector("#followers-label").textContent = "粉丝量";
    }
    elements.detailIndex.textContent = "FILTER / 0";
    elements.detailStatus.textContent = "筛选无结果";
    elements.detailStatus.classList.remove("is-active");
    elements.detailName.textContent = "当前筛选无匹配团体";
    elements.detailHandle.textContent =
      "调整地域、资料状态或显示范围后再选择团体";
    [
      elements.detailFollowers,
      elements.detailFoundingRegion,
      elements.detailActivityRegion,
      elements.detailStyle,
      elements.detailBand,
      elements.detailEditorialStyle,
      elements.detailEditorialStatus,
      elements.detailDate,
    ].forEach((element) => {
      element.textContent = "—";
    });
    elements.detailProfileSupplementRow.hidden = true;
    elements.reviewUpdate.hidden = true;
    elements.reviewUpdateSummary.textContent = "";
    elements.reviewUpdateLinks.replaceChildren();
    elements.detailTags.replaceChildren();
    elements.detailNote.textContent =
      "地域条件内部取并集；资料状态内部取并集，不同筛选维度之间取交集。";
    clearPreview(elements.detailPoster);
    elements.detailPoster.hidden = true;
    elements.detailPoster.alt = "";
    elements.posterFallback.hidden = false;
    elements.posterInitials.textContent = "—";
    elements.posterStage.classList.remove(
      "is-poster-art",
      "is-cover-visual",
      "is-avatar-visual",
    );
    elements.posterLabel.textContent = "暂无匹配团体";
    [
      elements.profileLink,
      elements.evidenceLink,
      elements.styleSourceLink,
      elements.editorialSourceLink,
      elements.wikiLink,
      elements.profileSupplementLink,
      elements.avatarSourceLink,
      elements.posterSourceLink,
    ].forEach((element) => setLink(element, null, "", "当前筛选无可用链接"));
    elements.profileSupplementLink.hidden = true;
    elements.profileObserved.textContent = "当前筛选范围内没有团体。";
    clearCandidateEvidence(message);
  }

  // 两个快捷按钮与具体状态共用同一范围。数字均取全国名录，当前交集另见图位统计。
  function populateStatusSelect() {
    const select = elements.statusSelect;
    if (!select) return;
    const counts = new Map();
    for (const { status } of data.groups) {
      if (status) counts.set(status, (counts.get(status) || 0) + 1);
    }
    const add = (parent, value, label) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      parent.append(option);
    };
    add(select, "all", `全档案 · ${data.groups.length} 份`);
    add(select, "active", `存续 · ${activeGroupCount} 团`);
    const details = document.createElement("optgroup");
    details.label = "具体状态 · 全国计数";
    // 仅将常查项排在前面，不合并近似状态，也不补造名录中没有的选项。
    const priority = ["筹备中", "暂停活动", "暂停活动／待恢复", "已解散"];
    for (const status of new Set([...priority, ...counts.keys()])) {
      if (!counts.has(status)) continue;
      const unit = isGroupRecord({ status }) ? "团" : "份";
      add(details, status, `${status} · ${counts.get(status)} ${unit}`);
    }
    select.append(details);
    select.parentElement.hidden = false;
  }

  function groupMatchesScope(group) {
    if (state.scope === "all") return true;
    if (state.scope === "active") return group.isActive;
    return group.status === state.scope;
  }

  // 在当前可见范围内优先定位单项待核的团，并为两项均待核的团保留独立入口。
  function populateMapJump() {
    if (!data.catalog || !elements.jump) return;
    const prompt = document.createElement("option");
    prompt.textContent = "按分区定位";
    prompt.value = "";
    elements.jump.replaceChildren(prompt);
    // 账号已变更时详情会明确隐藏粉丝量，优先用普通缺值样本说明待核区。
    const representative = (rows) =>
      rows.find((g) => !g.retiredAccount) ?? rows[0];
    for (const band of [
      ...data.bands,
      ...data.columns,
      ...(data.accountZone ? [data.accountZone] : []),
    ]) {
      const column = band.left !== undefined;
      const matches = data.groups.filter(
        (g) =>
          groupIsVisible(g) &&
          (column
            ? !g.isAccount && g.x >= band.left && g.x < band.left + band.width
            : g.style.lane === band.label),
      );
      if (!matches.length) continue;
      const option = document.createElement("option");
      const unknownStyle = band.label === "风格待核";
      const exclusive = unknownStyle
        ? matches.filter((g) => g.followersKnown)
        : band.unknown
          ? matches.filter((g) => g.style.basis !== "unknown")
          : [];
      option.value = representative(exclusive.length ? exclusive : matches).id;
      option.textContent = band.isAccount
        ? `机构与企划 · ${matches.length} 份`
        : (column ? "粉丝量 " : "风格 ") +
          band.label +
          " · " +
          matches.length +
          " 团";
      elements.jump.append(option);
      if (unknownStyle) {
        const both = matches.filter((g) => !g.followersKnown);
        if (!both.length) continue;
        const intersection = document.createElement("option");
        intersection.value = representative(both).id;
        intersection.textContent = `风格与粉丝量均待核 · ${both.length} 团`;
        elements.jump.append(intersection);
      }
    }
    elements.jump.disabled = !state.visibleGroups.size;
  }

  function applyFilters() {
    const regionCount = selectedRegionCount();
    const evidenceFilterCount = state.selectedEvidenceFilters.size;
    const counts = Object.create(null);
    let visibleAccounts = 0;
    let visibleFollowers = 0;
    let visibleHighUid = 0;
    let visibleMediumUid = 0;
    let visibleAvatars = 0;
    let visibleProfileCovers = 0;
    filterRows.forEach(({ group, regions, evidence, hasAvatar, hasCover }) => {
      const inScope =
        groupMatchesScope(group) &&
        (!regionCount || groupMatchesRegion(regions));
      let visible = inScope && !evidenceFilterCount;
      if (inScope) {
        // 资料按钮显示地域和存续口径的基数，不受其他资料勾选影响。
        for (const category of evidence) {
          counts[category] = (counts[category] || 0) + 1;
          if (state.selectedEvidenceFilters.has(category)) visible = true;
        }
      }
      if (visible && group.isAccount) visibleAccounts++;
      if (visible && !group.isAccount) {
        if (!group.retiredAccount && group.followersKnown)
          visibleFollowers += 1;
        const hasUid =
          !group.retiredAccount &&
          (group.mapSummary ? group.hasWeiboUid : Boolean(group.weiboUid));
        if (hasUid && group.uidConfidence === "high") visibleHighUid += 1;
        if (hasUid && group.uidConfidence === "medium") visibleMediumUid += 1;
        if (hasAvatar) visibleAvatars += 1;
        if (hasCover) visibleProfileCovers += 1;
      }
      if (visible === groupIsVisible(group)) return;
      if (visible) state.visibleGroups.add(group);
      else state.visibleGroups.delete(group);
      nodeElements.get(group.id)?.classList.toggle("is-filtered", !visible);
      tetherElements.get(group.id)?.classList.toggle("is-filtered", !visible);
    });

    renderEvidenceFilterControls(counts);
    populateMapJump();
    updateAvatarResolution();
    const visibleCount = state.visibleGroups.size;
    const visibleSingle = visibleCount - visibleAccounts;
    elements.publicCoverageLine.textContent = data.catalog
      ? `图位 ${visibleCount} / ${data.groups.length} · 团体档案 ${visibleSingle} 份 · 机构或企划 ${visibleAccounts} 份`
      : `已显示 ${visibleCount}/${data.groups.length} 个历史图位${evidenceFilterCount ? ` · 已选 ${evidenceFilterCount} 项资料条件` : ""}`;
    elements.evidenceSelectionNote.textContent = evidenceFilterCount
      ? `（已选 ${evidenceFilterCount} 项）`
      : "";
    elements.coverageLine.textContent = data.catalog
      ? `当前团体档案 ${visibleSingle} 份 · 有粉丝记录 ${visibleFollowers} 团 · 粉丝量待核 ${visibleSingle - visibleFollowers} 团 · 有头像 ${visibleAvatars} 团 · 有资料图 ${visibleProfileCovers} 团。同类条件取并集，按钮数字按所选地域与状态统计。`
      : `已显示 ${visibleCount}/${data.groups.length} 个历史图位${evidenceFilterCount ? ` · 资料筛选 ${evidenceFilterCount} 项` : ""} · 有历史粉丝量 ${visibleFollowers}（UID 高置信 ${visibleHighUid} / 中置信 ${visibleMediumUid}） · 头像 ${visibleAvatars} · 官号背景 ${visibleProfileCovers}`;
    const regionScopeLabel = {
      any: "任一",
      founding: "建团城市",
      activity: "主要活动城市",
    }[state.regionScope];
    elements.regionFilterSummary.textContent = data.catalog
      ? `${visibleSingle} 团${regionCount ? ` · ${regionCount} 项` : ""}`
      : regionCount
        ? `${visibleCount} 图位 · ${regionCount} 项`
        : `${visibleCount} 个图位`;
    elements.regionMatchCount.textContent = `${regionScopeLabel} · ${visibleSingle} 个团体图位`;

    const hasSearchQuery = Boolean(elements.searchInput.value.trim());
    if (hasSearchQuery) {
      const keepSearchResultsOpen = !elements.searchResults.hidden;
      renderSearchResults(elements.searchInput.value, {
        open: keepSearchResultsOpen,
      });
    }
    const selected = groupsById.get(state.selectedId);
    if (selected ? !groupIsVisible(selected) : state.emptyFilterSelection) {
      // 筛选改变时保留一个可用键盘访问的可见节点。
      const replacement =
        (hasSearchQuery ? state.searchMatches[0] : undefined) ??
        data.groups.find(groupIsVisible);
      if (replacement) {
        selectGroup(replacement.id);
        // 只在筛选自动换团时校正视口，不抢控件焦点，也不重置手动缩放。
        revealKeyboardTarget(replacement);
      } else if (selected) clearFilteredSelection();
    }
    syncGroupLinkStatus();
  }

  function applyScope(scope, refresh = true) {
    state.scope = scope;
    if (elements.statusSelect) elements.statusSelect.value = scope;
    elements.scopeButtons.forEach((button) => {
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.scope === scope),
      );
    });

    if (refresh) applyFilters();
  }

  // 从名录页已发布的数据按需提取搜索字段。名录结果不参与图位排序或选团。
  async function loadCatalogIndex() {
    const response = await window.fetch("assets/page-data/catalog.json");
    if (!response.ok) throw new Error("无法读取名录");
    const catalog = await response.json();
    if (
      catalog?.schemaVersion !== "idol-catalog-v1" ||
      !Array.isArray(catalog.groups) ||
      !catalog.groups.length
    )
      throw new Error("名录格式错误");
    const seen = new Set();
    return catalog.groups.map(
      ({ id, name, handle, aliases, status, activity }) => {
        const place = activity?.city || activity?.province || "";
        if (
          typeof id !== "string" ||
          !/^g\d{3,8}$/u.test(id) ||
          seen.has(id) ||
          !Array.isArray(aliases) ||
          ![name, handle, status, place, ...aliases].every(
            (v) => typeof v === "string",
          )
        )
          throw new Error("名录条目无效");
        seen.add(id);
        return {
          id,
          name,
          status,
          place,
          keys: [name, handle, ...aliases].map(normalizeSearch).filter(Boolean),
        };
      },
    );
  }

  function matchCatalog(entries, query) {
    const key = normalizeSearch(query);
    if (!key) return [];
    const exact = [],
      prefix = [],
      partial = [];
    for (const entry of entries) {
      if (entry.keys.includes(key)) exact.push(entry);
      else if (entry.keys.some((name) => name.startsWith(key)))
        prefix.push(entry);
      else if (entry.keys.some((name) => name.includes(key)))
        partial.push(entry);
    }
    return [...exact, ...prefix, ...partial];
  }

  async function renderCatalogResults(query) {
    const version = ++catalogSearchVersion;
    const params = new URLSearchParams({ status: "all", q: query });
    elements.catalogLink.href = `groups.html?${params}`;
    elements.catalogResults.replaceChildren();
    elements.catalogResults.scrollTop = 0;
    elements.catalogStatus.textContent = "正在查全站名录…";
    if (data.catalog) {
      // 全国图与名录同源，不再下载第二套索引。保留跨筛选的独立档案直达入口。
      const key = normalizeSearch(query);
      const matches =
        key && state.visibleGroups.size !== data.groups.length
          ? data.groups.filter(
              (group) =>
                !groupIsVisible(group) &&
                [group.name, group.handle, ...group.record.aliases].some(
                  (field) => normalizeSearch(field).includes(key),
                ),
            )
          : [];
      elements.catalogStatus.textContent = matches.length
        ? `筛选外另有 ${matches.length} 份档案`
        : "全国名录";
      for (const group of matches.slice(0, 3)) {
        const link = document.createElement("a");
        link.href = "group.html?group=" + encodeURIComponent(group.id);
        link.textContent = group.name + " · " + group.status + " ↗";
        elements.catalogResults.append(link);
      }
      return;
    }
    if (window.location.protocol === "file:") {
      elements.catalogStatus.textContent = "离线请前往名录";
      return;
    }
    let entries;
    try {
      catalogIndex ??= loadCatalogIndex();
      entries = await catalogIndex;
    } catch {
      catalogIndex = null;
      if (version !== catalogSearchVersion) return;
      elements.catalogStatus.textContent = "名录暂未载入";
      return;
    }
    // 切换关键词、清空、失焦或 Esc 后，迟到的响应不能重开浮层或移动选中项。
    if (version !== catalogSearchVersion) return;
    const matches = matchCatalog(entries, query);
    const shown = matches.slice(0, 3);
    elements.catalogStatus.textContent =
      matches.length > shown.length
        ? `全站名录 · 前 ${shown.length} / ${matches.length}`
        : matches.length
          ? `全站名录 · ${matches.length} 个匹配`
          : "全站名录暂无匹配";
    for (const group of shown) {
      const link = document.createElement("a");
      link.href = `group.html?group=${group.id}`;
      const name = document.createElement("strong");
      name.textContent = group.name;
      const details = document.createElement("span");
      details.textContent = [group.place, group.status, "查看档案 ↗"]
        .filter(Boolean)
        .join(" · ");
      link.append(name, details);
      elements.catalogResults.append(link);
    }
  }

  function renderSearchResults(query, { open = true } = {}) {
    const trimmedQuery = query.trim().slice(0, 120);
    elements.clearSearch.hidden = trimmedQuery.length === 0;
    if (!trimmedQuery) {
      closeSearchResults();
      return;
    }

    // 复用结果行时仍会重新选中首项。在更新行之前将已展开的列表归顶。
    if (open && !elements.searchResults.hidden)
      elements.searchResults.scrollTop = 0;
    state.searchMatches = searchGroups(trimmedQuery);
    state.activeSearchIndex = state.searchMatches.length > 0 ? 0 : -1;

    if (state.searchMatches.length === 0) {
      searchRows.clear();
      const item = document.createElement("li");
      item.className = "empty-result";
      item.setAttribute("role", "option");
      item.setAttribute("aria-disabled", "true");
      item.textContent = "当前筛选内没有匹配图位";
      elements.searchResults.replaceChildren(item);
    } else {
      // 只保留当前十条以内的结果。连续输入时复用同一团的按钮、图片和回退状态。
      const nextRows = new Map();
      state.searchMatches.forEach((group) => {
        const existing = searchRows.get(group);
        if (existing) {
          nextRows.set(group, existing);
          return;
        }
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "search-result";
        button.tabIndex = -1;
        button.id = `search-option-${group.id}`;
        button.setAttribute("role", "option");
        item.setAttribute("role", "presentation");

        const avatar = document.createElement("span");
        avatar.className = "result-avatar";
        const avatarPath = preferredAvatarPath(group);
        if (avatarPath) {
          const image = document.createElement("img");
          image.alt = "";
          image.decoding = "async";
          const preview = window.IDOL_SITE?.mapThumbnail?.(avatarPath);
          image.addEventListener("error", () => {
            if (image.getAttribute("src") !== avatarPath) {
              image.src = avatarPath;
            } else {
              avatar.textContent = group.initials || "?";
            }
          });
          image.src = preview || avatarPath;
          avatar.append(image);
        } else {
          avatar.textContent = group.initials || "?";
        }

        const copy = document.createElement("span");
        copy.className = "result-copy";
        const name = document.createElement("strong");
        name.textContent = group.name;
        const handle = document.createElement("span");
        const normalizedRegion = normalizedGroupRegion(group);
        handle.textContent = group.record
          ? [
              formatRegionSlot(group, "activity"),
              group.status,
              group.handle,
              group.style.label,
            ]
              .filter(Boolean)
              .join(" · ")
          : `${group.retiredAccount ? "原账号用途已变" : group.handle || "无官号"} · ${regionCaption(normalizedRegion.province, normalizedRegion.city, "／")} · ${normalizedEditorialStyle(group).displayLabel}`;
        copy.append(name, handle);

        const meta = document.createElement("span");
        meta.className = "result-meta";
        meta.textContent = followersLabel(group);
        if (group.record && group.followersKnown) {
          const time = document.createElement("small");
          const date = formatObservedDate(group.record.followers.observedAt);
          time.textContent = date ? date.split(" ")[0] : "时间未记录";
          meta.append(time);
        }
        button.append(avatar, copy, meta);
        // 同一团在下一次搜索中的次序可能变化，不能捕获旧下标。
        button.addEventListener("pointermove", () => {
          const index = state.searchMatches.indexOf(group);
          if (index >= 0 && index !== state.activeSearchIndex)
            setActiveSearchIndex(index);
        });
        button.addEventListener("click", () =>
          chooseSearchResult(state.searchMatches.indexOf(group)),
        );
        item.append(button);
        nextRows.set(group, item);
      });
      searchRows = nextRows;
      const rows = [...searchRows.values()];
      const current = elements.searchResults.children;
      if (
        current.length !== rows.length ||
        rows.some((row, i) => row !== current[i])
      )
        elements.searchResults.replaceChildren(...rows);
    }

    elements.searchResults.hidden = !open;
    if (elements.searchPanel) {
      elements.searchPanel.hidden = !open;
      if (open) renderCatalogResults(trimmedQuery);
    }
    elements.searchInput.setAttribute("aria-expanded", String(open));
    if (open) syncActiveSearchOption(false);
    else elements.searchInput.removeAttribute("aria-activedescendant");
  }

  function resetSearch() {
    elements.searchInput.value = "";
    elements.clearSearch.hidden = true;
    closeSearchResults();
  }

  function closeSearchResults() {
    catalogSearchVersion += 1;
    if (elements.searchPanel) {
      elements.searchPanel.hidden = true;
      elements.catalogResults.replaceChildren();
    }
    searchRows.clear();
    state.searchMatches = [];
    state.activeSearchIndex = -1;
    elements.searchResults.hidden = true;
    elements.searchResults.replaceChildren();
    elements.searchInput.setAttribute("aria-expanded", "false");
    elements.searchInput.removeAttribute("aria-activedescendant");
  }

  function setActiveSearchIndex(index) {
    if (state.searchMatches.length === 0) return;
    state.activeSearchIndex =
      (index + state.searchMatches.length) % state.searchMatches.length;
    syncActiveSearchOption(true);
  }

  function syncActiveSearchOption(scroll) {
    const buttons = [
      ...elements.searchResults.querySelectorAll(".search-result"),
    ];
    elements.searchInput.removeAttribute("aria-activedescendant");
    buttons.forEach((button, index) => {
      const selected = index === state.activeSearchIndex;
      if (button.getAttribute("aria-selected") !== String(selected))
        button.setAttribute("aria-selected", String(selected));
      if (selected) {
        elements.searchInput.setAttribute("aria-activedescendant", button.id);
        if (scroll) button.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function chooseSearchResult(index) {
    const group = state.searchMatches[index];
    if (!group) return;
    elements.searchInput.value = group.name;
    elements.clearSearch.hidden = false;
    selectGroup(group.id, { focus: true, scrollDetail: false });
    elements.searchInput.focus({ preventScroll: true });
    closeSearchResults();
    if (group.record && touchControls.matches)
      elements.svg.scrollIntoView({ block: "nearest" });
  }

  function viewportAspect() {
    if (state.aspect) return state.aspect;
    const rectangle = elements.svg.getBoundingClientRect();
    if (rectangle.width > 0 && rectangle.height > 0) {
      state.aspect = rectangle.width / rectangle.height;
      return state.aspect;
    }
    return data.world.width / data.world.height;
  }

  function fitRectangle(rectangle) {
    const aspect = viewportAspect();
    let width = rectangle.width;
    let height = rectangle.height;
    if (width / height > aspect) {
      height = width / aspect;
    } else {
      width = height * aspect;
    }
    return {
      x: rectangle.x + (rectangle.width - width) / 2,
      y: rectangle.y + (rectangle.height - height) / 2,
      width,
      height,
    };
  }

  const viewMargin = 420;
  function clampWidth(width) {
    const maxWidth = Math.max(
      data.world.width + viewMargin * 2,
      (data.world.height + viewMargin * 2) * viewportAspect(),
    );
    return Math.min(maxWidth, Math.max(560, width));
  }

  function clampView(view) {
    const width = clampWidth(view.width);
    const height = width / viewportAspect();
    const minX = -viewMargin;
    const maxX = data.world.width + viewMargin - width;
    const minY = -viewMargin;
    const maxY = data.world.height + viewMargin - height;
    return {
      x:
        maxX < minX
          ? (data.world.width - width) / 2
          : Math.min(maxX, Math.max(minX, view.x)),
      y:
        maxY < minY
          ? (data.world.height - height) / 2
          : Math.min(maxY, Math.max(minY, view.y)),
      width,
      height,
    };
  }

  let wheelFrame = null;

  function paintView() {
    wheelFrame = null;
    updateAvatarResolution();
    const { x, y, width, height } = state.view;
    elements.svg.classList.toggle("is-overview", width >= overview.width);
    elements.svg.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
  }

  function setView(view) {
    if (wheelFrame) cancelAnimationFrame(wheelFrame.id);
    state.view = clampView(view);
    paintView();
  }

  function stopViewAnimation() {
    if (state.animationFrame === null) return;
    cancelAnimationFrame(state.animationFrame.id);
    state.animationFrame = null;
  }

  function animateView(targetView) {
    const target = clampView(targetView);
    stopViewAnimation();
    if (prefersReducedMotion.matches) {
      setView(target);
      return;
    }

    const start = { ...state.view };
    const startTime = performance.now();
    const duration = 520;
    const easeOut = (value) => 1 - (1 - value) ** 4;

    const frame = (currentTime) => {
      const progress = Math.min(1, (currentTime - startTime) / duration);
      const eased = easeOut(progress);
      setView({
        x: start.x + (target.x - start.x) * eased,
        y: start.y + (target.y - start.y) * eased,
        width: start.width + (target.width - start.width) * eased,
        height: start.height + (target.height - start.height) * eased,
      });
      if (progress < 1) state.animationFrame.id = requestAnimationFrame(frame);
      else state.animationFrame = null;
    };
    state.animationFrame = { id: requestAnimationFrame(frame), target };
  }

  // SVG 已经显示了全图，只需把两侧留白换算到手势坐标，无需再写一次 viewBox。
  // 观察器回调之前就收到定位或缩放时，也从同一套实测尺寸开始。
  function syncOverview(rectangle) {
    if (state.aspect || !state.fitted) return;
    if (rectangle) state.aspect = rectangle.width / rectangle.height;
    state.view = clampView(fitRectangle(overview));
    updateAvatarResolution();
  }

  function watchInitialSize() {
    const frame = elements.svg.parentElement;
    if (!frame || typeof window.ResizeObserver !== "function") {
      syncOverview();
      return;
    }
    let observer;
    let measured = false;
    const finish = (rectangle) => {
      if (measured) return;
      measured = true;
      try {
        observer?.disconnect();
      } catch {
        // 清理失败也只处理一次尺寸，避免中断启动或日后覆盖已选中的视图。
      }
      syncOverview(rectangle);
    };
    try {
      observer = new window.ResizeObserver(([entry]) => {
        const size = entry?.contentRect;
        if (size?.width > 0 && size.height > 0) finish(size);
      });
      observer.observe(frame);
    } catch {
      // 部分内嵌浏览器暴露接口但无法订阅。沿用同步测量，继续注册筛选和历史导航。
      finish();
    }
  }

  function fitWorld(animate = true) {
    if (animate) syncOverview();
    state.fitted = true;
    const target = fitRectangle(overview);
    if (animate) animateView(target);
    else {
      stopViewAnimation();
      setView(target);
    }
  }

  function revealKeyboardTarget(group) {
    if (state.fitted) {
      if (state.animationFrame) fitWorld(false);
      return;
    }
    stopViewAnimation();
    const { x, y, width, height } = state.view;
    // 为头像和下方团名保留空间。同屏方向键切换不打断查看，也不改变缩放级别。
    const pad = Math.min(64, width / 4, height / 4);
    // 只测当前团名。头像内含整张图集，读取组合包围盒会把整张图算进来。
    const label = nodeElements.get(group.id)?.querySelector?.(".node-name");
    const margin = Math.min(
      width / 2,
      Math.max(pad, (label?.getComputedTextLength?.() || 0) * 0.56 + 5),
    );
    if (
      group.x < x + margin ||
      group.x > x + width - margin ||
      group.y < y + pad ||
      group.y > y + height - pad
    ) {
      setView({
        x: group.x - width / 2,
        y: group.y - height / 2,
        width,
        height,
      });
    }
  }

  function focusGroup(group) {
    syncOverview();
    state.fitted = false;
    const compact = window.matchMedia("(max-width: 860px)").matches;
    const width = compact ? 600 : 1080;
    const height = compact ? 320 : 660;
    const target = fitRectangle({
      x: group.x - width / 2,
      y: group.y - height / 2,
      width,
      height,
    });
    animateView(target);
  }

  function zoomBy(scale, wheelEvent) {
    syncOverview();
    let ratioX = 0.5;
    let ratioY = 0.5;
    if (wheelEvent) {
      // 同一帧只读一次屏幕变换，逐次保留滚轮锚点和缩放边界，最后只写一次 viewBox。
      if (!wheelFrame) {
        const matrix = elements.svg.getScreenCTM();
        if (!matrix) return;
        wheelFrame = {
          inverse: matrix.inverse(),
          rendered: state.view,
          id: requestAnimationFrame(paintView),
        };
      }
      const { rendered, inverse } = wheelFrame;
      const point = new DOMPoint(
        wheelEvent.clientX,
        wheelEvent.clientY,
      ).matrixTransform(inverse);
      ratioX = (point.x - rendered.x) / rendered.width;
      ratioY = (point.y - rendered.y) / rendered.height;
    }
    state.fitted = false;
    const current = state.view;
    const newWidth = clampWidth(current.width * scale);
    const newHeight = newWidth / viewportAspect();
    const next = {
      x: current.x + (current.width - newWidth) * ratioX,
      y: current.y + (current.height - newHeight) * ratioY,
      width: newWidth,
      height: newHeight,
    };
    if (wheelEvent) state.view = clampView(next);
    else animateView(next);
  }

  function bindMapGestures() {
    const pointers = new Map();
    const desktopNote = elements.viewportNote.textContent;
    let pendingFrame = null;
    let resetTimer = null;
    let tap = null;

    function gesturePoint() {
      const [a, b] = pointers.values();
      if (!b) return { x: a.x, y: a.y, distance: 0 };
      return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      };
    }

    function startGesture() {
      syncOverview();
      state.drag = {
        ...gesturePoint(),
        rectangle: elements.svg.getBoundingClientRect(),
        view: state.view,
      };
      elements.svg.classList.add("is-dragging");
    }

    function drawGesture() {
      pendingFrame = null;
      const { x, y, distance, rectangle, view } = state.drag;
      const next = gesturePoint();
      if (!state.dragMoved && Math.hypot(next.x - x, next.y - y) <= 4) return;
      state.dragMoved = true;
      state.fitted = false;
      const scale = distance ? distance / next.distance : 1;
      const width = clampWidth(view.width * scale);
      const height = width / viewportAspect();
      // 双指中心下的地图坐标随手指一起移动，达到缩放边界后也不漂移。
      setView({
        x:
          view.x +
          ((x - rectangle.left) * view.width -
            (next.x - rectangle.left) * width) /
            rectangle.width,
        y:
          view.y +
          ((y - rectangle.top) * view.height -
            (next.y - rectangle.top) * height) /
            rectangle.height,
        width,
        height,
      });
    }

    function flushGesture() {
      if (pendingFrame === null) return;
      cancelAnimationFrame(pendingFrame);
      drawGesture();
    }

    function resetClick() {
      if (resetTimer !== null) clearTimeout(resetTimer);
      resetTimer = null;
      tap = null;
      state.dragMoved = false;
    }

    function endGesture(event) {
      const pointer = pointers.get(event.pointerId);
      if (!pointer) return;
      flushGesture();
      pointers.delete(event.pointerId);
      if (pointers.size) {
        startGesture();
        return;
      }
      state.drag = null;
      elements.svg.classList.remove("is-dragging");
      if (event.type !== "pointerup") {
        resetClick();
      } else if (state.dragMoved) {
        // 仅挡住本次拖动紧随的 click，不影响后续键盘或读屏器激活。
        resetTimer = setTimeout(resetClick, 0);
      } else if (pointer.node) {
        tap = { pointerId: event.pointerId, node: pointer.node };
      }
    }

    function cancelGestures() {
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
      pendingFrame = null;
      state.drag = null;
      elements.svg.classList.remove("is-dragging");
      resetClick();
      for (const pointerId of pointers.keys()) {
        if (elements.svg.hasPointerCapture(pointerId))
          elements.svg.releasePointerCapture(pointerId);
      }
      pointers.clear();
    }

    function setTouchMode(active) {
      cancelGestures();
      state.touchMode = active;
      elements.svg.classList.toggle("is-touch-active", active);
      elements.mapTouch.setAttribute("aria-pressed", String(active));
      elements.mapTouch.textContent = active ? "退出拖动" : "拖动地图";
      elements.viewportNote.textContent = !touchControls.matches
        ? desktopNote
        : active
          ? "单指拖动地图 · 双指缩放 · 退出拖动后可滚动页面"
          : "单指滚动页面 · 点头像看档案 · 开启拖动可双指缩放";
    }

    elements.mapTouch.addEventListener("click", () =>
      setTouchMode(!state.touchMode),
    );
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.touchMode) setTouchMode(false);
    });
    touchControls.addEventListener("change", () => setTouchMode(false));
    setTouchMode(false);

    elements.svg.addEventListener("pointerdown", (event) => {
      if (!pointers.size) resetClick();
      const touch = event.pointerType === "touch";
      if (touch && !state.touchMode) return;
      if (event.button !== 0 || pointers.size >= 2) return;
      const node = event.target.closest(".idol-node");
      if (!touch && node) return;
      // 按下时就会中断复位动画。即使随后未拖动，也不能再把局部视图当成全景。
      if (state.animationFrame) state.fitted = false;
      stopViewAnimation();
      flushGesture();
      elements.svg.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
        node,
      });
      if (pointers.size > 1) state.dragMoved = true;
      startGesture();
    });
    elements.svg.addEventListener("pointermove", (event) => {
      const pointer = pointers.get(event.pointerId);
      if (!pointer) return;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      if (pendingFrame === null)
        pendingFrame = requestAnimationFrame(drawGesture);
    });
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
      elements.svg.addEventListener(name, endGesture);
    }
    elements.svg.addEventListener("click", (event) => {
      // 根 SVG 捕获触点后，浏览器可能把点按头像产生的 click 也投给根节点。
      const tapped =
        event.target === elements.svg &&
        event.detail > 0 &&
        (event.pointerId === undefined || event.pointerId === tap?.pointerId)
          ? tap?.node
          : null;
      tap = null;
      const node = event.target.closest(".idol-node") || tapped;
      if (!node) return;
      event.stopPropagation();
      if (state.dragMoved && event.detail !== 0) return;
      selectGroup(node.dataset.id, { focus: true, scrollDetail: true });
    });
    elements.svg.addEventListener(
      "wheel",
      (event) => {
        if (window.matchMedia("(max-width: 860px)").matches && !event.ctrlKey)
          return;
        event.preventDefault();
        stopViewAnimation();
        flushGesture();
        const scale = Math.exp(
          Math.min(120, Math.max(-120, event.deltaY)) * 0.0018,
        );
        zoomBy(scale, event);
        if (pointers.size) startGesture();
      },
      { passive: false },
    );
    return cancelGestures;
  }

  function bindInteractions() {
    elements.jump?.addEventListener("change", () => {
      const group = groupsById.get(elements.jump.value);
      elements.jump.value = "";
      if (group && groupIsVisible(group)) {
        selectGroup(group.id, { focus: true });
        elements.svg.scrollIntoView({ block: "nearest" });
      }
    });
    if (data.catalog)
      elements.candidateEvidence.addEventListener("toggle", () => {
        const group = groupsById.get(state.selectedId);
        if (group) renderHistory(group);
      });
    elements.scopeButtons.forEach((button) => {
      button.addEventListener("click", () => applyScope(button.dataset.scope));
    });
    elements.statusSelect?.addEventListener("change", () =>
      applyScope(elements.statusSelect.value),
    );

    elements.searchInput.addEventListener("input", () =>
      renderSearchResults(elements.searchInput.value),
    );
    elements.searchInput.addEventListener("focus", () => {
      prepareSearchIndex();
      if (elements.searchInput.value.trim())
        renderSearchResults(elements.searchInput.value);
    });
    elements.searchPanel?.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      elements.searchInput.focus({ preventScroll: true });
      closeSearchResults();
    });
    elements.searchInput.addEventListener("keydown", (event) => {
      // 部分输入法在确认组字时已取消 isComposing，但仍发送 229。
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveSearchIndex(state.activeSearchIndex + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveSearchIndex(state.activeSearchIndex - 1);
      } else if (event.key === "Enter" && state.activeSearchIndex >= 0) {
        event.preventDefault();
        chooseSearchResult(state.activeSearchIndex);
      } else if (event.key === "Escape") {
        closeSearchResults();
      }
    });
    document.querySelector("#reset-filters")?.addEventListener("click", () => {
      resetSearch();
      setRegionPopover(false);
      state.selectedProvinces.clear();
      state.selectedCities.clear();
      state.selectedEvidenceFilters.clear();
      state.expandedProvinces.clear();
      applyScope(defaultScope, false);
      applyRegionScope("any");
    });
    elements.clearSearch.addEventListener("click", () => {
      resetSearch();
      elements.searchInput.focus();
    });
    elements.regionFilterToggle.addEventListener("click", () => {
      setRegionPopover(elements.regionFilterPopover.hidden);
    });
    elements.regionScopeInputs.forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) applyRegionScope(input.value);
      });
    });
    elements.regionFilterPopover.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setRegionPopover(false);
        elements.regionFilterToggle.focus();
      }
    });
    elements.clearRegionFilter.addEventListener("click", () => {
      clearRegionSelection();
      elements.regionFilterToggle.focus();
    });
    elements.clearRegionPopover.addEventListener("click", () => {
      clearRegionSelection();
      setRegionPopover(false);
      elements.regionFilterToggle.focus();
    });
    elements.evidenceFilterButtons.forEach((button) => {
      button.addEventListener("click", () => {
        const category = button.dataset.evidenceFilter;
        if (state.selectedEvidenceFilters.has(category)) {
          state.selectedEvidenceFilters.delete(category);
        } else {
          state.selectedEvidenceFilters.add(category);
        }
        applyFilters();
      });
    });
    elements.clearEvidenceFilter.addEventListener("click", () => {
      state.selectedEvidenceFilters.clear();
      applyFilters();
      elements.evidenceFilterButtons[0]?.focus();
    });
    // 窄屏搜索结果占用文档高度。等外部控件收到点击后再收起，避免按下时移走目标。
    let deferSearchClose = false;
    document.addEventListener("pointerdown", (event) => {
      const outside = !event.target.closest(".search-control");
      deferSearchClose =
        outside && touchControls.matches && !elements.searchResults.hidden;
      if (outside && !deferSearchClose) closeSearchResults();
      if (!event.target.closest(".region-filter")) setRegionPopover(false);
    });
    document.addEventListener("click", () => {
      if (deferSearchClose) closeSearchResults();
      deferSearchClose = false;
    });
    const cancelClose = () => {
      deferSearchClose = false;
    };
    document.addEventListener("pointercancel", cancelClose);
    document.addEventListener("keydown", cancelClose, true);
    document.addEventListener("focusin", (event) => {
      if (!event.target.closest(".search-control") && !deferSearchClose)
        closeSearchResults();
      if (!event.target.closest(".region-filter")) setRegionPopover(false);
    });

    elements.zoomIn.addEventListener("click", () => zoomBy(0.72));
    elements.zoomOut.addEventListener("click", () => zoomBy(1.38));
    elements.zoomFit.addEventListener("click", () => fitWorld(true));
    const cancelGestures = bindMapGestures();
    window.addEventListener("blur", cancelGestures);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) cancelGestures();
    });

    window.addEventListener("resize", () => {
      window.clearTimeout(bindInteractions.resizeTimer);
      bindInteractions.resizeTimer = window.setTimeout(() => {
        state.aspect = null;
        if (state.fitted) fitWorld(false);
        else {
          // 转屏可能先于定位动画结束。沿用目标中心，防止下一帧写回旧比例的坐标。
          const view = state.animationFrame?.target ?? state.view;
          stopViewAnimation();
          const height = view.width / viewportAspect();
          setView({ ...view, y: view.y + (view.height - height) / 2 });
        }
      }, 90);
    });
  }

  // 只维护本次深链的成功提示。换团后再选回同一团也不能复活原提示。
  function syncGroupLinkStatus() {
    const group = state.linkedGroup;
    const notice = elements.groupLinkStatus;
    if (!group || !notice) return;
    if (state.selectedId !== group.id) {
      state.linkedGroup = null;
      notice.hidden = true;
      notice.textContent = "";
      return;
    }
    const message = data.catalog
      ? `已定位 ${group.name}。当前显示 ${state.visibleGroups.size} / ${data.groups.length} 份档案。`
      : !group.isActive && state.visibleGroups.size === data.groups.length
        ? `已定位 ${group.name}。筛选已切换为图中的全部 ${data.groups.length} 条档案。`
        : `已定位 ${group.name}。`;
    if (notice.textContent !== message) notice.textContent = message;
    notice.hidden = false;
  }

  function applyGroupDeepLink(initial = false) {
    const result = window.IDOL_SITE?.parseGroupLink(
      window.location.search,
      new Set(groupsById.keys()),
    );
    if (!result) return false;
    const notice = elements.groupLinkStatus;
    state.linkedGroup = null;
    resetSearch();
    if (result.state !== "valid") {
      state.selectedProvinces.clear();
      state.selectedCities.clear();
      state.selectedEvidenceFilters.clear();
      renderRegionTree();
      renderRegionChips();
      applyScope(defaultScope);
      if (!initial) fitWorld(false);
      if (preferredGroup) selectGroup(preferredGroup.id);
    }
    if (result.state === "none") {
      if (notice) {
        notice.hidden = true;
        notice.textContent = "";
      }
      return true;
    }
    if (result.state === "invalid") {
      if (notice) {
        notice.hidden = false;
        notice.textContent = "团体链接无效或未收录，可在图中选择团体。";
      }
      return true;
    }
    const group = groupsById.get(result.groupId);
    // 深链优先定位；返回历史页面时清除可能遮住目标的筛选。
    state.selectedProvinces.clear();
    state.selectedCities.clear();
    state.selectedEvidenceFilters.clear();
    renderRegionTree();
    renderRegionChips();
    applyScope(group.isActive ? defaultScope : "all");
    state.linkedGroup = group;
    selectGroup(group.id, { focus: true });
    return true;
  }

  configureWorld();
  renderBands();
  renderAxes();
  const readingHelp = mapHelp?.contains(document.activeElement);
  renderNodes();
  renderApiCoverage();
  bindInteractions();
  if (mapHelp) {
    mapHelp.remove();
    if (readingHelp)
      document.querySelector("#map-heading")?.focus({ preventScroll: true });
  }
  window.requestIdleCallback?.(prepareSearchIndex);
  watchInitialSize();
  requestAnimationFrame(() => {
    if (applyGroupDeepLink(true)) return;
    renderRegionTree();
    renderRegionChips();
    applyScope(defaultScope);
    if (preferredGroup) selectGroup(preferredGroup.id);
  });
  // 页内跳转也会触发 popstate，只有查询变化才重新定位并清空手动筛选。
  let lastSearch = window.location.search;
  window.addEventListener("popstate", () => {
    const { search } = window.location;
    if (search === lastSearch) return;
    lastSearch = search;
    applyGroupDeepLink();
  });
})();
