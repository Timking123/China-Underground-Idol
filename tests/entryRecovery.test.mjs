import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const html = (page) => readFile(new URL(page + ".html", root), "utf8");

test("完全禁用脚本时，静态目录和浏览器刷新指引可用，不再用丢失场次锚点的空地址", async () => {
  for (const page of ["discover", "events"]) {
    const source = await html(page);
    assert.match(
      source,
      /<noscript><br \/>[^<]+需要启用 JavaScript。<\/noscript>/u,
    );
    const direct = source.replace(
      /<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/giu,
      "",
    );
    // 静态入口与增强后的列表共用主栏，脚本未启动时仍先读到指引。
    const main = direct.match(/<main\b[^>]*>([\s\S]*?)<\/main>/u)?.[1] ?? "";
    const outlet = page === "events" ? "events-list" : "discover-agenda";
    const boundary = main.indexOf('id="' + outlet + '"');
    assert.ok(boundary > 0);
    const help =
      main.slice(0, boundary).match(/<aside\b[^>]*>[\s\S]*?<\/aside>/u)?.[0] ??
      "";
    assert.equal(direct.split('id="' + page + '-loading-help"').length, 2);
    assert.match(help.split(">")[0], /class="site-fallback"/u);
    assert.ok(help.includes('id="' + page + '-loading-help"'));
    assert.match(help, /公告原文/u);
    assert.match(help, /href="events\/index\.html"/u);
    assert.match(help, /href="groups\/index\.html"/u);
    assert.match(help, /href="guide\.html"/u);
    assert.doesNotMatch(help.split(">")[0], /\bhidden\b|role="status"/u);
    assert.match(
      help,
      /<button[^>]*data-entry-reload[^>]*hidden[^>]*>\s*重试当前页\s*<\/button>/u,
    );
    assert.match(
      help,
      /<span data-entry-hint\s*>\s*用浏览器刷新本页，[^<]+<\/span\s*>/u,
    );
    assert.doesNotMatch(help, /href="(?:#|)"/u);
    assert.doesNotMatch(
      source,
      /正在读取|<base\b|http-equiv\s*=|\bon(?:load|error|click)\s*=/iu,
    );
    assert.deepEqual(
      [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gu)].map(
        (m) => m[1] + m[2],
      ),
      [
        ' src="assets/' + page + '.js?dir=2" defer',
        ' src="assets/metrics.js" defer',
      ],
    );
  }
});

// 在内存中执行实际发现页入口。数据、脚本请求和时钟均隔离，不载入真实资料。
async function bundle(inline, entry = "src/discover/page.ts", calendar) {
  const { outputFiles } = await build({
    absWorkingDir: fileURLToPath(root),
    entryPoints: [entry],
    bundle: true,
    write: false,
    minify: true,
    define: inline
      ? {
          __INLINE_DIRECTORY__: "true",
          __DIRECTORY_ROWS__: "[]",
          ...(calendar && {
            __PUBLISHED_EVENT_CALENDAR__: "true",
            __EVENT_CALENDAR__: JSON.stringify(calendar),
          }),
          __PUBLISHED_PREFERENCES__: "true",
          __PREFERENCE_INDEX__: JSON.stringify({
            group: [],
            city: [],
            event: [],
          }),
        }
      : {},
    plugins: [
      {
        name: "synthetic-input",
        setup(api) {
          api.onLoad({ filter: /\.json$/ }, ({ path }) => ({
            loader: "js",
            contents: path.endsWith("events.v1.json")
              ? "export default window.events"
              : "export default {}",
          }));
        },
      },
    ],
  });
  return outputFiles[0].text;
}

