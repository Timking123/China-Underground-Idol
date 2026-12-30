import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";
import { build } from "esbuild";
import {
  buildGroupCatalog,
  groupRecoveryIndex,
  readDisplayMap,
} from "../scripts/groupCatalog.mjs";
import { groupDetailOptions } from "../scripts/groupDetailBuild.mjs";
import { readEventAssets } from "../scripts/eventAssets.mjs";
import { readVerification } from "../scripts/prerenderVerification.mjs";
import { sha256 } from "../scripts/validateMedia.mjs";
import { entryPoints } from "../scripts/siteManifest.mjs";
import { snapshot, TRIPS_KEY } from "../src/preferences/trips.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = async (file) =>
  JSON.parse(await readFile(path.join(root, file), "utf8"));
const catalog = await buildGroupCatalog(root);
const recovery = groupRecoveryIndex(catalog);
const { dataset } = await readEventAssets(root);
const records = await json("data/event-verifications.v1.json");
const verification = await readVerification(root, dataset.events);
const updates = await json("data/updates.v1.json");
const calendar = await verification.calendarPlugin(dataset, updates);
const media = (await json("assets/media-optimized/manifest.v1.json")).images;
const images = Object.fromEntries(
  Object.entries(media).map(([key, image]) => [
    key,
    [
      image.width,
      image.height,
      image.sha256.slice(0, 20),
      ...image.variants.map((v) => v.width),
    ],
  ]),
);
const prefs = {
  group: catalog.groups.map((g) => g.id),
  event: dataset.events.map((e) => e.id),
  city: [
    ...new Set(
      [
        ...catalog.groups.map((g) => g.activity.city),
        ...dataset.events.map((e) => e.city),
      ].filter(Boolean),
    ),
  ],
};
const mapIds = new Set(
  (await readDisplayMap(root, "archive")).groups.map((g) => g.id),
);
const full = {
  absWorkingDir: root,
  entryPoints: { group: entryPoints.group },
  outdir: "assets",
  write: false,
  bundle: true,
  format: "iife",
  target: "es2022",
  platform: "browser",
  charset: "utf8",
  minify: true,
  legalComments: "none",
  logLevel: "silent",
  define: {
    __PUBLISHED_PREFERENCES__: "true",
    __PREFERENCE_INDEX__: JSON.stringify(prefs),
    __DIRECTORY_ONLY__: JSON.stringify(
      prefs.group.filter((id) => !mapIds.has(id)),
    ),
    __IMAGE_INDEX__: JSON.stringify(images),
    __EVENT_CHANGE_SUMMARIES__: JSON.stringify(
      Object.fromEntries(
        [...verification.summaries(updates)].filter(
          ([, item]) => !item.withdrawn,
        ),
      ),
    ),
  },
  plugins: [
    calendar,
    {
      name: "original-group-input",
      setup(builder) {
        builder.onLoad({ filter: /variants\.json$/ }, () => ({
          loader: "json",
          contents: "{}",
        }));
        // 原版用同一份目录构造临时索引，独立运行无需事先写入 .build。
        builder.onResolve({ filter: /group-recovery\.json$/ }, () => ({
          path: "index",
          namespace: "original",
        }));
        builder.onLoad({ filter: /.*/, namespace: "original" }, () => ({
          loader: "json",
          contents: JSON.stringify(recovery),
        }));
      },
    },
  ],
};
const detail = groupDetailOptions(full, catalog, dataset, calendar);
const bundle = async (options) =>
  (await build(options)).outputFiles[0].contents;
const script = await bundle(detail);
const perGroup = (data, id) => ({
  ...data,
  events: data.events.filter((event) =>
    event.performers.some((p) => p.groupId === id),
  ),
});

// 通过真实打包器读取最终内联对象，断言字段顺序、时间、全部证据和关联均无损。
async function capture(options) {
  const contents = await bundle({
    ...options,
    entryPoints: undefined,
    stdin: {
      resolveDir: path.join(root, "src/groups"),
      contents: `import events from "../../data/events.v1.json";
    import verification from "../../data/event-verifications.v1.json";
    import recovery from "../../.build/group-recovery.json";
    import {validateEventDataset} from "../events/model";
    import {validateEventVerificationDataset} from "../events/verification";
    const prefs=__PREFERENCE_INDEX__;
    const verified=validateEventDataset(events,prefs.group).valid && validateEventVerificationDataset(verification,events.events).valid;
    const positions=prefs.group.map(id=>recovery.imageIndexFor?.(id));
    globalThis.result=JSON.stringify({events,verification,recovery,verified,prefs,positions,images:__IMAGE_INDEX__,changes:__EVENT_CHANGE_SUMMARIES__});`,
    },
  });
  const sandbox = { URL, atob: globalThis.atob };
  runInNewContext(Buffer.from(contents).toString(), sandbox);
  return JSON.parse(sandbox.result);
}

