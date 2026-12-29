import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `export * from "./src/groups/model.ts";
      export * from "./src/catalog/model.ts";`,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  applyGroupShortcut,
  defaultCatalogFilters,
  filterCatalogGroups,
  groupActivityShortcuts,
  groupHistoryLink,
  matchesGroupShortcut,
  parseGroupListSearch,
  prepareGroupListSubmission,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

// 合成档案覆盖省内非湾区城市、城市缺失、异地建团及多个非存续状态。
const groups = [
  ["Youmy Youmy", "广东省", "深圳市", "存续"],
  ["绯奏花铃", "广东省", "深圳市", "筹备中"],
  ["花铃合唱团", "广东省", "广州市", "存续"],
  ["粤东", "广东省", "汕头市", "休止"],
  ["待补市", "广东省", null, "存续"],
  ["初登场", "香港特别行政区", "香港", "初披露"],
  ["海风", "澳门特别行政区", "澳门", "存续"],
  ["异地巡演", "四川省", "成都市", "存续"],
].map(([name, province, city, status], i) => ({
  name,
  handle: "@团" + i,
  aliases: i === 0 ? ["Y M", "晴空"] : [],
  activity: { province, city },
  founding: { province: "广东省", city: "深圳市" },
  styleLabel: "试验",
  status,
  isActive: status === "存续",
}));
const catalog = { groups };
const names = (filters) =>
  filterCatalogGroups(groups, filters).map((group) => group.name);

test("首页指向粤港澳全部状态，各入口按活动地选择并可还原", async () => {
  const html = await readFile(
    new URL("../index.html", import.meta.url),
    "utf8",
  );
  const target = html.match(
    /href="(groups\.html\?[^"]+)"\s*>\s*粤港澳团体名录/u,
  );
  assert.ok(target);
  const home = parseGroupListSearch(
    target[1].split("?")[1].replaceAll("&amp;", "&"),
    catalog,
  );
  assert.equal(home.ignored, false);
  assert.equal(home.filters.status, "all");
  const expected = {
    粤港澳: groups.slice(0, 7).map((g) => g.name),
    广东全省: groups.slice(0, 5).map((g) => g.name),
    深圳: ["Youmy Youmy", "绯奏花铃"],
    广州: ["花铃合唱团"],
    香港: ["初登场"],
    澳门: ["海风"],
  };
  assert.deepEqual(names(home.filters), expected.粤港澳);
  assert.deepEqual(
    groupActivityShortcuts.map((s) => s.label),
    Object.keys(expected),
  );
  for (const shortcut of groupActivityShortcuts) {
    const draft = {
      ...defaultCatalogFilters(),
      regionRole: "founding",
      city: ["深圳市"],
      style: "试验",
    };
    assert.equal(matchesGroupShortcut(draft, shortcut), false);
    const candidate = applyGroupShortcut(draft, shortcut);
    const submission = prepareGroupListSubmission(
      candidate,
      "followers",
      catalog,
    );
    assert.equal(submission.valid, true);
    const { filters, sort, ignored } = parseGroupListSearch(
      submission.search,
      catalog,
    );
    assert.equal(ignored, false);
    assert.equal(sort, "followers");
    assert.equal(filters.style, "试验");
    assert.equal(filters.status, "all");
    assert.equal(matchesGroupShortcut(filters, shortcut), true);
    assert.deepEqual(names(filters), expected[shortcut.label]);
    assert.equal(draft.regionRole, "founding");
  }
});

test("中英文连写分写、大小写及全半角互通，字段边界不拼词", () => {
  for (const q of [
    "YOUmyyoumy",
    "ｙｏｕｍｙ　Ｙｏｕｍｙ",
    "youmy  youmy",
    "YM 晴空",
    "＠团０",
  ]) {
    assert.deepEqual(names({ ...defaultCatalogFilters(), q }), ["Youmy Youmy"]);
  }
  assert.deepEqual(names({ ...defaultCatalogFilters(), q: "ym晴空" }), []);
  assert.deepEqual(names({ ...defaultCatalogFilters(), q: "花 铃" }), [
    "花铃合唱团",
  ]);
  assert.deepEqual(
    filterCatalogGroups([{ ...groups[0], name: "YoumyYoumy" }], {
      ...defaultCatalogFilters(),
      q: "youmy youmy",
    }).map((g) => g.name),
    ["YoumyYoumy"],
  );
});

test("仅命中非存续或混合命中时保留关键词和排序，由用户展开全部状态", () => {
  for (const q of ["绯奏花铃", "花铃"]) {
    const filters = { ...defaultCatalogFilters(), q, province: ["广东省"] };
    const before = names(filters);
    const more = groupHistoryLink(filters, "followers", catalog);
    assert.equal(more.count, 1);
    assert.equal(more.label, "绯奏花铃 · 筹备中");
    const view = parseGroupListSearch(
      new URL(more.href, "https://example.test/").search,
      catalog,
    );
    assert.equal(view.ignored, false);
    assert.equal(view.sort, "followers");
    assert.deepEqual(view.filters, { ...filters, status: "all" });
    assert.deepEqual(names(view.filters), ["绯奏花铃", ...before]);
    assert.equal(groupHistoryLink(view.filters, "followers", catalog), null);
    assert.equal(filters.status, "active");
    assert.deepEqual(names(filters), before);
    assert.equal(applyGroupShortcut(filters, groupActivityShortcuts[2]).q, q);
  }
});
