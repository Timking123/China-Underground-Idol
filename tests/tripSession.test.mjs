import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { setImmediate as nextTask } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";
import {
  createPreferences,
  PREFERENCES_KEY,
} from "../src/preferences/model.ts";
import { snapshot, TRIPS_KEY } from "../src/preferences/trips.ts";

const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const { events, updatedAt } = JSON.parse(read("data/events.v1.json"));
const version = Date.parse(updatedAt);
const groupIds = [
  ...new Set(
    events.flatMap((event) =>
      event.performers.map((p) => p.groupId).filter(Boolean),
    ),
  ),
];
const target = events.find((event) => event.id === "e-weibo-5378895144029894");
const shenzhen = events.find(
  (event) => event.id === "e-weibo-5379620166701777",
);
const encode = (...trips) => JSON.stringify({ version: 2, trips });

// 只替代节点、时钟、存储和下载，以内存方式执行实际页面入口，不启用浏览器或网络。
class Element extends globalThis.EventTarget {
  children = [];
  set textContent(text) {
    this.replaceChildren(text);
  }
  get textContent() {
    return this.children.map((node) => node.textContent ?? node).join("");
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setAttribute(name, value) {
    this[name] = value;
  }
  removeAttribute(name) {
    delete this[name];
  }
  remove() {}
  click() {
    this.dispatchEvent(new Event("click"));
  }
}

async function page(
  entry,
  { calendar, favorites, favoriteRows, subscriptions, intl } = {},
) {
  const fixtures = favorites ? { "events.v1.json": favorites } : subscriptions;
  const { outputFiles, metafile } = await build({
    absWorkingDir: fileURLToPath(root),
    ...(entry === "review"
      ? {
          stdin: {
            resolveDir: fileURLToPath(root),
            contents: calendar
              ? `export {createTrips} from "./src/preferences/trips";
                 export {agendaVersions,watchAgenda} from "./src/discover/model";
                 export {mountEventsPage} from "./src/events/page";`
              : `export * from "./src/favorites/trip";
        export {mountTripReview,renderTrip} from "./src/favorites/tripView";
        export {checkedEventRecord} from "./src/city/eventPresentation";
        export {keepReadingPlace} from "./src/site/reading";
        export {bindFollowButtons,followButton,editLocal} from "./src/preferences/browser";`,
          },
        }
      : { entryPoints: [entry] }),
    ...(calendar && {
      loader: { ".json": "empty" },
      define: {
        __PUBLISHED_EVENT_CALENDAR__: "true",
        __EVENT_CALENDAR__: JSON.stringify(calendar),
      },
    }),
    ...(fixtures && {
      loader: { ".json": "empty" },
      plugins: [
        {
          name: "page-fixture",
          setup(builder) {
            builder.onLoad({ filter: /\.json$/ }, ({ path }) => {
              const data = fixtures[basename(path)];
              if (data)
                return { contents: JSON.stringify(data), loader: "json" };
            });
          },
        },
      ],
    }),
    ...(favoriteRows && {
      define: {
        __PUBLISHED_PREFERENCES__: "true",
        __PREFERENCE_INDEX__: JSON.stringify({
          group: favoriteRows.map(([id]) => id),
          event: favorites.events.map(({ id }) => id),
          city: ["武汉"],
        }),
        __INLINE_DIRECTORY__: "true",
        __DIRECTORY_ROWS__: JSON.stringify(favoriteRows),
      },
    }),
    bundle: true,
    write: false,
    format: "iife",
    globalName: "api",
    platform: "browser",
    metafile: true,
    minify: true,
    charset: "utf8",
  });
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new Element(), { id }));
    return nodes.get(id);
  };
  let raw = null;
  const localStorage = {
    getItem(key) {
      return key === TRIPS_KEY ? raw : null;
    },
    setItem(key, value) {
      assert.equal(key, TRIPS_KEY);
      raw = value;
    },
  };
  const location = new URL(
    "https://test.invalid/subscriptions.html?type=group&id=g362",
  );
  const downloads = [];
  const timer = new Map();
  let time = Date.parse("2026-12-26T02:00Z");
  const window = Object.assign(new globalThis.EventTarget(), {
    location,
    localStorage,
    scrollY: 0,
    history: {
      state: null,
      pushState() {},
      replaceState(state) {
        this.state = state;
      },
    },
    setTimeout(fn, ms) {
      timer.set(fn, ms);
      return fn;
    },
    clearTimeout(fn) {
      timer.delete(fn);
    },
  });
  const document = Object.assign(new globalThis.EventTarget(), {
    // 独立行程挂载夹具没有临时提示及风格图加载帮助，不能为缺失节点虚构元素。
    getElementById: (id) =>
      id === "trip-temporary" || id === "map-loading-help" ? null : node(id),
    querySelector: (selector) => node(selector.slice(1)),
    querySelectorAll: () => [],
    createElement: () => new Element(),
    createTextNode: (text) => text,
    body: new Element(),
  });
  const context = vm.createContext({
    ...(intl && { Intl: intl }),
    window,
    ...(favorites && { clearTimeout: window.clearTimeout }),
    document,
    HTMLElement: Element,
    HTMLButtonElement: class {},
    TextDecoder: globalThis.TextDecoder,
    location,
    TextEncoder,
    URLSearchParams,
    Blob,
    structuredClone: globalThis.structuredClone,
    URL: class extends URL {
      static createObjectURL(blob) {
        downloads.push(blob);
        return "blob:test";
      }
    },
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [time]));
      }
      static now() {
        return time;
      }
    },
    Option: class {
      constructor(label, value) {
        this.label = label;
        this.value = value;
      }
    },
  });
  if (calendar) {
    // 用合成主档手动挂载日历，模拟没有原生深复制的浏览器。
    document.readyState = "loading";
    delete context.structuredClone;
  } else if (fixtures) {
    // 待可交互的节点就绪后再手动挂载实际关注页，不加载站点目录。
    if (favorites) document.getElementById = () => null;
    window.IDOL_GROUPS_DATA = {
      schemaVersion: "idol-catalog-v1",
      archiveDate: "2026-12-25",
      groups: [],
    };
  } else if (entry !== "src/site/map.ts")
    vm.runInContext(read("assets/groups-data.js"), context);
  vm.runInContext(outputFiles[0].text, context);
  const notify = (event, side = "oldValue") => {
    const change = Object.assign(new Event("storage"), {
      storageArea: localStorage,
      key: TRIPS_KEY,
      oldValue: null,
      newValue: null,
      [side]: encode(snapshot({ ...event, status: "cancelled" }, version + 1)),
    });
    window.dispatchEvent(change);
  };
  return {
    api: context.api,
    window,
    document,
    node,
    notify,
    downloads,
    timer,
    metafile,
    advance(ms) {
      time += ms;
    },
  };
}

test("图谱等量换场、未送达通知及恢复焦点时按活动编号更新", async () => {
  const { api, window, document, node } = await page("src/site/map.ts");
  window.IDOL_MAP_DATA = { groups: groupIds.map((id) => ({ id })) };
  const other = events.find(
    (e) =>
      e.id !== target.id &&
      e.performers.some((p) => p.groupId === "g362") &&
      e.date === "2026-12-31",
  );
  const old = snapshot({ ...target, status: "postponed" });
  delete old.dataTime;
  delete old.notes;
  const initial = JSON.stringify({ version: 1, trips: [old] });
  const latest = encode(
    snapshot(target, version),
    snapshot({ ...other, status: "cancelled" }, version + 1),
  );
  const list = node("group-events-list");
  window.localStorage.setItem(TRIPS_KEY, initial);
  api.renderGroupEvents("g362");
  assert.equal(list.children.length, 1);
  assert.ok(list.children[0].children[0].href.endsWith(other.id));
  window.localStorage.setItem(TRIPS_KEY, latest);
  window.dispatchEvent(
    Object.assign(new Event("storage"), {
      key: TRIPS_KEY,
      storageArea: window.localStorage,
      oldValue: initial,
      newValue: latest,
    }),
  );
  assert.equal(list.children.length, 1);
  assert.ok(list.children[0].children[0].href.endsWith(target.id));
  const saved = list.children[0];
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(list.children[0], saved);
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(target, version + 1)));
  window.dispatchEvent(new Event("focus"));
  assert.equal(list.hidden, true);
  api.clearGroupEvents();
  assert.equal(getEventListeners(window, "focus").length, 0);
  const actual = api.getGroupActivitySummary(
    ["cancelled", "postponed", "scheduled", "scheduled", "scheduled"].map(
      (status, i) => ({ ...target, id: "e-test-" + i, status }),
    ),
    "g362",
    new Date("2026-12-25T23:00Z"),
  );
  assert.equal(actual.upcoming.length, 3);
  assert.ok(actual.upcoming.every((e) => e.status === "scheduled"));
  assert.match(actual.message, /2 场取消或延期/);
});

test("图谱 g362 切团、移除通知、清空筛选及前三项补位不依赖完整目录", async (t) => {
  const { api, window, document, node, notify, metafile, timer } =
    await page("src/site/map.ts");
  assert.ok(
    !Object.keys(metafile.inputs).some((file) =>
      /catalog\/runtime|favorites\/|groups-data/.test(file),
    ),
  );
  const { inputs } = Object.values(metafile.outputs)[0];
  t.diagnostic(
    "图谱内存包行程校验占用 " +
      inputs["src/preferences/trips.ts"].bytesInOutput +
      " 字节",
  );
  window.IDOL_MAP_DATA = { groups: groupIds.map((id) => ({ id })) };
  const list = node("group-events-list");
  const summary = node("group-events-summary");
  api.renderGroupEvents("g362");
  assert.equal(list.children.length, 2);
  assert.match(list.children[0].children[0].href, new RegExp(target.id + "$"));
  const first = list.children[0];
  notify(shenzhen);
  assert.equal(list.children[0], first);
  assert.doesNotMatch(summary.textContent, /刷新核对/);
  notify(target);
  assert.equal(list.children.length, 1);
  assert.ok(!list.textContent.includes(target.title));
  assert.match(
    summary.textContent,
    /近期收录 1 条.*1 场资料版本待核.*刷新核对/,
  );
  for (let i = 0; i < 3; i++) {
    api.renderGroupEvents("g001");
    assert.doesNotMatch(summary.textContent, /刷新核对/);
    api.renderGroupEvents("g362");
    assert.equal(list.children.length, 1);
  }
  assert.equal(getEventListeners(window, "storage").length, 1);
  assert.equal(getEventListeners(document, "visibilitychange").length, 1);
  api.clearGroupEvents();
  assert.equal(timer.size, 0);
  assert.equal(getEventListeners(document, "visibilitychange").length, 0);
  const next = events.find(
    (e) =>
      e.id !== target.id &&
      e.performers.some((p) => p.groupId === "g362") &&
      e.date === "2026-12-31",
  );
  notify(next, "newValue");
  assert.equal(list.children.length, 1);
  api.renderGroupEvents("g362");
  assert.ok(list.hidden);
  assert.match(summary.textContent, /2 场资料版本待核/);
  const shows = [1, 2, 3, 4, 5].map((n) => ({
    ...target,
    id: "e-day-" + n,
    date: "2026-12-2" + n,
  }));
  const result = api.getGroupActivitySummary(
    shows,
    "g362",
    new Date("2026-12-21T16:00Z"),
    new Set(["e-day-2"]),
  );
  assert.equal(result.upcomingCount, 3);
  assert.equal(result.hiddenCount, 1);
  assert.equal(result.total, 4);
  assert.deepEqual(
    Array.from(result.upcoming, (e) => e.id),
    ["e-day-3", "e-day-4", "e-day-5"],
  );
});