test("逐团比较完整目录、回退指纹、演出原序、核验依据和 visual 优先的图片索引", async () => {
  const actual = await capture(detail);
  assert.ok(actual.verified);
  assert.deepEqual(actual.prefs, prefs);
  assert.ok(catalog.groups.length >= 485);
  assert.equal(
    Object.keys(actual.recovery.groups).length,
    catalog.groups.length,
  );
  assert.ok(JSON.stringify(actual.recovery) === JSON.stringify(recovery));
  const used = new Set(),
    links = new Set();
  assert.equal(actual.images.length, catalog.groups.length);
  for (const [position, group] of catalog.groups.entries()) {
    assert.equal(actual.positions[position], position);
    const row = actual.recovery.groups[group.id];
    assert.equal(row.sha256, sha256(JSON.stringify(group)), group.id);
    assert.notEqual(row.source?.url, group.officialUrl);
    const expected = perGroup(dataset, group.id);
    assert.ok(
      JSON.stringify(perGroup(actual.events, group.id)) ===
        JSON.stringify(expected),
      group.id,
    );
    for (const e of expected.events) links.add(e.id);
    const image = group.visual ?? group.avatar;
    if (image) {
      used.add(image.src);
      assert.deepEqual(actual.images[position], images[image.src], group.id);
    } else assert.equal(actual.images[position], null, group.id);
  }
  assert.ok(
    JSON.stringify(actual.events) ===
      JSON.stringify({
        ...dataset,
        events: dataset.events.filter((e) => links.has(e.id)),
      }),
  );
  assert.ok(
    JSON.stringify(actual.verification) ===
      JSON.stringify({
        ...records,
        records: records.records.filter((r) => links.has(r.eventId)),
      }),
  );
  // 云梦已由上海团体资料补证。秘境仅有多地场次，不能据场次写入主活动地。
  assert.equal(actual.recovery.groups.g410.activity.city, "上海市");
  assert.equal(actual.recovery.groups.g928.activity.province, null);
  assert.equal(actual.recovery.groups.g928.activity.city, null);
  assert.match(
    actual.recovery.groups.g105.source.url,
    /^https:\/\/weibo\.com\/detail\/\d+$/u,
  );
  assert.ok(perGroup(actual.events, "g410").events.length);
  console.log(
    "团档覆盖",
    catalog.groups.length,
    "演出",
    links.size,
    dataset.events.length,
    "核验",
    actual.verification.records.length,
    records.records.length,
    "图片",
    used.size,
    Object.keys(images).length,
  );
});

test("从实际团档脚本回读每场三项核验文字，无核验的场次仍使用原模型，开发入口保留核验层", async () => {
  const expected = Object.fromEntries(
    dataset.events
      .filter((event) =>
        event.performers.some((p) => prefs.group.includes(p.groupId)),
      )
      .map((event) => [
        event.id,
        {
          venue: verification.field(event, "venue"),
          startsAt: verification.field(event, "startsAt"),
          endsAt: verification.field(event, "endsAt"),
        },
      ]),
  );
  // 在真正的入口读出所有内联标签，避免只测构造器或另写一个代替入口的打包样例。
  const readLabels = (bytes) => {
    const all = [];
    runInNewContext(Buffer.from(bytes).toString(), {
      URL,
      atob: globalThis.atob,
      JSON: {
        stringify: JSON.stringify,
        parse(...args) {
          const value = JSON.parse(...args);
          if (value && Object.hasOwn(value, Object.keys(expected)[0]))
            all.push(value);
          return value;
        },
      },
    });
    return all;
  };
  assert.deepEqual(readLabels(script), [expected]);
  assert.ok(Object.keys(expected).some((id) => !verification.record(id)));
  assert.ok(!Buffer.from(script).toString().includes(records.schemaVersion));
  const development = await bundle(full);
  assert.deepEqual(readLabels(development), []);
  assert.ok(
    Buffer.from(development).toString().includes(records.schemaVersion),
  );
});

test("回读前替换单个团档核验标签或改动已核验的来源均拒绝", async () => {
  const altered = {
    name: "alter-group-fields",
    setup(builder) {
      const define = builder.initialOptions.define;
      const fields = JSON.parse(JSON.parse(define.__GROUP_EVENT_FIELDS__));
      const first = Object.values(fields)[0];
      first.endsAt = first.endsAt === "23:59" ? "23:58" : "23:59";
      define.__GROUP_EVENT_FIELDS__ = JSON.stringify(JSON.stringify(fields));
    },
  };
  await assert.rejects(
    bundle({ ...detail, plugins: [...detail.plugins, altered] }),
    /团档核验标签在打包前被替换/,
  );
  const copy = globalThis.structuredClone(dataset);
  const isolated = await readVerification(root, copy.events);
  const bound = await isolated.calendarPlugin(copy, updates);
  const options = groupDetailOptions(
    { ...full, plugins: [bound, ...full.plugins.slice(1)] },
    catalog,
    copy,
    bound,
  );
  const mismatch = /生成团档核验标签时来源与校验版本不一致/;
  const first = copy.events[0];
  const venue = first.venue;
  first.venue = "核验后的替换场馆";
  await assert.rejects(bundle(options), mismatch);
  first.venue = venue;
  isolated.record(records.records[0].eventId).summary += "替换核验依据";
  await assert.rejects(bundle(options), mismatch);
});

test("按团号和按原路径得到相同的候选图、尺寸，原路径换图仍依内容指纹换址", async () => {
  const sources = catalog.groups.map(
    (group) => (group.visual ?? group.avatar)?.src ?? null,
  );
  const render = async (options) => {
    const contents = await bundle({
      ...options,
      entryPoints: undefined,
      stdin: {
        resolveDir: path.join(root, "src/groups"),
        contents: `import recovery from "../../.build/group-recovery.json";
        import {responsiveImage} from "../media/images";
        globalThis.result=JSON.stringify(__PREFERENCE_INDEX__.group.map((id,i)=>
          responsiveImage(globalThis.sources[i]??"assets/missing.jpg",
            {kind:"detail",groupPage:true,imageIndex:recovery.imageIndexFor?.(id)})));`,
      },
    });
    const sandbox = { sources, atob: globalThis.atob };
    runInNewContext(Buffer.from(contents).toString(), sandbox);
    return JSON.parse(sandbox.result);
  };
  const current = await render(detail);
  assert.deepEqual(current, await render(full));
  const i = sources.findIndex(Boolean);
  const src = sources[i];
  const replacement = globalThis.structuredClone(images);
  replacement[src][2] = sha256("模拟同名图片的新内容").slice(0, 20);
  const changed = groupDetailOptions(
    {
      ...full,
      define: { ...full.define, __IMAGE_INDEX__: JSON.stringify(replacement) },
    },
    catalog,
    dataset,
    calendar,
  );
  const next = await render(changed);
  assert.notEqual(current[i].src, next[i].src);
  assert.ok(next[i].srcset.includes(replacement[src][2]));
  assert.ok(!next[i].srcset.includes(images[src][2]));
  assert.ok(current[i].srcset.includes(images[src][2]));
});