function openPage(
  code,
  {
    name = "discover",
    base = "https://example.invalid/site/",
    oldLink = false,
    legacy = false,
    included = false,
    early = false,
    invalid = false,
    incomplete = false,
    calendar,
  } = {},
) {
  const ids = new Map();
  const requests = [];
  const reloads = [];
  const downloads = [];
  const blobs = new Map();
  class Node extends globalThis.EventTarget {
    children = [];
    dataset = {};
    hidden = false;
    value = "";
    options = [];
    open = false;
    classList = { toggle() {} };
    setCustomValidity() {}
    click() {
      if (this.download) downloads.push(blobs.get(this.href));
      this.dispatchEvent(new Event("click"));
    }
    get childElementCount() {
      return this.children.length;
    }
    prepend(node) {
      this.children.unshift(node);
    }
    append(...nodes) {
      for (const node of nodes)
        if (typeof node === "object") node.parent = this;
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = nodes;
    }
    setAttribute(key, value) {
      this[key] = value;
      if (key === "data-entry-reload") this.dataset.entryReload = value;
    }
    remove() {
      ids.delete(this.id);
      if (this.parent)
        this.parent.children = this.parent.children.filter(
          (node) => node !== this,
        );
    }
    querySelectorAll(selector) {
      if (calendar && selector === "[data-period]")
        return [get("all"), get("upcoming"), get("past")];
      return [];
    }
    closest() {
      return null;
    }
    querySelector(selector) {
      if (selector === ".events-regions") return get("regions");
      if (selector === 'button[type="reset"]') return get("reset");
      return (
        this.children.find((item) => {
          if (item.dataset?.date)
            return selector === '[data-date="' + item.dataset.date + '"]';
          if (selector === 'a[href=""]') return item.href === "";
          if (selector.includes("[data-entry-reload]"))
            return item.dataset?.entryReload !== undefined;
          if (selector === "[data-entry-hint]")
            return item.dataset?.entryHint !== undefined;
          return false;
        }) ?? null
      );
    }
    contains(node) {
      return this.children.includes(node);
    }
    focus() {
      document.activeElement = this;
    }
  }
  const get = (id) => ids.get(name + "-" + id);
  const document = Object.assign(new Node(), {
    readyState: early ? "loading" : "interactive",
    visibilityState: "visible",
    createTextNode: String,
    getElementById: (id) => ids.get(id) ?? null,
    querySelector: (selector) => {
      if (selector.includes("#" + name + "-loading-help"))
        return get("loading-help") ?? null;
      if (selector === "." + name + "-shell")
        return { before: (node) => ids.set(node.id, node) };
      return included && selector.includes("groups-data.js") ? {} : null;
    },
    createElement: () => new Node(),
    body: Object.assign(new Node(), {
      prepend(node) {
        ids.set(node.id, node);
      },
    }),
    head: {
      append(node) {
        requests.push(node.src);
        node.onerror();
      },
    },
  });
  const location = new URL(
    calendar?.href ??
      name +
        ".html?city=试验市&when=weekend&city=&q=a%26b+%2B&period=all" +
        (name === "events" ? "#e-test-1" : "#discover-events-heading"),
    base,
  );
  const original = location.href;
  location.reload = () => reloads.push(location.href);
  const window = Object.assign(new Node(), {
    location,
    scrollY: 0,
    scrollTo() {},
    history: {
      state: calendar?.state ?? null,
      replaceState(state, _, url) {
        this.state = state;
        if (url) location.href = new URL(url, location).href;
      },
      pushState(state, _, url) {
        this.previous = { href: location.href, state: this.state };
        this.replaceState(state, _, url);
      },
    },
    setTimeout() {},
    clearTimeout() {},
    events: invalid
      ? {}
      : {
          schemaVersion: "idol-events-v1",
          coverage: "partial",
          updatedAt: "2026-12-26T04:00:00Z",
          events: calendar?.records ?? [],
        },
  });
  const run = () =>
    vm.runInNewContext(code, {
      window,
      document,
      location,
      structuredClone: globalThis.structuredClone,
      Blob,
      TextEncoder,
      URL: class extends URL {
        static createObjectURL(blob) {
          const url = "blob:fixture-" + blobs.size;
          blobs.set(url, blob);
          return url;
        }
      },
      URLSearchParams,
      Event,
      Element: Node,
      HTMLElement: Node,
      requestAnimationFrame: window.requestAnimationFrame ?? ((fn) => fn()),
      Date: calendar
        ? class extends Date {
            constructor(...args) {
              super(...(args.length ? args : [calendar.now]));
            }
            static now() {
              return calendar.now;
            }
          }
        : Date,
      clearTimeout() {},
      HTMLAnchorElement: class {},
      HTMLButtonElement: class {},
    });
  if (early) run();
  for (const key of [
    "feature",
    "group-list",
    "agenda",
    "city-list",
    "event-status",
    "events-heading",
    "group-status",
    "city-status",
    "quick",
    "loading-help",
    "app",
    "export",
    "result-status",
    "verification-summary",
  ]) {
    const id = name + "-" + key;
    ids.set(id, Object.assign(new Node(), { id }));
  }
  if (calendar) {
    for (const [, id] of calendar.html.matchAll(/\bid="(events-[^"]+)"/gu))
      if (!ids.has(id)) ids.set(id, Object.assign(new Node(), { id }));
    ids.set("events-regions", new Node());
    ids.set("events-reset", new Node());
    for (const [, period] of calendar.html.matchAll(/data-period="(\w+)"/gu))
      ids.set(
        "events-" + period,
        Object.assign(new Node(), { dataset: { period } }),
      );
  }
  if (legacy) get("loading-help").remove();
  else if (oldLink)
    get("loading-help").append(Object.assign(new Node(), { href: "" }));
  else
    get("loading-help").append(
      Object.assign(new Node(), {
        type: "button",
        hidden: true,
        dataset: { entryReload: "" },
      }),
      Object.assign(new Node(), { dataset: { entryHint: "" } }),
    );
  if (incomplete) get("city-list").remove();
  calendar?.prepare?.({ get, document, window });
  if (early) {
    document.readyState = "interactive";
    document.dispatchEvent(new Event("DOMContentLoaded"));
  } else run();
  return { get, window, document, requests, reloads, original, downloads };
}

