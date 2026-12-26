import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";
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

async function page(entry) {
  const { outputFiles, metafile } = await build({
    absWorkingDir: fileURLToPath(root),
    entryPoints: [entry],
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
    history: { pushState() {}, replaceState() {} },
    setTimeout(fn, ms) {
      timer.set(fn, ms);
      return fn;
    },
    clearTimeout(fn) {
      timer.delete(fn);
    },
  });
  const document = Object.assign(new globalThis.EventTarget(), {
    getElementById: (id) => (id === "trip-temporary" ? null : node(id)),
    querySelector: (selector) => node(selector.slice(1)),
    querySelectorAll: () => [],
    createElement: () => new Element(),
    createTextNode: (text) => text,
    body: new Element(),
  });
  const context = vm.createContext({
    window,
    document,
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
  if (entry !== "src/site/map.ts")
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

test("行程入口收到排队通知时同步导出复核，提前时段的原结束边界自动刷新", async () => {
  const { api, window, notify, timer, advance } = await page(
    "src/favorites/trip.ts",
  );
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
  let renders = 0;
  store.subscribe(() => renders++);
  assert.equal(timer.size, 1);
  const [[callback, delay]] = timer;
  assert.equal(delay, 60000);
  advance(delay);
  callback();
  assert.equal(renders, 1);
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
