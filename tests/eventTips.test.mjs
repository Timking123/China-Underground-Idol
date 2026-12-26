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
      export { correctionFields } from "./src/events/page";
    `,
  },
  loader: { ".json": "empty" },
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
          querySelectorAll: () => [],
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
