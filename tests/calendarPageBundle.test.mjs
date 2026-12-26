import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "esbuild";
import { createFeedRevision } from "../scripts/generateSubscriptions.mjs";
import { readVerification } from "../scripts/prerenderVerification.mjs";
import { buildCalendarIcs } from "../src/events/model.ts";
import {
  calendarRevisions,
  projectPageCalendar,
  readPageCalendar,
} from "../src/events/revisions.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = async (name) =>
  JSON.parse(
    await readFile(path.join(root, "data", name + ".v1.json"), "utf8"),
  );
const bundleOptions = {
  write: false,
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  platform: "browser",
  charset: "utf8",
  logLevel: "silent",
  metafile: true,
};

test("演出包与同一版四源绑定，编译产物排除原始台账和完整更新，下载逐字节相同", async () => {
  const data = await read("events");
  const history = await read("updates");
  const state = await read("feed-state");
  const v = await readVerification(root, data.events);
  const plugin = await v.calendarPlugin(data, history);
  const result = await build({
    ...bundleOptions,
    absWorkingDir: root,
    entryPoints: ["src/events/page.ts"],
    plugins: [plugin],
  });
  const inputs = Object.values(result.metafile.outputs)[0].inputs;
  assert.ok(
    inputs["data/events.v1.json"] && inputs["data/event-verifications.v1.json"],
  );
  assert.ok(
    !inputs["data/feed-state.v1.json"] && !inputs["data/updates.v1.json"],
  );
  const page = JSON.parse(
    JSON.stringify(projectPageCalendar(data.events, history, state)),
  );
  assert.equal(JSON.stringify(page).includes("beforeHash"), false);
  const { revisions } = readPageCalendar(data.events, page);
  const full = calendarRevisions(data.events, history, state);
  assert.deepEqual(revisions, full);
  const now = new Date(data.updatedAt);
  assert.equal(
    buildCalendarIcs(data.events, now, revisions),
    buildCalendarIcs(data.events, now, full),
  );
});

test("图谱发行包不携带整份核验，逐场开演与结束标签均和独立完整校验一致", async () => {
  const data = await read("events");
  const v = await readVerification(root, data.events);
  const plugin = await v.calendarPlugin(data, await read("updates"));
  const loadMap = async (plugins) => {
    const result = await build({
      ...bundleOptions,
      format: "esm",
      absWorkingDir: root,
      entryPoints: ["src/site/map.ts"],
      plugins,
    });
    const inputs = Object.values(result.metafile.outputs)[0].inputs;
    const api = await import(
      "data:text/javascript;base64," +
        Buffer.from(result.outputFiles[0].text).toString("base64")
    );
    return { inputs, api };
  };
  const packed = await loadMap([plugin]);
  const full = await loadMap([]);
  assert.ok(full.inputs["data/event-verifications.v1.json"]);
  assert.ok(packed.inputs["data/events.v1.json"]);
  assert.equal(packed.inputs["data/event-verifications.v1.json"], undefined);
  for (const row of data.events) {
    const start =
      row.startsAt && new Date(row.date + "T" + row.startsAt + ":00+08:00");
    for (const now of [
      new Date(row.date + "T00:01:00+08:00"),
      ...(start ? [start] : []),
      new Date(row.date + "T23:59:00+08:00"),
    ]) {
      const status = packed.api.mapEventStatus(row, undefined, now);
      assert.equal(
        status,
        full.api.mapEventStatus(row, v.record(row.id), now),
        row.id,
      );
      if (
        now !== start ||
        row.status === "cancelled" ||
        row.status === "postponed"
      )
        continue;
      if (row.status === "unconfirmed") assert.match(status, /安排待确认/u);
      if (row.endsAt)
        assert.ok(
          status.includes("原定 " + v.field(row, "endsAt") + " 结束"),
          row.id,
        );
    }
  }
});

