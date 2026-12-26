import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  projectMap,
  projectMapMedia,
  mapPreview,
  dossier,
} from "../scripts/mapProjection.mjs";
import { readDisplayMap } from "../scripts/groupCatalog.mjs";
const root = new URL("../", import.meta.url);
const original = await readFile(new URL("data.js", root), "utf8");
const archive = await readDisplayMap(fileURLToPath(root), "archive");
const built = await build({
  entryPoints: [fileURLToPath(new URL("src/site/map.ts", root))],
  bundle: true,
  format: "iife",
  platform: "browser",
  write: false,
});

// 从浏览器入口取得实际首屏结果，避免测试另写一套解码器。
function display(preview) {
  const window = {};
  vm.runInNewContext(built.outputFiles[0].text, {
    window,
    __MAP_PREVIEW__: JSON.stringify(preview),
  });
  return window.IDOL_MAP_DATA;
}

const packed = projectMap(archive);
const preview = display(packed);
const summary = preview.groups.find((g) => g.mapSummary);
const group = dossier(archive.groups.find((g) => g.id === summary.id));

test("媒体按图集编号查找，缺图集仍保持缩略图、高清图和原图回退", () => {
  const avatar = "assets/avatars/g001.jpg";
  const small = "assets/weibo-avatars/g002.jpg";
  const poster = "assets/posters/g001.jpg";
  const image = (key, widths, bytes) => ({
    sha256: key.repeat(64),
    bytes: 100,
    variants: widths.map((width) => ({
      width,
      bytes,
      src: `assets/media-optimized/${key.repeat(20)}-${width}.webp`,
    })),
  });
  const images = {
    [avatar]: image("a", [96, 180], 80),
    [small]: image("b", [50], 100),
    [poster]: image("c", [96, 320, 640], 90),
  };
  const thumbnails = {
    [avatar]: images[avatar].variants[0].src,
    [small]: images[small].variants[0].src,
  };
  // 刻意颠倒清单顺序，覆盖位置 0 和变体与原图等大的边界。
  for (const atlas of [{ positions: { [small]: 0, [avatar]: 1 } }, null]) {
    const media = projectMapMedia(images, thumbnails, atlas);
    const window = {};
    vm.runInNewContext(built.outputFiles[0].text, {
      window,
      __MAP_ATLAS__: atlas,
      __MAP_MEDIA__: JSON.parse(JSON.stringify(media)),
    });
    const { mapThumbnail, detailPreview } = window.IDOL_SITE;
    assert.equal(mapThumbnail(avatar), thumbnails[avatar]);
    assert.equal(detailPreview(avatar), images[avatar].variants[1].src);
    assert.equal(mapThumbnail(small), thumbnails[small]);
    assert.equal(detailPreview(small), null);
    assert.equal(mapThumbnail(poster), null);
    assert.equal(detailPreview(poster), images[poster].variants[2].src);
    for (const path of ["0", "toString", "__proto__", "assets/missing.jpg"]) {
      assert.equal(mapThumbnail(path), null);
      assert.equal(detailPreview(path), null);
    }
  }
});

test("切团后空列表不读取滚动位置，已有场次跨日重绘仍保留阅读定位", async () => {
  const { events } = JSON.parse(
    await readFile(new URL("data/events.v1.json", root), "utf8"),
  );
  const ids = new Set(
    events.flatMap((e) => e.performers.map((p) => p.groupId)),
  );
  const first = events.find(
    (e) => e.status === "scheduled" && e.performers.some((p) => p.groupId),
  );
  const groupId = first.performers.find((p) => p.groupId).groupId;
  let now = Date.parse(first.date) - 3 * 86400000;
  let reads = 0;
  let tick;
  const window = {
    get scrollY() {
      reads++;
      return 0;
    },
    setTimeout(fn) {
      tick = fn;
      return 1;
    },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const node = () => ({ append() {}, replaceChildren() {}, setAttribute() {} });
  const list = node();
  vm.runInNewContext(built.outputFiles[0].text, {
    window,
    document: {
      querySelector: (key) => (key === "#group-events-list" ? list : node()),
      createElement: node,
      addEventListener() {},
      removeEventListener() {},
    },
    __MAP_PREVIEW__: JSON.stringify({
      groups: [...ids].filter(Boolean).map((id) => ({ id })),
    }),
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [now]));
      }
      static now() {
        return now;
      }
    },
    URL,
    URLSearchParams,
  });
  window.IDOL_SITE.renderGroupEvents(groupId);
  assert.equal(list.hidden, false);
  assert.equal(reads, 0);
  now += 86400000;
  tick();
  assert.equal(reads, 1);
  window.IDOL_SITE.renderGroupEvents(groupId);
  assert.equal(reads, 1);
  window.IDOL_SITE.clearGroupEvents();
});

