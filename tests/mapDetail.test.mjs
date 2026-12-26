import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { projectMap, dossier } from "../scripts/mapProjection.mjs";
import { readDisplayMap } from "../scripts/groupCatalog.mjs";
const root = new URL("../", import.meta.url);
const original = await readFile(new URL("data.js", root), "utf8");
const archive = await readDisplayMap(fileURLToPath(root), "archive");
const summary = projectMap(archive).groups.find((g) => g.mapSummary);
const group = dossier(archive.groups.find((g) => g.id === summary.id));
const built = await build({
  entryPoints: [fileURLToPath(new URL("src/site/map.ts", root))],
  bundle: true,
  format: "iife",
  platform: "browser",
  write: false,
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