test("订阅更正按事件恢复焦点，同名换位、当前项移除和列表外焦点均有稳定结果", async () => {
  const { createFeedRevision } =
    await import("../scripts/generateSubscriptions.mjs");
  const shows = [0, 1, 2, 3, 4].map((i) => ({
    ...syntheticShow({ id: "g362", name: "测试团" }),
    id: "e-focus-" + i,
  }));
  const source = {
    schemaVersion: "idol-events-v1",
    coverage: "partial",
    updatedAt: "2026-12-25T00:01:00Z",
    events: shows.map((event) => ({ ...event, venue: "更正后的场馆" })),
  };
  const initial = createFeedRevision({
    events: { ...source, updatedAt: stamp, events: shows },
    recordedAt: stamp,
    reason: "合成初版记录",
  });
  const { state, history } = createFeedRevision({
    events: source,
    previousState: initial.state,
    previousUpdates: initial.history,
    recordedAt: source.updatedAt,
    reason: "合成更正记录",
  });
  const { window, document, node } = await page("src/subscriptions/page.ts", {
    subscriptions: {
      "events.v1.json": source,
      "feed-state.v1.json": state,
      "updates.v1.json": history,
    },
  });
  const conflict = (i) =>
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        storageArea: window.localStorage,
        key: TRIPS_KEY,
        oldValue: null,
        newValue: encode(
          snapshot(
            { ...source.events[i], status: "cancelled" },
            Date.parse(source.updatedAt) + 1,
          ),
        ),
      }),
    );
  const list = node("feed-correction-list");
  const details = node("feed-corrections");
  const links = () => list.children.map((row) => row.children[0]);
  const scrolled = [];
  const focusable = (item) => {
    item.getAttribute = (name) => item[name] ?? null;
    item.focus = () => {
      document.activeElement = item;
    };
    item.scrollIntoView = (options) => scrolled.push([item, options.block]);
    return item;
  };
  document.createElement = (tag) =>
    tag === "a" ? focusable(new Element()) : new Element();
  const heading = focusable(node("feed-selected-name"));
  const summary = focusable(new Element());
  const outside = focusable(node("feed-url"));
  details.querySelector = (selector) =>
    selector === "summary" ? summary : null;
  Object.defineProperty(list, "childElementCount", {
    get: () => list.children.length,
  });
  let moveFocus = false;
  list.contains = (item) => links().includes(item);
  list.replaceChildren = (...children) => {
    // 浏览器移除聚焦节点时会失去焦点，且指向相同场次的新节点不会自动获得焦点。
    if (list.contains(document.activeElement))
      document.activeElement = moveFocus ? outside : document.body;
    list.children = children;
  };
  node("feed-range").dispatchEvent(new Event("change"));
  assert.equal(links().length, 5);
  details.open = true;
  links()[2].focus();
  conflict(0);
  assert.equal(document.activeElement, links()[1]);
  assert.match(document.activeElement.href, /#e-focus-2$/);
  assert.deepEqual(scrolled, [[document.activeElement, "nearest"]]);
  assert.equal(details.open, true);
  conflict(0);
  assert.equal(scrolled.length, 1);
  conflict(2);
  assert.equal(document.activeElement, summary);
  assert.equal(scrolled.at(-1)[0], summary);
  outside.focus();
  conflict(1);
  assert.equal(document.activeElement, outside);
  assert.equal(scrolled.length, 2);
  // 节点移除期间另一个控件已经接手焦点，也不把它抢回来。
  moveFocus = true;
  links()[0].focus();
  conflict(3);
  assert.equal(document.activeElement, outside);
  assert.equal(scrolled.length, 2);
  moveFocus = false;
  links()[0].focus();
  conflict(4);
  assert.equal(details.hidden, true);
  assert.equal(document.activeElement, heading);
  assert.equal(heading.tabIndex, -1);
  assert.equal(scrolled.at(-1)[0], heading);
  assert.equal(node("feed-download").disabled, true);
});

test("订阅页排队移除只暂停受影响团体、城市的本地导出，其他范围仍能下载", async () => {
  const { window, node, notify, downloads } = await page(
    "src/subscriptions/page.ts",
  );
  const button = node("feed-download");
  const url = node("feed-url").value;
  assert.match(url, /g362\.ics$/);
  assert.equal(button.disabled, false);
  notify(target);
  assert.equal(button.disabled, true);
  assert.equal(node("feed-url").value, url);
  assert.match(node("feed-count").textContent, /计划场次 1 场/);
  assert.match(node("feed-mode").textContent, /版本冲突.*刷新核对/);
  button.click();
  assert.equal(downloads.length, 0);
  const select = (city) => {
    node("feed-type").value = "city";
    node("feed-range").value = city;
    node("feed-range").dispatchEvent(new Event("change"));
  };
  select("武汉");
  assert.equal(button.disabled, true);
  select("深圳");
  assert.equal(button.disabled, false);
  button.click();
  assert.equal(downloads.length, 1);
  assert.match(await downloads[0].text(), /BEGIN:VCALENDAR/);
  // 通知还没到时点击下载，也须读盘拦截；之后从往返缓存恢复仍保留已知冲突。
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(snapshot({ ...shenzhen, venue: "新场地" }, version + 1)),
  );
  button.click();
  assert.equal(button.disabled, true);
  assert.equal(downloads.length, 1);
  window.localStorage.setItem(TRIPS_KEY, encode());
  window.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  assert.equal(button.disabled, true);
  assert.match(node("feed-mode").textContent, /版本冲突/);
});

test("新版新增场次在旧订阅台账中不存在，仍按城市和参演团拦截，其他地区与固定地址不受影响", async () => {
  const { window, node, downloads } = await page("src/subscriptions/page.ts");
  const button = node("feed-download");
  const address = node("feed-url").value;
  const added = snapshot(
    { ...target, id: "e-new-only", title: "新版新增场次" },
    version + 1,
  );
  const raw = encode(added);
  window.localStorage.setItem(TRIPS_KEY, raw);
  button.click();
  assert.equal(downloads.length, 0);
  assert.equal(button.disabled, true);
  assert.equal(node("feed-url").value, address);
  assert.ok(
    node("feed-mode").children.some((el) => el.href === "favorites.html#trips"),
  );
  assert.match(node("feed-count").textContent, /计划场次 2 场/);
  window.localStorage.setItem(TRIPS_KEY, encode());
  window.dispatchEvent(
    Object.assign(new Event("storage"), {
      key: TRIPS_KEY,
      storageArea: window.localStorage,
      oldValue: raw,
      newValue: encode(),
    }),
  );
  node("feed-type").value = "city";
  for (const [city, disabled] of [
    ["武汉", true],
    ["深圳", false],
  ]) {
    node("feed-range").value = city;
    node("feed-range").dispatchEvent(new Event("change"));
    assert.equal(button.disabled, disabled);
    button.click();
  }
  assert.equal(downloads.length, 1);
  assert.doesNotMatch(await downloads[0].text(), /e-new-only/);
});

// 仅模拟行程组件使用的树关系和焦点，不把节点模拟当作浏览器验收。
test("订阅连续跨城换团后保护中间归属，切换、清空和恢复不放行，其他订阅不混入快照", async () => {
  const { window, node, downloads } = await page("src/subscriptions/page.ts");
  const button = node("feed-download");
  const select = (type, id) => {
    node("feed-type").value = type;
    node("feed-range").value = id;
    node("feed-range").dispatchEvent(new Event("change"));
    assert.ok(node("feed-url").value);
  };
  const move = (city, groupId, generation) =>
    encode(
      snapshot(
        {
          ...target,
          title: "内存行程标题",
          city,
          performers: [{ groupId, name: "同名团" }],
        },
        version + generation,
      ),
    );
  const dispatch = (oldValue, newValue) => {
    window.localStorage.setItem(TRIPS_KEY, newValue);
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: TRIPS_KEY,
        storageArea: window.localStorage,
        oldValue,
        newValue,
      }),
    );
  };
  select("city", "上海");
  const url = node("feed-url").value;
  const count = node("feed-count").textContent;
  const via = move("上海市", "g185", 1);
  const end = move("广州市", "g263", 2);
  dispatch(null, via);
  assert.equal(button.disabled, true);
  dispatch(via, end);
  assert.equal(button.disabled, true);
  assert.equal(node("feed-url").value, url);
  assert.equal(node("feed-count").textContent, count);
  assert.doesNotMatch(node("feed-correction-list").textContent, /内存行程标题/);
  dispatch(end, encode());
  window.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  for (const [type, ids] of [
    ["city", ["武汉", "上海", "广州"]],
    ["group", ["g362", "g185", "g263"]],
  ]) {
    for (const id of ids) {
      select(type, id);
      assert.equal(button.disabled, true, id);
      assert.match(node("feed-mode").textContent, /有 1 场.*版本冲突/);
      button.click();
    }
  }
  assert.equal(downloads.length, 0);
  for (const [type, id] of [
    ["city", "深圳"],
    ["group", "g190"],
  ]) {
    select(type, id);
    assert.equal(button.disabled, false);
    button.click();
    assert.doesNotMatch(await downloads.at(-1).text(), /内存行程标题/);
  }
  assert.equal(downloads.length, 2);
});

test("订阅范围满额后重复通知不误报，溢出提示保持可操作并只影响该范围", async () => {
  const { window, node, downloads } = await page("src/subscriptions/page.ts");
  const write = (entries) => {
    window.localStorage.setItem(TRIPS_KEY, encode(...entries));
    window.dispatchEvent(
      Object.assign(new Event("pageshow"), { persisted: true }),
    );
  };
  const row = (n) =>
    snapshot(
      {
        ...target,
        id: "e-cap-" + n,
        city: null,
        performers: [{ groupId: "g362", name: "测试团" }],
      },
      version + 1,
    );
  write(Array.from({ length: 500 }, (_, i) => row(i)));
  write([row(1)]);
  assert.match(node("feed-mode").textContent, /有 500 场/);
  write([row(500)]);
  assert.match(node("feed-mode").textContent, /至少 500 场.*刷新核对/);
  node("feed-download").click();
  assert.equal(downloads.length, 0);
  node("feed-range").value = "g185";
  node("feed-range").dispatchEvent(new Event("change"));
  assert.equal(node("feed-download").disabled, false);
  node("feed-download").click();
  assert.equal(downloads.length, 1);
});

async function reviewPage(options = {}) {
  const env = await page(
    options.favorites ? "src/favorites/page.ts" : "review",
    options,
  );
  const { document, node } = env;
  class Part extends Element {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
    }
    classList = { add() {}, toggle() {} };
    dataset = {};
    style = {};
    append(...nodes) {
      for (const child of nodes)
        if (child instanceof Part) child.parentElement = this;
      super.append(...nodes);
    }
    prepend(child) {
      if (child instanceof Part) child.parentElement = this;
      this.children.unshift(child);
    }
    get childElementCount() {
      return this.children.filter((child) => child instanceof Part).length;
    }
    getAttribute(name) {
      if (name === "data-trip-id") return this.dataset.tripId ?? null;
      if (name === "data-confirm-trip") return this.dataset.confirmTrip ?? null;
      if (name === "data-upgrade-trip") return this.dataset.upgradeTrip ?? null;
      return this[name] ?? null;
    }
    hasAttribute(name) {
      return this.getAttribute(name) !== null;
    }
    get isConnected() {
      return board.contains(this);
    }
    focus() {
      this.focusCount = (this.focusCount ?? 0) + 1;
      document.activeElement = this;
    }
    closest(selector) {
      if (selector.includes(".trip-item")) selector = ".trip-item";
      const matches = selector.startsWith(".")
        ? this.className === selector.slice(1)
        : selector.startsWith("#")
          ? this.id === selector.slice(1)
          : this.tagName === selector.toUpperCase();
      return matches ? this : (this.parentElement?.closest(selector) ?? null);
    }
    all() {
      return [
        this,
        ...this.children.flatMap((el) => (el instanceof Part ? el.all() : [])),
      ];
    }
    contains(el) {
      return this.all().includes(el);
    }
    querySelectorAll(selector) {
      return this.all().filter((item) =>
        selector.split(",").some((token) => {
          if (token.startsWith("#")) return item.id === token.slice(1);
          if (token.startsWith(".")) return item.className === token.slice(1);
          if (token === "details > summary")
            return (
              item.tagName === "SUMMARY" &&
              item.parentElement?.tagName === "DETAILS"
            );
          if (token === "details[open]")
            return item.tagName === "DETAILS" && item.open;
          if (token === "button[data-trip-id]") return !!item.dataset.tripId;
          if (token === "a[href]") return item.tagName === "A" && item.href;
          return item.tagName === token.toUpperCase();
        }),
      );
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0];
    }
  }
  document.createElement = (tag) => new Part(tag);
  const board = new Part("div");
  board.id = "trip-board";
  document.getElementById = (id) =>
    id === "trip-temporary"
      ? null
      : (board.all().find((el) => el.id === id) ?? node(id));
  node("trip-storage").classList = { toggle() {} };
  node("trip-backup-status").before = (preview) => {
    node("trip-backup-status").previous = preview;
  };
  return {
    ...env,
    board,
    preferences: { read: () => ({ group: [] }), subscribe() {} },
  };
}

