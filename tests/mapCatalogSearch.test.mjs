import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const script = await readFile(new URL("../app.js", import.meta.url), "utf8");

// 沿用风格图测试的截断点，直接运行首页实际搜索和地域逻辑，不为线上脚本添加测试接口。
function setup(fetch, input) {
  function element() {
    return {
      children: [],
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = nodes;
      },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      querySelectorAll() {
        return [];
      },
    };
  }
  const activity = { province: "广东省", city: "深圳市" };
  const window = {
    matchMedia: () => ({}),
    location: { protocol: "https:" },
    fetch,
    IDOL_MAP_DATA: {
      world: { width: 100, height: 100 },
      groups: input ?? [
        {
          id: "g001",
          name: "旧图团",
          isActive: true,
          regionPlacement: { activity, founding: activity },
        },
      ],
    },
  };
  vm.runInNewContext(
    script.replace(
      "  configureWorld();",
      "  window.testMap = { state, elements, renderCatalogResults, renderSearchResults, closeSearchResults, renderRegionChips,allRegionCatalog }; return;",
    ),
    {
      window,
      URLSearchParams,
      document: {
        querySelector: element,
        querySelectorAll: (s) =>
          s === ".region-directory-link" ? [element(), element()] : [],
        createElement: element,
      },
    },
  );
  return window.testMap;
}

const extra = {
  id: "g850",
  name: "YoumyYoumy",
  handle: "@Youmy_Project",
  aliases: ["Youmy Youmy", "昔日艺名"],
  status: "筹备中",
  activity: { city: "深圳市" },
};
function response(...groups) {
  return {
    ok: true,
    json: async () => ({ schemaVersion: "idol-catalog-v1", groups }),
  };
}

test("首屏和空搜索不加载名录，别名与官号可打开不在图上的档案，后到结果不抢地图选中项", async () => {
  let loads = 0;
  let deliver;
  const pending = new Promise((resolve) => {
    deliver = resolve;
  });
  const { state, elements, renderSearchResults, renderCatalogResults } = setup(
    (url) => {
      assert.equal(url, "assets/page-data/catalog.json");
      loads++;
      return pending;
    },
  );
  renderSearchResults(" ");
  assert.equal(loads, 0);
  renderSearchResults("旧图团");
  const firstMapMatch = state.searchMatches[0];
  assert.equal(firstMapMatch.id, "g001");
  const current = renderCatalogResults("ｙｏｕｍｙ youmy");
  deliver(
    response(
      {
        ...extra,
        id: "g851",
        name: "YoumyYoumy二期",
        aliases: [],
        handle: "@新账号",
      },
      extra,
      {
        ...extra,
        id: "g001",
        name: "旧图团",
        handle: "@旧图",
        aliases: ["曾用名"],
        status: "已解散",
      },
    ),
  );
  await current;
  assert.deepEqual(
    elements.catalogResults.children.map((n) => n.href),
    ["group.html?group=g850", "group.html?group=g851"],
  );
  assert.match(
    elements.catalogResults.children[0].children[1].textContent,
    /深圳市.*筹备中/u,
  );
  for (const q of ["昔日艺名", "@youmy-project", "YoumyYoumy"]) {
    await renderCatalogResults(q);
    assert.equal(
      elements.catalogResults.children[0].href,
      "group.html?group=g850",
    );
  }
  assert.equal(state.searchMatches[0], firstMapMatch);
  assert.equal(state.activeSearchIndex, 0);
  state.visibleGroups.clear();
  await renderCatalogResults("曾用名");
  assert.equal(
    elements.catalogResults.children[0].href,
    "group.html?group=g001",
  );
  assert.match(
    elements.catalogResults.children[0].children[1].textContent,
    /已解散/u,
  );
  assert.equal(loads, 1);
});

test("关闭后不回填。请求失败或非法档案编号时保留原关键词全状态入口并允许重试", async () => {
  const responses = [
    response(extra),
    { ok: false },
    response({ ...extra, id: "g123&x=1" }),
    response(extra, { ...extra, name: "同编号冲突" }),
    response(extra),
  ];
  const { elements, renderCatalogResults, closeSearchResults } = setup(
    async () => responses.shift(),
  );
  const pending = renderCatalogResults("昔日艺名");
  closeSearchResults();
  await pending;
  assert.equal(elements.catalogResults.children.length, 0);
  const second = setup(async () => responses.shift());
  const q = "全称 + & # / @off";
  const failures = responses.length - 1;
  for (let i = 0; i < failures; i++) {
    await second.renderCatalogResults(q);
    const url = new URL(
      second.elements.catalogLink.href,
      "https://local.invalid",
    );
    assert.equal(url.pathname, "/groups.html");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q,
      status: "all",
    });
    assert.equal(second.elements.catalogResults.children.length, 0);
    assert.match(second.elements.catalogStatus.textContent, /暂未载入/u);
  }
  await second.renderCatalogResults("昔日艺名");
  assert.equal(second.elements.catalogResults.children.length, 1);
});

test("任一、建团及活动地域，真实地图所有省市逐个往返，不无声退回全国或丢失部分条件", async () => {
  const { buildGroupCatalog, readDisplayMap } =
    await import("../scripts/groupCatalog.mjs");
  const { parseCatalogFilters, filterCatalogGroups } =
    await import("../src/catalog/model.ts");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const map = await readDisplayMap(root, "archive");
  const directory = await buildGroupCatalog(root);
  const { state, elements, renderRegionChips, allRegionCatalog } = setup(
    undefined,
    map.groups,
  );
  let valid = 0,
    unavailable = 0;
  for (const p of allRegionCatalog) {
    for (const c of [null, ...p.cities]) {
      const selected = c ? state.selectedCities : state.selectedProvinces;
      selected.add(c ? p.key + "/" + c.key : p.key);
      for (const scope of ["any", "founding", "activity"]) {
        state.regionScope = scope;
        renderRegionChips();
        const link = elements.regionDirectoryLinks[0];
        const isInvalid = scope === "founding" && c?.label === "深圳";
        if (isInvalid) assert.equal(link.hidden, true);
        if (link.hidden) {
          unavailable++;
          continue;
        }
        const parsed = parseCatalogFilters(
          new URL(link.href, "https://example.org").search,
          directory,
        );
        assert.equal(parsed.ignored, false, (c ?? p).label + " " + scope);
        assert.equal(parsed.filters[c ? "city" : "province"].length, 1);
        assert.ok(
          filterCatalogGroups(directory.groups, parsed.filters).length > 0,
        );
        valid++;
      }
      selected.clear();
    }
  }
  assert.ok(valid > 90 && unavailable > 0);
  state.regionScope = "founding";
  state.selectedCities.add("广东/深圳");
  state.selectedProvinces.add("广东");
  renderRegionChips();
  assert.ok(elements.regionDirectoryLinks.every((link) => link.hidden));
});
test("地域面板和已选条件均链接当前全状态名录，任一口径明示活动地", () => {
  const { state, elements, renderRegionChips } = setup();
  state.selectedCities.add("广东/深圳");
  for (const scope of ["any", "founding", "activity"]) {
    state.regionScope = scope;
    renderRegionChips();
    for (const link of elements.regionDirectoryLinks) {
      const params = new URL(link.href, "https://local.invalid").searchParams;
      assert.equal(params.get("city"), "深圳");
      assert.equal(params.get("status"), "all");
      assert.equal(
        params.get("regionRole") ?? "activity",
        scope === "founding" ? "founding" : "activity",
      );
      assert.ok(
        link.textContent.includes(scope === "founding" ? "建团地" : "活动地"),
      );
    }
  }
});
