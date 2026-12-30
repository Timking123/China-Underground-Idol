import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import {
  buildGroupCatalog,
  groupRecoveryIndex,
} from "../scripts/groupCatalog.mjs";
import { releaseBudget, checkReleaseBudget } from "../scripts/packageSite.mjs";

const compiled = await build({
  entryPoints: ["src/media/pageData.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const model = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const page = await json("assets/page-data/groups/g410.json");
const recovery = groupRecoveryIndex(page.catalog);
const expected = {
  archiveDate: recovery.archiveDate,
  sha256: recovery.groups.g410.sha256,
  events: await json("data/events.v1.json"),
};
const success = (payload) => ({ ok: true, json: async () => payload });

test("十进制总量门与10%余量边界相互独立，越界拒绝写入", () => {
  assert.equal(releaseBudget(460800000).status, "ok");
  assert.equal(releaseBudget(460800001).reduceForReserveBytes, 1);
  assert.equal(releaseBudget(512000000).status, "warning");
  assert.equal(releaseBudget(512000000).remainingBytes, 0);
  assert.throws(() => checkReleaseBudget(512000001), /超限.*-1 字节/);
  for (const value of [NaN, -1, 1.1, Infinity])
    assert.throws(() => releaseBudget(value), /无效/);
});

test("按精确团号读取，成功不重试，瞬时故障第二次成功后停止", async () => {
  for (const failures of [0, 1]) {
    const calls = [];
    const result = await model.readGroupWithRetry(
      "g410",
      expected,
      async (url, init) => {
        calls.push([url, init.cache, init.credentials]);
        if (calls.length <= failures) throw Error("连接中断");
        return success(page);
      },
    );
    assert.equal(result.valid, true);
    assert.deepEqual(
      calls,
      ["default", "reload"]
        .slice(0, failures + 1)
        .map((cache) => ["assets/page-data/groups/g410.json", cache, "omit"]),
    );
  }
});

test("已知团号的首读与内联校验重叠，重试复用校验结果，校验失败取消且不读正文", async () => {
  for (const mode of ["ok", "invalid", "throw"]) {
    const steps = [];
    let first;
    const result = await model.readGroupWithRetry(
      "g410",
      () => {
        steps.push("validate");
        if (mode === "throw") throw Error("主档损坏");
        return mode === "invalid" ? null : expected;
      },
      async (url, options) => {
        steps.push(options.cache);
        assert.equal(options.credentials, "omit");
        assert.equal(url, "assets/page-data/groups/g410.json");
        first ??= options.signal;
        if (mode === "ok" && options.cache === "default")
          throw Error("初次断网");
        return {
          ok: true,
          json() {
            steps.push("body");
            return Promise.resolve(page);
          },
        };
      },
    );
    await Promise.resolve();
    assert.equal(result.valid, mode === "ok");
    assert.equal(first.aborted, mode !== "ok");
    assert.deepEqual(
      steps,
      mode === "ok"
        ? ["default", "validate", "reload", "body"]
        : ["default", "validate"],
    );
    if (mode !== "ok") assert.deepEqual(result.issues, ["invalid"]);
  }
});

test("同号内容变化、错代、坏数据、网络中断、超时都只重试单团一次", async () => {
  const changed = (mutate) => {
    const data = globalThis.structuredClone(page);
    mutate(data);
    return () => success(data);
  };
  for (const [issue, respond] of [
    ["missing", () => ({ ok: false, status: 404 })],
    [
      "network",
      () => {
        throw Error("离线");
      },
    ],
    ["invalid", () => success(null)],
    ["invalid", () => ({ ok: true, json: async () => JSON.parse("{") })],
    [
      "invalid",
      changed((data) => {
        data.catalog.groups[0].id = "g001";
      }),
    ],
    [
      "mismatch",
      changed((data) => {
        data.catalog.archiveDate = "2020-01-01";
      }),
    ],
    [
      "mismatch",
      changed((data) => {
        data.catalog.groups[0].officialUrl = "https://example.org/other";
      }),
    ],
    [
      "mismatch",
      changed((data) => {
        data.catalog.groups[0].sources[0].note = "旧代来源";
      }),
    ],
    [
      "mismatch",
      changed((data) => {
        data.events.updatedAt = "2025-01-01T00:00:00.000Z";
      }),
    ],
    [
      "mismatch",
      changed((data) => {
        data.events.events = [];
      }),
    ],
    ["timeout", () => new Promise(() => {})],
    ["timeout", () => ({ ok: true, json: () => new Promise(() => {}) })],
  ]) {
    const calls = [];
    const result = await model.readGroupWithRetry(
      "g410",
      expected,
      async (url, init) => {
        calls.push([url, init.signal]);
        return respond();
      },
      issue === "timeout" ? 10 : 1500,
    );
    assert.deepEqual(result, { valid: false, issues: [issue, issue] });
    assert.deepEqual(
      calls.map(([url]) => url),
      Array(2).fill("assets/page-data/groups/g410.json"),
    );
    if (issue === "timeout")
      assert.ok(calls.every(([, signal]) => signal.aborted));
  }
});

test("真实生成器的每份恢复资料对应同版单团，易主账号只留复核原文", async () => {
  const catalog = await buildGroupCatalog(process.cwd());
  const index = groupRecoveryIndex(catalog);
  const retired = [];
  for (const group of catalog.groups) {
    const entry = index.groups[group.id];
    const single = await json(`assets/page-data/groups/${group.id}.json`);
    assert.equal(
      await model.matchesGroup(single.catalog.groups[0], entry.sha256),
      true,
      group.id,
    );
    assert.equal(entry.name, group.name);
    assert.ok(!Object.hasOwn(entry, "officialUrl"));
    assert.ok(entry.source, group.id);
    assert.notEqual(entry.source.url, group.officialUrl);
    if (group.handle === "原账号用途已变") {
      retired.push(group.id);
      assert.equal(group.officialUrl, null);
      assert.match(entry.source.url, /^https:\/\/weibo\.com\/detail\/\d+$/u);
    }
  }
  assert.ok(retired.includes("g105"));
  // 云梦已由上海团体资料补证。秘境仅有多地场次，不能据场次写入主活动地。
  assert.equal(index.groups.g410.activity.city, "上海市");
  assert.equal(index.groups.g928.activity.province, null);
  assert.equal(index.groups.g928.activity.city, null);
  assert.equal(
    page.events.events.some((e) =>
      e.performers.some((p) => p.groupId === "g410"),
    ),
    true,
  );
});
