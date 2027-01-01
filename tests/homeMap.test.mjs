import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildGroupCatalog } from "../scripts/groupCatalog.mjs";

const root = new URL("../", import.meta.url);
const [script, html, source] = await Promise.all(
  ["app.js", "index.html", "assets/groups-data.js"].map((file) =>
    readFile(new URL(file, root), "utf8"),
  ),
);
const holder = { window: {} };
vm.runInNewContext(source, holder);
const catalog = holder.window.IDOL_GROUPS_DATA;
const isGroup = (g) => !["事务所账号", "企划账号"].includes(g.status);

// 与旧图测试使用相同启动断点。被测脚本真实建立投影、搜索索引、地域树与筛选计数。
function openMap(directory, history = []) {
  const element = () => ({
    value: "",
    children: [],
    append(child) {
      this.children.push(child);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    setAttribute(key, value) {
      this[key] = value;
    },
    querySelector() {
      return this;
    },
  });
  const buttons = Array.from(
    html.matchAll(/data-evidence-filter="([^"]+)"/gu),
    ([, evidenceFilter]) => ({ ...element(), dataset: { evidenceFilter } }),
  );
  const scopes = Array.from(
    html.matchAll(/data-scope="([^"]+)"/gu),
    ([, scope]) => ({
      ...element(),
      dataset: { scope },
    }),
  );
  const controls = {
    "nation-catalog": {},
    "map-status": { ...element(), parentElement: { hidden: true } },
    "map-jump": element(),
  };
  const window = {
    IDOL_GROUPS_DATA: directory,
    IDOL_MAP_DATA: { groups: history },
    matchMedia: () => ({}),
  };
  const document = {
    getElementById: (id) => controls[id],
    createElement: element,
    querySelector: element,
    querySelectorAll: (selector) =>
      selector === "[data-evidence-filter]"
        ? buttons
        : selector === "[data-scope]"
          ? scopes
          : [],
  };
  vm.runInNewContext(
    script.replace(
      "  configureWorld();",
      "  window.map={data,state,elements,applyScope,applyFilters,searchGroups,formatRegionSlot,preferredAvatarPath,renderRegionChips,buildRegionCatalog,formatObservedDate}; return;",
    ),
    { window, document, URL, URLSearchParams },
  );
  window.map?.applyScope(window.map.state.scope);
  return window.map;
}

function checkGrid(data, records) {
  assert.deepEqual(
    Array.from(data.groups, (g) => g.id).sort(),
    Array.from(records, (g) => g.id).sort(),
  );
  assert.equal(new Set(data.groups.map((g) => g.id)).size, records.length);
  const cells = new Map();
  for (const group of data.groups) {
    const { x, y, style } = group;
    assert.ok(Number.isFinite(x) && Number.isFinite(y));
    assert.ok(
      x >= 48 &&
        x <= data.world.width - 48 &&
        y >= 48 &&
        y <= data.world.height - 48,
    );
    const band = group.isAccount
      ? data.accountZone
      : data.bands.find((b) => b.label === style.lane);
    assert.ok(y >= band.top + 48 && y <= band.bottom - 48);
    const col = data.columns.find(
      (c) => x >= c.left + 48 && x <= c.left + c.width - 48,
    );
    if (group.isAccount) {
      assert.ok(data.bands.every((b) => b.bottom + 48 < y));
      assert.equal(style.basis, "account");
    } else assert.equal(col.unknown, !group.followersKnown);
    // 头像、选中环及短名需要各自的留白。邻近格同时检查，捕获跨格碰撞。
    const i = Math.floor(x / 100),
      j = Math.floor(y / 100);
    for (let a = i - 1; a <= i + 1; a++)
      for (let b = j - 1; b <= j + 1; b++) {
        const neighbor = cells.get(a + "," + b);
        if (neighbor)
          assert.ok(
            Math.abs(x - neighbor.x) >= 100 || Math.abs(y - neighbor.y) >= 100,
            group.id + " 与 " + neighbor.id + " 重叠",
          );
      }
    cells.set(i + "," + j, group);
  }
  for (const band of data.bands) {
    const same = data.groups
      .filter((g) => g.style.lane === band.label && g.followersKnown)
      .sort((a, b) => a.x - b.x || a.y - b.y);
    for (let i = 1; i < same.length; i++)
      assert.ok(same[i].followersValue >= same[i - 1].followersValue);
  }
}