const stamp = "2026-12-25T00:00:00Z";
function syntheticShow({ id, name }) {
  return {
    id: "e-case-" + id,
    title: "合成演出" + id,
    date: "2026-12-27",
    city: "武汉",
    province: null,
    venue: null,
    address: null,
    startsAt: null,
    endsAt: null,
    opensAt: null,
    performers: [{ groupId: id, name }],
    status: "scheduled",
    notes: "",
    poster: null,
    sources: [
      {
        url: "https://example.invalid/fixture",
        kind: "official",
        label: "合成来源",
        publisher: "测试",
        observedAt: stamp,
      },
    ],
  };
}

async function mountedFavorites(empty = false, { favoriteRows, prepare } = {}) {
  const show = syntheticShow({ id: "focus", name: "合成团" });
  show.performers[0].groupId = favoriteRows?.[0]?.[0] ?? null;
  const env = await reviewPage({
    favoriteRows,
    favorites: {
      schemaVersion: "idol-events-v1",
      updatedAt: stamp,
      coverage: "partial",
      events: [show],
    },
  });
  const { api, window, document } = env;
  const root = document.createElement("div");
  const get = document.getElementById;
  document.getElementById = (id) =>
    id === "favorites-content" ? root : get(id);
  const original = encode(snapshot(show, Date.parse(stamp)));
  if (!empty) {
    window.idolPreferences = {
      read: () => ({
        group: [],
        city: ["武汉"],
        event: [],
        storage: "persistent",
      }),
      subscribe: () => () => {},
    };
    window.localStorage.setItem(TRIPS_KEY, original);
  }
  prepare?.(env, original);
  api.mountFavoritesPage();
  if (prepare) await nextTask();
  return { ...env, root, show, original, store: window.idolTripState?.store };
}

const favoriteRows = [
  ["g901", "合成团", "武汉", "有活动记录", null],
  ["g902", "同名历史团", null, "已停止活动", null],
];

test("我的首开隔离旧网页目录，保留历史关注及行程，缓存返回时补读遗漏的变更", async () => {
  const preferences = (group) =>
    JSON.stringify({
      version: 1,
      group,
      city: [],
      event: [],
      activeCity: null,
    });
  let saved = preferences(["g902", "g901", "g999"]);
  const { window, root, board, timer } = await mountedFavorites(true, {
    favoriteRows,
    prepare({ window }, original) {
      Object.defineProperty(window, "IDOL_GROUPS_DATA", {
        get() {
          throw new Error("不应读取旧网页的目录");
        },
      });
      const disk = window.localStorage;
      disk.setItem(TRIPS_KEY, original);
      const read = disk.getItem;
      const write = disk.setItem;
      disk.getItem = (key) => (key === PREFERENCES_KEY ? saved : read(key));
      disk.setItem = (key, raw) => {
        if (key === PREFERENCES_KEY) saved = raw;
        else write(key, raw);
      };
    },
  });
  assert.match(root.textContent, /同名历史团城市待核实 · 已停止活动/u);
  assert.match(root.textContent, /合成团武汉 · 有活动记录/u);
  assert.match(root.textContent, /合成演出focus/u);
  assert.match(board.textContent, /合成演出focus/u);
  assert.match(root.textContent, /档案暂不可用 · g999/u);
  const store = window.idolPreferences;
  assert.ok(store.toggle("group", "g999", false).ok);
  assert.equal(store.toggle("group", "g999", true).ok, false);
  assert.deepEqual(JSON.parse(saved).group, ["g902", "g901"]);
  const timers = timer.size;
  saved = preferences(["g902"]);
  window.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  assert.doesNotMatch(root.textContent, /合成演出focus|合成团武汉/u);
  assert.match(root.textContent, /同名历史团/u);
  assert.match(board.textContent, /合成演出focus/u);
  assert.equal(timer.size, timers);
});

test("我的不依赖全目录即可暂存关注，超限旧关注不被覆盖", async () => {
  const oversized = JSON.stringify({
    version: 1,
    group: Array.from({ length: 501 }, (_, i) => "g" + (1000 + i)),
    city: [],
    event: [],
    activeCity: null,
  });
  for (const mode of ["memory", "protected"]) {
    let writes = 0;
    const { window, root, store } = await mountedFavorites(true, {
      favoriteRows,
      prepare({ window }) {
        delete window.IDOL_GROUPS_DATA;
        if (mode === "memory") {
          Object.defineProperty(window, "localStorage", {
            get() {
              throw new Error("拒绝存储");
            },
          });
        } else {
          window.localStorage.getItem = (key) =>
            key === PREFERENCES_KEY ? oversized : null;
          window.localStorage.setItem = () => writes++;
        }
      },
    });
    assert.equal(window.idolPreferences.read().storage, mode);
    assert.ok(window.idolPreferences.toggle("group", "g901").ok);
    assert.match(root.textContent, /合成团武汉/u);
    assert.equal(store.read().trips.length, 0);
    assert.equal(writes, 0);
  }
});

test("独立开发的我的仅加载一次本地目录，加载失败仍保留原关注和行程", async () => {
  for (const valid of [true, false]) {
    const requests = [];
    const { root, board, node } = await mountedFavorites(true, {
      prepare({ document, window }, original) {
        const catalog = window.IDOL_GROUPS_DATA;
        delete window.IDOL_GROUPS_DATA;
        const query = document.querySelector;
        document.querySelector = (selector) =>
          selector.startsWith("script[") ? null : query(selector);
        document.head = {
          append(script) {
            requests.push(script.src);
            if (valid) window.IDOL_GROUPS_DATA = catalog;
            script[valid ? "onload" : "onerror"]();
          },
        };
        window.localStorage.setItem(TRIPS_KEY, original);
        const read = window.localStorage.getItem;
        window.localStorage.getItem = (key) =>
          key === PREFERENCES_KEY
            ? JSON.stringify({
                version: 1,
                group: [],
                city: ["武汉"],
                event: [],
                activeCity: null,
              })
            : read(key);
      },
    });
    assert.deepEqual(requests, ["assets/groups-data.js"]);
    assert.equal(node("trip-import").disabled, !valid);
    assert.match(board.textContent, /合成演出focus/u);
    assert.match(
      root.textContent,
      valid ? /合成演出focus/u : /原有关注仍保留/u,
    );
  }
});

test("旧网页的本地目录尚未就绪时独立脚本等待原请求，不重复加载", async () => {
  let catalog;
  const { window, board } = await mountedFavorites(true, {
    prepare({ window, document }, original) {
      catalog = window.IDOL_GROUPS_DATA;
      delete window.IDOL_GROUPS_DATA;
      document.readyState = "interactive";
      const query = document.querySelector;
      document.querySelector = (selector) =>
        selector === 'script[src="assets/groups-data.js"]'
          ? new Element()
          : query(selector);
      window.localStorage.setItem(TRIPS_KEY, original);
    },
  });
  assert.equal(window.idolPreferences, undefined);
  assert.equal(window.idolTripState, undefined);
  window.IDOL_GROUPS_DATA = catalog;
  window.dispatchEvent(new Event("load"));
  assert.match(board.textContent, /合成演出focus/u);
});

test("空关注跨午夜保留入口，仍同步排队行程和首个跨页关注", async () => {
  const { window, root, board, original, timer, advance } =
    await mountedFavorites(true);
  const empty = root.children[0];
  assert.match(empty.textContent, /还没有关注/);
  assert.equal(timer.size, 1);
  const [[tick, delay]] = timer;
  assert.equal(delay, 14 * 3600000);
  window.localStorage.setItem(TRIPS_KEY, original);
  advance(delay);
  tick();
  assert.match(board.textContent, /合成演出/);
  assert.ok(root.children[0] === empty);
  const read = window.localStorage.getItem;
  window.localStorage.getItem = (key) =>
    key === PREFERENCES_KEY
      ? JSON.stringify({
          version: 1,
          city: ["武汉"],
          group: [],
          event: [],
          activeCity: null,
        })
      : read(key);
  window.dispatchEvent(
    Object.assign(new Event("storage"), { key: PREFERENCES_KEY }),
  );
  assert.match(root.textContent, /合成演出/);
  assert.equal(timer.size, 1);
});

test("行程与关注共用完整主档核验，换版、缺场和独立入口隔离", async () => {
  const { api, window, preferences, board } = await reviewPage();
  const { records } = JSON.parse(read("data/event-verifications.v1.json"));
  const show = events.find((e) => e.id === records[0].eventId);
  const other = events.find((e) => e.id === records[1].eventId);
  let ids = 0;
  let reads = 0;
  // 未展示场次的标题只在核验整份资料时读取，可以识别两个入口各验一遍的退化。
  const source = events.map((event) =>
    event === other
      ? {
          ...event,
          get id() {
            ids++;
            return event.id;
          },
          get title() {
            reads++;
            return event.title;
          },
        }
      : event,
  );
  api.mountTripReview(source, preferences);
  assert.equal(ids, 0);
  assert.equal(reads, 0);
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(show, version)));
  api.getTripStore().refresh();
  assert.match(board.textContent, /最近检查/);
  const once = reads;
  assert.ok(once > 0);
  assert.equal(api.checkedEventRecord(show, source)?.eventId, show.id);
  assert.equal(reads, once);
  const changed = source.map((e) =>
    e === show ? { ...e, title: "合成改名" } : e,
  );
  assert.equal(api.checkedEventRecord(show, changed), undefined);
  assert.equal(api.checkedEventRecord(show, [show]), undefined);
  const catalog = window.IDOL_GROUPS_DATA;
  delete window.IDOL_GROUPS_DATA;
  assert.equal(api.checkedEventRecord(show), undefined);
  window.IDOL_GROUPS_DATA = catalog;
  assert.equal(api.checkedEventRecord(show, []), undefined);
  assert.equal(api.checkedEventRecord(show)?.eventId, show.id);
  assert.equal(api.checkedEventRecord(show, source)?.eventId, show.id);
});

test("最后一场已从其他页面移除时不下载空备份，重新加入后仍可导出", async () => {
  const { window, node, downloads, original } = await mountedFavorites();
  const button = node("trip-export");
  const feedback = node("trip-backup-status");
  let shown = 0;
  feedback.scrollIntoView = () => shown++;
  assert.equal(button.disabled, false);
  // 模拟盘面已更新，storage 通知仍排队，旧页上的按钮仍可点击。
  window.localStorage.setItem(TRIPS_KEY, encode());
  button.click();
  assert.equal(downloads.length, 0);
  assert.equal(button.disabled, true);
  assert.equal(node("trip-count").textContent, "0 场");
  assert.match(feedback.textContent, /清单.*空.*未下载/);
  assert.equal(shown, 1);
  window.localStorage.setItem(TRIPS_KEY, original);
  window.dispatchEvent(new Event("focus"));
  assert.equal(button.disabled, false);
  assert.equal(feedback.textContent, "");
  // 本次已取到可恢复的内容，下载器若二次读盘就会收到下一次移除的空清单。
  let reads = 0;
  window.localStorage.getItem = (key) =>
    key === TRIPS_KEY ? (++reads === 1 ? original : encode()) : null;
  button.click();
  assert.equal(reads, 1);
  assert.equal(downloads.length, 1);
  assert.equal(await downloads[0].text(), original);
});

test("清单失效时导出仍保留本页副本，不把读盘失败当成清空", async () => {
  for (const mode of ["protected", "memory"]) {
    const { window, document, store, node, downloads, original } =
      await mountedFavorites();
    document.querySelector("body > .site-nav").after = () => {};
    const disk = window.localStorage;
    const read = disk.getItem;
    if (mode === "protected") disk.setItem(TRIPS_KEY, "{");
    else
      disk.getItem = () => {
        throw new Error("拒绝读取");
      };
    node("trip-export").click();
    assert.equal(store.mode(), mode);
    assert.equal(await downloads[0].text(), original);
    assert.equal(read(TRIPS_KEY), mode === "protected" ? "{" : original);
    disk.getItem = read;
    disk.setItem(TRIPS_KEY, encode());
    node("trip-export").click();
    assert.equal(await downloads[1].text(), original);
    assert.equal(node("trip-backup-status").textContent, "");
  }
});

