import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { publicFiles } from "../scripts/siteManifest.mjs";
import { readingFallback } from "../scripts/prerender.mjs";

const [script, html, css, dataset] = await Promise.all(
  ["app.js", "index.html", "app.css", "data.js"].map((name) =>
    readFile(new URL(`../${name}`, import.meta.url), "utf8"),
  ),
);
const source = { window: {} };
vm.runInNewContext(dataset, source);

test("公共样式保留键盘与减弱动效，只有风格图再请求图表样式", async () => {
  const read = (file) =>
    readFile(new URL("../" + file, import.meta.url), "utf8");
  const shared = await read("styles/site.css");
  for (const selector of [
    ":root {",
    "[hidden] {",
    ".sr-only {",
    ".skip-link:focus {",
    "a:focus-visible",
    "prefers-reduced-motion: reduce",
    "transition-duration: 0.01ms !important",
  ])
    assert.ok(shared.includes(selector), selector);
  assert.doesNotMatch(css, /^:root \{/mu);
  assert.ok(css.includes(".search-result {"));
  // app.css 后加载时，末两项仍应覆盖快捷入口统一的前景色。
  assert.match(
    shared,
    /\.app-shell \.map-departures a:nth-child\(n \+ 5\)\s*\{[^}]*color:\s*var\(--text-soft\)/u,
  );
  const version = html.match(/href="(styles\/site\.css\?v=[\w-]+)"/u)?.[1];
  assert.ok(version);
  for (const name of publicFiles.filter((file) => file.endsWith(".html"))) {
    const page = await read(name);
    assert.equal(page.split(readingFallback).length, 2, name);
    assert.ok(page.indexOf(readingFallback) < page.indexOf(version), name);
    const links = [
      ...page.matchAll(/<link rel="stylesheet" href="([^"]+)"/gu),
    ].map((m) => m[1]);
    assert.equal(links.filter((href) => href === version).length, 1, name);
    const charts = links.filter((href) => /^app\.css(?:\?|$)/u.test(href));
    assert.equal(charts.length, name === "index.html" ? 1 : 0, name);
    if (charts.length) {
      assert.match(charts[0], /^app\.css\?v=[\w-]+$/u);
      assert.ok(links.indexOf(charts[0]) > links.indexOf(version));
    }
  }
  const template = await read("scripts/prerender.mjs");
  assert.ok(template.includes('href="../' + version + '"'));
  assert.ok(!template.includes('href="../app.css'));
  assert.ok(template.includes("${readingFallback}<link"));
  assert.match(readingFallback, /@layer reading\{/u);
  assert.match(readingFallback, /\.skip-link:focus/u);
  assert.match(readingFallback, /:focus-visible/u);
  assert.match(readingFallback, /--canvas:/u);
  assert.ok(readingFallback.includes("[hidden]{display:none!important}"));
});

// 只截断首次绘图，执行页面自身的索引、筛选和手势逻辑，不给公开脚本添加测试接口。
function setup(groups = source.window.IDOL_MAP_DATA.groups) {
  const buttons = Array.from(
    html.matchAll(/data-evidence-filter="([^"]+)"/g),
    ([, key]) => ({
      dataset: { evidenceFilter: key },
      count: {},
      querySelector() {
        return this.count;
      },
      setAttribute() {},
    }),
  );
  function element() {
    const handlers = new Map();
    return {
      value: "",
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener(name, listener) {
        handlers.set(name, listener);
      },
      emit(name, event = {}) {
        handlers.get(name)({ target: this, ...event });
      },
      setAttribute(name, value) {
        this[name] = value;
      },
      closest() {
        return null;
      },
      getBoundingClientRect() {
        return { width: 362, height: 181, left: 14, top: 400 };
      },
      setPointerCapture() {},
      hasPointerCapture() {
        return false;
      },
    };
  }
  const context = {
    window: {
      IDOL_MAP_DATA: { ...source.window.IDOL_MAP_DATA, groups },
      matchMedia: () => ({ ...element(), matches: true }),
    },
    document: {
      ...element(),
      querySelector: element,
      querySelectorAll: (s) => (s === "[data-evidence-filter]" ? buttons : []),
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };
  vm.runInNewContext(
    script.replace(
      "  configureWorld();",
      `
      window.map = { state, applyFilters, elements, searchGroups, bindMapGestures, fitWorld, focusGroup,
        rows: () => JSON.stringify(filterRows.map(({group, ...row}) => ({
          id: group.id, order: group.sourceOrder, x: group.x, y: group.y,
          baseX: group.baseX, baseY: group.baseY, active: group.isActive,
          label: group.shortName || group.name, avatar: preferredAvatarPath(group),
          placement: normalizedStylePlacement(group), followers: followersLabel(group),
          ...row, fields: searchFields(group, row.region),
        }))),
        regionCatalog: scope => JSON.stringify(buildRegionCatalog(scope)),
      };
      return;`,
    ),
    context,
  );
  const map = context.window.map;
  map.applyFilters();
  return {
    ...map,
    document: context.document,
    counts: () => buttons.map((button) => Number(button.count.textContent)),
    search: (query) => Array.from(map.searchGroups(query), (group) => group.id),
  };
}

test("风格图搜索保留主字段加分、空字段位置、字对去重及源顺序", () => {
  const group = (id, sourceOrder, name, extra = {}) => ({
    id,
    name,
    sourceOrder,
    isActive: true,
    ...extra,
  });
  const { search } = setup([
    group("次字段", 1, "zz", {
      handle: "z1",
      handleKey: "z2",
      secondaryTags: ["abc"],
    }),
    group("主字段", 3, "zz", { primaryStyle: "abc" }),
    group("名称", 2, "ＡＢＣ", { handle: "abc", handleKey: "abc" }),
    group("别名", 4, "qq", {
      handle: "q1",
      handleKey: "q2",
      publicReview: { aliases: ["abc"] },
    }),
    group("前缀", 5, "abcd"),
    group("包含", 6, "xabcz"),
    group("字对", 7, "xbc"),
    group("子序列", 8, "axbyc"),
    group("隐藏", 9, "abc", { isActive: false }),
    group("重复", 10, "摇滚"),
  ]);
  assert.deepEqual(search("@Ａ_Ｂ-C"), [
    "名称",
    "主字段",
    "次字段",
    "别名",
    "前缀",
    "包含",
    "字对",
    "子序列",
  ]);
  assert.deepEqual(search("摇滚滚滚"), ["重复"]);
  assert.deepEqual(search("_【.】"), []);
});

test("风格图地域和资料各自取并集，计数只按地域和存续范围计算", () => {
  const { state, counts, search, applyFilters } = setup();
  assert.equal(state.visibleGroups.size, 375);
  assert.deepEqual(search("惑星"), ["g001"]);
  assert.deepEqual(search("vtx"), ["g090", "g001", "g354"]);
  state.selectedProvinces.add("广东");
  state.selectedCities.add("四川/成都");
  applyFilters();
  const base = counts();
  state.selectedEvidenceFilters.add("manual_review");
  state.selectedEvidenceFilters.add("timeline_available");
  applyFilters();
  assert.deepEqual(counts(), base);
  assert.equal(state.visibleGroups.size, 55);
  assert.deepEqual(search("摇滚").slice(0, 3), ["g122", "g230", "g136"]);
  state.selectedProvinces.clear();
  state.selectedCities.clear();
  state.selectedEvidenceFilters.clear();
  state.selectedProvinces.add("四川");
  for (const [scope, count] of [
    ["founding", 9],
    ["activity", 29],
  ]) {
    state.regionScope = scope;
    applyFilters();
    assert.equal(state.visibleGroups.size, count);
  }
  state.selectedProvinces.clear();
  state.scope = "all";
  applyFilters();
  assert.equal(state.visibleGroups.size, 399);
});

test("手机默认滚页，启用后可双指缩放、续拖、取消和退出", () => {
  assert.match(html, /id="map-touch"[^>]+aria-controls="idol-map"/);
  assert.match(css, /#idol-map\s*\{[^}]*touch-action:\s*pan-y pinch-zoom/);
  assert.match(css, /#idol-map\.is-touch-active\s*\{[^}]*touch-action:\s*none/);
  const { document, state, elements, bindMapGestures, fitWorld, focusGroup } =
    setup();
  const { svg, mapTouch } = elements;
  const touch = (type, pointerId, clientX) =>
    svg.emit(type, {
      pointerType: "touch",
      pointerId,
      button: 0,
      clientX,
      clientY: 490.5,
    });
  bindMapGestures();
  fitWorld(false);
  assert.equal(state.view.width, 6440);
  assert.equal(state.view.height, 3220);
  touch("pointerdown", 1, 145);
  assert.equal(state.drag, null);
  mapTouch.emit("click");
  assert.equal(mapTouch["aria-pressed"], "true");
  touch("pointerdown", 1, 145);
  touch("pointerdown", 2, 245);
  touch("pointermove", 1, 95);
  touch("pointermove", 2, 295);
  touch("pointerup", 2, 295);
  assert.equal(state.view.width, 3220);
  assert.equal(state.view.x + state.view.width / 2, 3100);
  const before = state.view.x;
  touch("pointermove", 1, 145);
  touch("pointercancel", 1, 145);
  assert.ok(state.view.x < before);
  assert.equal(state.drag, null);
  document.emit("keydown", { key: "Escape" });
  assert.equal(mapTouch["aria-pressed"], "false");
  focusGroup({ x: 2400, y: 1200 });
  assert.equal(state.view.x + state.view.width / 2, 2400);
  assert.equal(state.view.y + state.view.height / 2, 1200);
});

test("首屏投影与完整档案的地域、搜索、候选筛选逐项一致", async () => {
  const { mapPreview, dossier } = await import("../scripts/mapProjection.mjs");
  const original = source.window.IDOL_MAP_DATA;
  const projected = JSON.parse(JSON.stringify(mapPreview(original)));
  assert.equal(projected.groups.filter((g) => !g.mapSummary).length, 1);
  const normal = setup(),
    fast = setup(projected.groups);
  // 校验所有搜索字段的顺序（影响权重）、三种地域口径和每条资料布尔值。
  assert.deepEqual(JSON.parse(fast.rows()), JSON.parse(normal.rows()));
  for (const scope of ["any", "activity", "founding"])
    assert.equal(fast.regionCatalog(scope), normal.regionCatalog(scope));
  for (const mode of ["active", "all"]) {
    for (const key of [
      "",
      "strict_uid_match",
      "manual_review",
      "timeline_available",
      "data_gap",
    ]) {
      for (const view of [normal, fast]) {
        view.state.scope = mode;
        view.state.selectedEvidenceFilters.clear();
        if (key) view.state.selectedEvidenceFilters.add(key);
        view.applyFilters();
      }
      assert.deepEqual(fast.counts(), normal.counts());
      assert.equal(
        fast.elements.coverageLine.textContent,
        normal.elements.coverageLine.textContent,
      );
      assert.deepEqual(
        Array.from(fast.state.visibleGroups, (g) => g.id),
        Array.from(normal.state.visibleGroups, (g) => g.id),
      );
      for (const q of [
        "vtx",
        "深圳",
        "北京",
        "新",
        "rock",
        "偶像",
        "上海",
        "京",
        "山",
        "摇滚",
      ])
        assert.deepEqual(fast.search(q), normal.search(q));
    }
  }
  for (const [index, g] of original.groups.entries()) {
    const detail = dossier(g);
    const summary = projected.groups[index];
    if (summary.mapSummary) {
      assert.equal(
        summary.mapDigest,
        createHash("sha256").update(JSON.stringify(detail)).digest("hex"),
      );
      assert.equal(summary.regionPlacement?.resolutionBasis, undefined);
    } else assert.equal(JSON.stringify(summary), JSON.stringify(detail));
    assert.equal(Object.hasOwn(detail, "strictSnapshot"), false);
    assert.deepEqual(
      { ...detail, strictSnapshot: g.strictSnapshot },
      { ...g, strictSnapshot: g.strictSnapshot },
    );
  }
});