test("首页正式入口的图位、状态、城市、账号、风格、头像、粉丝与构建出的名录同源", async () => {
  const built = await buildGroupCatalog(fileURLToPath(root));
  assert.ok(html.includes('src="assets/groups-data.js"'));
  assert.ok(
    html.indexOf('src="assets/groups-data.js"') < html.indexOf('src="app.js?'),
  );
  assert.doesNotMatch(html, /399|历史图位|历史粉丝量/u);
  const map = openMap(catalog);
  const { data, state, applyFilters, searchGroups, preferredAvatarPath } = map;
  checkGrid(data, built.groups);
  assert.equal(state.scope, "all");
  assert.equal(state.visibleGroups.size, built.groups.length);
  const plotted = new Map(data.groups.map((g) => [g.id, g]));
  for (const record of built.groups) {
    const group = plotted.get(record.id);
    assert.equal(group.name, record.name);
    assert.equal(group.handle, record.handle);
    assert.equal(group.status, record.status);
    assert.equal(group.isActive, isGroup(record) && record.isActive);
    assert.equal(group.isAccount, !isGroup(record));
    assert.deepEqual(Array.from(group.record.aliases), record.aliases);
    assert.equal(preferredAvatarPath(group), record.avatar?.src ?? null);
    assert.equal(group.regionPlacement.activity?.city, record.activity.city);
    assert.equal(
      group.regionPlacement.activity?.province,
      record.activity.province,
    );
    assert.equal(group.followersValue, record.followers?.value ?? null);
    assert.equal(
      group.record.followers?.observedAt,
      record.followers?.observedAt,
    );
    if (record.profileInfo && isGroup(record))
      assert.equal(group.style.basis, record.profileInfo.styleBasis);
  }
  for (const [query, id] of [
    ["心象", "g153"],
    ["绘梦青空", "g487"],
    ["繪夢青空", "g487"],
    ["Azura Dream", "g487"],
  ]) {
    const group = searchGroups(query)[0];
    assert.equal(group.id, id);
    assert.match(map.formatRegionSlot(group, "activity"), /深圳/u);
    assert.equal(searchGroups(group.handle)[0].id, id);
  }
  const accounts = built.groups.filter((g) => !isGroup(g));
  assert.deepEqual(accounts.map((g) => g.id).sort(), ["g060", "g360"]);
  assert.equal(data.accountZone.count, accounts.length);
  assert.equal(
    data.columns.reduce((n, c) => n + c.count, 0),
    built.groups.length - accounts.length,
  );
  for (const account of accounts) {
    assert.equal(searchGroups(account.handle)[0].id, account.id);
    assert.equal(searchGroups(account.id)[0].id, account.id);
    assert.equal(plotted.get(account.id).style.label, "非单团档案");
  }
  state.scope = "active";
  applyFilters();
  assert.equal(
    state.visibleGroups.size,
    built.groups.filter((g) => isGroup(g) && g.isActive).length,
  );
  state.scope = "all";
  state.regionScope = "activity";
  state.selectedCities.add("广东/深圳");
  applyFilters();
  const primary = built.groups.filter(
    (g) =>
      isGroup(g) &&
      g.activity.province === "广东省" &&
      g.activity.city === "深圳市",
  );
  assert.deepEqual(
    Array.from(state.visibleGroups, (g) => g.id).sort(),
    primary.map((g) => g.id).sort(),
  );
  state.regionScope = "any";
  applyFilters();
  for (const g of built.groups.filter((g) =>
    g.tags.includes("跨城活动 · 深圳市"),
  ))
    assert.ok(state.visibleGroups.has(plotted.get(g.id)));
  state.selectedCities.clear();
  state.selectedEvidenceFilters.add("unknown_followers");
  applyFilters();
  assert.equal(
    state.visibleGroups.size,
    built.groups.filter((g) => isGroup(g) && !g.followers).length,
  );
});