test("关注页焦点和前台恢复与备份均核对盘面，迟到的重复通知不重绘", async () => {
  const {
    window,
    document,
    node,
    board,
    downloads,
    root,
    show,
    original,
    store,
  } = await mountedFavorites();
  const moved = encode(
    snapshot({ ...show, city: "上海" }, Date.parse(stamp) + 1),
  );
  assert.match(root.textContent, /合成演出/);
  assert.doesNotMatch(board.textContent, /版本待核/);
  const changes = [];
  store.subscribe(() => changes.push(store.read().trips[0]?.city));
  const dispatch = (oldValue, newValue) =>
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: TRIPS_KEY,
        storageArea: window.localStorage,
        oldValue,
        newValue,
      }),
    );
  window.localStorage.setItem(TRIPS_KEY, moved);
  window.dispatchEvent(new Event("focus"));
  assert.match(root.textContent, /版本待核/);
  assert.match(board.textContent, /版本待核/);
  assert.deepEqual(changes, ["上海"]);
  const row = board.children[0];
  const upcoming = root.children[0];
  for (let i = 0; i < 3; i++) {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    dispatch(original, moved);
  }
  assert.deepEqual(changes, ["上海"]);
  assert.equal(row, board.children[0]);
  assert.equal(upcoming, root.children[0]);
  document.visibilityState = "hidden";
  window.localStorage.setItem(TRIPS_KEY, encode());
  document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(changes, ["上海"]);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(node("trip-export").disabled, true);
  assert.match(board.textContent, /下次来这里核对/);
  assert.match(root.textContent, /版本待核/);
  dispatch(moved, encode());
  assert.deepEqual(changes, ["上海", undefined]);

  // 后台若已收到存储通知，恢复可见和随后聚焦都不能重复更新。
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  window.localStorage.setItem(TRIPS_KEY, moved);
  dispatch(encode(), moved);
  assert.equal(node("trip-export").disabled, false);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  assert.deepEqual(changes, ["上海", undefined, "上海"]);
  const latest = encode(
    snapshot({ ...show, city: "广州" }, Date.parse(stamp) + 2),
  );
  window.localStorage.setItem(TRIPS_KEY, latest);
  node("trip-export").click();
  assert.equal(await downloads[0].text(), latest);
  dispatch(moved, latest);
  assert.deepEqual(changes, ["上海", undefined, "上海", "广州"]);
});

test("无 structuredClone 时首屏可核对；旧页先移除再下载，未派送通知也保护新旧归属", async () => {
  const at = new Date("2026-12-26T02:00:00Z");
  const groups = ["g001", "g173", "g003"].map((id) => ({
    id,
    name: "合成团" + id,
  }));
  const shows = groups.map(syntheticShow);
  const { api, window, board, document, downloads } = await reviewPage({
    calendar: {
      initializedAt: stamp,
      active: shows.map(({ id }) => [id, 0, stamp, stamp]),
      history: [],
    },
  });
  const store = api.createTrips(window.localStorage, Date.parse(stamp));
  window.idolTripState = { store, bindings: new WeakMap() };
  window.idolPreferences = {
    read: () => ({ storage: "persistent" }),
    subscribe: () => () => {},
  };
  let refreshes = 0;
  const area = { groupId: "g173" };
  const stop = api.watchAgenda(store, [shows[1]], area, () => refreshes++);
  assert.equal(api.agendaVersions(store, [], area, at).incoming, false);
  assert.equal(store.read().trips.length, 0);
  assert.ok(store.add(shows[0], at).ok);
  const nodes = new Map([["events-app", board]]);
  document.getElementById = (id) => {
    if (id.startsWith("e-")) return null;
    if (!nodes.has(id)) nodes.set(id, document.createElement("div"));
    return nodes.get(id);
  };
  const field = (id) => document.getElementById("events-" + id);
  field("filters").querySelector = () => document.createElement("button");
  field("group").options = [];
  field("to").setCustomValidity = () => {};
  board.append(field("linked"), field("list"));
  window.location.href =
    "https://example.invalid/events.html?group=g173#" + shows[0].id;
  api.mountEventsPage({ events: shows, updatedAt: stamp }, groups, at);
  // 旧深链首开尚未触发滚动时，也要保留当前筛选和位置。
  const view = window.history.state.eventsView;
  assert.equal(view.url, window.location.href);
  assert.equal(view.y, 0);
  assert.equal(view.period, "upcoming");
  const button = field("export");
  assert.equal(button.disabled, false);
  assert.equal(field("linked").hidden, false);
  const remove = board
    .querySelectorAll("button[data-trip-id]")
    .find((node) => node.dataset.tripId === shows[0].id);
  assert.equal(remove.getAttribute("aria-pressed"), "true");
  remove.after = () => {};
  const moved = snapshot(
    {
      ...shows[0],
      city: "上海市",
      performers: shows[1].performers,
    },
    Date.parse(stamp) + 1,
  );
  // 仅改盘面，不触发 storage。走真实移除按钮、守卫回调及导出处理器。
  window.localStorage.setItem(TRIPS_KEY, encode(moved));
  remove.click();
  assert.equal(window.localStorage.getItem(TRIPS_KEY), encode());
  assert.equal(refreshes, 1);
  assert.equal(api.agendaVersions(store, [shows[1]], area, at).incoming, true);
  assert.equal(
    api.agendaVersions(store, [], { city: "上海" }, at).incoming,
    true,
  );
  assert.equal(
    api.agendaVersions(store, [], { city: "深圳" }, at).incoming,
    false,
  );
  assert.equal(field("list").children.length, 1);
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(downloads.length, 0);
  const select = (group) => {
    window.location.search = "?group=" + group;
    window.dispatchEvent(new Event("popstate"));
  };
  select("g001");
  assert.match(field("result-status").textContent, /版本冲突/);
  assert.equal(button.disabled, true);
  select("g003");
  assert.equal(button.disabled, false);
  button.click();
  assert.equal(downloads.length, 1);
  assert.deepEqual((await downloads[0].text()).match(/^UID:.+$/gmu), [
    "UID:e-case-g003@idol-events.local",
  ]);
  stop();
});

test("行程组件只注册一份原结束时钟，撤下提醒后继续复核排队通知", async () => {
  const { api, window, notify, timer, advance, board, preferences } =
    await reviewPage();
  const past = events.find(
    (event) => event.date < "2026-12-26" && event.status === "scheduled",
  );
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(
      snapshot(
        {
          ...past,
          date: "2026-12-26",
          opensAt: null,
          startsAt: "10:00",
          endsAt: "10:01",
        },
        version - 1,
      ),
    ),
  );
  const store = api.getTripStore();
  assert.equal(timer.size, 0);
  api.mountTripReview(events, preferences);
  assert.match(board.textContent, /请勿按原安排出发/);
  assert.equal(timer.size, 1);
  const [[callback, delay]] = timer;
  assert.equal(delay, 60000);
  advance(delay);
  callback();
  assert.doesNotMatch(board.textContent, /请勿按原安排出发/);
  assert.equal(timer.size, 0);
  let changed = 0;
  const stop = api.watchStaleTrips(events, () => changed++);
  window.localStorage.setItem(TRIPS_KEY, encode());
  notify(target, "newValue");
  notify(target);
  assert.equal(changed, 1);
  assert.deepEqual([...api.staleTripIds(events)], [target.id]);
  assert.equal(store.backup(), encode());
  assert.equal(
    store.restore(encode(snapshot(target, version)), new Set([target.id])).ok,
    false,
  );
  stop();
});

test("旧版延期备份可显式保留，在主档原文复核后升级，同版订阅恢复下载", async () => {
  const { api, node, board, window, preferences } = await reviewPage();
  const old = snapshot({ ...target, date: "2026-12-01", status: "postponed" });
  delete old.dataTime;
  delete old.notes;
  const raw = JSON.stringify({ version: 1, trips: [old] });
  api.mountTripReview([target], preferences);
  node("trip-status").scrollIntoView = () => {};
  const input = node("trip-import");
  input.focus = () => {};
  const bytes = new TextEncoder().encode(raw);
  input.files = [
    { size: bytes.length, arrayBuffer: () => Promise.resolve(bytes.buffer) },
  ];
  input.dispatchEvent(new Event("change"));
  await nextTask();
  const preview = node("trip-backup-status").previous;
  preview
    .querySelectorAll("button")
    .find((button) => button.dataset.tripRestore === "legacy")
    .click();
  assert.deepEqual(JSON.parse(api.getTripStore().backup()), JSON.parse(raw));
  assert.match(board.textContent, /核对重新定档的公告/);
  assert.ok(!board.all().some((el) => el.dataset.confirmTrip));
  const feed = await page("src/subscriptions/page.ts");
  const receive = (oldValue, newValue) => {
    feed.window.localStorage.setItem(TRIPS_KEY, newValue);
    feed.window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: TRIPS_KEY,
        storageArea: feed.window.localStorage,
        oldValue,
        newValue,
      }),
    );
  };
  receive(null, raw);
  assert.equal(feed.node("feed-download").disabled, true);
  board
    .all()
    .find((el) => el.dataset.upgradeTrip === target.id)
    .click();
  const updated = window.localStorage.getItem(TRIPS_KEY);
  assert.deepEqual(JSON.parse(updated).trips, [snapshot(target, version)]);
  assert.doesNotMatch(board.textContent, /旧版延期记录/);
  receive(raw, updated);
  assert.equal(feed.node("feed-download").disabled, false);
  feed.node("feed-download").click();
  assert.equal(feed.downloads.length, 1);
});

test("旧版延期核对时跨过开演点，外层复位不抢升级焦点，按钮失效则回到本场", async () => {
  const { api, window, board, preferences, document, advance } =
    await reviewPage();
  const shows = ["e-rebook-a", "e-rebook-b"].map((id) => ({
    ...target,
    id,
    date: "2026-12-26",
    opensAt: null,
    startsAt: "10:01",
    endsAt: null,
  }));
  const trips = shows.map((show) => {
    const old = snapshot({ ...show, date: "2026-12-01", status: "postponed" });
    delete old.dataTime;
    delete old.notes;
    return old;
  });
  window.localStorage.setItem(TRIPS_KEY, JSON.stringify({ version: 1, trips }));
  api.mountTripReview(shows, preferences);
  const current = () =>
    board.all().find((item) => item.dataset.upgradeTrip === shows[1].id);
  const before = current();
  before.closest("details").open = true;
  before.focus();
  const restore = api.keepReadingPlace(board, "trip-title");
  const restoreWithoutInnerFocus = api.keepReadingPlace(board, "trip-title");
  advance(60000);
  api.getTripStore().refresh();
  const after = current();
  assert.notEqual(after, before);
  assert.equal(document.activeElement, after);
  restore();
  assert.equal(document.activeElement, after);
  assert.equal(after.focusCount, 1);
  assert.ok(after["aria-label"].includes(after.textContent));
  document.activeElement = null;
  after.closest("details").open = false;
  restoreWithoutInnerFocus();
  assert.equal(document.activeElement, after);
  assert.equal(after.closest("details").open, true);
  const expire = api.keepReadingPlace(board, "trip-title");
  advance(86400000);
  api.getTripStore().refresh();
  expire();
  assert.equal(current(), undefined);
  assert.equal(document.activeElement.id, "trip-" + shows[1].id);
});

test("原定日期已过时，取消与延期都保留确认按钮，普通历史安排不开放确认", async () => {
  for (const status of ["postponed", "cancelled", "scheduled"]) {
    const { api, board, window, preferences } = await reviewPage();
    const past = { ...target, date: "2026-12-10" };
    window.localStorage.setItem(TRIPS_KEY, encode(snapshot(past, version - 1)));
    api.mountTripReview([{ ...past, status, venue: "合成馆" }], preferences);
    const confirm = board.all().find((el) => el.dataset.confirmTrip);
    assert.equal(!!confirm, status !== "scheduled");
    if (confirm) {
      confirm.click();
      assert.equal(api.getTripStore().read().trips[0].status, status);
      assert.equal(
        board.all().some((el) => el.dataset.confirmTrip),
        false,
      );
    }
  }
});

