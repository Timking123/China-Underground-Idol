import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { snapshot, TRIPS_KEY } from "../src/preferences/trips.ts";

// 仅用合成主档、行程和修订。真实页面处理订阅、切换筛选、点击下载及生成 ICS。
const updatedAt = "2028-02-28T00:00:00Z";
const version = Date.parse(updatedAt);
const event = (id, city) => ({
  id,
  city,
  province: "广东省",
  date: "2028-02-29",
  title: "合成活动 " + id,
  status: "scheduled",
  venue: null,
  address: null,
  opensAt: null,
  startsAt: "15:00",
  endsAt: "19:00",
  performers: [],
  notes: "",
  poster: null,
  sources: [
    {
      url: "https://example.org/fixture",
      kind: "official",
      label: "合成公告",
      publisher: "测试",
      observedAt: updatedAt,
    },
  ],
});
const events = [event("e-local", "深圳"), event("e-other", "广州")];
const added = event("e-unpublished", "深圳市");
const encode = (row, time = version + 1) =>
  JSON.stringify({ version: 2, trips: [snapshot(row, time)] });
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/events/page.ts", import.meta.url)),
  ],
  write: false,
  bundle: true,
  format: "iife",
  loader: { ".json": "empty" },
  plugins: [
    {
      name: "synthetic-calendar",
      setup(builder) {
        builder.onLoad({ filter: /[\\/]events\.v1\.json$/ }, () => ({
          loader: "json",
          contents: JSON.stringify({
            schemaVersion: "idol-events-v1",
            coverage: "partial",
            updatedAt,
            events,
          }),
        }));
      },
    },
  ],
  define: {
    __INLINE_DIRECTORY__: "true",
    __DIRECTORY_ROWS__: "[]",
    __PUBLISHED_PREFERENCES__: "true",
    __PREFERENCE_INDEX__: JSON.stringify({
      group: [],
      city: ["深圳", "广州"],
      event: events.map(({ id }) => id),
    }),
    __PUBLISHED_EVENT_CALENDAR__: "true",
    __EVENT_CALENDAR__: JSON.stringify({
      initializedAt: updatedAt,
      history: [],
      active: events.map(({ id }) => [id, 0, updatedAt, updatedAt]),
    }),
  },
});

class Element extends globalThis.EventTarget {
  dataset = {};
  style = {};
  options = [];
  children = [];
  append(...nodes) {
    this.children.push(...nodes);
  }
  prepend(...nodes) {
    this.children.unshift(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  get childElementCount() {
    return this.children.length;
  }
  setAttribute(key, value) {
    this[key] = value;
  }
  querySelectorAll() {
    return [];
  }
  querySelector() {
    return new Element();
  }
  setCustomValidity() {}
  contains() {
    return false;
  }
  remove() {}
  click() {
    this.dispatchEvent(new Event("click"));
  }
}

function mount(raw = null, mode = "normal") {
  const nodes = new Map();
  const lifecycle = [];
  function node(id) {
    if (id === "events-loading-help" && mode === "no-help") return null;
    if (id === "events-filters" && mode === "failure") return null;
    if (id === "e-local" && mode === "anchor")
      return Object.assign(new Element(), {
        focus() {},
        scrollIntoView() {
          lifecycle.push("定位");
        },
      });
    if (id.startsWith("e-")) return null;
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  }
  const field = (id) => node("events-" + id);
  const help = field("loading-help");
  if (help) {
    Object.defineProperty(help, "hidden", {
      set(value) {
        lifecycle.push(value ? "隐藏" : "恢复");
      },
    });
    help.remove = () => lifecycle.push("移除");
  }
  const storage = { getItem: (key) => (key === TRIPS_KEY ? raw : null) };
  const location = new URL("https://example.invalid/events.html?city=深圳");
  if (mode === "anchor") location.hash = "e-local";
  const files = [];
  const timers = new Map();
  let now = Date.parse("2028-02-29T08:00:00Z");
  const window = Object.assign(new globalThis.EventTarget(), {
    location,
    scrollY: 0,
    history: { replaceState() {}, pushState() {} },
    setTimeout(fn, delay) {
      timers.set(fn, now + delay);
      return fn;
    },
    clearTimeout(fn) {
      timers.delete(fn);
    },
    localStorage: storage,
  });
  const context = vm.createContext({
    window,
    location,
    URLSearchParams,
    Blob,
    TextEncoder,
    structuredClone: globalThis.structuredClone,
    HTMLButtonElement: class {},
    HTMLElement: Element,
    URL: class extends URL {
      static createObjectURL(blob) {
        files.push(blob);
        return "blob:test";
      }
    },
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [now]));
      }
      static now() {
        return now;
      }
    },
  });
  context.document = Object.assign(new globalThis.EventTarget(), {
    body: new Element(),
    getElementById: node,
    createElement: () => new Element(),
    createTextNode: String,
    querySelectorAll: () => [],
    visibilityState: "visible",
  });
  vm.runInContext(outputFiles[0].text, context);
  assert.notEqual(field("revision-warning").hidden, false);
  return {
    field,
    lifecycle,
    files,
    button: field("export"),
    write(value) {
      raw = value;
    },
    notify(newValue, oldValue = null) {
      raw = newValue;
      window.dispatchEvent(
        Object.assign(new Event("storage"), {
          key: TRIPS_KEY,
          storageArea: storage,
          oldValue,
          newValue,
        }),
      );
    },
    city(value) {
      field("city-shortcut").value = value;
      field("city-shortcut").dispatchEvent(new Event("change"));
    },
    advanceTo(time) {
      now = Date.parse(time);
      for (const [fn, deadline] of [...timers]) {
        if (deadline <= now && timers.delete(fn)) fn();
      }
    },
  };
}

