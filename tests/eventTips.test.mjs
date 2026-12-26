import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// 用合成场次穿过真实的行程复核与卡片构造器。页面的外部资料不参与此项检查。
const result = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    contents: `
      export { renderTrip, mountTripReview } from "./src/favorites/tripView";
      export { reviewTrips } from "./src/favorites/tripPlan";
      export { snapshot, createTrips } from "./src/preferences/trips";
      export { eventRow } from "./src/city/views";
      export { correctionFields, mountEventsPage } from "./src/events/page";
    `,
  },
  loader: { ".json": "empty" },
  footer: { js: "//# sourceURL=event-tips-fixture.mjs" },
  platform: "node",
  bundle: true,
  format: "esm",
  write: false,
});
const views = await import(
  "data:text/javascript;base64," +
    Buffer.from(result.outputFiles[0].contents).toString("base64")
);

function element(tag) {
  return Object.assign(new globalThis.EventTarget(), {
    tag,
    children: [],
    dataset: {},
    style: {},
    open: false,
    append(...items) {
      this.children.push(...items);
    },
    prepend(...items) {
      this.children.unshift(...items);
    },
    replaceChildren(...items) {
      this.children = items;
    },
    setAttribute(name, value) {
      this[name] = value;
    },
  });
}
function all(node) {
  return typeof node === "string"
    ? [node]
    : [node, ...node.children.flatMap(all)];
}
function text(node) {
  return all(node)
    .map((part) => (typeof part === "string" ? part : part.textContent))
    .join("");
}
test.before(() => {
  globalThis.document = { createElement: element };
});
test.after(() => {
  delete globalThis.document;
});

const show = {
  id: "e-public-note",
  date: "2028-02-29",
  title: "合成演出",
  status: "scheduled",
  startsAt: "19:00",
  endsAt: null,
  opensAt: null,
  venue: null,
  address: null,
  province: null,
  city: null,
  sources: [],
  performers: [],
  notes: "主办方要求凭饮料券入场。",
};
const now = new Date("2028-02-29T11:00:00Z");