test("恢复控件预览和实际写入都隔离新版冲突，保留未收录快照", async () => {
  const { api, node, preferences, window } = await reviewPage();
  const newer = snapshot({ ...target, status: "cancelled" }, version + 1);
  const safe = snapshot(shenzhen, version);
  const unknown = { ...newer, id: "e-unknown" };
  api.mountTripReview([target, shenzhen], preferences);
  const input = node("trip-import");
  input.focus = () => {};
  const preview = node("trip-backup-status").previous;
  const choose = async (raw) => {
    const bytes = new TextEncoder().encode(raw);
    input.files = [
      { size: bytes.length, arrayBuffer: () => Promise.resolve(bytes.buffer) },
    ];
    input.dispatchEvent(new Event("change"));
    // 文件来自测试宿主，读取回调在独立页面上下文中继续执行。
    await nextTask();
    assert.equal(node("trip-backup-status").textContent, "");
  };
  await choose(encode(newer));
  assert.match(preview.textContent, /可核对 0 场.*1 场版本冲突/);
  assert.deepEqual(
    preview
      .querySelectorAll("button")
      .map((button) => button.dataset.tripRestore),
    ["cancel"],
  );
  assert.equal(window.localStorage.getItem(TRIPS_KEY), null);
  await choose(encode(newer, safe, unknown));
  assert.match(preview.textContent, /可核对 1 场.*未收录 1 场.*1 场版本冲突/);
  preview
    .querySelectorAll("button")
    .find((button) => button.dataset.tripRestore === "all")
    .click();
  assert.deepEqual(JSON.parse(window.localStorage.getItem(TRIPS_KEY)).trips, [
    safe,
    unknown,
  ]);
  assert.match(
    node("trip-backup-status").textContent,
    /已恢复 2 场.*1 场因版本冲突未恢复/,
  );
});

test("时钟重绘保留多卡独立展开、同网址出处链接和冲突摘要焦点，不相关刷新复用原节点", async () => {
  const { api, window, document, advance, board, preferences } =
    await reviewPage();
  const shows = [1, 2, 3].map((n) => ({
    ...target,
    id: "e-focus-" + n,
    startsAt: "10:01",
    opensAt: null,
    endsAt: n === 3 ? null : "11:00",
    notes: "公开说明".repeat(25),
    sources: [
      { kind: "official", label: "主办方", url: "https://test.invalid/main" },
      { kind: "venue", label: "场馆", url: "https://test.invalid/venue" },
    ],
  }));
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(...shows.map((event) => snapshot(event, version))),
  );
  api.mountTripReview(shows, preferences);
  const card = (id) => document.getElementById("trip-e-focus-" + id);
  const sections = (id) => card(id).querySelectorAll("details");
  const fold = (id, type) =>
    sections(id).find((el) => el.dataset.tripSection === type);
  assert.equal(sections(2).length, 3);
  for (const section of sections(2)) section.open = true;
  fold(1, "sources").open = true;
  const link = () => fold(2, "sources").querySelector("a[href]");
  const original = link();
  original.focus();
  const store = api.getTripStore();
  store.refresh();
  assert.equal(link(), original);
  advance(60000);
  store.refresh();
  assert.notEqual(link(), original);
  assert.equal(document.activeElement, link());
  assert.equal(sections(2).filter((el) => el.open).length, 3);
  assert.equal(sections(1).filter((el) => el.open).length, 1);
  assert.match(board.textContent, /已到原定开演时间/);
  fold(2, "conflicts").querySelector("summary").focus();
  store.add({ ...target, id: "e-extra" }, new Date("2026-12-26T02:00Z"));
  assert.equal(
    document.activeElement,
    fold(2, "conflicts").querySelector("summary"),
  );
  store.remove(shows[2].id);
  assert.equal(document.activeElement, card(2));
});

test("统一加入入口在开演点拦截排队的点击，保留未知时刻、已存行程的改场复核与移除", async () => {
  const { api, document, window, advance } = await reviewPage();
  const root = document.createElement("section");
  document.querySelectorAll = (selector) => root.querySelectorAll(selector);
  const show = (id, startsAt, endsAt) => ({
    ...syntheticShow({ id, name: "测试团" }),
    date: "2026-12-26",
    startsAt,
    endsAt,
  });
  const changed = { ...show("g362", "10:01", "10:02"), venue: "改后场馆" };
  const shows = [
    show("g032", "10:01", "10:02"),
    show("g173", "10:01", null),
    changed,
    show("g185", null, "10:02"),
    show("g409", null, null),
  ];
  const raw = encode(snapshot({ ...changed, venue: "原场馆" }, version - 1));
  window.localStorage.setItem(TRIPS_KEY, raw);
  const buttons = shows.map((show) => {
    const button = document.createElement("button");
    button.dataset.tripId = show.id;
    button.after = (note) => {
      button.note = note;
    };
    root.append(button);
    return button;
  });
  const mount = () => api.mountTripButtons(root, shows);
  advance(59999);
  mount();
  assert.ok(buttons.every((button) => !button.disabled && !button.hidden));
  const [known, noEnd, saved, noStart, neither] = buttons;
  const store = api.getTripStore();
  assert.ok(store.has(changed.id));
  advance(1);
  // 暂不派送时钟通知，让用户点击先于页面重绘到达。
  for (const button of [known, noEnd]) {
    button.click();
    assert.match(button.note.textContent, /已到原定开演时间/);
    assert.ok(button.disabled && button.hidden);
  }
  assert.equal(window.localStorage.getItem(TRIPS_KEY), raw);
  mount();
  assert.ok(!saved.disabled && !saved.hidden);
  assert.ok(store.confirm(store.read().trips[0], changed).ok);
  assert.equal(store.read().trips[0].venue, "改后场馆");
  saved.click();
  assert.ok(saved.hidden && !store.has(changed.id));
  assert.ok(!noStart.hidden && !neither.hidden);
  advance(60000);
  mount();
  assert.ok(noStart.hidden && !neither.hidden);
  neither.click();
  assert.ok(store.has(shows[4].id));
});

test("关注和行程辅助名包含可见操作，原文核验时间与最近检查分别标注", async () => {
  let created = 0;
  const intl = {
    DateTimeFormat: class extends Intl.DateTimeFormat {
      constructor(locale, options) {
        super(locale, options);
        created++;
        assert.equal(locale, "zh-CN");
        assert.equal(options.timeZone, "Asia/Shanghai");
        assert.equal(options.hour12, false);
      }
    },
  };
  const { api, document, window } = await reviewPage({ intl });
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(target, version)));
  const action = document.createElement("button");
  action.dataset.tripId = target.id;
  api.mountTripButtons({ querySelectorAll: () => [action] }, [target]);
  const follow = api.followButton("event", target.id, target.title);
  window.idolPreferences = {
    has: () => true,
    read: () => ({ storage: "persistent" }),
    subscribe() {},
  };
  api.bindFollowButtons({ querySelectorAll: () => [follow] });
  for (const button of [action, follow]) {
    assert.match(button.textContent, /已.*移除/);
    assert.equal(
      button.getAttribute("aria-label"),
      button.textContent + " · " + target.title,
    );
  }
  const row = {
    event: target,
    saved: snapshot(target),
    conflicts: [],
    changes: [],
  };
  const info = {
    outcome: "verified",
    verifiedAt: "2026-12-25T16:31Z",
    checkedAt: "2026-12-25T17:55Z",
    snapshot: snapshot(target),
    fields: {},
  };
  const render = (record) =>
    api.renderTrip(row, new Date("2026-12-26T02:00Z"), record).textContent;
  assert.match(render(undefined), /暂无匹配的核对记录/);
  assert.equal(created, 0);
  assert.match(render(info), /原文核验 .*00:31.*最近检查 .*01:55/);
  assert.match(
    render({ ...info, outcome: "unverified", verifiedAt: null }),
    /原文尚未核实.*最近检查 .*01:55/,
  );
  assert.equal(created, 1);
});

function holdLocalWrites(window) {
  const pending = [];
  window.navigator = {
    locks: {
      request(key, run) {
        pending.push({ key, run });
        return Promise.resolve();
      },
    },
  };
  return pending;
}

test("关注和行程排队中途转暂存时，后点的反向操作不能越过早先的申请", async () => {
  for (const initial of [false, true])
    for (const readFails of [false, true]) {
      const { api, document, window } = await reviewPage();
      const pending = holdLocalWrites(window);
      const group = "g001";
      const show = syntheticShow({ id: group, name: "测试团" });
      const original = initial ? encode(snapshot(show, version)) : null;
      const followed = initial
        ? JSON.stringify({
            version: 1,
            group: [group],
            city: [],
            event: [],
            activeCity: null,
          })
        : null;
      const attempts = [];
      let denied = false;
      window.localStorage = {
        getItem(key) {
          if (denied) throw Error("禁止读取");
          return key === TRIPS_KEY ? original : followed;
        },
        setItem(key) {
          attempts.push(key);
          throw Error("存储已满");
        },
      };
      const prefs = createPreferences(
        { group: [group], city: [], event: [] },
        window.localStorage,
      );
      window.idolPreferences = prefs;
      const follow = api.followButton("group", group, "测试团");
      api.bindFollowButtons({ querySelectorAll: () => [follow] });
      const root = document.createElement("section");
      const trip = document.createElement("button");
      trip.dataset.tripId = show.id;
      trip.after = () => {};
      root.append(trip);
      document.querySelectorAll = (selector) => root.querySelectorAll(selector);
      document.querySelector = () => null;
      document.body.prepend = () => {};
      api.mountTripButtons(root, [show]);
      const store = api.getTripStore();
      const check = (expected) => {
        assert.equal(prefs.has("group", group), expected);
        assert.equal(store.has(show.id), expected);
        for (const button of [follow, trip])
          assert.equal(button.getAttribute("aria-pressed"), String(expected));
      };
      check(initial);
      for (const button of [follow, trip]) {
        button.click();
        button.click();
      }
      assert.equal(pending.length, 4);
      // 同一存储键按申请顺序放行，不同键可独立完成。
      const grant = (key) => {
        const index = pending.findIndex((request) => request.key === key);
        assert.notEqual(index, -1);
        pending.splice(index, 1)[0].run();
      };
      denied = readFails;
      grant(PREFERENCES_KEY);
      grant(TRIPS_KEY);
      check(!initial);
      assert.equal(prefs.read().storage, "memory");
      assert.equal(store.mode(), "memory");
      follow.click();
      trip.click();
      for (const key of [PREFERENCES_KEY, TRIPS_KEY]) {
        grant(key);
        grant(key);
      }
      check(initial);
      assert.equal(api.tripPending(), false);
      follow.click();
      trip.click();
      check(!initial);
      assert.equal(pending.length, 0);
      assert.deepEqual(attempts, readFails ? [] : [PREFERENCES_KEY, TRIPS_KEY]);
    }
});

function controllableLocks(window) {
  const pending = [];
  window.navigator = {
    locks: {
      request(key, run) {
        const { promise, resolve, reject } = Promise.withResolvers();
        pending.push({ grant: () => resolve(run()), reject });
        return promise;
      },
    },
  };
  return pending;
}

async function groupTripPage(complete = false) {
  const { api, document, window, downloads } = await reviewPage();
  const root = document.createElement("main");
  root.id = "group-main";
  const shows = ["g001", "g002"].map((id) => syntheticShow({ id, name: id }));
  function render() {
    root.replaceChildren();
    const buttons = shows.map((show) => {
      const button = document.createElement("button");
      button.dataset.tripId = show.id;
      button.after = () => {};
      root.append(button);
      return button;
    });
    api.mountTripButtons(root, shows);
    return buttons;
  }
  const follow = document.createElement("p");
  follow.textContent = "关注仅保存在此浏览器";
  follow.scrollIntoView = () => {};
  const notices = new Set();
  let temporary;
  document.querySelector = () => null;
  document.body.prepend = (panel) => {
    temporary = panel;
    panel.remove = () => {
      temporary = undefined;
    };
  };
  document.getElementById = (id) =>
    id === root.id
      ? root
      : id === "trip-temporary"
        ? (temporary ?? null)
        : complete && id === "follow-status"
          ? follow
          : ([...notices].find((notice) => notice.id === id) ?? null);
  document.querySelectorAll = (selector) => root.querySelectorAll(selector);
  root.after = (node) => {
    notices.add(node);
    node.scrollIntoView = () => {};
    node.remove = () => notices.delete(node);
  };
  return {
    buttons: render(),
    window,
    notices,
    follow,
    shows,
    render,
    api,
    document,
    downloads,
  };
}