const navigation = await bundle(false, "src/site/nav.ts");
const events = await bundle(true, "src/events/page.ts");
const published = await bundle(true);
function assertReload(page) {
  const help = page.get("loading-help");
  assert.equal(help.querySelector('a[href=""]'), null);
  const retry = help.querySelector("button[data-entry-reload]");
  assert.equal(retry.type, "button");
  assert.equal(retry.hidden, false);
  const hint = help.querySelector("[data-entry-hint]");
  if (hint) assert.equal(hint.hidden, true);
  assert.deepEqual(page.reloads, []);
  assert.match(
    page.original,
    /\?city=.*&city=&q=a%26b\+%2B&period=all#(?:e-test-1|discover-events-heading)$/u,
  );
  retry.dispatchEvent(new Event("click"));
  assert.deepEqual(page.reloads, [page.original]);
  assert.equal(page.window.location.href, page.original);
}

test("仅共用导航可用时，手动重试只刷新一次，保留真实查询、重复参数和锚点", () => {
  for (const name of ["events", "discover"])
    for (const base of ["https://example.invalid/site/", "file:///C:/offline/"])
      for (const oldLink of [false, true]) {
        const page = openPage(navigation, { name, base, oldLink, early: true });
        assertReload(page);
        assert.deepEqual(page.requests, []);
      }
});

test("导航早于旧发现脚本时，文档就绪后移除晚到的空地址，不重复绑定", () => {
  const page = openPage(navigation);
  const old = page.document.createElement("a");
  old.href = "";
  page.get("loading-help").append(old);
  old.focus();
  page.window.dispatchEvent(new Event("load"));
  assert.equal(
    page.document.activeElement,
    page.get("loading-help").querySelector("button[data-entry-reload]"),
  );
  assertReload(page);
});

test("演出资料失败时，无共用导航、脚本顺序颠倒及历史页面均可原址刷新", () => {
  for (const scripts of [
    events,
    events + "\n" + navigation,
    navigation + "\n" + events,
  ])
    for (const settings of [
      { legacy: true },
      { early: true },
      { oldLink: true },
      {},
    ]) {
      const page = openPage(scripts, {
        name: "events",
        ...settings,
        invalid: true,
      });
      assert.equal(page.get("export").disabled, true);
      assert.match(page.get("result-status").textContent, /暂时无法读取/u);
      assertReload(page);
    }
});

