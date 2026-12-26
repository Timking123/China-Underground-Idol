import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPilotProgress,
  parsePilotJson,
} from "../scripts/pilotWeeklySummary.mjs";

test("同名、Unicode 转义和原表嵌套重复键在合并前拒绝，不把字符串内容当键", () => {
  const progress = JSON.stringify(buildPilotProgress(1, {}));
  for (const raw of [
    '{"重复收费次数":1,"重复收费次数":0}',
    '{"合肥":1,"\\u5408肥":0}',
    '{"实扣 Credit":0,"实扣 Credit":0}',
    '{"未核公开条数":1,\n"未核公开条数" : 0}',
    progress.replace('"wk1m2":""', '"wk1m2":"1","wk1m\\u0032":"0"'),
    progress.replace('"fields":', '"fields":{},"fields":'),
    progress.replace('"version":', '"version":"unknown","version":'),
  ])
    assert.throws(() => parsePilotJson(raw), /重复字段/u);
  assert.deepEqual(
    parsePilotJson("\uFEFF" + progress),
    buildPilotProgress(1, {}),
  );
  const quoted = { 甲: '"乙":0', 乙: { 甲: "a\\b" }, 丙: ["键:", 1] };
  assert.deepEqual(parsePilotJson(JSON.stringify(quoted)), quoted);
  assert.throws(() => parsePilotJson("{"), /格式/u);
});

