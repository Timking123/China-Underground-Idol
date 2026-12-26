import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { projectMap, mapPreview, dossier } from "../scripts/mapProjection.mjs";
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