test("真实页入口区分快捷日期和旧日期链接，跨日回到正确范围，核验与检查分别标时", (t) => {
  const start = Date.parse("2026-12-26T15:59:59.999Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const savedDocument = globalThis.document;
  const url = new URL(
    "https://fixture.invalid/events.html?city=深圳&from=2026-12-26&to=2026-12-26&period=upcoming",
  );
  const entries = [{ url: url.href, state: null }];
  const history = {
    get state() {
      return entries.at(-1).state;
    },
    pushState(state, _, next) {
      url.href = new URL(next, url).href;
      entries.push({ url: url.href, state });
    },
    replaceState(state, _, next) {
      if (next) url.href = new URL(next, url).href;
      entries[entries.length - 1] = { url: url.href, state };
    },
    back() {
      entries.pop();
      url.href = entries.at(-1).url;
      window.dispatchEvent(new Event("popstate"));
    },
  };
  // 只模拟页面外壳。日期计算、区域筛选、列表、核验文案和历史动作均由页面代码生成。
  const nodes = new Map();
  const node = (id) => {
    if (id.startsWith("e-")) return null;
    if (!nodes.has(id))
      nodes.set(
        id,
        Object.assign(element("div"), {
          value: "",
          options: [],
          querySelectorAll: () => [],
          querySelector: node,
          contains: () => false,
          setCustomValidity() {},
        }),
      );
    return nodes.get(id);
  };
  const field = (name) => node("events-" + name);
  const click = (name) => field(name).dispatchEvent(new Event("click"));
  const active = (name) => field(name)["aria-pressed"] === "true";
  const ids = () => field("list").children.map((item) => item.id);
  const grid = field("month-grid");
  grid.contains = (item) => grid.children.includes(item);
  grid.querySelector = (selector) =>
    grid.children.find(
      (item) => selector === `[data-date="${item.dataset.date}"]`,
    );
  globalThis.location = url;
  globalThis.document = Object.assign(new globalThis.EventTarget(), {
    visibilityState: "visible",
    createElement: (tag) =>
      tag === "button"
        ? Object.assign(new HTMLButtonElement(), element(tag), {
            closest: () => null,
            focus() {
              document.activeElement = this;
            },
          })
        : element(tag),
    getElementById: node,
    createTextNode: String,
  });
  globalThis.HTMLElement = class {};
  globalThis.HTMLButtonElement = class extends globalThis.EventTarget {};
  globalThis.requestAnimationFrame = (fn) => fn();
  globalThis.window = Object.assign(new globalThis.EventTarget(), {
    location: url,
    history,
    scrollY: 0,
    scrollTo() {},
    setTimeout,
    clearTimeout,
    idolTripState: { store: { subscribe() {}, conflicts: () => new Set() } },
    idolPreferences: {
      read: () => ({ storage: "persistent" }),
      subscribe: () => () => {},
    },
  });
  t.after(() => {
    globalThis.document = savedDocument;
    for (const key of [
      "location",
      "window",
      "HTMLElement",
      "HTMLButtonElement",
      "requestAnimationFrame",
    ])
      delete globalThis[key];
  });
  const events = ["26", "27", "28"].map((day) => ({
    ...show,
    id: "e-clock-" + day,
    date: "2026-12-" + day,
    city: "深圳",
    startsAt: null,
  }));
  for (const [startsAt, endsAt] of [
    ["00:00", null],
    ["00:01", "00:10"],
    ["00:02", "00:15"],
  ])
    events.push({
      ...show,
      id: "e-jump-" + events.length,
      date: "2026-12-29",
      city: "深圳",
      startsAt,
      endsAt,
    });
  const verified = {
    eventId: events[1].id,
    snapshot: events[1],
    outcome: "partial",
    fields: {},
    changes: [],
    verifiedAt: "2026-12-25T16:31:00Z",
    checkedAt: "2026-12-25T17:55:00Z",
  };
  views.mountEventsPage(
    { events, updatedAt: verified.checkedAt },
    [],
    undefined,
    {
      records: [
        verified,
        {
          ...verified,
          eventId: events[0].id,
          snapshot: events[0],
          verifiedAt: null,
        },
      ],
    },
  );
  assert.deepEqual(ids(), ["e-clock-26"]);
  assert.match(text(field("list")), /最近检查 .*01:55/u);
  assert.doesNotMatch(text(field("list")), /原文核验/u);
  assert.equal(active("today") || active("weekend"), false);
  click("today");
  field("query").value = "未提交草稿";
  t.mock.timers.tick(1);
  window.dispatchEvent(new Event("focus"));
  assert.deepEqual(ids(), ["e-clock-27"]);
  assert.match(text(field("list")), /原文核验 .*00:31.*最近检查 .*01:55/u);
  assert.equal(field("query").value, "未提交草稿");
  assert.equal(field("from").value, "2026-12-27");
  assert.equal(url.searchParams.get("to"), "2026-12-27");
  assert.equal(url.searchParams.get("city"), "深圳");
  assert.equal(entries.length, 2);
  assert.deepEqual([active("today"), active("weekend")], [true, false]);
  click("weekend");
  assert.deepEqual([active("today"), active("weekend")], [false, true]);
  click("month-view");
  grid.querySelector('[data-date="2026-12-27"]').focus();
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(86400000);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(field("from").value, "2027-01-02");
  assert.equal(field("to").value, "2027-01-03");
  assert.equal(document.activeElement.dataset.date, "2027-01-02");
  assert.deepEqual(ids(), []);
  history.back();
  assert.deepEqual(ids(), ["e-clock-28"]);
  assert.equal(url.searchParams.get("from"), "2026-12-28");
  assert.deepEqual([active("today"), active("weekend")], [true, false]);
  history.back();
  assert.equal(field("from").value, "2026-12-26");
  assert.equal(field("to").value, "2026-12-26");
  assert.equal(active("today") || active("weekend"), false);
  assert.deepEqual(ids(), []);

  click("today");
  const form = field("filters");
  form.reportValidity = () => true;
  form.requestSubmit = () => form.dispatchEvent(new Event("submit"));
  const formData = Object.getOwnPropertyDescriptor(globalThis, "FormData");
  globalThis.FormData = class extends URLSearchParams {
    constructor() {
      super(["from", "to", "period"].map((key) => [key, field(key).value]));
    }
  };
  t.after(() => Object.defineProperty(globalThis, "FormData", formData));
  // 人工重填相同日期，由日期控件的 change 触发真实提交，后续跨日仍是绝对日期。
  const change = new Event("change");
  Object.defineProperty(change, "target", { value: field("from") });
  form.dispatchEvent(change);
  t.mock.timers.tick(86400000);
  window.dispatchEvent(new Event("pageshow"));
  assert.equal(url.searchParams.get("period"), "all");
  assert.equal(field("from").value, "2026-12-28");
  assert.equal(field("to").value, "2026-12-28");
  assert.equal(active("today") || active("weekend"), false);
  assert.deepEqual(ids(), ["e-clock-28"]);

  // 已知结束时间的两场先后到达原定开演点。目标应在该点更新，不等到结束。
  click("today");
  const list = field("list");
  const caption = field("list-caption");
  const jump = caption.children[0];
  const original = ids();
  assert.deepEqual(original, ["e-jump-3", "e-jump-4", "e-jump-5"]);
  assert.equal(jump["aria-controls"], original[1]);
  list.contains = (item) => list.children.includes(item);
  document.getElementById = (id) =>
    node(id) ?? list.children.find((item) => item.id === id);
  const target = list.children[1];
  target.focus = () => {
    document.activeElement = target;
  };
  target.scrollIntoView = () => {};
  field("heading").focus = () => {
    document.activeElement = field("heading");
  };
  jump.dispatchEvent(new Event("click"));
  assert.equal(document.activeElement, target);
  jump.focus();
  t.mock.timers.tick(60000);
  assert.equal(jump["aria-controls"], original[2]);
  assert.equal(document.activeElement, jump);
  t.mock.timers.tick(60000);
  assert.equal(caption.hidden, true);
  assert.equal(document.activeElement, field("heading"));
  assert.deepEqual(ids(), original);
});

function trip(saved, records, conflicts) {
  const { rows } = views.reviewTrips([saved], records, [], now, 2, conflicts);
  return views.renderTrip(rows[0], now);
}

test("从本机清单挂载到重点提醒和历史卡片，旧结束点自动撤下提醒且不覆盖快照", (t) => {
  const saved = views.snapshot(
    { ...show, startsAt: "20:00", endsAt: "21:37" },
    1,
  );
  const earlier = { ...show, startsAt: "16:00", endsAt: "18:00" };
  const raw = JSON.stringify({ version: 2, trips: [saved] });
  const store = views.createTrips({ getItem: () => raw }, 2);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now.getTime() });
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(
        id,
        Object.assign(element("div"), {
          contains: () => false,
          querySelector(selector) {
            assert.equal(selector, "#trip-output-text");
            return (
              all(this).find((item) => item.id === "trip-output-text") ?? null
            );
          },
          querySelectorAll: () => [],
          // 行程重绘会按编号找上次的输出框，未生成分享卡时返回空。
          querySelector: (selector) =>
            all(nodes.get(id)).find(
              (item) => item.id && "#" + item.id === selector,
            ) ?? null,
          before() {},
          classList: { toggle() {} },
          replaceChildren() {
            this.children = [];
          },
        }),
      );
    return nodes.get(id);
  };
  const oldDocument = globalThis.document;
  globalThis.document = Object.assign(new globalThis.EventTarget(), {
    createElement: element,
    getElementById: node,
    visibilityState: "visible",
  });
  globalThis.HTMLButtonElement = class {};
  globalThis.window = Object.assign(new globalThis.EventTarget(), {
    idolTripState: { store },
    setTimeout,
    clearTimeout,
  });
  t.after(() => {
    globalThis.document = oldDocument;
    delete globalThis.window;
    delete globalThis.HTMLButtonElement;
  });
  views.mountTripReview([earlier], {
    read: () => ({ group: [] }),
    subscribe() {},
  });
  const board = node("trip-board");
  const find = (name) => all(board).find((item) => item.className === name);
  assert.equal(board.querySelector("#trip-output-text"), null);
  const warning = "时间已提前，新时段已过，请勿按原安排出发。";
  assert.ok(text(find("trip-priority")).includes(warning));
  assert.doesNotMatch(text(find("trip-priority")), /出发前先核对/u);
  assert.ok(
    all(find("trip-priority")).some((item) => item.href === "#trip-" + show.id),
  );
  assert.equal(find("trip-group").dataset.tripGroup, "ended");
  assert.ok(text(find("trip-item")).includes(warning));
  assert.match(
    text(find("trip-item")),
    /上次记录（已失效）.*20:00.*21:37.*更正后（仅供回查）.*16:00.*18:00/u,
  );
  assert.ok(!all(board).some((item) => item.dataset?.confirmTrip));
  for (const [status, label] of [
    ["cancelled", "整场已取消"],
    ["postponed", "已延期，原安排失效"],
  ]) {
    earlier.status = status;
    store.refresh();
    for (const name of ["trip-priority", "trip-item"]) {
      const content = text(find(name));
      assert.ok(content.includes(label + "，请勿按原安排出发。"));
      assert.doesNotMatch(content, /提前|新时段已过|当前安排|出发前先核对/u);
    }
    assert.doesNotMatch(
      text(find("trip-priority")),
      /16:00|18:00|20:00|21:37/u,
    );
    assert.match(text(find("trip-diff")), /原安排已失效/u);
    assert.equal(find("trip-times"), undefined);
  }
  earlier.status = "scheduled";
  store.refresh();
  t.mock.timers.tick(Date.parse("2028-02-29T13:37:00Z") - now.getTime() - 1);
  assert.ok(find("trip-priority"));
  t.mock.timers.tick(1);
  assert.equal(find("trip-priority"), undefined);
  assert.ok(!text(find("trip-item")).includes(warning));
  assert.deepEqual(store.read().trips, [saved]);
});