test("日程标题只定位，不重置月历、已选日、未提交草稿及跨月跟随的今天", async () => {
  const markup = await html("events");
  for (const mode of ["popstate", "hashchange", "retained"]) {
    const calendar = {
      html: markup,
      href: "https://example.invalid/events.html",
      now: Date.parse("2028-02-29T15:59:59.999Z"),
    };
    const page = openPage(events, { name: "events", calendar });
    const { get, window, document } = page;
    const { history, location } = window;
    assert.equal(
      get("loading-help"),
      undefined,
      get("result-status").textContent,
    );
    get("today").dispatchEvent(new Event("click"));
    get("month-view").dispatchEvent(new Event("click"));
    get("month-grid")
      .querySelector('[data-date="2028-02-29"]')
      .dispatchEvent(new Event("click"));
    get("advanced").open = true;
    get("regions").open = true;
    get("query").value = "未提交";
    // 原生标题跳转前，页面会为离开的地址记录历史。浏览器对新条目可能清空或沿用状态。
    window.dispatchEvent(new Event("pagehide"));
    const before = { href: location.href, state: history.state };
    if (mode !== "retained") history.state = null;
    location.hash = "events-heading";
    get("heading").focus();
    if (mode !== "hashchange") window.dispatchEvent(new Event("popstate"));
    window.dispatchEvent(new Event("hashchange"));
    assert.equal(document.activeElement, get("heading"));
    assert.equal(get("query").value, "未提交");
    const checkView = (field, date) => {
      assert.equal(field("month-view")["aria-pressed"], "true");
      assert.equal(field("today")["aria-pressed"], "true");
      assert.equal(field("advanced").open, true);
      assert.equal(field("regions").open, true);
      assert.equal(field("from").value, date);
      assert.equal(field("to").value, date);
    };
    checkView(get, "2028-02-29");
    assert.equal(history.state.eventsView.url, location.href);
    assert.equal(history.state.eventsView.selectedDate, "2028-02-29");
    const after = { href: location.href, state: history.state };
    for (const step of [before, after]) {
      location.href = step.href;
      history.state = step.state;
      window.dispatchEvent(new Event("popstate"));
      window.dispatchEvent(new Event("hashchange"));
      checkView(get, "2028-02-29");
    }
    calendar.now++;
    window.dispatchEvent(new Event("focus"));
    checkView(get, "2028-03-01");
    assert.equal(location.hash, "#events-heading");
    assert.equal(location.searchParams.get("from"), "2028-03-01");
    assert.equal(history.state.eventsView.selectedDate, "");
    const reloaded = openPage(events, {
      name: "events",
      calendar: { ...calendar, href: location.href, state: history.state },
    });
    checkView(reloaded.get, "2028-03-01");
    // 查询改变时即便同为标题锚点，手写日期仍是绝对值；真正的场次锚点仍交给原路由。
    history.state = null;
    location.search = "?from=2028-02-28&to=2028-02-28";
    window.dispatchEvent(new Event("popstate"));
    assert.equal(get("today")["aria-pressed"], "false");
    assert.equal(get("from").value, "2028-02-28");
    location.hash = "e-missing";
    window.dispatchEvent(new Event("hashchange"));
    assert.match(get("filter-notice").textContent, /活动标识无效/u);
  }
});

async function calendarFixture() {
  const updatedAt = "2026-12-26T04:00:00Z";
  const past = "e-fixture-past";
  const future = "e-fixture-future";
  const records = [past, future].map((id) => ({
    id,
    title: "合成活动 " + id,
    status: "scheduled",
    date: id === past ? "2028-02-28" : "2028-03-01",
    startsAt: "15:00",
    endsAt: "19:00",
    opensAt: null,
    province: "广东省",
    city: "深圳",
    venue: null,
    address: null,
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
  }));
  const code = await bundle(true, "src/events/page.ts", {
    initializedAt: updatedAt,
    history: [],
    active: records.map(({ id }) => [id, 0, updatedAt, updatedAt]),
  });
  const calendar = {
    html: await html("events"),
    now: Date.parse("2028-02-29T04:00:00Z"),
    records,
  };
  const mount = (href, state, prepare) =>
    openPage(code, {
      name: "events",
      calendar: {
        html: calendar.html,
        records,
        href,
        state,
        prepare,
        get now() {
          return calendar.now;
        },
      },
    });
  const check = async (page, ids) => {
    assert.equal(
      page.get("loading-help"),
      undefined,
      page.get("result-status").textContent,
    );
    assert.deepEqual(
      page.get("list").children.map((item) => item.id),
      ids,
    );
    assert.equal(page.get("export").disabled, false);
    page.get("export").click();
    assert.equal(
      page.downloads.length,
      1,
      page.get("result-status").textContent,
    );
    const ics = await page.downloads.pop().text();
    assert.deepEqual(
      ics.match(/^UID:.+$/gmu),
      ids.map((id) => "UID:" + id + "@idol-events.local"),
    );
  };
  return { calendar, past, future, mount, check };
}

