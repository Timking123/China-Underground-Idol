import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const compiled = await build({
  entryPoints: [fileURLToPath(new URL("src/site/map.ts", root))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const site = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);
const ids = new Set(["g001", "g123", "g303", "g399", "g12345678"]);

test("已收录团体深链与历史 ID 可解析", () => {
  for (const groupId of ids)
    assert.deepEqual(site.parseGroupLink(`?group=${groupId}`, ids), {
      state: "valid",
      groupId,
    });
  assert.deepEqual(site.parseGroupLink("?q=test", ids), { state: "none" });
});

test("未知、重复、超长、注入及格式错误参数安全降级", () => {
  for (const search of [
    "?group=g000",
    "?group=g400",
    "?group=g1",
    "?group=",
    "?group=G001",
    "?group=g001&group=g001",
    "?group=g001&group=g303",
    "?group=%3Cscript%3E",
    "?group=g001%00",
    `?group=g001&q=${"a".repeat(2048)}`,
  ]) {
    assert.deepEqual(
      site.parseGroupLink(search, ids),
      { state: "invalid" },
      search.slice(0, 100),
    );
  }
  assert.equal(site.groupEventsHref("g303"), "events.html?group=g303");
});

test("全部 399 条与当前存续 375 条口径保持", async () => {
  const context = { window: {} };
  vm.runInNewContext(await readFile(new URL("data.js", root), "utf8"), context);
  const groups = context.window.IDOL_MAP_DATA.groups;
  assert.equal(groups.length, 399);
  assert.equal(groups.filter((group) => group.isActive).length, 375);
  assert.equal(groups.find((group) => group.id === "g303").isActive, false);
  assert.equal(new Set(groups.map((group) => group.id)).size, 399);
});

test("风格图空数据保留原网页，旧版也保留静态索引与备案入口", async () => {
  const js = await readFile(new URL("app.js", root), "utf8");
  const html = await readFile(new URL("index.html", root), "utf8");
  assert.match(html, /id="map-loading-help"/u);
  assert.match(html, /粤ICP备2026186202号-2/u);
  for (const data of [undefined, { groups: null }, { groups: [] }]) {
    for (const hasHelp of [false, true]) {
      const notice = { textContent: "", hidden: true };
      const document = {
        body: { textContent: html },
        querySelector(selector) {
          if (selector === "#map-loading-help") return hasHelp ? {} : null;
          if (selector === "#group-link-status") return notice;
          throw new Error(selector);
        },
      };
      vm.runInNewContext(js, { document, window: { IDOL_MAP_DATA: data } });
      assert.equal(document.body.textContent, html);
      assert.equal(notice.hidden, hasHelp);
      if (!hasHelp) assert.match(notice.textContent, /静态索引/u);
    }
  }
});

test("地图普通脚本顺序与相对导航", async () => {
  const html = await readFile(new URL("index.html", root), "utf8");
  assert.ok(
    html.indexOf('src="data.js"') < html.indexOf('src="assets/site.js"'),
  );
  // 空数据时会覆盖整个网页的旧文件不能复用，新样式也要脱离旧的缓存键。
  const chart = html.match(/<script src="(app\.js\?v=[\w-]+)"/u);
  assert.ok(chart);
  assert.match(html, /href="styles\/site\.css\?v=[\w-]+"/u);
  assert.doesNotMatch(html, /src="app\.js"/u);
  assert.ok(html.includes('src="assets/site.js"'));
  assert.ok(html.indexOf('src="assets/site.js"') < html.indexOf(chart[0]));
  for (const page of [
    "index",
    "discover",
    "geography",
    "groups",
    "events",
    "guide",
    "contribute",
    "about",
  ])
    assert.ok(html.includes(`href="${page}.html"`));
  assert.match(html, /id="group-link-status"[^>]*role="status"/);
});

test("固定夹具的活动摘要按团体关联，零收录不声称没有活动", async () => {
  const dataset = JSON.parse(
    await readFile(
      new URL("tests/fixtures/events-seed-20260905.json", root),
      "utf8",
    ),
  );
  const now = new Date("2026-09-05T08:00:00Z");
  const matched = site.getGroupActivitySummary(dataset.events, "g185", now);
  assert.equal(matched.total, 1);
  assert.equal(matched.upcoming[0].startsAt, "14:00");
  const empty = site.getGroupActivitySummary(dataset.events, "g001", now);
  assert.equal(empty.total, 0);
  assert.match(empty.message, /尚未收录相关活动，不代表/);
  const past = site.getGroupActivitySummary(
    dataset.events,
    "g185",
    new Date("2026-10-01T00:00:00Z"),
  );
  assert.equal(past.upcoming.length, 0);
  assert.match(past.message, /不代表实际举办/);
});

test("图谱先列仍可选择的场次，隐藏唯一未来场次时保留历史计数且不误报未收录", () => {
  const time = new Date("2026-12-26T14:30:00+08:00");
  const show = (id, date, startsAt) => ({
    id,
    date,
    startsAt,
    endsAt: null,
    status: "scheduled",
    performers: [{ groupId: "g362" }],
  });
  const past = show("e-past", "2026-12-25", "12:00");
  const pending = show("e-due", "2026-12-26", "14:30");
  const later = show("e-next", "2026-12-27", "09:00");
  const list = [past, pending, later];
  assert.deepEqual(site.getGroupActivitySummary(list, "g362", time).upcoming, [
    later,
    pending,
  ]);
  const hidden = site.getGroupActivitySummary(
    list,
    "g362",
    new Date("2026-12-27T00:00:00+08:00"),
    new Set([later.id]),
  );
  assert.equal(hidden.hiddenCount, 1);
  assert.equal(hidden.total, 2);
  assert.equal(hidden.upcomingCount, 0);
  assert.match(hidden.message, /可见 2 条历史活动/);
  assert.doesNotMatch(hidden.message, /尚未收录/);
  const all = site.getGroupActivitySummary(
    [later],
    "g362",
    time,
    new Set([later.id]),
  );
  assert.match(all.message, /全部暂时隐藏/);
});

test("图谱新版移入只提示待核，不计入收录和推荐，同日历史不表示日期已过", () => {
  const at = new Date("2026-12-27T14:00:00+08:00");
  const past = {
    id: "e-prior",
    date: "2026-12-27",
    startsAt: "11:00",
    endsAt: "14:00",
    status: "scheduled",
    performers: [{ groupId: "g173" }],
  };
  const later = { ...past, id: "e-future", date: "2026-12-31" };
  for (const list of [[], [past], [past, later]]) {
    const result = site.getGroupActivitySummary(
      list,
      "g173",
      at,
      new Set(),
      true,
    );
    assert.equal(result.total, list.length);
    assert.equal(result.hiddenCount, 0);
    assert.deepEqual(result.upcoming, list.includes(later) ? [later] : []);
    assert.match(result.message, /新版资料待核/);
    assert.doesNotMatch(result.message, /日期已过|未收录|已更新|已变更/);
    if (list.length === 1)
      assert.match(result.message, /原定时段已过.*不代表实际举办/);
  }
  const dayAfter = site.getGroupActivitySummary(
    [past],
    "g173",
    new Date("2026-12-28T00:00:00+08:00"),
  );
  assert.match(dayAfter.message, /日期已过.*不代表实际举办/);
});

test("图谱仅凭匹配的字段证据显示尚未公布，开演后单独提示入场待核", () => {
  const time = new Date("2026-12-26T14:30:00+08:00");
  const event = {
    id: "e-test",
    title: "合成场次",
    date: "2026-12-26",
    status: "scheduled",
    startsAt: null,
    endsAt: null,
    venue: null,
    opensAt: null,
    address: null,
    city: null,
    province: null,
  };
  const { id: eventId, ...snapshot } = event;
  const record = { eventId, snapshot, fields: { startsAt: "unannounced" } };
  assert.match(site.mapEventStatus(event, undefined, time), /开演 尚未核实/);
  assert.match(site.mapEventStatus(event, record, time), /开演 尚未公布/);
  assert.match(
    site.mapEventStatus({ ...event, title: "不同版本" }, record, time),
    /开演 尚未核实/,
  );
  const due = { ...event, startsAt: "14:30" };
  const notice = site.mapEventStatus(due, undefined, time);
  assert.match(notice, /入场待核.*14:30.*已到原定开演时间/);
  assert.doesNotMatch(notice, /计划举行/);
  assert.match(
    site.mapEventStatus({ ...due, status: "postponed" }, undefined, time),
    /已延期.*原安排失效/,
  );
});

test("图谱在原定时段内保留待确认安排，分别核验开演、结束且不借用错版证据", () => {
  const snapshot = {
    title: "合成场次",
    date: "2026-12-26",
    status: "unconfirmed",
    startsAt: "12:30",
    endsAt: "20:00",
    venue: null,
    address: null,
    opensAt: null,
    city: null,
    province: null,
  };
  const event = { id: "e-timing", ...snapshot };
  const now = new Date("2026-12-26T14:00:00+08:00");
  const record = {
    eventId: event.id,
    snapshot,
    fields: { startsAt: "verified", endsAt: "unverified" },
  };
  const display = (patch) =>
    site.mapEventStatus({ ...event, ...patch }, record, now);
  assert.match(
    display({}),
    /安排待确认.*开演 12:30（UTC\+8）.*原定 20:00（尚未核实） 结束/u,
  );
  record.fields.endsAt = "verified";
  assert.match(display({}), /原定 20:00 结束/u);
  assert.match(
    display({ title: "异版" }),
    /12:30（尚未核实）.*20:00（尚未核实）/u,
  );
  assert.match(
    display({ endsAt: null }),
    /安排待确认.*入场待核.*结束时间未知/u,
  );
  assert.doesNotMatch(display({ status: "scheduled" }), /待确认|计划举行/u);
  for (const status of ["cancelled", "postponed"]) {
    assert.match(display({ status }), /原安排失效/u);
    assert.doesNotMatch(display({ status }), /待确认|20:00|12:30/u);
  }
});

test("四入口及更多导航、可展开资料状态与指南锚点保持可达", async () => {
  for (const page of ["index", "guide", "contribute", "about"]) {
    const html = await readFile(new URL(`${page}.html`, root), "utf8");
    const nav = html.match(/<nav class="site-nav"[\s\S]*?<\/nav>/)[0];
    assert.deepEqual(
      [...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1]),
      [
        "discover.html",
        "events.html",
        "groups.html",
        "favorites.html",
        "city.html",
        "geography.html",
        "index.html",
        "guide.html",
        "subscriptions.html",
        "updates.html",
        "contribute.html",
        "about.html",
      ],
    );
    assert.match(html, /lang="zh-CN"/);
    assert.match(html, /href="about.html"/);
    assert.match(html, /href="contribute.html(?:\?[^"]*)?"/);
  }
  const map = await readFile(new URL("index.html", root), "utf8");
  assert.match(
    map,
    /<details class="site-evidence-details">[\s\S]*?id="api-coverage-line"[\s\S]*?<\/details>/,
  );
  assert.match(map, /id="group-profile-link"/);
  assert.match(map, /id="group-correction-link"/);
  const guide = await readFile(new URL("guide.html", root), "utf8");
  for (const id of [
    "announcement",
    "prepare",
    "flow",
    "etiquette",
    "changes",
    "help",
    "faq",
  ])
    assert.ok(guide.includes(`id="${id}"`));
});