test("时间提前、开演待核和同日冲突在一张卡片并列，版本冲突时全部隔离", () => {
  const saved = views.snapshot({ ...show, startsAt: "21:00" }, 1);
  const other = {
    ...show,
    id: "e-other",
    startsAt: "20:00",
    title: "同日另一场",
  };
  const { rows } = views.reviewTrips(
    [saved, views.snapshot(other, 2)],
    [show, other],
    [],
    now,
    2,
  );
  const card = text(views.renderTrip(rows[0], now));
  assert.match(
    card,
    /原定时间已提前.*已到原定开演时间，结束时间未知.*前场结束时间未知.*同日另一场/u,
  );
  assert.doesNotMatch(card, /新时段已过|开演时间未知/u);
  const blocked = text(trip(saved, [show], new Set([show.id])));
  assert.match(blocked, /版本待核/u);
  assert.doesNotMatch(blocked, /原定时间已提前|19:00|21:00|饮料券|同日另一场/u);
});

test("保存后、确认后、城市与关注卡片均能读到当版说明和原定开演提示", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const old = views.snapshot(show, 1);
  for (const notes of [
    "VIP 分票档入场",
    "分批入场。普通观众 11:55。",
    show.notes,
    "生日权益包不含演出门票。",
  ]) {
    const current = { ...show, notes };
    const updated = trip(old, [current]);
    assert.ok(text(updated).includes(notes));
    for (const card of [
      trip(views.snapshot(current, 2), [current]),
      views.eventRow(current, current.date, [current]),
    ]) {
      assert.ok(text(card).includes("公开说明 · " + notes));
      assert.match(text(card), /已到原定开演时间，结束时间未知.*入场.*核实/u);
      assert.doesNotMatch(text(card), /上次记录 → 当前安排/u);
    }
  }
});