test("首屏逐团还原到未压缩投影，保留字段顺序、首选整档及详情指纹", () => {
  const raw = mapPreview(archive);
  const expected = JSON.stringify(raw);
  assert.ok(
    Buffer.byteLength(JSON.stringify(packed)) < Buffer.byteLength(expected),
  );
  assert.ok(JSON.stringify(preview) === expected);
  assert.ok(JSON.stringify(display(raw)) === expected);
  const seen = new WeakSet();
  function check(value) {
    if (value === null || typeof value !== "object") return;
    assert.ok(!seen.has(value), "解码后的对象不能跨团或跨字段共用");
    seen.add(value);
    for (const child of Object.values(value)) check(child);
  }
  check(preview);
});

test("重复定位保留独立嵌套引用，缺项、空值、未知字段与原始资料不变", () => {
  const shared = {
    stylePlacement: { comparable: false, notes: [{ items: [null, 0] }] },
    regionPlacement: {
      province: "甲",
      founding: { city: "乙" },
      activity: { city: "丙" },
    },
    editorialStyle: { displayLabel: "", evidenceSummary: ["线索"] },
  };
  const source = {
    meta: {},
    groups: [
      { id: "g001", isActive: true, ...shared },
      { id: "g002", ...shared },
      { id: "g003", ...shared },
      { id: "g004", stylePlacement: null },
      { id: "g005" },
    ],
  };
  const original = JSON.stringify(source);
  const result = projectMap(source);
  for (const values of Object.values(result.placements))
    assert.equal(values.filter((v) => v !== null).length, 1);
  const actual = display(result);
  const expected = mapPreview(source);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  actual.groups[1].stylePlacement.notes[0].items.push(1);
  actual.groups[1].regionPlacement.founding.city = "丁";
  actual.groups[1].editorialStyle.evidenceSummary.pop();
  assert.equal(
    JSON.stringify(actual.groups[2]),
    JSON.stringify(expected.groups[2]),
  );
  assert.equal(JSON.stringify(source), original);
  const empty = { meta: {}, groups: [] };
  assert.equal(
    JSON.stringify(display(projectMap(empty))),
    JSON.stringify(mapPreview(empty)),
  );
});

function scenario(mode) {
  const fetched = [];
  let requests = 0,
    sources = 0;
  const window = {
    setTimeout: (fn, ms) => setTimeout(fn, ms === 3000 ? 10 : 1000),
  };
  const document = {
    querySelector: () => ({
      content: { querySelector: () => ({ getAttribute: () => "data.js" }) },
    }),
    createElement: () => ({ remove() {} }),
    head: {
      append(script) {
        sources++;
        globalThis.queueMicrotask(() => {
          if (mode === "offline-retry" && sources === 1) {
            script.onerror();
            return;
          }
          vm.runInNewContext(original, { window });
          script.onload();
        });
      },
    },
  };
  const context = {
    window,
    document,
    AbortController,
    crypto: globalThis.crypto,
    TextEncoder,
    structuredClone: globalThis.structuredClone,
    clearTimeout,
    location: { protocol: mode.startsWith("offline") ? "file:" : "https:" },
    fetch: async (url, { signal, cache }) => {
      fetched.push([url, cache]);
      requests++;
      if (mode === "network") throw new TypeError("offline");
      return {
        ok: true,
        json: async () => {
          if (mode === "timeout")
            return new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(Error("timeout"))),
            );
          return {
            schemaVersion: "idol-group-page-v1",
            mapDetail:
              mode === "ok" ||
              (mode === "retry" && requests === 2) ||
              (mode === "later" && requests === 3)
                ? group
                : { ...group, secondaryTags: { broken: true } },
          };
        },
      };
    },
  };
  vm.runInNewContext(built.outputFiles[0].text, context);
  return {
    fetched,
    load: () => window.IDOL_SITE.mapDetail(summary),
    counts: () => [requests, sources],
  };
}
const shard = "assets/page-data/groups/" + summary.id + ".json";
test("在线分包：损坏、断网或正文超时只重试同一团，禁止悄悄下载整份档案", async () => {
  for (const mode of ["broken", "timeout", "network"]) {
    const s = scenario(mode);
    await assert.rejects(
      Promise.all([s.load(), s.load()]),
      /分包未读到或资料已换版/,
      mode,
    );
    assert.deepEqual(s.counts(), [2, 0], mode);
    assert.deepEqual(s.fetched, [
      [shard, "default"],
      [shard, "reload"],
    ]);
  }
});
test("在线重试、重新选择与离线整档都核对内容，失败可恢复，成功复用", async () => {
  for (const mode of ["ok", "retry", "later", "offline", "offline-retry"]) {
    const s = scenario(mode);
    if (mode === "offline-retry")
      await assert.rejects(s.load(), /档案读取失败/);
    if (mode === "later")
      await assert.rejects(s.load(), /分包未读到或资料已换版/);
    const [a, b] = await Promise.all([s.load(), s.load()]);
    assert.equal(JSON.stringify(a), JSON.stringify(group), mode);
    assert.equal(a, b);
    assert.equal(a, await s.load());
    assert.deepEqual(
      s.counts(),
      {
        ok: [1, 0],
        retry: [2, 0],
        later: [3, 0],
        offline: [0, 1],
        "offline-retry": [0, 2],
      }[mode],
      mode,
    );
  }
});