test("团档仅显示保留场次且无关注提示区时，拒锁仍报告未写入，重试成功后撤掉错误", async () => {
  const {
    buttons: [button],
    window,
    notices,
  } = await groupTripPage();
  window.navigator = {
    locks: {
      request: async () => {
        throw Error("拒绝");
      },
    },
  };
  button.click();
  await nextTask();
  assert.equal(window.localStorage.getItem(TRIPS_KEY), null);
  assert.equal(button.getAttribute("aria-pressed"), "false");
  const [notice] = notices;
  assert.equal(notice?.getAttribute("role"), "status");
  assert.match(notice.textContent, /未写入/);
  window.navigator = {};
  button.click();
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.equal(notices.size, 0);
});

for (const complete of [false, true]) {
  test(`团档${complete ? "完整" : "保留场次"}时先拒后成，只撤销同场未写入提示`, async () => {
    const {
      buttons: [a, b],
      window,
      notices,
      follow,
      shows,
    } = await groupTripPage(complete);
    const pending = controllableLocks(window);
    const displayed = () =>
      [...notices, follow].map((item) => item.textContent).join(" ");
    a.click();
    a.click();
    pending[0].reject(Error("拒绝"));
    await nextTask();
    assert.match(displayed(), /未写入/);
    pending[1].grant();
    assert.equal(a.getAttribute("aria-pressed"), "true");
    assert.doesNotMatch(displayed(), /未写入/);
    assert.equal(follow.textContent, "关注仅保存在此浏览器");
    b.click();
    pending[2].reject(Error("拒绝"));
    await nextTask();
    follow.textContent = "已关注。关注仅保存在此浏览器";
    a.click();
    pending[3].grant();
    assert.equal(notices.size, 1);
    assert.ok([...notices][0].textContent.includes(shows[1].title));
    b.click();
    pending[4].grant();
    assert.equal(notices.size, 0);
    // 同一批回调中，前一个拒绝的微任务可能晚于后一笔成功。
    b.click();
    b.click();
    pending[5].reject(Error("拒绝"));
    pending[6].grant();
    await nextTask();
    assert.equal(b.getAttribute("aria-pressed"), "false");
    assert.doesNotMatch(displayed(), /未写入/);
    assert.equal(follow.textContent, "已关注。关注仅保存在此浏览器");
  });
}

test("关注回执按对象更新，迟到的拒绝不覆盖移除，跨页已完成时撤下旧错误", async () => {
  const { api, document, window } = await reviewPage();
  const pending = [];
  window.navigator = {
    locks: {
      request(key, run) {
        assert.equal(key, PREFERENCES_KEY);
        const { promise, resolve, reject } = Promise.withResolvers();
        pending.push({ grant: () => resolve(run()), reject });
        return promise;
      },
    },
  };
  let raw = null;
  const store = createPreferences(
    { group: ["g001", "g002"], city: [], event: [] },
    {
      getItem: () => raw,
      setItem: (_key, value) => {
        raw = value;
      },
    },
  );
  window.idolPreferences = store;
  const first = api.followButton("group", "g001", "甲");
  const second = api.followButton("group", "g002", "乙");
  api.bindFollowButtons({ querySelectorAll: () => [first, second] });
  const status = document.getElementById("favorites-storage");
  status.scrollIntoView = () => {};
  first.click();
  first.click();
  pending[1].grant();
  first.click();
  pending[2].grant();
  assert.equal(first.getAttribute("aria-pressed"), "false");
  const latest = status.textContent;
  pending[0].reject(Error("迟到"));
  await nextTask();
  assert.equal(status.textContent, latest);
  assert.deepEqual(JSON.parse(raw).group, []);
  first.click();
  pending[3].reject(Error("拒绝"));
  await nextTask();
  assert.match(status.textContent, /未写入/);
  const remote = (id) => {
    raw = JSON.stringify({ ...JSON.parse(raw), group: [id] });
    store.refresh();
  };
  remote("g002");
  assert.match(status.textContent, /未写入/);
  remote("g001");
  assert.equal(first.getAttribute("aria-pressed"), "true");
  assert.doesNotMatch(status.textContent, /未写入/);
  assert.match(status.textContent, /此浏览器/);
  second.click();
  remote("g002");
  remote("g001");
  pending[4].reject(Error("跨页已变更"));
  await nextTask();
  assert.doesNotMatch(status.textContent, /未写入/);
  assert.deepEqual(JSON.parse(raw).group, ["g001"]);
});

test("团档同场加入成功又移除后，首笔迟到的拒锁不能重现", async () => {
  const {
    buttons: [a],
    render,
    window,
    notices,
  } = await groupTripPage();
  const pending = controllableLocks(window);
  a.click();
  const [next] = render();
  next.click();
  pending[1].grant();
  next.click();
  pending[2].grant();
  pending[0].reject(Error("拒绝"));
  await nextTask();
  assert.equal(next.getAttribute("aria-pressed"), "false");
  assert.equal(
    JSON.parse(window.localStorage.getItem(TRIPS_KEY)).trips.length,
    0,
  );
  assert.equal(notices.size, 0);
});

for (const type of ["storage", "pageshow"]) {
  test(`团档拒锁后通过 ${type} 同步同场成功结果，保留另一场的错误`, async () => {
    const {
      buttons: [a, b],
      window,
      notices,
      shows,
    } = await groupTripPage(true);
    const pending = controllableLocks(window);
    a.click();
    b.click();
    for (const request of pending) request.reject(Error("拒绝"));
    await nextTask();
    assert.equal(notices.size, 2);
    const newValue = encode(snapshot(shows[0], version));
    window.localStorage.setItem(TRIPS_KEY, newValue);
    window.dispatchEvent(
      Object.assign(new Event(type), {
        persisted: true,
        key: TRIPS_KEY,
        storageArea: window.localStorage,
        oldValue: null,
        newValue,
      }),
    );
    assert.equal(a.getAttribute("aria-pressed"), "true");
    assert.equal(notices.size, 1);
    assert.ok([...notices][0].textContent.includes(shows[1].title));
  });
}

test("团档预览排队时换版，500 场上限提示替换拒锁，保留原件且零写入", async () => {
  const {
    buttons: [a],
    window,
    api,
    notices,
    shows,
    render,
  } = await groupTripPage();
  const full = encode(
    ...Array.from({ length: 500 }, (_, i) =>
      snapshot({ ...shows[0], id: "e-full-" + i }, version),
    ),
  );
  window.localStorage.setItem(TRIPS_KEY, full);
  api.getTripStore().refresh();
  let writes = 0;
  window.localStorage.setItem = () => {
    writes++;
  };
  const pending = controllableLocks(window);
  a.click();
  pending[0].reject(Error("拒绝"));
  await nextTask();
  assert.match([...notices][0].textContent, /未写入/);
  a.click();
  const [next] = render();
  pending[1].grant();
  assert.equal(writes, 0);
  assert.equal(window.localStorage.getItem(TRIPS_KEY), full);
  assert.equal(api.getTripStore().read().trips.length, 500);
  assert.equal(next.getAttribute("aria-pressed"), "false");
  assert.equal(notices.size, 1);
  assert.match([...notices][0].textContent, /最多保存 500 场/);
  assert.doesNotMatch([...notices][0].textContent, /拒绝|未写入/);
});

for (const failure of ["getItem", "setItem"]) {
  test(`团档移除最后一场遇到 ${failure} 失败，换版后保留空暂存说明，再加入可导出`, async () => {
    const {
      buttons: [a],
      window,
      document,
      api,
      shows,
      render,
      downloads,
    } = await groupTripPage();
    const raw = encode(snapshot(shows[0], version));
    window.localStorage.setItem(TRIPS_KEY, raw);
    api.getTripStore().refresh();
    const read = window.localStorage.getItem;
    const pending = controllableLocks(window);
    a.click();
    const [next] = render();
    window.localStorage[failure] = () => {
      throw Error("受限");
    };
    pending[0].grant();
    assert.equal(next.getAttribute("aria-pressed"), "false");
    assert.equal(read(TRIPS_KEY), raw);
    const panel = () => document.getElementById("trip-temporary");
    assert.match(panel()?.textContent ?? "", /本页.*空.*刷新.*原记录/);
    assert.ok(!panel().querySelector("button"));
    assert.equal(api.getTripStore().backupForDownload(), null);
    next.click();
    const exportButton = panel().querySelector("button");
    assert.match(exportButton.textContent, /导出/);
    assert.doesNotMatch(panel().textContent, /暂存清单为空/);
    assert.ok(panel().textContent.includes(shows[0].title));
    exportButton.click();
    assert.equal(
      JSON.parse(await downloads[0].text()).trips[0].id,
      shows[0].id,
    );
    next.click();
    assert.ok(!panel().querySelector("button"));
    exportButton.click();
    assert.equal(downloads.length, 1);
    assert.equal(read(TRIPS_KEY), raw);
  });
}

test("跨页关注先固定点击意图，取得同源写入权后合并新关注，不反向切换", async () => {
  const { api, document, window } = await reviewPage();
  const pending = holdLocalWrites(window);
  let raw = null,
    writes = 0;
  const store = createPreferences(
    { group: ["g001", "g002"], event: [], city: [] },
    {
      getItem: () => raw,
      setItem(key, value) {
        assert.equal(key, PREFERENCES_KEY);
        writes++;
        raw = value;
      },
    },
  );
  window.idolPreferences = store;
  const btn = api.followButton("group", "g001", "目标");
  api.bindFollowButtons({ querySelectorAll: () => [btn] });
  btn.click();
  btn.click();
  assert.equal(raw, null);
  assert.equal(pending.length, 2);
  raw = JSON.stringify({
    version: 1,
    group: ["g002"],
    city: [],
    event: [],
    activeCity: null,
  });
  for (const operation of pending) {
    assert.equal(operation.key, PREFERENCES_KEY);
    operation.run();
  }
  assert.deepEqual(JSON.parse(raw).group, ["g002", "g001"]);
  assert.equal(writes, 1);
  assert.equal(btn.getAttribute("aria-pressed"), "true");
  assert.equal(
    document.getElementById("favorites-storage").textContent.includes("已关注"),
    true,
  );
});

test("旧页预选的备份仅补预览，确认后排队，写入前重新核对另一页的新行程", async () => {
  const { api, node, window, preferences } = await reviewPage();
  const pending = holdLocalWrites(window);
  const input = node("trip-import");
  input.focus = () => {};
  const bytes = new TextEncoder().encode(encode(snapshot(target, version)));
  input.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
  api.mountTripReview([target, shenzhen], preferences);
  await nextTask();
  const feedback = node("trip-backup-status");
  const preview = feedback.previous;
  const accept = preview
    .querySelectorAll("button")
    .find((b) => b.dataset.tripRestore === "all");
  assert.ok(accept);
  assert.equal(pending.length, 0);
  assert.equal(window.localStorage.getItem(TRIPS_KEY), null);
  accept.click();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].key, TRIPS_KEY);
  assert.equal(window.localStorage.getItem(TRIPS_KEY), null);
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(shenzhen, version)));
  pending[0].run();
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem(TRIPS_KEY))
      .trips.map((e) => e.id)
      .sort(),
    [target.id, shenzhen.id].sort(),
  );
});

test("仅无锁接口时保留单页写入，拒绝时保留原件，回调异常不能重放操作", async () => {
  const { api, window, node } = await reviewPage();
  node("favorites-storage").scrollIntoView = () => {};
  for (const mode of [
    "absent",
    "getter",
    "sync",
    "denied",
    "late",
    "callback",
  ]) {
    let writes = 0;
    window.navigator = {
      get locks() {
        if (mode === "getter") throw Error("无权限");
        if (mode === "absent") return undefined;
        return {
          request(key, run) {
            if (mode === "sync") throw Error("不可用");
            if (mode === "late" || mode === "callback") run();
            if (mode === "late") throw Error("操作后异常");
            return Promise.reject(Error("受限"));
          },
        };
      },
    };
    const write = () => {
      writes++;
      if (mode === "callback") throw Error("更新失败");
    };
    if (mode === "late" || mode === "callback")
      assert.throws(() => api.editLocal(write), /操作后异常|更新失败/);
    else api.editLocal(write);
    await nextTask();
    const blocked = ["denied", "sync", "getter"].includes(mode);
    assert.equal(writes, blocked ? 0 : 1, mode);
    if (blocked) assert.match(node("favorites-storage").textContent, /未写入/);
  }
  // 拒锁和回调异常都应归还队列计数，后续纯暂存不再访问锁接口。
  window.idolPreferences = createPreferences({
    group: ["g001"],
    city: [],
    event: [],
  });
  const pending = holdLocalWrites(window);
  api.editLocal(() => window.idolPreferences.toggle("group", "g001", true));
  assert.equal(pending.length, 0);
  assert.equal(window.idolPreferences.has("group", "g001"), true);
});