test("历史场次跳至标题后，刷新、后退和前进的列表和 ICS 成员保持一致", async () => {
  const { calendar, past, future, mount, check } = await calendarFixture();
  for (const [suffix, ids] of [
    ["#" + past, [past, future]],
    ["?event=" + past, [past, future]],
    ["?event=" + future + "#" + past, [past, future]],
    ["?period=upcoming#" + past, [future]],
    ["?period=past#" + past, [past]],
    ["?city=深圳#" + past, [future]],
  ]) {
    const page = mount("https://example.invalid/events.html" + suffix);
    const { window } = page;
    const { location, history } = window;
    await check(page, ids);
    window.dispatchEvent(new Event("pagehide"));
    const before = { href: location.href, state: history.state };
    history.state = null;
    location.hash = "events-heading";
    window.dispatchEvent(new Event("popstate"));
    window.dispatchEvent(new Event("hashchange"));
    const after = { href: location.href, state: history.state };
    assert.equal(after.href, before.href.split("#")[0] + "#events-heading");
    await check(page, ids);
    await check(mount(after.href, after.state), ids);
    for (const step of [before, after]) {
      location.href = step.href;
      history.state = step.state;
      window.dispatchEvent(new Event("popstate"));
      window.dispatchEvent(new Event("hashchange"));
      await check(page, ids);
    }
    // 没有匹配快照的新链接仍按默认近期展示，不从其他历史条目继承全部日期。
    if (ids.length === 2) {
      await check(mount(after.href), [future]);
      await check(mount(after.href, before.state), [future]);
      // 点击近期时先保存离开的“全部”。反向切换也不能扩大原来仅有近期的标题条目。
      page.get("upcoming").click();
      await check(page, [future]);
      await check(mount(history.previous.href, history.previous.state), ids);
      const fresh = mount(after.href);
      fresh.get("all").click();
      const { previous } = fresh.window.history;
      await check(mount(previous.href, previous.state), [future]);
    }
  }
  // 进入时尚未结束。标题页停留到结束点后再返回，历史条目不能按首次访问重新放宽。
  for (const [suffix, period] of [
    ["#" + past, "upcoming"],
    ["?event=" + past, "upcoming"],
    ["?period=upcoming#" + past, "upcoming"],
    ["?event=" + past + "&period=all", "all"],
  ]) {
    calendar.now = Date.parse("2028-02-28T10:59:59.999Z");
    const page = mount("https://example.invalid/events.html" + suffix);
    const { window } = page;
    const { location, history } = window;
    await check(page, [past, future]);
    const link = { href: location.href, state: history.state };
    assert.equal(link.state.eventsView.period, period);
    history.state = null;
    location.hash = "events-heading";
    window.dispatchEvent(new Event("popstate"));
    window.dispatchEvent(new Event("hashchange"));
    const heading = { href: location.href, state: history.state };
    calendar.now++;
    window.dispatchEvent(new Event("focus"));
    const ids = period === "all" ? [past, future] : [future];
    await check(page, ids);
    for (const step of [link, heading]) {
      location.href = step.href;
      history.state = step.state;
      window.dispatchEvent(new Event("popstate"));
      window.dispatchEvent(new Event("hashchange"));
      await check(page, ids);
      assert.equal(page.get("period").value, period);
      if (step === link && period === "upcoming")
        assert.ok(page.get("linked").children.some((node) => node.id === past));
      await check(mount(step.href, step.state), ids);
    }
    const direct = suffix.includes("period=upcoming")
      ? [future]
      : [past, future];
    await check(mount(link.href), direct);
    await check(mount(link.href, heading.state), direct);
  }
});