const week = {
  维护分钟: 120,
  "实扣 Credit": "1.10",
  重复收费次数: 0,
  未核公开条数: 0,
  合肥: 1,
  东莞: 2,
  长春: 3,
  南宁: 4,
  青岛: 0,
  宁波: 0,
};
test("试用原表 66 个字段按序输出，未知、实测零、未来周严格区分", () => {
  const blank = buildPilotProgress(1, {});
  const keys =
    "new1time new1ok new2time new2ok new3time new3ok new4time new4ok new5time new5ok reg1time reg1ok reg2time reg2ok reg3time reg3ok reg4time reg4ok reg5time reg5ok case0 case1 case2 case3 case4 case5".split(
      " ",
    );
  for (const w of [1, 2, 3, 4])
    for (const k of [
      "m0",
      "m1",
      "m2",
      "m3",
      "c0",
      "c1",
      "c2",
      "c3",
      "c4",
      "c5",
    ])
      keys.push("wk" + w + k);
  assert.deepEqual(blank, {
    version: "trial-1",
    fields: Object.fromEntries(keys.map((k) => [k, ""])),
  });
  assert.equal(keys.length, 66);
  const out = buildPilotProgress(2, week);
  assert.deepEqual(Object.values(out.fields).slice(36, 46), [
    "120",
    "1.10",
    "0",
    "0",
    "1",
    "2",
    "3",
    "4",
    "0",
    "0",
  ]);
  assert.ok(
    Object.values(out.fields)
      .slice(46)
      .every((v) => v === ""),
  );
  assert.equal(out.fields.wk1m0, "");
  assert.ok(Buffer.byteLength(JSON.stringify(out, null, 2)) <= 32768);
});
test("合并保留试用与核对结果，不覆盖其他周、不把后续周当历史", () => {
  const old = buildPilotProgress(1, week);
  Object.assign(old.fields, {
    new1time: "0.1",
    new1ok: "1",
    reg5time: "86400",
    reg5ok: "0",
    case0: "1",
    case5: "0",
  });
  const out = buildPilotProgress(2, { 宁波: 0 }, old);
  assert.deepEqual(out.fields, { ...old.fields, wk2c5: "0" });
  assert.equal(old.fields.wk2c5, "");
  assert.throws(() => buildPilotProgress(1, week, out), /后续周/u);
  assert.throws(() => buildPilotProgress(2, { 宁波: 1 }, out), /冲突/u);
  assert.deepEqual(buildPilotProgress(2, { 宁波: "" }, out), out);
});
test("拒绝错误单位、越界、非法输入、未知城市及污染旧表", () => {
  const valid = buildPilotProgress(4, {
    维护分钟: 10080,
    "实扣 Credit": 1000000,
    宁波: 1000000,
  });
  assert.equal(valid.fields.wk4m0, "10080");
  for (const w of [0, 1.1, 5, "1"])
    assert.throws(() => buildPilotProgress(w, week));
  for (const row of [
    null,
    [],
    { 姓名: "测试" },
    { 杭州: 0 },
    { 宁波: -1 },
    { 宁波: null },
    { 合肥: 0.1 },
    { "实扣 Credit": "0.001" },
    { "实扣 Credit": 1_000_001 },
    { 维护分钟: 10080.1 },
    { 维护分钟: "0.01" },
    { 东莞: true },
    { 合肥: "1e-500" },
    { 长春: " 2 " },
  ])
    assert.throws(() => buildPilotProgress(1, row));
  for (const patch of [
    { new1ok: "2" },
    { reg1time: "0" },
    { new1time: "86400.1" },
    { wk1c1: "-1" },
    { case1: 1 },
    { wk1c0: "0".repeat(25) },
    { email: "" },
  ])
    assert.throws(() =>
      buildPilotProgress(
        4,
        {},
        { ...valid, fields: { ...valid.fields, ...patch } },
      ),
    );
  assert.throws(() =>
    buildPilotProgress(1, {}, { version: "trial-1", fields: {} }),
  );
  assert.throws(() =>
    buildPilotProgress(1, {}, { ...valid, version: "trial-2" }),
  );
});
test("离线命令按周追加，实际消耗告警和连续零新增可见，拒绝覆盖现有文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "idol-pilot-"));
  const script = fileURLToPath(
    new URL("../scripts/pilotWeeklySummary.mjs", import.meta.url),
  );
  const run = (w, old = []) =>
    spawnSync(
      process.execPath,
      [
        script,
        "--week",
        String(w),
        "--input",
        "周.json",
        "--output",
        w + ".json",
        ...old,
      ],
      { cwd: dir, encoding: "utf8" },
    );
  try {
    await writeFile(
      join(dir, "周.json"),
      '{"重复收费次数":1,"重复收费次数":0}',
    );
    const duplicate = run(1);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /重复字段/u);
    await assert.rejects(readFile(join(dir, "1.json")), { code: "ENOENT" });
    await writeFile(join(dir, "周.json"), JSON.stringify(week));
    for (let w = 1; w <= 4; w++) {
      const result = run(w, w > 1 ? ["--previous", w - 1 + ".json"] : []);
      assert.equal(result.status, 0, result.stderr);
      if (w > 1) assert.match(result.stdout, /连续两周无新增 青岛、宁波/u);
      assert.match(result.stdout, w === 4 ? /达标/u : /未测齐/u);
    }
    const original = await readFile(join(dir, "1.json"), "utf8");
    assert.deepEqual(JSON.parse(original), buildPilotProgress(1, week));
    await writeFile(
      join(dir, "旧记录.json"),
      original.replace('"wk1m2":', '"wk1m2":"1","wk1m2":'),
    );
    assert.match(run(2, ["--previous", "旧记录.json"]).stderr, /重复字段/u);
    await writeFile(
      join(dir, "周.json"),
      JSON.stringify({ 维护分钟: 120.1, 重复收费次数: 1, 未核公开条数: 1 }),
    );
    assert.notEqual(run(1).status, 0);
    assert.equal(await readFile(join(dir, "1.json"), "utf8"), original);
    await writeFile(
      join(dir, "周.json"),
      JSON.stringify({ 姓名: "拒绝未知字段" }),
    );
    assert.notEqual(run(1).status, 0);
    await writeFile(
      join(dir, "warning.json"),
      JSON.stringify({ 维护分钟: 120.1, 重复收费次数: 1, 未核公开条数: 1 }),
    );
    const warning = spawnSync(
      process.execPath,
      [
        script,
        "--week",
        "1",
        "--input",
        "warning.json",
        "--output",
        "warning-out.json",
      ],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(warning.status, 0, warning.stderr);
    assert.match(warning.stdout, /还差 7 项，用时超标、重复收费、未核公开/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