const sample = (i, patch = {}) => ({
  id: "g" + String(i).padStart(3, "0"),
  name: "示例组合" + i,
  handle: "@示例" + i,
  aliases: [],
  tags: [],
  activity: { province: null, city: null },
  founding: { province: null, city: null },
  status: "已解散",
  isActive: false,
  followers: null,
  styleState: "uncertain",
  styleLabel: "风格暂未判定",
  sources: [],
  ...patch,
});
const records = (groups) => ({ ...catalog, groups });
const follower = (value) => ({
  value,
  display: String(value),
  observedAt: "2026-12-29T16:01:00Z",
});
test("档案状态按原值逐项统计，与存续、全档案互斥，保留地域和资料筛选", () => {
  assert.match(html, /<select id="map-status" aria-controls="idol-map"/u);
  const { elements, state, applyScope, searchGroups } = openMap(catalog);
  const select = elements.statusSelect;
  assert.equal(select.parentElement.hidden, false);
  assert.equal(select.value, "all");
  const expected = Map.groupBy(catalog.groups, (g) => g.status);
  const options = select.children[2].children;
  assert.deepEqual(
    options.map((o) => o.value).sort(),
    [...expected.keys()].sort(),
  );
  const checkScope = (scope, records) => {
    applyScope(scope);
    assert.equal(select.value, scope);
    for (const button of elements.scopeButtons)
      assert.equal(
        button["aria-pressed"],
        String(button.dataset.scope === scope),
      );
    assert.deepEqual(
      Array.from(state.visibleGroups, (g) => g.id).sort(),
      Array.from(records, (g) => g.id).sort(),
    );
  };
  for (const option of options) {
    const rows = expected.get(option.value);
    const unit = isGroup(rows[0]) ? "团" : "份";
    assert.equal(
      option.textContent,
      `${option.value} · ${rows.length} ${unit}`,
    );
    checkScope(option.value, rows);
    assert.equal(searchGroups(rows[0].id)[0]?.id, rows[0].id);
  }
  checkScope(
    "active",
    catalog.groups.filter((g) => isGroup(g) && g.isActive),
  );
  checkScope("all", catalog.groups);
  state.regionScope = "activity";
  state.selectedCities.add("广东/深圳");
  state.selectedEvidenceFilters.add("unknown_followers");
  for (const [status, rows] of expected)
    checkScope(
      status,
      rows.filter(
        (g) => isGroup(g) && g.activity.city === "深圳市" && !g.followers,
      ),
    );
});

test("待核分区优先定位独占样本，交叉样本在单筛、并集和空结果恢复后仍可查找", () => {
  const rows = [
    sample(1),
    sample(2, { followers: follower(0), status: "暂停活动" }),
    sample(3, {
      status: "暂停活动／待恢复",
      styleLabel: "摇滚",
      profileInfo: { styleBasis: "official" },
    }),
    sample(4, { status: "企划账号" }),
  ];
  const { state, elements, applyFilters, applyScope, searchGroups } = openMap(
    records(rows),
  );
  const jump = (label) =>
    elements.jump.children.find((o) => o.textContent === label)?.value;
  assert.equal(jump("风格 风格待核 · 2 团"), "g002");
  assert.equal(jump("粉丝量 待核 · 2 团"), "g003");
  assert.equal(jump("风格与粉丝量均待核 · 1 团"), "g001");
  for (const [filter, label] of [
    ["unknown_style", "粉丝量 待核 · 1 团"],
    ["unknown_followers", "风格 风格待核 · 1 团"],
  ]) {
    state.selectedEvidenceFilters = new Set([filter]);
    applyFilters();
    assert.equal(jump(label), "g001");
    assert.equal(searchGroups("示例组合1")[0]?.id, "g001");
  }
  state.selectedEvidenceFilters.add("unknown_style");
  applyScope("企划账号");
  assert.equal(elements.jump.disabled, true);
  applyScope("all");
  assert.equal(state.visibleGroups.size, 3);
  assert.equal(jump("风格与粉丝量均待核 · 1 团"), "g001");
  applyScope("暂停活动");
  assert.equal(state.visibleGroups.size, 1);
  assert.equal(jump("风格 风格待核 · 1 团"), "g002");
  assert.equal(
    searchGroups("g003").some((g) => g.id === "g003"),
    false,
  );
});

