import test from "node:test";
import assert from "node:assert/strict";
import { keepReadingPlace, versionNotice } from "../src/site/reading.ts";

// 只替换 DOM 边界。同一个来源、同一演出在两个栏目内都出现，不能按链接或顺序串位。
function fixture(t) {
  class Node {
    dataset = {};
    isConnected = true;
    className = "";
    constructor(tagName) {
      this.tagName = tagName;
    }
    setAttribute(key, value) {
      this[key] = value;
    }
    getAttribute(key) {
      return this[key];
    }
    hasAttribute(key) {
      return this[key] !== undefined;
    }
    append(...nodes) {
      this.children = nodes;
    }
    addEventListener(name, fn) {
      this[name] = fn;
    }
    focus(options) {
      assert.ok(options.preventScroll);
      doc.activeElement = this;
    }
    closest(selector) {
      if (selector === "section[id]") return this.section;
      if (selector === "details") return this.detail;
      if (selector.includes(".city-event-row")) return this.row;
      if (
        selector.includes("[hidden]") &&
        this.tagName === "A" &&
        !this.detail.open
      )
        return this.detail;
    }
    querySelector(selector) {
      if (selector === "summary") return this.summary;
      if (selector.includes("data-follow-type")) return this.button;
    }
    getBoundingClientRect() {
      return { top: this.top, bottom: this.top + 130 };
    }
  }
  const doc = {
    createElement: (tag) => new Node(tag),
    getElementById: (id) => ({
      id,
      focus() {
        doc.activeElement = this;
      },
    }),
  };
  const win = {
    scrollY: 150,
    innerHeight: 650,
    refreshed: 0,
    scrollBy({ top }) {
      this.scrollY += top;
    },
    location: {
      reload() {
        win.refreshed++;
      },
    },
  };
  for (const [key, value] of Object.entries({
    document: doc,
    window: win,
    HTMLElement: Node,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const card = (id, scope, top = 110, title = "公开说明 · 查看全文") => {
    const row = new Node("LI"),
      detail = new Node("DETAILS"),
      summary = new Node("SUMMARY"),
      anchor = new Node("A");
    row.button = { dataset: { followId: id } };
    row.top = top;
    detail.summary = summary;
    detail.open = false;
    anchor.href = "https://example.invalid/same";
    summary.textContent = title;
    for (const node of [row, detail, summary, anchor])
      Object.assign(node, { section: { id: scope }, row, detail });
    return { row, detail, summary, anchor };
  };
  const root = {
    cards: [],
    contains: () => true,
    querySelectorAll(selector) {
      if (selector === "details[open]")
        return this.cards.map((c) => c.detail).filter((d) => d.open);
      if (selector === "details > summary")
        return this.cards.map((c) => c.summary);
      if (selector.includes(".city-event-row"))
        return this.cards.map((c) => c.row);
      return this.cards.flatMap((c) => [c.summary, c.anchor]);
    },
  };
  return { doc, win, root, card };
}

test("关注页重绘恢复同栏目同一场的展开、同名链接焦点和卡片相对位置", (t) => {
  const { doc, win, root, card } = fixture(t);
  const original = card("e-a", "favorites-upcoming");
  original.detail.open = true;
  root.cards = [original];
  doc.activeElement = original.anchor;
  const restore = keepReadingPlace(root, "favorites-title");
  original.row.isConnected = original.anchor.isConnected = false;
  const match = card("e-a", "favorites-upcoming", 220);
  root.cards = [
    card("e-a", "favorites-events"),
    card("e-b", "favorites-upcoming"),
    match,
  ];
  restore();
  assert.equal(doc.activeElement, match.anchor);
  assert.deepEqual(
    root.cards.map((c) => c.detail.open),
    [false, false, true],
  );
  assert.equal(win.scrollY, 260);
});

test("城市页相同说明按场次恢复，已移除的场次回到栏目而不选中另一场", (t) => {
  const { doc, root, card } = fixture(t);
  const original = card("e-a", "city-upcoming");
  root.cards = [original];
  doc.activeElement = original.summary;
  let restore = keepReadingPlace(root, "city-upcoming");
  original.summary.isConnected = false;
  const match = card("e-a", "city-upcoming");
  root.cards = [card("e-b", "city-upcoming"), match];
  restore();
  assert.equal(doc.activeElement, match.summary);
  restore = keepReadingPlace(root, "city-upcoming");
  match.summary.isConnected = false;
  root.cards.pop();
  restore();
  assert.equal(doc.activeElement.id, "city-upcoming");
});

test("多个行程折叠区按类型恢复，数量变更仍能定位原来源", (t) => {
  const { doc, root, card } = fixture(t);
  const source = card("e-a", "trips", 0, "其他出处（2）");
  source.detail.open = true;
  doc.activeElement = source.anchor;
  root.cards = [source];
  const restore = keepReadingPlace(root, "trip-title");
  source.anchor.isConnected = false;
  root.cards = [
    card("e-a", "trips", 0, "另有 2 场同日演出需核对"),
    card("e-a", "trips", 0, "其他出处（3）"),
  ];
  restore();
  assert.equal(doc.activeElement, root.cards[1].anchor);
  assert.deepEqual(
    root.cards.map((c) => c.detail.open),
    [false, true],
  );
});

test("版本提示区分全部和部分暂时隐藏，保留手动刷新且不声称已改场", (t) => {
  const { win } = fixture(t);
  for (const [hidden, expected] of [
    [1, /其中 1 场版本待核/],
    [2, /全部场次版本待核/],
  ]) {
    const notice = versionNotice(2, hidden);
    assert.equal(notice.role, "status");
    assert.match(notice.textContent, expected);
    assert.doesNotMatch(notice.textContent, /尚未收录|已更新/);
    notice.children[1].click();
  }
  assert.equal(win.refreshed, 2);
});