test("相同 ID 的改场、撤下与补出处保留摘要、历史明细和下载版本，缺漏或串版阻断", async () => {
  const input = await read("events");
  const a = {
    ...input.events[0],
    id: "e-fixture-a",
    venue: "原场地",
    status: "scheduled",
  };
  const b = { ...a, id: "e-fixture-b" };
  const events = [{ ...a, venue: "新场地" }];
  const next = (events, day, prior) =>
    createFeedRevision({
      events: { events },
      previousUpdates: prior?.history,
      previousState: prior?.state,
      recordedAt: "2028-02-" + day + "T00:00:00Z",
      reason: "测试修订",
    });
  const baseline = next([a, b], 27);
  const edit = next(events, 28, baseline);
  const changed = [
    {
      ...events[0],
      sources: [
        ...a.sources,
        {
          ...a.sources[0],
          kind: "organizer",
          url: "https://example.org/new",
          observedAt: "2028-02-28T00:00:00Z",
        },
      ],
    },
  ];
  const { state, history } = next(changed, 29, edit);
  const packed = JSON.parse(
    JSON.stringify(projectPageCalendar(changed, history, state)),
  );
  const { index, revisions } = readPageCalendar(changed, packed);
  assert.equal(index.get(b.id).entries.at(-1).kind, "withdrawn");
  assert.match(index.get(a.id).entries[0].lines.join(" "), /原场地 → 新场地/u);
  assert.equal(
    index.get(a.id).entries[1].sources.at(-1).url,
    "https://example.org/new",
  );
  assert.equal(index.get(a.id).summary.sequence, 1);
  assert.equal(revisions.get(a.id).sequence, 2);
  assert.deepEqual(revisions, calendarRevisions(changed, history, state));
  assert.throws(() => projectPageCalendar([a], history, state), /不一致/u);
  for (const mutate of [
    (p) => p.active.pop(),
    (p) => p.active[0][1]++,
    (p) => (p.active[0][2] = "2020-01-01T00:00:00Z"),
    (p) => (p.active[0][0] = b.id),
    (p) => p.history.find(([id]) => id === a.id)[1].entries.pop(),
    (p) => p.history.find(([id]) => id === a.id)[1].entries.shift(),
  ]) {
    const damaged = globalThis.structuredClone(packed);
    mutate(damaged);
    assert.throws(() => readPageCalendar(changed, damaged), /不一致/u);
  }
});

test("实际打包入口拒绝验算后换入同名四源、替换摘要和伪造指纹", async (t) => {
  const parent = path.join(root, ".build");
  await mkdir(parent, { recursive: true });
  const tmp = await mkdtemp(path.join(parent, "calendar-bind-"));
  assert.equal(path.dirname(tmp), parent);
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(path.join(tmp, "data"));
  const names = ["events", "event-verifications", "updates", "feed-state"];
  const put = (name, value) =>
    writeFile(path.join(tmp, "data", name + ".v1.json"), JSON.stringify(value));
  const sources = {};
  for (const name of names) {
    sources[name] = await read(name);
    await put(name, sources[name]);
  }
  const v = await readVerification(tmp, sources.events.events);
  const plugin = await v.calendarPlugin(sources.events, sources.updates);
  const shared = Object.freeze({
    ...bundleOptions.define,
    __BASE_MARK__: '"base"',
  });
  const run = (plugins = [plugin]) =>
    build({
      ...bundleOptions,
      define: shared,
      stdin: {
        contents:
          names
            .map(
              (name, i) =>
                "import d" + i + " from './data/" + name + ".v1.json';",
            )
            .join("\n") + "console.log(d0,d1,d2,d3,__EVENT_CALENDAR__);",
        resolveDir: tmp,
      },
      plugins,
    });
  await run();
  assert.equal(Object.hasOwn(shared, "__EVENT_CALENDAR__"), false);
  assert.equal(Object.hasOwn(shared, "__MAP_START_LABELS__"), false);
  assert.equal(Object.hasOwn(shared, "__MAP_END_LABELS__"), false);
  for (const name of names) {
    const changed = globalThis.structuredClone(sources[name]);
    if (name === "events")
      changed.events[0].status =
        changed.events[0].status === "cancelled" ? "scheduled" : "cancelled";
    else if (name === "event-verifications")
      changed.records[0].summary += "改写";
    else if (name === "updates") changed.entries[0].reason += "改写";
    else changed.records[0].snapshot.event.title += "改写";
    await put(name, changed);
    await assert.rejects(run(), /输入与校验版本不一致/u);
    await put(name, sources[name]);
  }
  await assert.rejects(
    run([
      plugin,
      {
        name: "replace-calendar",
        setup(builder) {
          builder.initialOptions.define.__EVENT_CALENDAR__ = "{}";
        },
      },
    ]),
    /摘要在打包前被替换/u,
  );
  for (const field of ["__MAP_START_LABELS__", "__MAP_END_LABELS__"]) {
    await assert.rejects(
      run([
        plugin,
        {
          name: "replace-map-labels",
          setup(builder) {
            builder.initialOptions.define[field] = '"{}"';
          },
        },
      ]),
      /摘要在打包前被替换/u,
    );
  }
  const bad = globalThis.structuredClone(sources["feed-state"]);
  bad.records[0].fingerprint = "0".repeat(64);
  await put("feed-state", bad);
  await assert.rejects(
    v.calendarPlugin(sources.events, sources.updates),
    /快照哈希不符/u,
  );
});