test("旧快照仅补充历史候选，缺失名录或编号重复不能静默退回历史子集", () => {
  const old = sample(1, {
    name: "历史名",
    isActive: true,
    followersValue: 99999,
    avatarPath: "assets/avatars/g001.jpg",
    regionPlacement: { activity: { city: "旧城" } },
  });
  assert.equal(openMap(null, [old]), undefined);
  assert.equal(openMap(records([]), [old]), undefined);
  assert.equal(openMap(records([sample(1), sample(1)]), [old]), undefined);
  const map = openMap(
    records([sample(1), sample(2, { followers: follower(0) })]),
    [old],
  );
  const [first, second] = map.data.groups;
  assert.equal(first.followersKnown, false);
  assert.equal(map.preferredAvatarPath(first), null);
  assert.equal(map.formatRegionSlot(first, "activity"), "暂无记录");
  assert.equal(map.searchGroups("历史名").length, 0);
  assert.equal(map.state.visibleGroups.size, 2);
  assert.equal(second.followersText, "0");
  assert.match(
    map.formatObservedDate(second.record.followers.observedAt),
    /2026.12.30.*00:01/u,
  );
  assert.ok(first.x < second.x);
});
test("单团口径仅按两种账号状态排除，地域、存续、风格和粉丝量均不混入机构", () => {
  const city = { province: "广东省", city: "深圳市" };
  const office = sample(912, {
    status: "事务所账号",
    isActive: true,
    activity: city,
    styleLabel: "王道",
    profileInfo: { styleBasis: "official" },
    followers: follower(999),
  });
  const project = sample(913, {
    status: "企划账号",
    isActive: true,
    founding: city,
    activity: city,
  });
  const normal = sample(914, {
    status: "筹备中",
    name: "企划账号同名团",
    isActive: true,
    activity: city,
  });
  const rows = [office, project, normal];
  const map = openMap(records(rows));
  checkGrid(map.data, rows);
  const { state, elements, applyFilters } = map;
  assert.equal(elements.scopeActiveCount.textContent, "1");
  assert.equal(elements.scopeTotalCount.textContent, "3");
  assert.equal(
    elements.publicCoverageLine.textContent,
    "图位 3 / 3 · 团体档案 1 份 · 机构或企划 2 份",
  );
  assert.match(
    elements.coverageLine.textContent,
    /有粉丝记录 0 团 · 粉丝量待核 1 团/u,
  );
  const shown = () => {
    applyFilters();
    return Array.from(state.visibleGroups, (g) => g.id).sort();
  };
  state.scope = "active";
  assert.deepEqual(shown(), [normal.id]);
  state.scope = "all";
  for (const [filter, ids] of [
    ["unknown_followers", [normal.id]],
    ["unknown_style", [normal.id]],
    ["official", []],
    ["account", [office.id, project.id]],
  ]) {
    state.selectedEvidenceFilters.clear();
    state.selectedEvidenceFilters.add(filter);
    assert.deepEqual(shown(), ids);
  }
  state.selectedEvidenceFilters.clear();
  state.selectedCities.add("广东/深圳");
  for (const scope of ["any", "activity", "founding"]) {
    state.regionScope = scope;
    assert.deepEqual(shown(), scope === "founding" ? [] : [normal.id]);
    assert.equal(
      map.buildRegionCatalog(scope)[0]?.count ?? 0,
      scope === "founding" ? 0 : 1,
    );
  }
  const only = [office, project];
  const standalone = openMap(records(only));
  checkGrid(standalone.data, only);
  assert.equal(standalone.data.columns.length, 0);
  assert.equal(standalone.data.bands.length, 0);
  assert.equal(standalone.buildRegionCatalog("any").length, 0);
});
test("自述中的未知和不明不是风格占位语，完整待核词仍回到未定区", () => {
  const labels = [
    "自我与未知的可能性（团体概念）",
    "正体不明的世界（舞台概念）",
    "风格未知",
    "风格暂未判定（猜测）",
    "音乐风格 待核实",
    "unknown",
  ];
  const rows = labels.map((styleLabel, index) =>
    sample(index + 1, {
      styleLabel,
      profileInfo: {
        styleBasis: "official",
        styleUrl: "https://example.org/post",
      },
    }),
  );
  const map = openMap(records(rows));
  assert.deepEqual(
    Array.from(map.data.groups, (g) => g.style.basis),
    ["official", "official", "unknown", "unknown", "unknown", "unknown"],
  );
  assert.equal(map.data.groups[0].style.label, labels[0]);
});