test("旧链接跨结束点刷新或回退时，按实际阅读的场次恢复独立定位区和归档预览", async () => {
  const { calendar, past, future, mount, check } = await calendarFixture();
  const href = "https://example.invalid/events.html?event=" + past;
  const frames = [];
  const settle = () => {
    while (frames.length) frames.shift()();
  };
  // 只模拟布局和帧调度，卡片的生成、移区、历史读写与导出走实际页面。
  const layout = { list: 4668, linked: 640, "archive-list": 1500 };
  const prepare = ({ get, document, window }) => {
    window.innerWidth = 320;
    window.innerHeight = 700;
    window.requestAnimationFrame = (fn) => frames.push(fn);
    window.scrollTo = ({ top }) => (window.scrollY = top);
    window.scrollBy = ({ top }) => (window.scrollY += top);
    get("archive").querySelector = () => ({});
    const lookup = document.getElementById;
    document.getElementById = (id) => {
      if (id !== past) return lookup(id);
      for (const area of Object.keys(layout)) {
        const card = get(area).children.find((item) => item.id === id);
        if (!card) continue;
        card.parentElement = get(area);
        card.closest = (selector) =>
          selector === "." + card.className ? card : null;
        card.scrollIntoView = () => (window.scrollY = layout[area] + 32);
        card.getBoundingClientRect = () => ({
          top: layout[area] - window.scrollY,
          height: card.hidden ? 0 : 720,
        });
        return card;
      }
      return null;
    };
    document.elementFromPoint = () => document.getElementById(past);
  };
  calendar.now = Date.parse("2028-02-28T10:59:59.999Z");
  const original = mount(href, null, prepare);
  const { window } = original;
  const { state } = window.history;
  assert.equal(state.eventsView.y, 4700);
  assert.equal(state.eventsView.position.id, past);
  assert.equal(state.eventsView.position.top, -32);
  for (const [area, instant] of [
    ["list", calendar.now],
    ["linked", calendar.now + 1],
    ["archive-list", Date.parse("2028-03-01T11:00:00Z")],
  ]) {
    calendar.now = instant;
    window.scrollY = 0;
    window.history.state = state;
    window.dispatchEvent(new Event("popstate"));
    const refreshed = mount(href, state, prepare);
    settle();
    for (const page of [original, refreshed]) {
      assert.ok(page.get(area).children.some((node) => node.id === past));
      assert.equal(page.window.scrollY, layout[area] + 32);
      page.window.dispatchEvent(new Event("pagehide"));
      const saved = page.window.history.state.eventsView;
      assert.equal(saved.position.id, past);
      assert.equal(saved.position.top, -32);
      if (area === "linked") await check(page, [future]);
      if (area === "archive-list")
        assert.equal(page.get("export").disabled, true);
    }
  }
  // 两帧之间同一场次换了节点，位置以新节点为准。
  const replaced = mount(href, state, prepare);
  replaced.get("archive-list").replaceChildren();
  replaced.get("archive").hidden = true;
  replaced.get("linked").hidden = false;
  replaced.get("linked").append({ id: past, className: "events-entry" });
  settle();
  assert.equal(replaced.window.scrollY, layout.linked + 32);
  // 第二帧不能按旧节点或旧像素位置覆盖用户已到达的新页面。
  for (const change of ["撤下", "冲突", "隐藏", "移除", "换页", "离开"]) {
    const page = mount(href, state, prepare);
    const card = page.document.getElementById(past);
    if (change === "撤下") card.className = "events-change";
    if (change === "冲突") card.className = "events-change events-stale";
    if (change === "隐藏") card.hidden = true;
    if (change === "移除") page.get("archive-list").replaceChildren();
    if (change === "换页") page.window.location.hash = "events-heading";
    if (change === "离开") page.window.dispatchEvent(new Event("pagehide"));
    page.window.scrollY = 90;
    settle();
    assert.equal(page.window.scrollY, 90, change);
  }
  // 同一地址可快速前进再后退。前一轮对齐不能干扰新的条目；没有锚点的旧快照仍按像素恢复。
  const replay = mount(href, state, prepare);
  frames.shift()();
  const lateAlignment = frames.shift();
  replay.window.history.state = {
    eventsView: { ...state.eventsView, position: undefined, y: 275 },
  };
  replay.window.dispatchEvent(new Event("popstate"));
  settle();
  lateAlignment();
  assert.equal(replay.window.scrollY, 275);
  for (const top of [-720, 700]) {
    const resized = mount(
      href,
      {
        eventsView: { ...state.eventsView, position: { id: past, top } },
      },
      prepare,
    );
    settle();
    assert.equal(resized.window.scrollY, layout["archive-list"]);
  }
});