test("摘要单列取消延期，按 UTC+8 午夜筛选，最多显示三条且不修改源数组", async () => {
  const dataset = JSON.parse(
    await readFile(
      new URL("tests/fixtures/events-seed-20260905.json", root),
      "utf8",
    ),
  );
  const events = ["cancelled", "postponed", "unconfirmed", "scheduled"].map(
    (status, i) => ({
      ...dataset.events[0],
      id: `e-summary-${i}`,
      date: "2026-09-06",
      status,
    }),
  );
  events.push({ ...events[0], id: "e-summary-past", date: "2026-09-05" });
  const before = JSON.stringify(events);
  const summary = site.getGroupActivitySummary(
    events,
    "g263",
    new Date("2026-09-05T16:00:00Z"),
  );
  assert.equal(summary.total, 5);
  assert.equal(summary.upcomingCount, 2);
  assert.match(summary.message, /另有 2 场取消或延期/);
  assert.deepEqual(
    summary.upcoming.map((event) => event.status),
    ["unconfirmed", "scheduled"],
  );
  const full = site.getGroupActivitySummary(
    [
      ...events,
      { ...events[3], id: "e-summary-4" },
      { ...events[3], id: "e-summary-5" },
    ],
    "g263",
    new Date("2026-09-05T16:00:00Z"),
  );
  assert.equal(full.total, 7);
  assert.equal(full.upcomingCount, 4);
  assert.deepEqual(
    full.upcoming.map((event) => event.id),
    ["e-summary-2", "e-summary-3", "e-summary-4"],
  );
  assert.match(full.message, /另有 2 场取消或延期/);
  const changes = site.getGroupActivitySummary(
    events.slice(0, 2),
    "g263",
    new Date("2026-09-05T16:00:00Z"),
  );
  assert.equal(changes.upcomingCount, 0);
  assert.match(changes.message, /暂无可列出的近期安排.*2 场取消或延期/);
  assert.equal(JSON.stringify(events), before);
});