test("风格依据优先取正式名录，未知、无依据、轴外与官宣编辑各自归类", () => {
  const profileInfo = {
    styleBasis: "official",
    styleUrl: "https://example.org/post",
    styleNote: "公开说明",
  };
  const label = { styleLabel: "电子摇滚", styleState: "editorial" };
  const groups = [
    sample(1, { ...label, profileInfo }),
    sample(2, {
      ...label,
      profileInfo: { ...profileInfo, styleBasis: "editorial" },
    }),
    sample(3, {
      ...label,
      profileInfo: { ...profileInfo, styleBasis: "unknown" },
    }),
    sample(4, label),
    sample(5, { styleLabel: "国风（摇滚—王道轴外）", profileInfo }),
    sample(6, {
      ...label,
      sources: [{ label: "编辑风格参考", url: "https://example.org/style" }],
    }),
  ];
  const map = openMap(records(groups));
  checkGrid(map.data, groups);
  assert.deepEqual(
    Array.from(map.data.groups, (g) => g.style.basis),
    ["official", "editorial", "unknown", "unknown", "official", "editorial"],
  );
  assert.equal(map.data.groups[4].style.lane, "其他风格");
  for (const [filter, n] of [
    ["official", 2],
    ["editorial", 2],
    ["unknown_style", 2],
    ["unknown_followers", 6],
  ]) {
    map.state.selectedEvidenceFilters.clear();
    map.state.selectedEvidenceFilters.add(filter);
    map.applyFilters();
    assert.equal(map.state.visibleGroups.size, n);
  }
});
test("全未知、全部同值、零值和跨分区边界在小样本与密集图中无重叠且次序稳定", () => {
  for (const values of [
    [null],
    [
      0,
      1,
      99,
      100,
      299,
      300,
      999,
      1000,
      2999,
      3000,
      9999,
      10000,
      29999,
      30000,
      Number.MAX_SAFE_INTEGER,
    ],
    Array(1024).fill(0),
    Array(1024).fill(null),
  ]) {
    const rows = values.map((v, i) =>
      sample(i + 1, { followers: v === null ? null : follower(v) }),
    );
    const { data } = openMap(records(rows));
    checkGrid(data, rows);
    const reversed = openMap(records([...rows].reverse())).data;
    const coordinates = (d) =>
      Array.from(d.groups, (g) => [g.id, g.x, g.y]).sort();
    assert.deepEqual(coordinates(reversed), coordinates(data));
  }
});