async function requestRestore(page, ...records) {
  const input = page.node("trip-import");
  const bytes = new TextEncoder().encode(encode(...records));
  input.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
  input.dispatchEvent(new Event("change"));
  await nextTask();
  const accept = page
    .node("trip-backup-status")
    .previous.querySelectorAll("button")
    .find((button) => button.dataset.tripRestore === "all");
  accept.focus();
  accept.click();
}

for (const open of [false, true]) {
  test(`恢复等待时${open ? "保持展开" : "收起备份"}，拒锁、容量、暂存及成功结果均可见`, async () => {
    for (const [outcome, pattern] of [
      ["拒锁", /未写入/],
      ["容量", /最多保存 500 场/],
      ["getItem", /已恢复 1 场.*暂存/],
      ["setItem", /已恢复 1 场.*暂存/],
      ["受保护", /已恢复 1 场.*已保留原数据/],
      ["成功", /已恢复 1 场/],
    ]) {
      const page = await reviewPage();
      const { window, document, node, board, api, preferences, downloads } =
        page;
      const original = encode(snapshot(shenzhen, version));
      const storage = window.localStorage;
      const read = storage.getItem;
      storage.setItem(TRIPS_KEY, original);
      document.querySelector = () => null;
      document.body.prepend = () => {};
      api.mountTripReview([target, shenzhen], preferences);
      const pending = controllableLocks(window);
      const feedback = node("trip-backup-status");
      const status = node("trip-status");
      feedback.focus = () => {
        document.activeElement = feedback;
      };
      const backup = node("trip-backup");
      backup.open = true;
      board.querySelector("#trip-output-text").parentElement.hidden = false;
      const entries =
        outcome === "容量"
          ? Array.from({ length: 500 }, (_, i) =>
              snapshot({ ...target, id: "e-full-" + i }, version),
            )
          : [snapshot(target, version)];
      await requestRestore(page, ...entries);
      assert.equal(document.activeElement, feedback);
      backup.open = open;
      if (!open) document.activeElement = backup;
      node("trip-export").click();
      assert.equal(downloads.length, 0);
      if (outcome === "getItem" || outcome === "setItem")
        storage[outcome] = () => {
          throw Error("受限");
        };
      if (outcome === "受保护") storage.setItem(TRIPS_KEY, "invalid");
      if (outcome === "拒锁") {
        pending[0].reject(Error("拒绝"));
        await nextTask();
      } else pending[0].grant();
      const failed = outcome === "拒锁" || outcome === "容量";
      assert.match(feedback.textContent, pattern, outcome);
      if (open) assert.doesNotMatch(status.textContent, pattern, outcome);
      else {
        assert.match(status.textContent, /恢复/, outcome);
        assert.match(status.textContent, pattern, outcome);
      }
      if (!failed) assert.match(status.textContent, /重新核对/, outcome);
      assert.equal(document.activeElement, open ? feedback : backup);
      assert.equal(
        api.getTripStore().read().trips.length,
        failed ? 1 : 2,
        outcome,
      );
      if (outcome !== "成功")
        assert.equal(
          read(TRIPS_KEY),
          outcome === "受保护" ? "invalid" : original,
          outcome,
        );
      assert.equal(api.tripPending(), false);
      node("trip-export").click();
      assert.equal(
        JSON.parse(await downloads[0].text()).trips.length,
        failed ? 1 : 2,
      );
      if (outcome === "拒锁") {
        api.editTrip(() => api.getTripStore().remove(shenzhen.id, shenzhen));
        pending[1].grant();
        assert.doesNotMatch(status.textContent, /拒锁|未写入|备份恢复/);
        assert.match(feedback.textContent, /未写入/);
      }
    }
  });
}

for (const same of [true, false]) {
  test(`预览中${same ? "同场重复" : "不同场交错"}移除，成功与拒锁的两种先后顺序均保留有效回执`, async () => {
    for (const failureFirst of [false, true]) {
      const { api, window, board, node, preferences, downloads } =
        await reviewPage();
      window.localStorage.setItem(
        TRIPS_KEY,
        encode(snapshot(target, version), snapshot(shenzhen, version)),
      );
      api.mountTripReview([target, shenzhen], preferences);
      const pending = controllableLocks(window);
      const status = node("trip-status");
      const buttons = board.querySelectorAll("button[data-trip-id]");
      const preview = board.querySelector("#trip-output-preview");
      board.querySelector("#trip-output-text").parentElement.hidden = false;
      const messages = watchReceipts(status);
      buttons[0].click();
      buttons[same ? 0 : 1].click();
      if (!failureFirst) pending[0].grant();
      messages.length = 0;
      // 已排队的旧分享操作也会经过和换场链接相同的 current() 入口。
      if (!failureFirst) preview.click();
      node("trip-export").click();
      assert.equal(downloads.length, 0);
      pending[1].reject(Error("拒绝"));
      await nextTask();
      if (failureFirst) pending[0].grant();
      assert.match(status.textContent, /已取消准备去/);
      assert.match(status.textContent, /重新核对/);
      if (same) {
        assert.doesNotMatch(status.textContent, /未写入/);
        if (!failureFirst) assert.deepEqual(messages, []);
      } else {
        assert.match(status.textContent, /未写入/);
        assert.ok(status.textContent.includes(target.title));
        assert.ok(status.textContent.includes(shenzhen.title));
      }
      assert.deepEqual(
        JSON.parse(window.localStorage.getItem(TRIPS_KEY)).trips.map(
          (t) => t.id,
        ),
        [buttons[1].dataset.tripId],
      );
    }
  });
}

test("同批先后移除两场，最后一场用最新的空单提醒替换先前的分享提示", async () => {
  const { api, window, board, node, preferences } = await reviewPage();
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(snapshot(target, version), snapshot(shenzhen, version)),
  );
  api.mountTripReview([target, shenzhen], preferences);
  const pending = controllableLocks(window);
  const status = node("trip-status");
  board.querySelector("#trip-output-text").parentElement.hidden = false;
  for (const button of board.querySelectorAll("button[data-trip-id]"))
    button.click();
  pending[0].grant();
  assert.match(status.textContent, /重新核对/);
  pending[1].grant();
  assert.match(status.textContent, /没有可输出/);
  assert.doesNotMatch(status.textContent, /重新核对/);
  assert.equal(api.getTripStore().read().trips.length, 0);
});

for (const operation of ["确认", "移除"]) {
  test(`跨页先达成${operation}再恢复旧记录，迟到拒锁不复活，仍可重试`, async () => {
    const { api, window, board, node, preferences, document } =
      await reviewPage();
    const old = snapshot({ ...target, date: "2026-12-28" }, version - 1);
    const stable = snapshot(shenzhen, version);
    const original = encode(stable, old);
    window.localStorage.setItem(TRIPS_KEY, original);
    api.mountTripReview([target, shenzhen], preferences);
    const pending = controllableLocks(window);
    const status = node("trip-status");
    status.scrollIntoView = () => {};
    // 已移除的卡片不会像通用夹具中的固定容器一样按需生成。
    const lookup = document.getElementById;
    const heading = document.createElement("h2");
    document.getElementById = (id) =>
      id === "trip-title"
        ? heading
        : id === "trip-" + target.id
          ? (board.querySelector("#" + id) ?? null)
          : lookup(id);
    const find = () =>
      board
        .all()
        .find(
          (b) =>
            b.dataset[operation === "确认" ? "confirmTrip" : "tripId"] ===
            target.id,
        );
    find().focus();
    find().click();
    const updated =
      operation === "确认"
        ? encode(stable, snapshot(target, version))
        : encode(stable);
    window.localStorage.setItem(TRIPS_KEY, updated);
    window.dispatchEvent(
      Object.assign(new Event("pageshow"), { persisted: true }),
    );
    assert.ok(!find());
    assert.equal(
      document.activeElement,
      operation === "移除"
        ? heading
        : board.querySelector("#trip-" + target.id),
    );
    window.localStorage.setItem(TRIPS_KEY, original);
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: TRIPS_KEY,
        storageArea: window.localStorage,
        oldValue: updated,
        newValue: original,
      }),
    );
    pending[0].reject(Error("迟到"));
    await nextTask();
    assert.doesNotMatch(status.textContent, /未写入|正在保存/);
    find().click();
    pending[1].reject(Error("有效拒锁"));
    await nextTask();
    assert.match(status.textContent, /未写入/);
  });
}

for (const fromOtherTab of [true, false]) {
  test(`排队移除唯一可分享场次后，${fromOtherTab ? "另一页面加入" : "确认改期"}使分享重新可用时不再报空`, async () => {
    const { api, window, board, node, preferences } = await reviewPage();
    const stable = snapshot(shenzhen, version);
    const old = snapshot({ ...target, date: "2026-12-28" }, version - 1);
    window.localStorage.setItem(
      TRIPS_KEY,
      fromOtherTab ? encode(stable) : encode(stable, old),
    );
    api.mountTripReview([target, shenzhen], preferences);
    const pending = controllableLocks(window);
    const status = node("trip-status");
    board.querySelector("#trip-output-text").parentElement.hidden = false;
    const remove = board.all().find((el) => el.dataset.tripId === shenzhen.id);
    remove.click();
    if (fromOtherTab) remove.click();
    else
      board
        .all()
        .find((el) => el.dataset.confirmTrip === target.id)
        .click();
    pending[0].grant();
    assert.match(status.textContent, /没有可输出/);
    if (fromOtherTab) {
      window.localStorage.setItem(TRIPS_KEY, encode(snapshot(target, version)));
      window.dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted: true }),
      );
      pending[1].reject(Error("迟到"));
      await nextTask();
    } else {
      pending[1].grant();
      assert.match(status.textContent, /已确认本场变化/);
    }
    assert.match(status.textContent, /已取消准备去/);
    assert.doesNotMatch(status.textContent, /未写入|没有可输出/);
    assert.match(status.textContent, /重新核对/);
    assert.ok(
      board.querySelector("#trip-output-text").value.includes(target.title),
    );
    assert.equal(api.tripPending(), false);
  });
}

test("同批复核已确认、受保护或移除失败时，按操作区分拒锁，保留分享核对", async () => {
  for (const outcome of ["重复", "受保护", "移除"]) {
    const { api, window, board, node, preferences, document } =
      await reviewPage();
    const old = snapshot({ ...target, date: "2026-12-28" }, version - 1);
    const original = encode(snapshot(shenzhen, version), old);
    window.localStorage.setItem(TRIPS_KEY, original);
    api.mountTripReview([target, shenzhen], preferences);
    const pending = controllableLocks(window);
    const status = node("trip-status");
    status.scrollIntoView = () => {};
    board.querySelector("#trip-output-text").parentElement.hidden = false;
    const confirm = board
      .all()
      .find((b) => b.dataset.confirmTrip === target.id);
    confirm.click();
    (outcome === "移除"
      ? board.all().find((b) => b.dataset.tripId === target.id)
      : confirm
    ).click();
    if (outcome === "受保护") {
      window.localStorage.setItem(TRIPS_KEY, "invalid");
      document.querySelector = () => null;
      document.body.prepend = () => {};
    }
    pending[0].grant();
    pending[1].reject(Error("拒绝"));
    await nextTask();
    assert.match(status.textContent, /已确认本场变化/);
    assert.match(status.textContent, /重新核对/);
    if (outcome === "移除") assert.match(status.textContent, /未写入/);
    else assert.doesNotMatch(status.textContent, /未写入/);
    if (outcome === "受保护") {
      assert.match(status.textContent, /已保留原数据/);
      assert.equal(window.localStorage.getItem(TRIPS_KEY), "invalid");
    }
  }
});