test("跨年恢复时先跳转标题也会更新本周末，清除标题锚点时保留相对日期", async () => {
  const calendar = {
    html: await html("events"),
    href: "file:///C:/offline/events.html",
    now: Date.parse("2028-12-31T15:59:59.999Z"),
  };
  const { get, window } = openPage(events, { name: "events", calendar });
  const { location, history } = window;
  get("weekend").dispatchEvent(new Event("click"));
  assert.equal(get("from").value, "2028-12-31");
  assert.equal(get("to").value, "2028-12-31");
  calendar.now++;
  for (const hash of ["#events-heading", ""]) {
    history.state = null;
    location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
    assert.equal(location.hash, hash);
    assert.equal(get("weekend")["aria-pressed"], "true");
    assert.equal(get("today")["aria-pressed"], "false");
    assert.equal(get("from").value, "2029-01-06");
    assert.equal(get("to").value, "2029-01-07");
    assert.equal(history.state.eventsView.shortcut, "weekend");
    assert.equal(history.state.eventsView.url, location.href);
  }
});

test("发布脚本无需整表，早于网页或遇到旧目录时仍能挂载", async () => {
  for (const code of [published, published + "\n" + navigation]) {
    assert.ok(!code.includes("assets/groups-data.js"));
    for (const legacy of [true, false]) {
      const page = openPage(code, { legacy, early: true, included: legacy });
      await tick();
      assert.match(page.get("event-status").textContent, /试验/u);
      assert.equal(page.get("events-heading").textContent, "本周末演出");
      assert.equal(page.get("loading-help"), undefined);
      assert.deepEqual(page.requests, []);
    }
  }
});

test("发现页挂载不完整或资料无效时，无导航脚本、乱序及旧页面均能原址重试一次", async () => {
  for (const scripts of [
    published,
    published + "\n" + navigation,
    navigation + "\n" + published,
  ])
    for (const settings of [
      {},
      { legacy: true },
      { oldLink: true },
      { early: true },
    ])
      for (const bad of [{ invalid: true }, { incomplete: true }]) {
        const failed = openPage(scripts, { ...settings, ...bad });
        await tick();
        failed.window.dispatchEvent(new Event("load"));
        assert.match(
          failed.get("event-status").textContent,
          /无法读取|页面内容不完整/u,
        );
        assert.equal(failed.get("event-status").role, "alert");
        const urls = failed
          .get("loading-help")
          .children.map((item) => item.href);
        assertReload(failed);
        if (settings.legacy)
          assert.ok(
            urls.includes("events/index.html") &&
              urls.includes("groups/index.html"),
          );
        assert.deepEqual(failed.requests, []);
      }
});

test("旧网页的目录乱序或失败都不发第二次请求，独立开发入口仍可按原方式降级", async () => {
  const code = (await bundle(false)) + "\n" + navigation;
  for (const ok of [false, true]) {
    const page = openPage(code, { legacy: true, included: true });
    const retry = page
      .get("loading-help")
      .querySelector("button[data-entry-reload]");
    assert.ok(retry);
    page.document.activeElement = retry;
    if (ok)
      page.window.IDOL_GROUPS_DATA = {
        schemaVersion: "idol-catalog-v1",
        archiveDate: "2026-12-26",
        groups: [],
      };
    page.window.dispatchEvent(new Event("load"));
    await tick();
    assert.deepEqual(page.requests, []);
    if (ok) {
      assert.equal(page.get("loading-help"), undefined);
      assert.equal(page.document.activeElement, page.get("events-heading"));
    } else {
      assert.match(
        page.get("event-status").textContent,
        /演出关联资料暂时无法读取/u,
      );
      assert.ok(page.get("loading-help"));
      assertReload(page);
    }
  }
  const page = openPage(code);
  await tick();
  assert.deepEqual(page.requests, ["assets/groups-data.js"]);
  assert.match(
    page.get("event-status").textContent,
    /演出关联资料暂时无法读取/u,
  );
  assert.ok(page.get("loading-help"));
  assertReload(page);
});