test("同版冲突、较旧主档、已撤下或主档缺失均不展示快照说明", () => {
  const current = { ...show, notes: "旧版入场要求" };
  const saved = views.snapshot(show, 2);
  for (const card of [
    trip(saved, []),
    trip(saved, [current]),
    trip(views.snapshot(show, 3), [current]),
    trip(saved, [show], new Set([show.id])),
  ]) {
    assert.doesNotMatch(text(card), /饮料券|旧版入场要求|已到原定开演时间/u);
  }
  const empty = { ...show, notes: "" };
  assert.doesNotMatch(
    text(trip(views.snapshot(empty, 2), [empty])),
    /公开说明/u,
  );
});

test("四千字和多行说明用原生折叠保留可查询的纯文本，变更与确认均不截断", () => {
  for (const notes of ["🎟".repeat(3994) + "<票>尾部！", "一\n二\n三"]) {
    const current = { ...show, notes };
    for (const card of [
      views.eventRow(current, current.date, [current]),
      trip(views.snapshot(show, 1), [current]),
      trip(views.snapshot(current, 2), [current]),
    ]) {
      const fold = all(card).find(
        (part) => part.className === "event-notes-detail",
      );
      assert.equal(fold?.tag, "details");
      assert.equal(fold.open, false);
      assert.equal(fold.children[0].tag, "summary");
      assert.ok(text(fold).includes(notes));
    }
  }
});

test("场内纠错只在首次展开生成完整的十二项，保留场次与字段", () => {
  const menu = views.correctionFields(show);
  const links = () => all(menu).filter((part) => part.tag === "a");
  assert.equal(links().length, 0);
  for (const open of [true, false, true]) {
    menu.open = open;
    menu.dispatchEvent(new Event("toggle"));
  }
  const fields = links().map((link) => {
    const url = new URL(link.href, "https://fixture.invalid/");
    assert.equal(url.pathname, "/contribute.html");
    assert.equal(url.searchParams.get("id"), show.id);
    assert.equal(url.searchParams.get("kind"), "event");
    assert.ok(link["aria-label"].includes(show.title));
    return url.searchParams.get("field");
  });
  assert.deepEqual(fields.sort(), [
    "address",
    "city",
    "date",
    "endsAt",
    "notes",
    "opensAt",
    "performers",
    "province",
    "startsAt",
    "status",
    "title",
    "venue",
  ]);
});
