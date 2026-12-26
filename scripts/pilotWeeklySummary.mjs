import { open, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const cities = ["合肥", "东莞", "长春", "南宁", "青岛", "宁波"];
const metrics = ["维护分钟", "实扣 Credit", "重复收费次数", "未核公开条数"];
const columns = [...metrics, ...cities];
const keys = [];
for (const group of ["new", "reg"])
  for (let i = 1; i <= 5; i++) keys.push(group + i + "time", group + i + "ok");
for (let i = 0; i < 6; i++) keys.push("case" + i);
function weekKey(week, i) {
  return "wk" + week + (i < 4 ? "m" + i : "c" + (i - 4));
}
for (let w = 1; w <= 4; w++)
  columns.forEach((_, i) => keys.push(weekKey(w, i)));
const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// 与试用页的字段范围、精度及空值约定保持一致。已填零和未测不能互换。
function valid(key, value) {
  if (typeof value !== "string" || value.length > 24) return false;
  if (value === "") return true;
  if (key.endsWith("ok") || key.startsWith("case"))
    return ["0", "1"].includes(value);
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value)) return false;
  const number = Number(value);
  const seconds = key.endsWith("time"),
    minutes = key.endsWith("m0"),
    credits = key.endsWith("m1");
  const scale = seconds || minutes ? 10 : credits ? 100 : 1;
  return (
    number >= (seconds ? 0.1 : 0) &&
    number <= (seconds ? 86400 : minutes ? 10080 : 1000000) &&
    Math.round(number * scale) / scale === number &&
    (number !== 0 || !/[1-9]/u.test(value.split(/e/iu)[0]))
  );
}

export function buildPilotProgress(week, values, previous) {
  if (!Number.isInteger(week) || week < 1 || week > 4)
    throw new Error("请指定第 1 至 4 周。");
  if (!object(values) || Object.keys(values).some((k) => !columns.includes(k)))
    throw new Error("本周文件只能包含指定四项指标与六城的汇总数。");
  if (
    previous !== undefined &&
    (!object(previous) ||
      previous.version !== "trial-1" ||
      Object.keys(previous).length !== 2 ||
      !object(previous.fields) ||
      Object.keys(previous.fields).length !== keys.length ||
      !keys.every(
        (k) =>
          Object.hasOwn(previous.fields, k) && valid(k, previous.fields[k]),
      ))
  )
    throw new Error("原进度不符合 trial-1 的 66 项格式。");
  const fields = Object.fromEntries(
    keys.map((key) => [key, previous?.fields[key] ?? ""]),
  );
  // 拒绝倒填覆盖，避免在导出时既带入未来数据又误删已保存的进度。
  for (let w = week + 1; w <= 4; w++)
    if (columns.some((_, i) => fields[weekKey(w, i)] !== ""))
      throw new Error("原进度已包含后续周记录，请核对周次。");
  columns.forEach((name, i) => {
    const input = values[name];
    if (input === undefined || input === "") return;
    const key = weekKey(week, i);
    if (
      (typeof input !== "number" && typeof input !== "string") ||
      !valid(key, String(input))
    )
      throw new Error(name + "的范围或精度不正确。");
    if (fields[key] !== "" && Number(fields[key]) !== Number(input))
      throw new Error(name + "与已填记录冲突，请先在试用表核对。");
    if (fields[key] === "") fields[key] = String(input);
  });
  return { version: "trial-1", fields };
}

