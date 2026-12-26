import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const html = (page) => readFile(new URL(page + ".html", root), "utf8");

test("禁用脚本、入口请求失败或旧脚本覆盖状态文字后，首屏仍有目录和保留查询的重试", async () => {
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
    assert.doesNotMatch(help, /\bhidden\b|role="status"/u);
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
    const retry = help.match(/<a href="([^"]*)">重试当前页<\/a>/u)?.[1];
    assert.equal(retry, "");
    for (const base of [
      "https://example.invalid/site/",
      "file:///C:/offline/",
    ]) {
      const current = new URL(
        page +
          ".html?city=%E6%B7%B1%E5%9C%B3&city=&q=a%26b+%2B&when=weekend#old",
        base,
      );
      const target = new URL(retry, current);
      assert.equal(target.href, current.href.split("#")[0]);
    }
  }
});

// 在内存中执行实际发现页入口。数据、脚本请求和时钟均隔离，不载入真实资料。
async function bundle(inline) {
  const { outputFiles } = await build({
    absWorkingDir: fileURLToPath(root),
    entryPoints: ["src/discover/page.ts"],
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
    legacy = false,
    included = false,
    early = false,
    invalid = false,
    incomplete = false,
  } = {},
) {
  const ids = new Map();
  const requests = [];
  class Node extends globalThis.EventTarget {
    children = [];
    classList = { toggle() {} };
    append(...nodes) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = nodes;
    }
    setAttribute(key, value) {
      this[key] = value;
    }
    remove() {
      ids.delete(this.id);
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    querySelector() {
      return this.children.find((item) => item.href === "");
    }
    contains(node) {
      return this.children.includes(node);
    }
    focus() {
      document.activeElement = this;
    }
  }
  const get = (id) => ids.get("discover-" + id);
  const document = Object.assign(new Node(), {
    readyState: early ? "loading" : "interactive",
    getElementById: (id) => ids.get(id) ?? null,
    querySelector: (selector) =>
      included && selector.includes("groups-data.js") ? {} : null,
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
    "https://example.invalid/discover.html?city=试验市&when=weekend",
  );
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
  ]) {
    const id = "discover-" + key;
    ids.set(id, Object.assign(new Node(), { id }));
  }
  if (legacy) get("loading-help").remove();
  else get("loading-help").append(Object.assign(new Node(), { href: "" }));
  if (incomplete) get("city-list").remove();
  if (early) {
    document.readyState = "interactive";
    document.dispatchEvent(new Event("DOMContentLoaded"));
  } else run();
  return { get, window, document, requests };
}

test("发布脚本无需整表，早于网页或遇到旧目录时仍能挂载，挂载不完整和活动无效均保留退路", async () => {
  const code = await bundle(true);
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
      assert.equal(urls.filter((url) => url === "").length, 1);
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
  const code = await bundle(false);
  for (const ok of [false, true]) {
    const page = openPage(code, { legacy: true, included: true });
    const retry = page.get("loading-help").querySelector('a[href=""]');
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
});
