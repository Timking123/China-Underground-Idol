import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const root = new URL("../", import.meta.url);
const output = await build({
  stdin: {
    contents: `export * from "./src/groups/model.ts";
      export * from "./src/catalog/model.ts";`,
    resolveDir: fileURLToPath(root),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const model = await import(
  `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const group = (id, overrides = {}) => ({
  id,
  name: `测试团${id}`,
  handle: `@测试${id}`,
  aliases: [],
  status: "确认存续",
  isActive: true,
  founding: { province: null, city: null },
  activity: { province: "广东省", city: "深圳市" },
  styleLabel: "偏摇滚／实验",
  styleState: "editorial",
  styleNote: "仅测试编辑分类",
  tags: [],
  avatar: null,
  visual: null,
  officialUrl: null,
  wikiUrl: null,
  followers: null,
  sources: [],
  ...overrides,
});
const catalog = {
  schemaVersion: "idol-catalog-v1",
  archiveDate: "2026-09-01",
  groups: [
    group("g001"),
    group("g303", {
      isActive: false,
      activity: { province: null, city: null },
    }),
  ],
};
const event = (id, date, performers, status = "scheduled") => ({
  id,
  date,
  performers,
  status,
});
const budgetCatalog = {
  ...catalog,
  groups: Array.from({ length: 65 }, (_, i) =>
    group(`g${String(i + 1).padStart(3, "0")}`, {
      activity: {
        province: "北京市",
        city: `序列城市第${String(i).padStart(2, "0")}`,
      },
    }),
  ),
};
const budgetFilters = (q) => ({
  q,
  status: "all",
  regionRole: "activity",
  province: [],
  city: budgetCatalog.groups.slice(0, 64).map((item) => item.activity.city),
  style: "",
});

test("目录只在本次校验内复用同规则的成功原串，失败仍按字段逐项报告", (t) => {
  const url = "https://example.test";
  const source = { label: "出处", url, observedAt: "2026-09-01", note: "" };
  const row = group("g001", {
    officialUrl: url,
    wikiUrl: url + "/",
    sources: [source, { ...source }],
  });
  const data = { ...catalog, groups: [row] };
  const parse = t.mock.method(globalThis, "URL");
  assert.equal(model.validateCatalog(data).valid, true);
  assert.equal(parse.mock.callCount(), 2);
  assert.equal(model.validateCatalog(data).valid, true);
  assert.equal(parse.mock.callCount(), 4);

  const bad = "https://user@example.test/";
  row.sources = [bad, bad, null, { href: url }, source.observedAt].map(
    (value) => ({ ...source, url: value, observedAt: url }),
  );
  const result = model.validateCatalog(data);
  assert.equal(result.valid, false);
  assert.equal(parse.mock.callCount(), 8);
  assert.deepEqual(
    result.errors,
    row.sources.flatMap((_, i) => [
      `catalog.groups[0].sources[${i}].url: 必须为安全的HTTP(S)链接`,
      `catalog.groups[0].sources[${i}].observedAt: 非法观察日期`,
    ]),
  );
});

test("补充平面字符旁仍检查所有 ASCII 控制字符，说明仅放行制表与换行", () => {
  for (let code = 0; code <= 127; code++) {
    const value = `𠮷${String.fromCharCode(code)}🎵`;
    const row = group("g001", { name: value, styleNote: value });
    const { errors } = model.validateCatalog({ ...catalog, groups: [row] });
    const control = code < 32 || code === 127;
    assert.equal(
      errors.some((e) => e.includes(".name:")),
      control,
      value,
    );
    assert.equal(
      errors.some((e) => e.includes(".styleNote:")),
      control && ![9, 10, 13].includes(code),
      value,
    );
    if (control)
      assert.equal(
        model.isSafeCatalogUrl(
          "https://example.test/" + encodeURIComponent(value),
        ),
        false,
      );
  }
});

test("空地区及空词跳过无关字段，存续、风格与非空地域仍正确筛选", () => {
  const row = {
    ...group("g001"),
    get activity() {
      throw new Error("没有地域条件时不遍历活动地区");
    },
    get aliases() {
      throw new Error("没有搜索词时不拼接别名");
    },
  };
  const data = { ...catalog, groups: [row, ...catalog.groups.slice(1)] };
  const parsed = model.parseGroupListSearch("?q=　&sort=followers", data);
  assert.equal(parsed.ignored, false);
  const select = (extra) =>
    model.filterCatalogGroups(data.groups, { ...parsed.filters, ...extra });
  assert.deepEqual(select({}), [row]);
  assert.deepEqual(select({ style: "其他" }), []);
  assert.deepEqual(select({ regionRole: "founding", city: ["深圳"] }), []);
  assert.deepEqual(select({ status: "all" }), data.groups);
  assert.equal(model.parseGroupListSearch("?city=", catalog).ignored, true);
});

test("仅匹配历史团体时提供保留搜索条件的入口，默认仍只查存续", () => {
  const initial = model.parseGroupListSearch(
    "?q=测试团g303&sort=followers",
    catalog,
  );
  assert.equal(initial.filters.status, "active");
  const link = model.groupHistoryLink(initial.filters, initial.sort, catalog);
  assert.equal(link.count, 1);
  const url = new URL(link.href, "https://example.test/");
  assert.equal(url.pathname, "/groups.html");
  const restored = model.parseGroupListSearch(url.search, catalog);
  assert.deepEqual(restored.filters, { ...initial.filters, status: "all" });
  assert.equal(restored.sort, "followers");
  assert.equal(initial.filters.status, "active");
  for (const patch of [
    { q: "未收录" },
    { q: "测试团g001" },
    { status: "all" },
    { city: ["深圳市"] },
  ])
    assert.equal(
      model.groupHistoryLink(
        { ...initial.filters, ...patch },
        initial.sort,
        catalog,
      ),
      null,
    );
});

test("列表初始渲染有界，最后一页不重复或遗漏条目", () => {
  const records = Array.from({ length: 399 }, (_, i) => i);
  const first = model.paginateGroups(records, 1);
  assert.equal(first.items.length, 24);
  assert.equal(first.pages, 17);
  assert.deepEqual(model.paginateGroups(records, 17).items, records.slice(384));
  assert.equal(
    new Set(
      Array.from(
        { length: 17 },
        (_, i) => model.paginateGroups(records, i + 1).items,
      ).flat(),
    ).size,
    399,
  );
});

test("空结果、过大、负值和非整数页码安全收敛", () => {
  assert.deepEqual(model.paginateGroups([], 90), {
    items: [],
    page: 1,
    pages: 1,
    total: 0,
  });
  for (const value of [-1, 0, 1.4, NaN, Infinity])
    assert.equal(model.paginateGroups(Array(30), value).page, 1);
  assert.equal(model.paginateGroups(Array(30), 100).page, 2);
});

test("十倍规模仍只渲染一页，输入不被切片修改", () => {
  const records = Array.from({ length: 3990 }, (_, i) => i);
  assert.equal(model.paginateGroups(records, 1).items.length, 24);
  assert.equal(records.length, 3990);
});

test("地域文字保留未知，不能从省份补造城市", () => {
  assert.equal(
    model.describeRegion({ province: null, city: null }),
    "城市待核实",
  );
  assert.equal(
    model.describeRegion({ province: "广东省", city: null }),
    "广东省 · 城市待核实",
  );
  assert.equal(
    model.describeRegion({ province: "北京市", city: "北京" }),
    "北京",
  );
  assert.equal(
    model.describeRegion({ province: null, city: "深圳市" }),
    "深圳市",
  );
});

test("风格未知不能用原猜测标签冒充已确认编辑结论", () => {
  assert.equal(
    model.describeStyle(
      group("g001", { styleState: "uncertain", styleLabel: "猜测摇滚" }),
    ),
    "风格待核实",
  );
  assert.match(model.describeStyle(group("g001")), /^编辑分类/);
});

test("来源缺日期不补今天，时间跨 UTC+8 午夜正确显示", () => {
  assert.equal(model.displayDate(null), "观察日期未记录");
  assert.equal(model.displayDate("invalid"), "观察日期未记录");
  assert.equal(model.displayDate("2026-09-01T18:00:00Z"), "2026-09-02");
  assert.equal(
    model.todayInChina(new Date("2026-09-07T16:00:00Z")),
    "2026-09-08",
  );
});

test("目录摘要比较真实时刻，不把字典序最大的跨年记录当成最近观察", () => {
  const seen = (observedAt) => ({
    followers: { value: 1, display: "1", observedAt },
  });
  const rows = [
    { followers: null },
    seen(null),
    seen("2026-12-31T16:03:00Z"),
    seen("2027-01-01T00:02:00+14:00"),
  ];
  assert.equal(model.latestObservationDay(rows), "2027-01-01");
  assert.equal(model.latestObservationDay([...rows].reverse()), "2027-01-01");
  assert.equal(
    model.latestObservationDay([...rows, seen("2027-01-02")]),
    "2027-01-02",
  );
  assert.equal(model.latestObservationDay(rows.slice(0, 2)), null);
  assert.equal(model.latestObservationDay([]), null);
  assert.equal(
    model.latestObservationDay([seen("2027-01-01T00:02:00+14:00")]),
    "2026-12-31",
  );
});

test("相关活动只认稳定 ID，同名未绑定出演者不关联", () => {
  const rows = [
    event("e-real", "2026-09-09", [{ groupId: "g001", name: "团" }]),
    event("e-name-only", "2026-09-09", [{ groupId: null, name: "团" }]),
  ];
  assert.deepEqual(
    model.relatedEvents(rows, "g001", "2026-09-08").upcoming.map((x) => x.id),
    ["e-real"],
  );
});

test("当天属于近期，取消延期不被过滤，历史倒序且不修改输入", () => {
  const cast = [{ groupId: "g001", name: "测试" }];
  const rows = [
    event("e-today", "2026-09-08", cast, "cancelled"),
    event("e-old", "2026-09-05", cast),
    event("e-recent", "2026-09-07", cast),
    event("e-future", "2026-09-10", cast, "postponed"),
  ];
  const related = model.relatedEvents(rows, "g001", "2026-09-08");
  assert.deepEqual(
    related.upcoming.map((x) => x.id),
    ["e-today", "e-future"],
  );
  assert.deepEqual(
    related.past.map((x) => x.id),
    ["e-recent", "e-old"],
  );
  assert.equal(rows[0].id, "e-today");
  assert.equal(model.eventStatusText(rows[0]), "已取消");
  assert.match(model.eventStatusText(rows[3]), /延期/);
});

test("粉丝排序按账号观察值、未知在后，同值稳定，默认不排序", () => {
  const rows = [
    group("g001"),
    group("g002", {
      followers: { value: 50, display: "50", observedAt: null },
    }),
    group("g003", {
      followers: { value: 50, display: "50", observedAt: null },
    }),
    group("g004", { followers: { value: 0, display: "0", observedAt: null } }),
  ];
  assert.deepEqual(
    model.sortGroupList(rows, "followers").map((x) => x.id),
    ["g002", "g003", "g004", "g001"],
  );
  assert.deepEqual(model.sortGroupList(rows, "archive"), rows);
  assert.equal(rows[0].id, "g001");
});

test("列表独占 sort 参数不污染共享筛选，保留省市并集和历史条件", () => {
  const parsed = model.parseGroupListSearch(
    "?sort=followers&status=all&province=广东省&city=深圳市",
    catalog,
  );
  assert.equal(parsed.sort, "followers");
  assert.equal(parsed.filters.status, "all");
  assert.equal(parsed.ignored, false);
  assert.equal(parsed.filters.province.length, 1);
  assert.equal(parsed.filters.city.length, 1);
});

test("重复非法和超长排序参数降级，不据参数选择其他团体", () => {
  for (const search of [
    "?sort=followers&sort=archive",
    "?sort=<script>",
    "?sort=",
  ]) {
    const parsed = model.parseGroupListSearch(search, catalog);
    assert.equal(parsed.sort, "archive");
    assert.equal(parsed.ignored, true);
  }
  assert.equal(
    model.parseGroupListSearch("?sort=" + "x".repeat(5000), catalog).ignored,
    true,
  );
});

test("地区选择64项可提交，65项明确拒绝且不改动原草稿", () => {
  const cities = Array.from({ length: 65 }, (_, i) => `扩容城市${i}`);
  const draft = { province: [], city: cities };
  const before = { province: [...draft.province], city: [...draft.city] };
  assert.match(model.groupFilterSelectionError(draft), /各最多选择 64 项/);
  assert.match(model.groupFilterSelectionError(draft), /城市 65 项/);
  assert.deepEqual(draft, before);
  assert.equal(
    model.groupFilterSelectionError({
      province: [],
      city: cities.slice(0, 64),
    }),
    null,
  );
});

test("省份和城市独立计数，空筛选可提交，省份超限也不静默清空", () => {
  const values = Array.from({ length: 64 }, (_, i) => `地区${i}`);
  assert.equal(
    model.groupFilterSelectionError({ province: [], city: [] }),
    null,
  );
  assert.equal(
    model.groupFilterSelectionError({ province: values, city: values }),
    null,
  );
  assert.match(
    model.groupFilterSelectionError({
      province: [...values, "第65省"],
      city: [],
    }),
    /省份 65 项/,
  );
});

test("坏查询编码在剥离排序前失败降级，保留错误提示", () => {
  for (const query of ["?q=%", "?q=%E0%A4%A", "?q=%E0%A4", "?q=%FF"]) {
    for (const search of [query, `${query}&sort=followers`]) {
      const parsed = model.parseGroupListSearch(search, catalog);
      assert.equal(parsed.ignored, true, search);
      assert.equal(parsed.filters.q, "", search);
      assert.equal(parsed.sort, "archive", search);
    }
  }
});

test("合法百分号、中文编码与排序不被误拒绝", () => {
  for (const [search, query, sort] of [
    ["?q=%25", "%", "archive"],
    ["?q=%25&sort=followers", "%", "followers"],
    ["?q=%2525&sort=archive", "%25", "archive"],
    ["?q=%E7%B3%96%E5%BF%83&sort=followers", "糖心", "followers"],
    ["?sort=followers", "", "followers"],
  ]) {
    const parsed = model.parseGroupListSearch(search, catalog);
    assert.equal(parsed.ignored, false, search);
    assert.equal(parsed.filters.q, query, search);
    assert.equal(parsed.sort, sort, search);
  }
});

test("完整查询预算含问号及排序，4096接受而4097拒绝", () => {
  const atLimit = model.prepareGroupListSubmission(
    budgetFilters("草".repeat(75)),
    "followers",
    budgetCatalog,
  );
  assert.equal(atLimit.valid, true);
  assert.equal(atLimit.search.length, 4096);
  assert.equal(
    model.parseGroupListSearch(atLimit.search, budgetCatalog).ignored,
    false,
  );
  const overLimit = model.prepareGroupListSubmission(
    budgetFilters("草".repeat(75) + "x"),
    "followers",
    budgetCatalog,
  );
  assert.equal(overLimit.valid, false);
  assert.match(overLimit.message, /过长/);
  const raw = atLimit.search.replace("&status=all", "x&status=all");
  assert.equal(raw.length, 4097);
  assert.equal(model.parseGroupListSearch(raw, budgetCatalog).ignored, true);
  assert.equal(
    model.parseGroupListSearch(raw.slice(1), budgetCatalog).ignored,
    true,
  );
});

test("同名风格恢复为较长原文时，在更新列表之前验证最终分享地址", () => {
  const mixed = {
    ...budgetCatalog,
    groups: budgetCatalog.groups.map((row, i) => ({
      ...row,
      styleLabel: i === 0 ? "Ａ" : "A",
    })),
  };
  const long = { ...budgetFilters("草".repeat(74)), style: "A" };
  const rejected = model.prepareGroupListSubmission(long, "followers", mixed);
  assert.equal(rejected.valid, false);
  assert.match(rejected.message, /过长/);
  assert.equal(long.style, "A");
  const allowed = model.prepareGroupListSubmission(
    { ...long, q: long.q.slice(1) },
    "followers",
    mixed,
  );
  assert.equal(allowed.valid, true);
  assert.equal(allowed.filters.style, "Ａ");
  assert.match(allowed.search, /style=%EF%BC%A1/u);
  assert.equal(allowed.search.length, 4094);
  assert.deepEqual(
    model.parseGroupListSearch(allowed.search, mixed).filters,
    allowed.filters,
  );
});

test("75/76/120中文乘64城市与两种排序的完整地址均按恢复预算决定", () => {
  for (const [size, sort, accepted, length] of [
    [75, "archive", true, 4081],
    [75, "followers", true, 4096],
    [76, "archive", true, 4090],
    [76, "followers", false, 4105],
    [120, "archive", false, 4486],
    [120, "followers", false, 4501],
  ]) {
    const candidate = budgetFilters("草".repeat(size));
    const before = JSON.stringify(candidate);
    const result = model.prepareGroupListSubmission(
      candidate,
      sort,
      budgetCatalog,
    );
    assert.equal(result.valid, accepted, `${size}/${sort}/${length}`);
    assert.equal(JSON.stringify(candidate), before, "不得改动候选草稿");
    if (accepted) {
      assert.equal(result.search.length, length);
      const restored = model.parseGroupListSearch(result.search, budgetCatalog);
      assert.equal(restored.ignored, false);
      assert.deepEqual(restored.filters, result.filters);
      assert.equal(restored.sort, sort);
      assert.equal(
        model.prepareGroupListSubmission(
          restored.filters,
          restored.sort,
          budgetCatalog,
        ).search,
        result.search,
        "历史记录再次准备必须得到相同完整查询串",
      );
    } else assert.match(result.message, /过长/);
  }
});

test("序列化空串和解析降级不能覆盖草稿，合法默认条件可清除", () => {
  const defaults = { ...budgetFilters(""), status: "active", city: [] };
  const reset = model.prepareGroupListSubmission(
    defaults,
    "archive",
    budgetCatalog,
  );
  assert.equal(reset.valid, true);
  assert.equal(reset.search, "");
  for (const candidate of [
    { ...defaults, q: "x".repeat(201) },
    { ...defaults, city: ["未收录城市"] },
  ]) {
    const result = model.prepareGroupListSubmission(
      candidate,
      "archive",
      budgetCatalog,
    );
    assert.equal(result.valid, false);
    assert.match(result.message, /无效/);
    assert.equal("filters" in result, false);
  }
});

test("完整候选验证保留M3数量门及合法百分号与中文", () => {
  const tooMany = budgetFilters("");
  tooMany.city = budgetCatalog.groups.map((item) => item.activity.city);
  assert.match(
    model.prepareGroupListSubmission(tooMany, "followers", budgetCatalog)
      .message,
    /64/,
  );
  for (const q of ["%", "%25", "糖心"]) {
    const prepared = model.prepareGroupListSubmission(
      { ...budgetFilters(q), city: [] },
      "followers",
      budgetCatalog,
    );
    assert.equal(prepared.valid, true);
    assert.equal(
      model.parseGroupListSearch(prepared.search, budgetCatalog).filters.q,
      q,
    );
  }
});

const duplicateCities = {
  ...budgetCatalog,
  groups: [
    ...budgetCatalog.groups,
    group("g099", {
      activity: {
        province: "广东省",
        city: budgetCatalog.groups[0].activity.city + "市",
      },
    }),
  ],
};

async function openDirectory(data) {
  const page = await build({
    entryPoints: [fileURLToPath(new URL("src/groups/list.ts", root))],
    bundle: true,
    write: false,
    define: {
      __PUBLISHED_PREFERENCES__: "true",
      __PREFERENCE_INDEX__: JSON.stringify({
        group: data.groups.map((row) => row.id),
        city: [],
        event: [],
      }),
    },
  });
  // 只模拟挂载所需的控件和地址栏。选项、查询校验、提交与历史恢复均走目录入口。
  class Node extends globalThis.EventTarget {
    dataset = {};
    children = [];
    open = false;
    checked = false;
    append(...items) {
      this.children.push(...items);
    }
    replaceChildren() {
      this.children = [];
    }
    setAttribute() {}
    querySelectorAll() {
      return [];
    }
  }
  const fields = new Map();
  const field = (id) => {
    if (!fields.has(id)) fields.set(id, new Node());
    return fields.get(id);
  };
  const regions = field("region-options");
  let notify;
  regions.contains = (node) => regions.children.includes(node);
  const inputs = () =>
    regions.children.flatMap((section) =>
      section.children.slice(1).map((label) => label.children[0]),
    );
  regions.querySelectorAll = (selector) =>
    selector === "details" || selector === "details[open]"
      ? regions.children.filter(
          (item) =>
            item.tag === "details" && (selector === "details" || item.open),
        )
      : inputs().filter(
          (input) =>
            selector.includes('"' + input.name + '"') &&
            (!selector.includes(":checked") || input.checked),
        );
  const location = new URL("https://example.invalid/groups.html");
  const history = {
    replaceState(state, _, url) {
      this.state = state;
      if (url) location.href = new URL(url, location).href;
    },
    pushState(state, _, url) {
      this.previous = { href: location.href, state: this.state };
      this.replaceState(state, _, url);
    },
  };
  const window = Object.assign(new Node(), {
    history,
    location,
    IDOL_GROUPS_DATA: data,
  });
  runInNewContext(page.outputFiles[0].text, {
    window,
    URL,
    URLSearchParams,
    HTMLDetailsElement: Node,
    MutationObserver: class {
      constructor(callback) {
        notify = (target) => callback([{ target }]);
      }
      observe(target, options) {
        assert.equal(target, regions);
        assert.equal(options.attributeFilter.join(), "open");
        assert.equal(options.subtree && options.attributes, true);
      }
    },
    document: Object.assign(new Node(), {
      getElementById: (id) => field(id.replace(/^groups-/u, "")),
      createTextNode: String,
      createElement: (tag) => Object.assign(new Node(), { tag }),
    }),
  });
  const submit = () => field("filters").dispatchEvent(new Event("submit"));
  const visit = ({ href, state }) => {
    location.href = href;
    history.state = state;
    window.dispatchEvent(new Event("popstate"));
  };
  const back = () => visit(history.previous);
  return {
    notify,
    field,
    regions,
    inputs,
    submit,
    back,
    window,
    location,
    history,
    visit,
  };
}

test("名录卡片按稳定编号直达风格图，机构另标且不传搜索词、别名或来源", async () => {
  const records = [
    group("g487", { aliases: ["旧名"], tags: ["跨城活动 · 广州市"] }),
    group("g060", { status: "事务所账号", isActive: false }),
    group("g360", { status: "企划账号", isActive: false }),
    group("g12345678", {
      status: "已解散",
      isActive: false,
      activity: { province: null, city: null },
    }),
  ];
  const { field, visit, location } = await openDirectory({
    ...catalog,
    groups: records,
  });
  const navigate = (query) =>
    visit({ href: new URL(query, location).href, state: null });
  const links = (node) => [
    ...(node.href?.startsWith("index.html?") ? [node] : []),
    ...(node.children || []).flatMap(links),
  ];
  navigate("?status=all");
  const targets = links(field("results"));
  assert.deepEqual(
    targets.map((a) => a.href),
    records.map((g) => "index.html?group=" + g.id),
  );
  assert.deepEqual(
    targets.map((a) => a.textContent.includes("机构区")),
    [false, true, true, false],
  );
  navigate("?q=旧名&city=广州市");
  assert.deepEqual(
    links(field("other-cities")).map((a) => a.href),
    ["index.html?group=g487"],
  );
  assert.throws(
    () => model.groupMapTarget({ id: "g487&extra=1", status: "确认存续" }),
    /编号/,
  );
});

test("账号只作档案，错标存续也不进单团地理、跨城、粉丝排序或在团数", async () => {
  const records = [
    group("g001", { aliases: ["G004"] }),
    group("g002", { status: "非持续团体", isActive: false }),
    group("g003", { status: "原体制已结束", isActive: false }),
    ...["事务所账号", "企划账号"].map((status, i) =>
      group("g00" + (i + 4), {
        status,
        isActive: true,
        founding: { province: "广东省", city: "深圳市" },
        followers: { display: "99999", value: 99999, observedAt: "2026-12-10" },
        tags: ["跨城活动 · 广州市"],
      }),
    ),
  ];
  const data = { ...catalog, groups: records };
  const all = { ...model.defaultCatalogFilters(), status: "all" };
  assert.deepEqual(model.archiveCounts(records), {
    archives: 5,
    groups: 3,
    active: 1,
    accounts: 2,
  });
  assert.deepEqual(model.sortGroupList(records, "archive"), records);
  assert.deepEqual(
    model.sortGroupList(records, "followers"),
    records.slice(0, 3),
  );
  assert.deepEqual(
    model.filterCatalogGroups(records, model.defaultCatalogFilters()),
    [records[0]],
  );
  assert.deepEqual(
    model.filterCatalogGroups(records, {
      ...all,
      regionRole: "founding",
      city: ["深圳"],
    }),
    [],
  );
  assert.deepEqual(
    model.otherLocalGroups(records, { ...all, city: ["广州"] }),
    [],
  );
  const filters = { ...model.defaultCatalogFilters(), q: "G004" };
  assert.deepEqual(
    model.filterCatalogGroups(records, { ...all, q: "Ｇ００４" }),
    [records[3]],
  );
  assert.match(
    model.groupHistoryLink(filters, "archive", data).label,
    /事务所账号/,
  );
  assert.equal(model.groupHistoryLink(filters, "followers", data), null);

  const { field, visit, location } = await openDirectory(data);
  const navigate = (search) =>
    visit({ href: new URL(search, location).href, state: null });
  assert.match(
    field("archive").textContent,
    /共 5 份档案 · 3 份团体档案（1 份标记存续） · 2 份账号档案/,
  );
  assert.doesNotMatch(field("archive").textContent, /2026-12-10/);
  navigate("?status=all&city=深圳市");
  assert.match(field("count").textContent, /本地 3 份团体档案/);
  assert.equal(field("results").children.length, 3);
  navigate("?status=all");
  assert.match(field("count").textContent, /2 份账号档案/);
  assert.equal(field("results").children.length, 5);
  navigate("?status=all&sort=followers&q=g004");
  assert.match(field("count").textContent, /找到 0 份团体档案/);
  assert.equal(field("other-status").hidden, false);
  assert.equal(
    field("other-status").children.at(-1).href,
    "group.html?group=g004",
  );
});

test("同口径提交和历史恢复复用地区选项，草稿、同名城市和跨口径条件不串用", async () => {
  const { field, regions, inputs, submit, back, location } =
    await openDirectory(duplicateCities);
  const cities = inputs().filter((node) => node.name === "city");
  assert.equal(cities.length, 66);
  const first = cities.find(
    (node) => node.value === budgetCatalog.groups[0].activity.city,
  );
  first.checked = true;
  regions.children[0].open = true;
  submit();
  const original = location.href;
  assert.ok(inputs().includes(first));
  assert.equal(regions.children[0].open, false);
  assert.equal(inputs().filter((node) => node.checked).length, 2);
  assert.equal(location.searchParams.getAll("city").length, 1);
  regions.children[0].open = true;
  for (const input of cities) input.checked = true;
  field("query").value = "不可提交";
  submit();
  assert.equal(location.href, original);
  assert.equal(field("query").value, "不可提交");
  assert.equal(regions.children[0].open, true);
  assert.equal(inputs().filter((node) => node.checked).length, 66);
  assert.match(field("notice").textContent, /64/u);
  assert.match(field("notice").textContent, /城市 65 项/u);
  field("filters").dispatchEvent(new Event("reset"));
  assert.equal(inputs().filter((node) => node.checked).length, 0);
  assert.equal(regions.children[0].open, false);
  back();
  assert.equal(regions.children[0].open, true);
  assert.equal(inputs().filter((node) => node.checked).length, 2);
  assert.ok(inputs().includes(first));
  field("region-role").value = "founding";
  field("region-role").dispatchEvent(new Event("change"));
  assert.equal(inputs().length, 0);
  assert.match(regions.children[0].textContent, /尚无可筛选/u);
  submit();
  assert.equal(location.searchParams.get("regionRole"), "founding");
  assert.equal(location.searchParams.has("city"), false);
  back();
  assert.equal(inputs().filter((node) => node.checked).length, 2);
  assert.equal(field("region-role").value, "activity");
});

test("64 个不同城市回填 65 个勾选框后可改排序，仍按最终 4096 字符地址校验", async () => {
  const { field, inputs, submit, location } =
    await openDirectory(duplicateCities);
  const selected = budgetFilters("").city;
  for (const input of inputs()) input.checked = selected.includes(input.value);
  field("status").value = "all";
  field("query").value = "草".repeat(75);
  submit();
  assert.equal(inputs().filter((input) => input.checked).length, 65);
  assert.equal(location.searchParams.getAll("city").length, 64);
  field("sort").value = "followers";
  submit();
  assert.equal(location.searchParams.get("sort"), "followers");
  assert.equal(location.search.length, 4096);
  assert.equal(field("notice").hidden, true);
  const original = location.href;
  field("query").value += "x";
  submit();
  assert.equal(location.href, original);
  assert.match(field("notice").textContent, /过长/u);
  assert.equal(inputs().filter((input) => input.checked).length, 65);
  // 外部链接仍逐项检查原始参数，不因表单去重而放宽。
  const excessive = new URLSearchParams();
  for (let i = 0; i < 65; i++) excessive.append("city", selected[0]);
  assert.equal(
    model.parseGroupListSearch(excessive.toString(), duplicateCities).ignored,
    true,
  );
});

test("切换地域口径不把草稿省份写入前一历史项，直辖市、无省城市、旧序号安全恢复", async () => {
  const rows = [
    ["北京市", "北京", "上海市", "上海"],
    ["北京", "北京市", "北京市", "北京"],
    [null, "独立城", "山东省", null],
    [null, null, null, null],
  ];
  const {
    field,
    regions,
    submit,
    back,
    window,
    location,
    history,
    visit,
    notify,
  } = await openDirectory({
    ...catalog,
    groups: rows.map(([province, city, origin, town], i) =>
      group("g00" + (i + 1), {
        activity: { province, city },
        founding: { province: origin, city: town },
      }),
    ),
  });
  const section = (title) =>
    regions.children.find((node) => node.children[0].textContent === title);
  const open = (root = regions) =>
    root.children
      .filter((node) => node.open)
      .map((node) => node.children[0].textContent);
  assert.equal(regions.children.length, 2);
  section("其他已知城市").open = true;
  field("region-role").value = "founding";
  field("region-role").dispatchEvent(new Event("change"));
  section("山东省").open = true;
  notify(section("山东省"));
  submit();
  section("上海市").open = true;
  notify(section("上海市"));
  const forward = { href: location.href, state: history.state };
  back();
  assert.deepEqual(open(), ["其他已知城市"]);
  section("北京市").open = true;
  window.dispatchEvent(new Event("pagehide"));
  const saved = { href: location.href, state: history.state };
  visit(forward);
  assert.deepEqual(open(), ["上海市"]);
  visit({ href: forward.href, state: saved.state });
  assert.deepEqual(open(), []);
  visit(saved);
  assert.deepEqual(open().sort(), ["其他已知城市", "北京市"].sort());
  notify(section("北京市"));
  assert.equal(history.state, saved.state);
  // 目录更新后，无省城市消失、增加安徽、北京市改用简称，仍只能展开北京。
  const updated = await openDirectory({
    ...catalog,
    groups: [
      group("g001", { activity: { province: "北京", city: "北京" } }),
      group("g002", { activity: { province: "安徽省", city: null } }),
    ],
  });
  updated.visit(saved);
  assert.deepEqual(open(updated.regions), ["北京"]);
  visit({
    href: saved.href,
    state: { groupsAdvanced: true, groupsRegions: [true, true] },
  });
  assert.deepEqual(open(), []);
  assert.equal(field("advanced").open, true);
});

test("公开两页只声明轻量普通脚本，不旁路读取完整 data.js", async () => {
  for (const name of ["groups.html", "group.html"]) {
    const html = await readFile(new URL(name, root), "utf8");
    assert.match(html, /lang="zh-CN"/);
    assert.match(html, /src="assets\/groups-data\.js" defer/);
    assert.doesNotMatch(html, /src="data\.js"|type="module"/);
    assert.match(html, /aria-label="主导航"/);
  }
  for (const name of ["list.ts", "detail.ts", "dom.ts"]) {
    const code = await readFile(new URL(`src/groups/${name}`, root), "utf8");
    assert.doesNotMatch(
      code,
      /\.innerHTML\s*=|insertAdjacentHTML|\bfetch\s*\(/,
    );
  }
});

test("发布版更新页不再包含全量演出及整团目录，关注使用同批索引", async () => {
  const source = await readFile(new URL("updates.html", root), "utf8");
  assert.doesNotMatch(source, /assets\/groups-data\.js/);
  const result = await build({
    entryPoints: [fileURLToPath(new URL("src/updates/page.ts", root))],
    bundle: true,
    platform: "browser",
    format: "iife",
    minify: true,
    metafile: true,
    write: false,
    define: {
      __PUBLISHED_PREFERENCES__: "true",
      __PREFERENCE_INDEX__: JSON.stringify({
        group: ["g012345"],
        event: [],
        city: [],
      }),
    },
  });
  assert.match(result.outputFiles[0].text, /g012345/);
  const [bundle] = Object.values(result.metafile.outputs);
  assert.ok(
    !Object.keys(bundle.inputs).some((name) =>
      name.endsWith("/events.v1.json"),
    ),
  );
});