function summary({ fields }, week) {
  const lines = [],
    active = new Set(),
    missed = new Set();
  let full = 0,
    review = false;
  for (let w = 1; w <= week; w++) {
    const row = columns.map((_, i) => fields[weekKey(w, i)]);
    const [minutes, credit, repeats, unchecked, ...counts] = row.map(Number);
    const missing = row.filter((v) => v === "").length;
    const warnings = [];
    if (minutes > 120) warnings.push("用时超标");
    if (repeats > 0) warnings.push("重复收费");
    if (unchecked > 0) warnings.push("未核公开");
    if (warnings.length) review = true;
    counts.forEach((n, i) => {
      if (n > 0) active.add(cities[i]);
      const prev = fields[weekKey(w - 1, i + 4)];
      if (
        w > 1 &&
        row[i + 4] !== "" &&
        n === 0 &&
        prev !== "" &&
        Number(prev) === 0
      )
        missed.add(cities[i]);
    });
    if (!missing) full++;
    const facts = counts.reduce((a, b) => a + b, 0);
    const detail = missing
      ? "还差 " + missing + " 项"
      : facts
        ? facts +
          " 条，每条 " +
          Number((minutes / facts).toFixed(2)) +
          " 分钟 / " +
          Number((credit / facts).toFixed(2)) +
          " Credit"
        : "无新增，暂不算单条成本";
    lines.push(
      "第 " +
        w +
        " 周 " +
        detail +
        (warnings.length ? "，" + warnings.join("、") : ""),
    );
  }
  lines.push(
    "完整 " +
      full +
      " / 4 周，有新增 " +
      active.size +
      " / 6 城，" +
      (full < 4 ? "未测齐" : review || active.size < 4 ? "需复查" : "达标"),
  );
  if (missed.size) lines.push("曾连续两周无新增 " + [...missed].join("、"));
  return lines.join("\n");
}

const help = [
  "离线试用周报。请在源码目录执行",
  "node scripts/pilotWeeklySummary.mjs --week 1 --input 本周.json --output 进度1.json",
  "从上周继续可加 --previous 进度1.json，输出另选新文件。原表中的试用与变更核对记录将保留。",
  "本周.json 使用 UTF-8，只填已核对的汇总数。一条新事实只计一次。未知留空，确认为零填 0。",
  JSON.stringify(Object.fromEntries(columns.map((k) => [k, ""])), null, 2),
  "维护分钟 0 至 10080，最多一位小数。实扣 Credit 最多两位小数。其余为整数。除分钟外均为 0 至 1000000。",
  "用试用页的“保存与恢复”载入输出。工具不会访问网络或发起收费查询。",
].join("\n");

/** 解析器只保留重复键的最后一项。逐个跳过完整字符串，将原始键数与各层实际保留的键数对照。 */
export function parsePilotJson(raw) {
  const text = raw.replace(/^\uFEFF/u, "");
  let retained = 0;
  let result;
  try {
    result = JSON.parse(text, (_key, value) => {
      if (object(value)) retained += Object.keys(value).length;
      return value;
    });
  } catch {
    throw new Error("无法识别输入文件，请核对 UTF-8 和 JSON 格式。");
  }
  // 只统计带冒号的字符串，值中的引号和冒号没有字段含义。转义拼写相同的键也会被拒绝。
  for (const [, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)) {
    if (colon && --retained < 0)
      throw new Error("输入文件有重复字段，请逐项核对后再生成周报。");
  }
  return result;
}

async function read(path) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 32768)
      throw new Error("请使用不超过 32 KiB 的 JSON 文件。");
    return parsePilotJson(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

async function run() {
  const options = Object.fromEntries(
    ["week", "input", "previous", "output"].map((k) => [k, { type: "string" }]),
  );
  const { values } = parseArgs({
    options: { ...options, help: { type: "boolean" } },
  });
  if (values.help) return console.log(help);
  if (!/^[1-4]$/u.test(values.week) || !values.input || !values.output)
    throw new Error("请指定周次、输入和输出，详见 --help。");
  const week = Number(values.week);
  const result = buildPilotProgress(
    week,
    await read(values.input),
    values.previous === undefined ? undefined : await read(values.previous),
  );
  await writeFile(values.output, JSON.stringify(result, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(summary(result, week));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run().catch((error) => {
    console.error(
      error.code === "EEXIST"
        ? "目标已存在，请选新文件。"
        : error.code
          ? "请检查命令和文件访问权限，详见 --help。"
          : error.message,
    );
    process.exitCode = 1;
  });