test("直接查找不展开目录，仅解码目标团的完整指纹，缺号和伪造团号不命中", async () => {
  const contents = await bundle({
    ...detail,
    entryPoints: undefined,
    stdin: {
      resolveDir: path.join(root, "src/groups"),
      contents: `
      import recovery from "../../.build/group-recovery.json";
      globalThis.current=recovery;
    `,
    },
  });
  const decoded = [];
  const sandbox = {
    atob(value) {
      decoded.push(value.length);
      return globalThis.atob(value);
    },
  };
  const source = Buffer.from(contents).toString();
  const column = Buffer.from(
    prefs.group.map((id) => recovery.groups[id].sha256).join(""),
    "hex",
  ).toString("base64");
  assert.ok(source.includes(column));
  for (const invalid of [column.slice(4), "AAAA" + column])
    assert.throws(
      () => runInNewContext(source.replace(column, invalid), sandbox),
      /团档指纹长度不符/,
    );
  runInNewContext(source, sandbox);
  const current = sandbox.current;
  assert.deepEqual(decoded, []);
  for (const id of [
    "__proto__",
    "constructor",
    "g0001",
    "../g001",
    "g99999999",
    "g001\n",
  ]) {
    assert.equal(current.recoveryFor(id), undefined);
    assert.equal(current.imageIndexFor(id), undefined);
  }
  assert.deepEqual(decoded, []);
  for (const [position, id] of prefs.group.entries()) {
    const row = current.recoveryFor(id);
    assert.equal(JSON.stringify(row), JSON.stringify(recovery.groups[id]), id);
    assert.equal(current.imageIndexFor(id), position);
    assert.equal(current.recoveryFor(id), row);
    assert.equal(decoded.length, position + 1);
    assert.ok(decoded.at(-1) <= 48);
  }
  assert.equal(current.groups.g001, current.recoveryFor("g001"));
});