test("静态入口在深链定位前退出布局，失败时恢复，旧页面缺少入口也可挂载", () => {
  assert.deepEqual(mount(null, "anchor").lifecycle, ["隐藏", "定位", "移除"]);
  const failed = mount(null, "failure");
  assert.deepEqual(failed.lifecycle, ["隐藏", "恢复"]);
  assert.equal(failed.button.disabled, true);
  assert.equal(mount(null, "no-help").button.disabled, false);
});

test("目录外新版场次首开与通知均保护整份筛选，切换无关城市只导出原主档", async () => {
  const raw = encode(added);
  assert.equal(mount(raw).button.disabled, true);
  const p = mount();
  assert.equal(p.button.disabled, false);
  p.field("query").value = "尚未提交的草稿";
  p.notify(raw);
  assert.equal(p.button.disabled, true);
  assert.equal(p.field("query").value, "尚未提交的草稿");
  assert.match(p.field("result-status").textContent, /另有 1 场版本冲突/u);
  assert.equal(
    p.field("linked").children[0].children.at(-1).textContent,
    "刷新页面复核",
  );
  assert.deepEqual(
    p.field("list").children.map((item) => item.id),
    ["e-local"],
  );
  p.city("广州");
  assert.equal(p.button.disabled, false);
  p.button.click();
  assert.equal(p.files.length, 1);
  const ics = await p.files[0].text();
  assert.deepEqual(ics.match(/^UID:.+$/gmu), ["UID:e-other@idol-events.local"]);
  assert.doesNotMatch(ics, /e-unpublished/u);
  p.city("深圳");
  assert.equal(p.button.disabled, true);
});

test("导出前同步补读，未通知的新增、取消、延期不能穿透，旧代和无关范围不阻断", () => {
  for (const status of ["scheduled", "cancelled", "postponed"]) {
    const p = mount();
    p.write(encode({ ...added, status }));
    p.button.click();
    assert.equal(p.button.disabled, true, status);
    assert.equal(p.files.length, 0);
  }
  const p = mount();
  p.notify(encode(added, version - 1));
  p.notify(encode({ ...added, city: "广州" }));
  p.button.click();
  assert.equal(p.files.length, 1);
  p.city("广州");
  assert.equal(p.button.disabled, true);
});

test("排队的移除通知仍保留证据，提前结束后自动解除近期限制", () => {
  const p = mount();
  p.notify(encode({ ...added, endsAt: "16:02" }));
  // 新旧两次核对命中的标识相同，原定结束点改变仍须更新定时器。
  p.notify(null, encode({ ...added, endsAt: "16:01" }, version + 2));
  assert.equal(p.button.disabled, true);
  p.advanceTo("2028-02-29T08:00:59.999Z");
  assert.equal(p.button.disabled, true);
  p.advanceTo("2028-02-29T08:01:00Z");
  assert.equal(p.button.disabled, false);
});

test("同一活动改城同时保护原归属与新归属，全国筛选只计一次", () => {
  const p = mount();
  p.notify(encode({ ...events[1], city: "深圳" }));
  for (const city of ["深圳", "广州", ""]) {
    p.city(city);
    assert.equal(p.button.disabled, true);
    assert.match(p.field("result-status").textContent, /另有 1 场版本冲突/u);
  }
  p.city("深圳");
  // 旧目录的冲突 ID 集合未变，新归属已不再匹配深圳。
  p.notify(encode({ ...events[1], city: "珠海" }, version + 2));
  assert.equal(p.button.disabled, false);
  p.city("广州");
  assert.equal(p.button.disabled, true);
});