for (const [rejected, folded] of [
  ["移除", false],
  ["恢复", false],
  ["移除", true],
  ["恢复", true],
]) {
  for (const failureFirst of [true, false]) {
    test(`备份恢复与行程移除交错，${folded ? "面板收起后" : ""}${rejected}${failureFirst ? "先" : "后"}拒锁时两处回执各归其主`, async () => {
      const page = await reviewPage();
      const { api, window, node, board, preferences } = page;
      window.localStorage.setItem(
        TRIPS_KEY,
        encode(snapshot(shenzhen, version)),
      );
      api.mountTripReview([target, shenzhen], preferences);
      const pending = controllableLocks(window);
      const status = node("trip-status");
      const feedback = node("trip-backup-status");
      node("trip-backup").open = true;
      board.querySelector("#trip-output-text").parentElement.hidden = false;
      const startRestore = () =>
        requestRestore(page, snapshot(target, version));
      await startRestore();
      if (folded) node("trip-backup").open = false;
      board.querySelector("button[data-trip-id]").click();
      assert.equal(pending.length, 2);
      const fail = pending[rejected === "移除" ? 1 : 0];
      const success = pending[rejected === "移除" ? 0 : 1];
      if (!failureFirst) success.grant();
      fail.reject(Error("拒绝"));
      await nextTask();
      if (failureFirst && rejected === "移除") {
        assert.match(feedback.textContent, /正在保存/);
        assert.match(status.textContent, /未写入/);
      }
      if (failureFirst) success.grant();
      if (rejected === "移除") {
        assert.match(feedback.textContent, /已恢复 1 场/);
        assert.match(status.textContent, /未写入.*重新核对/);
        if (folded) assert.match(status.textContent, /已恢复 1 场/);
        assert.equal(api.getTripStore().read().trips.length, 2);
      } else {
        assert.match(feedback.textContent, /未写入/);
        assert.match(status.textContent, /已取消准备去/);
        if (folded) assert.match(status.textContent, /备份恢复.*未写入/);
        assert.equal(api.getTripStore().read().trips.length, 0);
        node("trip-backup").open = true;
        await startRestore();
        pending[2].grant();
        assert.match(feedback.textContent, /已恢复 1 场/);
        assert.doesNotMatch(feedback.textContent, /未写入/);
        assert.doesNotMatch(status.textContent, /未写入/);
      }
      assert.equal(api.tripPending(), false);
    });
  }
}

test("恢复排队期间不导出旧清单、不误报取消，成功后才可再次选文件和分享", async () => {
  const { api, window, node, board, preferences, downloads } =
    await reviewPage();
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(shenzhen, version)));
  api.mountTripReview([target, shenzhen], preferences);
  const pending = holdLocalWrites(window);
  const input = node("trip-import");
  const feedback = node("trip-backup-status");
  const backup = node("trip-export");
  const bytes = new TextEncoder().encode(encode(snapshot(target, version)));
  input.files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }];
  input.dispatchEvent(new Event("change"));
  await nextTask();
  const buttons = feedback.previous.querySelectorAll("button");
  const accept = buttons.find((b) => b.dataset.tripRestore === "all");
  const cancel = buttons.find((b) => b.dataset.tripRestore === "cancel");
  const share = board.querySelector("#trip-output-preview");
  assert.ok(share);
  const original = board.querySelector(".trip-paper").textContent;
  assert.ok(original.includes(shenzhen.title));
  board.querySelector("#trip-output-text").parentElement.hidden = false;
  node("trip-backup").open = true;
  const messages = watchReceipts(node("trip-status"));
  accept.click();
  assert.equal(pending.length, 1);
  assert.equal(backup.disabled, true);
  assert.equal(input.disabled, true);
  assert.equal(share.disabled, true);
  window.dispatchEvent(new Event("beforeprint"));
  assert.equal(
    board.querySelector(".trip-paper").textContent,
    "行程正在保存，请稍后重新打印。",
  );
  backup.click();
  share.click();
  cancel.click();
  input.dispatchEvent(new Event("change"));
  await nextTask();
  assert.equal(feedback.previous.hidden, true);
  assert.match(feedback.textContent, /正在保存/);
  assert.equal(downloads.length, 0);
  pending[0].run();
  assert.equal(backup.disabled, false);
  assert.equal(input.disabled, false);
  assert.equal(board.querySelector("#trip-output-preview").disabled, false);
  assert.doesNotMatch(feedback.textContent, /取消|保存中|正在保存/);
  assert.ok(feedback.textContent);
  assert.ok(
    board.querySelector(".trip-paper").textContent.includes(target.title),
  );
  assert.match(node("trip-status").textContent, /重新核对/);
  assert.deepEqual(messages, [node("trip-status").textContent]);
  backup.click();
  assert.equal(downloads.length, 1);
  assert.equal(JSON.parse(await downloads[0].text()).trips.length, 2);
});

test("多笔排队全部结束才可输出，申请失败或异步回调失败均结束等待且不重放", async () => {
  const { api, window, node, preferences } = await reviewPage();
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(target, version)));
  api.mountTripReview([target], preferences);
  const backup = node("trip-export");
  const pending = holdLocalWrites(window);
  api.editTrip(() => {});
  api.editTrip(() => {});
  pending[0].run();
  assert.equal(backup.disabled, true);
  pending[1].run();
  assert.equal(backup.disabled, false);
  let actions = 0;
  window.navigator.locks.request = async () => {
    throw Error("拒绝");
  };
  api.editTrip(() => {
    actions++;
  });
  await nextTask();
  assert.equal(actions, 0);
  assert.equal(backup.disabled, false);
  assert.match(node("trip-status").textContent, /未写入/);
  assert.equal(node("trip-backup-status").textContent, "");
  window.navigator.locks.request = async (key, run) => run();
  api.editTrip(() => {
    actions++;
    throw Error("测试异常");
  });
  await nextTask();
  assert.equal(actions, 1);
  assert.equal(backup.disabled, false);
  assert.match(node("trip-status").textContent, /刷新核对/);
});

test("同一队列的第二笔写入保留上一笔备份回执，原生打印只恢复最新内容", async () => {
  const { api, window, board, node, preferences } = await reviewPage();
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(snapshot(target, version), snapshot(shenzhen, version)),
  );
  api.mountTripReview([target, shenzhen], preferences);
  const pending = holdLocalWrites(window);
  const result = node("trip-backup-status");
  api.editTrip(() => {
    result.textContent = "准备去最多保存 500 场，清单未更改。";
  });
  api.editTrip(() => {
    api.getTripStore().remove(target.id, target);
  });
  pending[0].run();
  assert.match(result.textContent, /最多保存/);
  window.dispatchEvent(new Event("beforeprint"));
  assert.match(board.querySelector(".trip-paper").textContent, /重新打印/);
  pending[1].run();
  assert.match(result.textContent, /最多保存/);
  const text = board.querySelector(".trip-paper").textContent;
  assert.ok(!text.includes(target.title));
  assert.ok(text.includes(shenzhen.title));
  api.editTrip(() => {});
  pending[2].run();
  assert.equal(board.querySelector(".trip-paper").textContent, text);
});

function watchReceipts(status) {
  const messages = [];
  const replace = status.replaceChildren.bind(status);
  status.replaceChildren = (...nodes) => {
    replace(...nodes);
    if (status.textContent) messages.push(status.textContent);
  };
  return messages;
}

for (const [label, action, receipt] of [
  ["确认改期", "confirmTrip", /已确认本场变化/],
  ["升级旧延期", "upgradeTrip", /更新本场旧记录/],
]) {
  test(`预览中${label}的回执与分享提醒只写入一次，旧按钮重复提交不沿用提醒`, async () => {
    const { api, window, board, node, preferences } = await reviewPage();
    const stable = syntheticShow({ id: "g001", name: "甲" });
    const current = syntheticShow({ id: "g002", name: "乙" });
    const old = snapshot({ ...current, date: "2026-12-28" }, version - 1);
    if (action === "upgradeTrip")
      Object.assign(old, { status: "postponed", dataTime: null, notes: null });
    window.localStorage.setItem(
      TRIPS_KEY,
      encode(snapshot(stable, version), old),
    );
    api.mountTripReview([stable, current], preferences);
    const status = node("trip-status");
    status.scrollIntoView = () => {};
    const pending = holdLocalWrites(window);
    const text = () => board.querySelector("#trip-output-text");
    text().parentElement.hidden = false;
    assert.ok(!text().value.includes(current.title));
    const button = board
      .all()
      .find((part) => part.dataset[action] === current.id);
    button.click();
    button.click();
    const messages = watchReceipts(status);
    pending[0].run();
    assert.ok(text().value.includes(current.title));
    assert.match(status.textContent, receipt);
    assert.match(status.textContent, /重新核对后再复制/);
    assert.deepEqual(messages, [status.textContent]);
    messages.length = 0;
    pending[1].run();
    assert.doesNotMatch(status.textContent, /重新核对后再复制/);
    assert.deepEqual(messages, [status.textContent]);
    assert.equal(api.tripPending(), false);
  });
}

test("预览中点击复制前同步到跨页清空，只报一次没有可输出的场次", async () => {
  const { api, window, board, node, preferences } = await reviewPage();
  window.localStorage.setItem(TRIPS_KEY, encode(snapshot(target, version)));
  api.mountTripReview([target], preferences);
  const status = node("trip-status");
  status.scrollIntoView = () => {};
  const messages = watchReceipts(status);
  board.querySelector("#trip-output-text").parentElement.hidden = false;
  window.localStorage.setItem(TRIPS_KEY, encode());
  board.querySelector("#trip-output-copy").click();
  assert.equal(board.querySelector("#trip-output-text"), undefined);
  assert.match(status.textContent, /没有可输出/);
  assert.deepEqual(messages, [status.textContent]);
});

test("预览中移除最后一场可分享行程后，继续清理历史记录不重复提示", async () => {
  const { api, window, board, node, preferences } = await reviewPage();
  const past = {
    ...syntheticShow({ id: "g001", name: "甲" }),
    date: "2026-12-01",
  };
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(snapshot(target, version), snapshot(past, version)),
  );
  api.mountTripReview([target, past], preferences);
  const status = node("trip-status");
  board.querySelector("#trip-output-text").parentElement.hidden = false;
  const remove = (id) =>
    board
      .all()
      .find((part) => part.dataset.tripId === id)
      .click();
  remove(target.id);
  assert.match(status.textContent, /已取消准备去.*没有可输出/);
  assert.equal(board.querySelector("#trip-output-text"), undefined);
  remove(past.id);
  assert.equal(status.textContent, "已取消准备去标记。");
});

test("预览中移除行程同时说明操作结果与分享变化，清空最后一场时提示无法输出", async () => {
  const { api, window, board, node, preferences } = await reviewPage();
  window.localStorage.setItem(
    TRIPS_KEY,
    encode(snapshot(target, version), snapshot(shenzhen, version)),
  );
  api.mountTripReview([target, shenzhen], preferences);
  const pending = holdLocalWrites(window);
  const status = node("trip-status");
  const messages = watchReceipts(status);
  board.querySelector("#trip-output-text").parentElement.hidden = false;
  for (const [index, pattern] of [/重新核对/, /没有可输出/].entries()) {
    board.querySelector("button[data-trip-id]").click();
    messages.length = 0;
    pending[index].run();
    assert.match(status.textContent, /已取消准备去/);
    assert.match(status.textContent, pattern);
    assert.deepEqual(messages, [status.textContent]);
    assert.equal(api.getTripStore().read().trips.length, 1 - index);
  }
});

test("存储与跨页写入权同时不可用时，只在已确认的内存仓库保留当前页操作", async () => {
  const { api, window, document } = await reviewPage();
  let requests = 0;
  window.navigator = {
    locks: {
      request: async () => {
        requests++;
        throw Error("受限");
      },
    },
  };
  window.localStorage = undefined;
  document.querySelector = () => null;
  document.body.prepend = () => {};
  const prefs = createPreferences({ group: ["g001"], city: [], event: [] });
  window.idolPreferences = prefs;
  const store = api.getTripStore();
  assert.equal(store.mode(), "memory");
  api.editLocal(() => prefs.toggle("group", "g001", true));
  api.editTrip(() => store.add(target, new Date("2026-12-25T00:00Z")));
  await nextTask();
  assert.equal(requests, 0);
  assert.equal(prefs.has("group", "g001"), true);
  assert.equal(store.has(target.id), true);
});
