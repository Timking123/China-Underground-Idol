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
    const head = direct.split('<div class="' + page + '-shell">')[0];
    const help = head.match(/<aside\b[^>]*>[\s\S]*?<\/aside>/u)?.[0] ?? "";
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
      /<span data-entry-hint>用浏览器刷新本页，[^<]+<\/span>/u,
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
async function bundle(inline, entry = "src/discover/page.ts") {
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
  } = {},
) {
  const ids = new Map();
  const requests = [];
  const reloads = [];
  class Node extends globalThis.EventTarget {
    children = [];
    dataset = {};
    hidden = false;
    classList = { toggle() {} };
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
    replaceWith(node) {
      this.parent.append(node);
      this.remove();
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    querySelector(selector) {
      return (
        this.children.find((item) => {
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
    name +
      ".html?city=试验市&when=weekend&city=&q=a%26b+%2B&period=all#e-test-1",
    base,
  );
  const original = location.href;
  location.reload = () => reloads.push(location.href);
  const window = Object.assign(new Node(), {
    location,
    setTimeout() {},
    clearTimeout() {},
    events: invalid
      ? {}
      : {
          schemaVersion: "idol-events-v1",
          coverage: "partial",
          updatedAt: "2026-12-26T04:00:00Z",
          events: [],
        },
  });
  const run = () =>
    vm.runInNewContext(code, {
      window,
      document,
      location,
      structuredClone: globalThis.structuredClone,
      URL,
      URLSearchParams,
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
  if (early) {
    document.readyState = "interactive";
    document.dispatchEvent(new Event("DOMContentLoaded"));
  } else run();
  return { get, window, document, requests, reloads, original };
}

const navigation = await bundle(false, "src/site/nav.ts");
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
    /\?city=.*&city=&q=a%26b\+%2B&period=all#e-test-1$/u,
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
  page.window.dispatchEvent(new Event("load"));
  assertReload(page);
});

test("演出资料失败时，无共用导航、脚本顺序颠倒及历史页面均可原址刷新", async () => {
  const code = await bundle(true, "src/events/page.ts");
  for (const scripts of [
    code,
    code + "\n" + navigation,
    navigation + "\n" + code,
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

test("发布脚本无需整表，早于网页或遇到旧目录时仍能挂载，挂载不完整和活动无效均保留退路", async () => {
  const code = (await bundle(true)) + "\n" + navigation;
  assert.ok(!code.includes("assets/groups-data.js"));
  for (const legacy of [true, false]) {
    const page = openPage(code, { legacy, early: true, included: legacy });
    await tick();
    assert.match(page.get("event-status").textContent, /试验/u);
    assert.equal(page.get("events-heading").textContent, "本周末演出");
    assert.equal(page.get("loading-help"), undefined);
    assert.deepEqual(page.requests, []);
    for (const bad of [{ invalid: true }, { incomplete: true }]) {
      const failed = openPage(code, { legacy, ...bad });
      await tick();
      assert.match(
        failed.get("event-status").textContent,
        /无法读取|页面内容不完整/u,
      );
      assert.equal(failed.get("event-status").role, "alert");
      const urls = failed.get("loading-help").children.map((item) => item.href);
      assertReload(failed);
      if (legacy)
        assert.ok(
          urls.includes("events/index.html") &&
            urls.includes("groups/index.html"),
        );
      assert.deepEqual(failed.requests, []);
    }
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