test("列出团号不展开回退资料，读取单团只还原本团出处和完整指纹", async () => {
  const contents = await bundle({
    ...detail,
    entryPoints: undefined,
    stdin: {
      resolveDir: path.join(root, "src/groups"),
      contents: `import recovery from "../../.build/group-recovery.json";
        globalThis.groups = recovery.groups;`,
    },
  });
  const names = [];
  const sandbox = {
    atob: globalThis.atob,
    encodeURIComponent(name) {
      names.push(name);
      return encodeURIComponent(name);
    },
  };
  runInNewContext(Buffer.from(contents).toString(), sandbox);
  assert.deepEqual(Object.keys(sandbox.groups), prefs.group);
  assert.equal(typeof sandbox.groups.hasOwnProperty, "function");
  assert.equal(names.length, 0);
  const wiki = catalog.groups.find(
    (g) =>
      recovery.groups[g.id].source?.url ===
      "https://chinaidols.fandom.com/zh/wiki/" + encodeURIComponent(g.name),
  );
  assert.ok(wiki && Object.hasOwn(sandbox.groups, wiki.id));
  const row = sandbox.groups[wiki.id];
  assert.equal(sandbox.groups[wiki.id], row);
  assert.deepEqual(Object.getOwnPropertyDescriptor(sandbox.groups, wiki.id), {
    value: row,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  assert.deepEqual(names, [wiki.name]);
  assert.equal(row.source.url, recovery.groups[wiki.id].source.url);
  assert.equal(row.sha256, sha256(JSON.stringify(wiki)));
  assert.ok(JSON.stringify(sandbox.groups) === JSON.stringify(recovery.groups));
});

test("其他入口和关注范围不裁剪，团页仅保留已关联场次的改场摘要", async () => {
  const original = await capture(full);
  assert.ok(JSON.stringify(original.events) === JSON.stringify(dataset));
  assert.ok(JSON.stringify(original.verification) === JSON.stringify(records));
  assert.deepEqual(original.images, images);
  const included = dataset.events.find((e) =>
    e.performers.some((p) => p.groupId !== null),
  );
  const excluded = dataset.events.find((e) =>
    e.performers.every((p) => p.groupId === null),
  );
  const summary = { sequence: 2, messages: ["场馆变更"] };
  const changed = {
    ...full,
    entryPoints,
    define: {
      ...full.define,
      __EVENT_CHANGE_SUMMARIES__: JSON.stringify({
        [included.id]: summary,
        [excluded.id]: summary,
      }),
    },
  };
  const options = groupDetailOptions(changed, catalog, dataset, calendar);
  assert.deepEqual(options.entryPoints, { group: entryPoints.group });
  assert.deepEqual((await capture(options)).changes, {
    [included.id]: summary,
  });
  assert.equal(
    options.define.__PREFERENCE_INDEX__,
    full.define.__PREFERENCE_INDEX__,
  );
  assert.equal(
    Object.keys(JSON.parse(changed.define.__EVENT_CHANGE_SUMMARIES__)).length,
    2,
  );
});

test("缺日历、目录顺序错代、变体缺失、校验后改写主档或构建索引都拒绝", async () => {
  assert.throws(
    () => groupDetailOptions(full, catalog, dataset, null),
    /已核验的日历/,
  );
  assert.throws(
    () =>
      groupDetailOptions(
        full,
        { ...catalog, groups: catalog.groups.slice().reverse() },
        dataset,
        calendar,
      ),
    /关注目录不一致/,
  );
  assert.throws(
    () =>
      groupDetailOptions(
        { ...full, define: { ...full.define, __IMAGE_INDEX__: "{}" } },
        catalog,
        dataset,
        calendar,
      ),
    /缺少已核验的变体/,
  );
  const edited = globalThis.structuredClone(dataset);
  edited.events.find((e) =>
    e.performers.every((p) => p.groupId === null),
  ).title += "已改";
  await assert.rejects(
    capture(groupDetailOptions(full, catalog, edited, calendar)),
    /与完整主档不一致/,
  );
  for (const key of [
    "__PREFERENCE_INDEX__",
    "__IMAGE_INDEX__",
    "__EVENT_CALENDAR__",
    "__GROUP_EVENT_FIELDS__",
  ]) {
    await assert.rejects(
      capture({
        ...detail,
        define: { ...detail.define },
        plugins: [
          ...detail.plugins,
          {
            name: "substitute",
            setup(builder) {
              builder.initialOptions.define[key] = "{}";
            },
          },
        ],
      }),
      /在打包前被替换/,
    );
  }
});

test("同源码与压缩配置下比较团档脚本，重复构建保持字节稳定", async () => {
  const gzip = (bytes) => gzipSync(bytes, { level: 9 }).length;
  const before = gzip(await bundle(full)),
    after = gzip(script);
  assert.equal(sha256(script), sha256(await bundle(detail)));
  assert.ok(after < before);
  console.log("团档 gzip9", before, "→", after, "节省", before - after);
});

// 不启动浏览器。用可控的预览计时器、滚动位置和读取结果驱动真实详情脚本。
async function openPreview(
  mode,
  positions,
  id = "g410",
  inspect,
  now,
  previous,
  referrer = "",
) {
  const offline = mode.startsWith("file");
  const requests = [],
    listeners = new Map(),
    storageListeners = new Set();
  const ready = Promise.withResolvers();
  let preview,
    renders = 0;
  class Node {
    dataset = {};
    classList = { add() {} };
    children = [];
    constructor(tag) {
      this.tag = tag;
      if (tag === "details") this.open = false;
    }
    append(...nodes) {
      for (const child of nodes)
        if (child instanceof Node) child.parentElement = this;
      this.children.push(...nodes);
    }
    closest(selector) {
      return this.tag === selector ||
        (selector === "a[href]" && this.tag === "a" && this.href) ||
        (selector === this.tag + "[id]" && this.id)
        ? this
        : this.parentElement?.closest(selector);
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
      renders++;
    }
    addEventListener(type, fn) {
      if (type === "click") this.click = fn;
    }
    replaceWith(next) {
      const parent = main.find((node) => node.children.includes(this));
      parent.children[parent.children.indexOf(this)] = next;
    }
    setAttribute(key, value) {
      this[key] = value;
    }
    find(predicate) {
      if (predicate(this)) return this;
      for (const node of this.children) {
        const found = node.find?.(predicate);
        if (found) return found;
      }
    }
    querySelector(selector) {
      return this.find((node) =>
        selector.startsWith("#")
          ? node.id === selector.slice(1)
          : node.tag === selector,
      );
    }
    querySelectorAll(selector) {
      const matches = [];
      if (selector === "[id],a[href],button,summary")
        this.find((node) => {
          if (node.id || node.href || ["button", "summary"].includes(node.tag))
            matches.push(node);
        });
      return matches;
    }
    contains(node) {
      return Boolean(this.find((child) => child === node));
    }
    get tagName() {
      return this.tag.toUpperCase();
    }
    hasAttribute(key) {
      return this[key] !== undefined;
    }
    getAttribute(key) {
      return this[key] ?? null;
    }
    focus() {
      doc.activeElement = this;
    }
    getBoundingClientRect() {
      let top = (renders === 1 ? 400 : 780) - win.scrollY;
      if (this.id === "group-history")
        top += main.querySelector("#group-pending")?.open ? 1000 : 400;
      const height = this.id === "group-events" ? 1400 : 44;
      return { top, bottom: top + height, height };
    }
    scrollIntoView() {
      win.scrollY = 780;
    }
  }
  const main = new Node("main");
  main.id = "group-main";
  const back = new Node("a");
  back.href = "groups.html";
  const doc = {
    referrer,
    visibilityState: "hidden",
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag) => new Node(tag),
    querySelector: (selector) =>
      selector === '.groups-breadcrumb a[href="groups.html"]' &&
      back.href === "groups.html"
        ? back
        : main.querySelector(selector),
    querySelectorAll: () => [],
    getElementById: (key) => main.find((node) => node.id === key),
  };
  const group = catalog.groups.find((g) => g.id === id);
  const page = {
    schemaVersion: "idol-group-page-v1",
    catalog: { ...catalog, groups: [group] },
    events: perGroup(dataset, id),
  };
  const win = {
    back,
    location: {
      protocol: offline ? "file:" : "https:",
      href:
        (offline ? "file:///local/" : "https://unit.invalid/dir/") +
        "group.html?group=" +
        id,
      search: "?group=" + id,
      hash: "#group-events",
      reload() {
        win.refreshes++;
      },
    },
    refreshes: 0,
    localStorage: { getItem: () => null },
    IDOL_GROUPS_DATA: offline ? catalog : undefined,
    history: {
      state: { groupPosition: { id, scroll: 705, past: true, ...previous } },
      replaceState(state) {
        this.state = globalThis.structuredClone(state);
      },
    },
    pagehide() {
      listeners.get("pagehide")();
    },
    document: doc,
    innerHeight: 1300,
    scrollY: 0,
    scrollTo({ top }) {
      this.scrollY = top;
    },
    scrollBy({ top }) {
      this.scrollY += top;
    },
    setTimeout(fn, delay) {
      if (delay === 350) preview = fn;
      return fn;
    },
    clearTimeout(fn) {
      if (fn === preview && preview) ready.resolve();
    },
    addEventListener(name, fn) {
      if (name === "storage") storageListeners.add(fn);
      else listeners.set(name, fn);
    },
    removeEventListener(name, fn) {
      if (listeners.get(name) === fn) listeners.delete(name);
    },
    async fetch(url) {
      requests.push(url);
      if (mode === "mismatch-network") {
        if (requests.length > 1) throw Error("重试时网络中断");
        const other = { ...page, events: { ...page.events, events: [] } };
        return { ok: true, json: async () => other };
      }
      if (mode === "network") throw Error("模拟离线");
      if (mode === "missing") return { ok: false, status: 404 };
      if (mode === "incomplete")
        return { ok: true, json: async () => ({ ...page, events: undefined }) };
      return { ok: true, json: async () => page };
    },
  };
  runInNewContext(Buffer.from(script).toString(), {
    window: win,
    document: doc,
    Element: Node,
    HTMLElement: Node,
    HTMLButtonElement: class extends Node {},
    Date:
      now === undefined
        ? Date
        : class extends Date {
            constructor(...args) {
              super(...(args.length ? args : [now]));
            }
            static now() {
              return now;
            }
          },
    atob: globalThis.atob,
    structuredClone: globalThis.structuredClone,
    crypto:
      mode === "http-no-digest"
        ? { subtle: {} }
        : mode === "file-no-digest"
          ? undefined
          : mode === "file-denied"
            ? {
                subtle: {
                  async digest() {
                    throw Error("浏览器不支持摘要");
                  },
                },
              }
            : mode === "file-mismatch"
              ? {
                  subtle: {
                    async digest() {
                      return new Uint8Array(32).buffer;
                    },
                  },
                }
              : webcrypto,
    URL,
    URLSearchParams,
    AbortController,
    TextEncoder,
    setTimeout,
    clearTimeout,
  });
  // 后台标签页曾接收同内容的新版本，随后清单已移除。盘面为空，仍须记住通知中的版本。
  const notify = (events) => {
    const oldValue = JSON.stringify({
      version: 2,
      trips: events.map((event) =>
        snapshot(event, Date.parse(dataset.updatedAt) + 1),
      ),
    });
    for (const receive of storageListeners)
      receive({
        key: TRIPS_KEY,
        storageArea: win.localStorage,
        oldValue,
        newValue: null,
      });
  };
  if (mode === "early") win.pagehide();
  if (mode === "fast") inspect?.("loading", main, notify, win);
  else {
    preview();
    assert.equal(main["aria-busy"], "true");
    inspect?.("preview", main, notify, win);
  }
  for (const y of positions) {
    win.scrollY = y;
    if (mode !== "pending") listeners.get("scroll")();
  }
  await ready.promise;
  assert.equal(main["aria-busy"], "false");
  assert.equal(listeners.has("scroll"), false);
  const degraded =
    [
      "missing",
      "network",
      "mismatch-network",
      "incomplete",
      "http-no-digest",
    ].includes(mode) ||
    (offline && mode !== "file");
  assert.deepEqual(
    requests,
    Array(offline || mode === "http-no-digest" ? 0 : degraded ? 2 : 1).fill(
      "assets/page-data/groups/" + id + ".json",
    ),
  );
  assert.equal(
    Boolean(main.find((node) => node.className === "groups-detail-hero")),
    !degraded,
  );
  assert.ok(main.find((node) => node.href === "groups/" + id + ".html"));
  if (inspect) inspect("ready", main, notify, win);
  else
    assert.ok(
      page.events.events.some((event) =>
        main.find((node) => node.href === "events/" + event.id + ".html"),
      ),
    );
  assert.ok(main.find((node) => node.href === recovery.groups[id].source.url));
  return win.scrollY;
}

test("异常来源不阻断团档，只有同源同路径的列表能恢复筛选和后退", async () => {
  for (const [mode, referrer, expected] of [
    ["ok", "https://[invalid"],
    ["missing", "groups.html?q=1"],
    ["ok", "//unit.invalid/dir/groups.html?q=1"],
    ["file", "https://unit.invalid:bad/groups.html"],
    ["file", "file:///local/groups.html?page=2", "groups.html?page=2"],
    ["ok", ""],
    ["ok", "https://other.invalid/dir/groups.html?q=1"],
    ["ok", "https://unit.invalid:8443/dir/groups.html?q=1"],
    ["ok", "http://unit.invalid/dir/groups.html?q=1"],
    ["ok", "https://unit.invalid/groups.html?q=1"],
    ["ok", "https://unit.invalid/dir/groups.html/extra?q=1"],
    [
      "ok",
      "https://unit.invalid/dir/groups.html?city=sz&q=a%20b#more",
      "groups.html?city=sz&q=a%20b",
    ],
    ["ok", "https://unit.invalid/dir/groups.html", "groups.html"],
  ]) {
    await openPreview(
      mode,
      [],
      "g410",
      (phase, main, _, win) => {
        assert.equal(
          main.querySelector("h1").textContent,
          recovery.groups.g410.name,
        );
        if (phase !== "ready") return;
        assert.equal(win.back.href, expected ?? "groups.html");
        if (!expected) return assert.equal(win.back.click, undefined);
        let returns = 0,
          prevented = 0;
        win.history.back = () => returns++;
        const click = (options) =>
          win.back.click({
            button: 0,
            preventDefault: () => prevented++,
            ...options,
          });
        win.history.length = 1;
        click();
        win.history.length = 2;
        for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"])
          click({ [key]: true });
        click({ button: 1 });
        assert.deepEqual([returns, prevented], [0, 0]);
        click();
        assert.deepEqual([returns, prevented], [1, 1]);
      },
      undefined,
      undefined,
      referrer,
    );
  }
});

test("直接返回页顶不触发多余滚动，离顶、锚点与非零历史仍按原记录恢复", async () => {
  for (const [start, scroll, hash] of [
    [0, 0, ""],
    [60, 0, ""],
    [0, 0, "#group-events"],
    [0, 408, ""],
  ]) {
    const calls = [];
    const top = await openPreview(
      "fast",
      [],
      "g410",
      (phase, main, notify, win) => {
        if (phase !== "loading") return;
        win.location.hash = hash;
        win.scrollY = start;
        win.scrollTo = ({ top }) => {
          calls.push(top);
          win.scrollY = top;
        };
      },
      undefined,
      { scroll },
    );
    assert.equal(top, scroll);
    assert.deepEqual(calls, start || scroll || hash ? [scroll] : []);
  }
});

test("预览滚动覆盖旧位置，读到活动时按原锚点对齐，未操作仍可恢复历史", async () => {
  assert.equal(await openPreview("ok", []), 705);
  assert.equal(await openPreview("ok", [75]), 75);
  assert.equal(await openPreview("pending", [55]), 55);
  assert.equal(await openPreview("ok", [300]), 680);
  assert.equal(await openPreview("missing", [90, 0]), 0);
  assert.equal(await openPreview("network", [80]), 80);
  assert.equal(await openPreview("file", [70]), 70);
});

test("跳至公开场次后滚动阅读，容器焦点不能让旧待核栏挤走历史标题", async () => {
  for (const mode of ["ok", "pending"])
    for (const height of [320, 600, 768, 1080]) {
      await openPreview(
        mode,
        [600],
        "g032",
        (phase, main, _, win) => {
          if (phase === "preview") {
            win.innerHeight = height;
            main
              .find((node) => node.href === "#group-events")
              .click({ preventDefault() {} });
          } else {
            assert.equal(
              win.document.activeElement,
              main.querySelector("#group-events"),
            );
            assert.equal(
              main.querySelector("#group-history").getBoundingClientRect().top,
              200,
            );
          }
        },
        Date.parse("2026-12-27T04:00:00Z"),
        { pending: true },
      );
    }
});

test("预览滚离焦点后不回拉，标题和链接部分可见时仍保持在屏内", async () => {
  // 视口高 320，焦点高 44。上下边缘各比较仅剩 1 像素和刚好离屏。
  for (const selector of ["summary", "a", null])
    for (const [y, top, anchored] of [
      [80, null, 80],
      [81, 276, 81],
      [200, 200, 200],
      [443, 0, 823],
      [444, null, 824],
    ]) {
      const visible = selector !== null && top !== null;
      await openPreview(
        "pending",
        [y],
        "g032",
        (phase, main, _, win) => {
          const history = main.querySelector("#group-history");
          const target = selector && history.querySelector(selector);
          if (phase === "preview") {
            win.innerHeight = 320;
            main.click({
              target: history.querySelector("summary"),
              isTrusted: true,
            });
            history.open = true;
            target?.focus();
          } else {
            assert.equal(history.open, true);
            assert.equal(main.querySelector("#group-pending").open, visible);
            if (target) assert.equal(win.document.activeElement, target);
            if (visible) assert.equal(target.getBoundingClientRect().top, top);
            else assert.equal(win.scrollY, anchored);
          }
        },
        Date.parse("2026-12-27T04:00:00Z"),
        { past: false, pending: true },
      );
    }
});

test("预览离页和冷返回逐栏合并主动选择，不用默认值覆盖旧记录", async () => {
  const now = Date.parse("2026-12-27T04:00:00Z");
  for (const [id, name, mode, pending] of [
    ["g032", "pending", "ok", true],
    ["g032", "history", "network", true],
    ["g190", "pending", "missing", false],
    ["g190", "history", "incomplete", false],
  ]) {
    let saved;
    await openPreview(
      "ok",
      [],
      id,
      (phase, main, _, win) => {
        if (phase !== "preview") return;
        const detail = main.querySelector("#group-" + name);
        const summary = detail.querySelector("summary");
        summary.focus();
        main.click({ target: summary, isTrusted: true });
        // 立即刷新可能在 toggle、pagehide 前复制历史条目。
        const reloading = win.history.state.groupPosition;
        detail.open = !detail.open;
        main.click({
          target: main.find((node) => node.href === "groups/" + id + ".html"),
        });
        const clicked = win.history.state.groupPosition;
        win.pagehide();
        saved = win.history.state.groupPosition;
        assert.deepEqual(saved, {
          id,
          scroll: 0,
          past: true,
          pending,
          evidence: true,
        });
        assert.deepEqual(clicked, saved);
        assert.deepEqual(reloading, saved);
      },
      now,
      {
        past: name === "pending",
        pending: name === "pending" ? !pending : pending,
        evidence: true,
      },
    );
    await openPreview(
      mode,
      [],
      id,
      (phase, main, _, win) => {
        if (phase !== "ready") return;
        const history = main.querySelector("#group-history");
        assert.equal(history.open, true);
        assert.equal(main.querySelector("#group-pending").open, pending);
        main.click({
          target: history.querySelector("summary"),
          isTrusted: true,
        });
        history.open = false;
        assert.equal(win.history.state.groupPosition.past, false);
      },
      now,
      saved,
    );
  }
});

test("提前重载保留未恢复的位置，滚动晚于离页通知时仍保存本次位置", async () => {
  const now = Date.parse("2026-12-27T04:00:00Z");
  const previous = {
    id: "g032",
    scroll: 710,
    past: true,
    pending: true,
    evidence: true,
  };
  await openPreview(
    "early",
    [],
    previous.id,
    (phase, main, _, win) => {
      if (phase !== "preview") return;
      assert.deepEqual(win.history.state.groupPosition, previous);
      win.pagehide();
      assert.deepEqual(win.history.state.groupPosition, previous);
      win.scrollY = 55;
      win.pagehide();
      assert.deepEqual(win.history.state.groupPosition, {
        ...previous,
        scroll: 55,
      });
    },
    now,
    previous,
  );
  const empty = prefs.group.find((id) => !perGroup(dataset, id).events.length);
  await openPreview(
    "missing",
    [],
    empty,
    (phase, main, _, win) => {
      win.pagehide();
      const position = win.history.state.groupPosition;
      assert.equal(position.id, empty);
      for (const key of ["pending", "past", "evidence"])
        assert.equal(position[key], undefined);
    },
    now,
    previous,
  );
});

test("团档慢网预览与完整、断网档案仅给未过开演点的可选场次提供准备去", async () => {
  for (const mode of ["ok", "network"])
    await openPreview(
      mode,
      [],
      "g032",
      (phase, main) => {
        const buttons = main
          .querySelectorAll("[id],a[href],button,summary")
          .filter((node) => node.dataset.tripId);
        assert.equal(buttons.length, 1, phase);
        assert.equal(buttons[0].tag, "button");
        assert.equal(buttons[0].dataset.tripId, "e-weibo-5379725775340668");
      },
      Date.parse("2026-12-27T04:00:00Z"),
    );
});

test("预览键盘焦点留在一栏时，另一栏独立恢复同团开合记录", async () => {
  const now = Date.parse("2026-12-27T04:00:00Z");
  // 标题上直接激活无需滚动，Tab 到链接后浏览器可能先滚动再收到完整档案。
  for (const [name, tab] of [
    ["pending", false],
    ["history", false],
    ["pending", true],
    ["history", true],
  ]) {
    const scroll = await openPreview(
      tab ? "pending" : "ok",
      tab ? [50] : [],
      "g032",
      (phase, main, _, win) => {
        const detail = main.querySelector("#group-" + name);
        const summary = detail.querySelector("summary");
        const target = tab ? detail.querySelector("a") : summary;
        if (phase === "preview") {
          summary.focus();
          main.click({ target: summary, isTrusted: true });
          detail.open = !detail.open;
          if (tab) target.focus();
        } else {
          assert.equal(win.document.activeElement, target);
          assert.equal(main.querySelector("#group-history").open, true);
          assert.equal(main.querySelector("#group-pending").open, true);
        }
      },
      now,
      { pending: name === "history", past: name === "pending" },
    );
    assert.equal(scroll, tab ? 430 : 0);
  }
});

test("预览手动开合优先于旧位置，未操作的栏沿用旧记录，程序展开不算用户选择", async () => {
  // 同一时刻，g032 还有后续演出，待核默认关闭；g190 待核默认打开。
  const now = Date.parse("2026-12-27T04:00:00Z");
  for (const [mode, id, actions, trusted, pending, past] of [
    ["ok", "g032", ["pending"], true, true, true],
    ["missing", "g190", ["pending"], true, false, true],
    ["ok", "g032", ["history", "history"], true, false, false],
    ["network", "g032", ["pending", "history", "history"], true, true, false],
    ["ok", "g032", ["pending", "history"], false, false, true],
  ]) {
    const scroll = await openPreview(
      mode,
      [],
      id,
      (phase, main) => {
        const area = (name) => main.querySelector("#group-" + name);
        if (phase === "preview") {
          for (const name of actions) {
            const detail = area(name);
            // 浏览器先派发 click，再切换 open；响应到达时不保证已派发 toggle。
            main.click({
              target: detail.querySelector("summary"),
              isTrusted: trusted,
            });
            detail.open = !detail.open;
          }
        } else {
          assert.equal(area("pending").open, pending);
          assert.equal(area("history").open, past);
        }
      },
      now,
    );
    assert.equal(scroll, trusted ? 0 : 705);
  }
});

test("线上或离线无摘要能力、离线摘要接口被禁和错版均保留同版资料，原因可区分", async () => {
  for (const mode of [
    "http-no-digest",
    "file-no-digest",
    "file-denied",
    "file-mismatch",
  ]) {
    const position = await openPreview(mode, [70], "g410", (phase, main) => {
      if (phase !== "ready") return;
      const text = main.find(
        (node) => node.className === "groups-notice",
      ).textContent;
      assert.match(
        text,
        mode === "file-mismatch" ? /版本不一致/ : /浏览器无法核验/,
      );
      assert.doesNotMatch(text, /未通过校验/);
      assert.ok(
        main.find((node) => node.textContent === recovery.groups.g410.name),
      );
      assert.ok(main.find((node) => node.href?.startsWith("events/")));
      const official = catalog.groups.find((g) => g.id === "g410").officialUrl;
      if (official) assert.ok(!main.find((node) => node.href === official));
    });
    assert.equal(position, 70);
  }
});

test("首读错版、重试断网时同时保留两次原因、手动重试和静态资料", async () => {
  assert.ok(perGroup(dataset, "g410").events.length);
  await openPreview(
    "mismatch-network",
    [65],
    "g410",
    (phase, main, notify, win) => {
      if (phase !== "ready") return;
      const notice = main.find((node) => node.className === "groups-notice");
      assert.match(
        notice.textContent,
        /首次读取.*版本不一致.*重试.*网络暂时不可用/,
      );
      assert.ok(main.find((node) => node.href?.startsWith("events/")));
      assert.equal(win.refreshes, 0);
      notice.find((node) => node.textContent === "重新读取档案").click();
      assert.equal(win.refreshes, 1);
    },
  );
});

test("跨标签新版本只隐藏本团待核场次，预览、完整页与断网回退都区分部分和全部隐藏", async () => {
  const id = prefs.group.find(
    (group) => perGroup(dataset, group).events.length === 2,
  );
  const [first, last] = perGroup(dataset, id).events;
  const href = (event) => "events/" + event.id + ".html";
  for (const mode of ["ok", "network"]) {
    const position = await openPreview(
      mode,
      [75],
      id,
      (phase, main, notify, win) => {
        const warning = () =>
          main.find((node) => node.className === "trip-warning");
        if (phase === "preview") notify([first]);
        assert.equal(warning().role, "status");
        assert.match(warning().textContent, /2 场活动。其中 1 场版本待核/);
        assert.ok(!main.find((node) => node.href === href(first)));
        assert.ok(main.find((node) => node.href === href(last)));
        if (phase === "ready") {
          notify([last]);
          assert.match(warning().textContent, /2 场活动。全部场次版本待核/);
          assert.ok(!main.find((node) => node.href === href(last)));
          main.find((node) => node.id === "group-events-refresh").click();
          assert.equal(win.refreshes, 1);
        }
        assert.ok(
          !main.find((node) =>
            /尚未收录这支团体的近期活动|安排已更新/.test(node.textContent),
          ),
        );
      },
    );
    assert.equal(position, 75);
  }
});

test("预览中全部待核，404 回退保留核验入口和活动阅读位置", async () => {
  const events = perGroup(dataset, "g410").events;
  assert.ok(events.length);
  const position = await openPreview(
    "missing",
    [300],
    "g410",
    (phase, main, notify) => {
      if (phase === "preview") notify(events);
      const section = main.find((node) => node.id === "group-events");
      assert.ok(
        section.find((node) => /全部场次版本待核/.test(node.textContent)),
      );
      assert.ok(section.find((node) => node.id === "group-events-refresh"));
      assert.ok(
        !section.find((node) => /尚未收录|安排已更新/.test(node.textContent)),
      );
      assert.ok(!section.find((node) => node.href?.startsWith("events/")));
    },
  );
  assert.equal(position, 680);
});

test("事务所与企划账号的慢网预览和完整档案都标识范围，保留来源与账号粉丝数", async () => {
  for (const id of ["g060", "g360"]) {
    const record = catalog.groups.find((item) => item.id === id);
    await openPreview("ok", [], id, (phase, main) => {
      assert.ok(
        main.find((node) => node.textContent?.includes("不计入单团统计")),
      );
      assert.ok(main.find((node) => node.textContent?.includes(record.status)));
      assert.ok(!main.find((node) => node.href?.startsWith("city.html?")));
      if (phase !== "ready") return;
      assert.ok(main.find((node) => node.textContent === "账号关联地区"));
      assert.ok(
        main.find((node) => node.textContent === record.followers.display),
      );
      assert.ok(main.find((node) => node.textContent === "资料依据与身份说明"));
    });
  }
});

test("未收录活动的团保留真实空态，其他团的待核行程不影响提示", async () => {
  const id = prefs.group.find(
    (group) => !perGroup(dataset, group).events.length,
  );
  await openPreview("missing", [], id, (phase, main, notify) => {
    if (phase === "preview") notify(perGroup(dataset, "g410").events);
    assert.ok(
      main.find((node) => node.textContent === "尚未收录这支团体的近期活动。"),
    );
    assert.ok(!main.find((node) => node.className === "trip-warning"));
  });
});

test("新版改入原本无活动的团，慢网预览和回退仅提示待核，不冒充正式收录", async () => {
  const id = prefs.group.find(
    (group) => !perGroup(dataset, group).events.length,
  );
  const moved = {
    ...dataset.events[0],
    title: "仅存在于本机的新版标题",
    performers: [{ groupId: id, name: "本机临时阵容" }],
  };
  await openPreview("network", [], id, (phase, main, notify, win) => {
    if (phase === "preview") notify([moved]);
    const section = main.find((node) => node.id === "group-events");
    assert.ok(section.find((node) => /新版资料待核/.test(node.textContent)));
    assert.ok(
      !section.find((node) =>
        /尚未收录|本机临时阵容|本机的新版标题/.test(node.textContent),
      ),
    );
    assert.ok(!section.find((node) => node.href?.includes(moved.id)));
    if (phase === "ready") {
      section.find((node) => node.id === "group-events-refresh").click();
      assert.equal(win.refreshes, 1);
    }
  });
});
