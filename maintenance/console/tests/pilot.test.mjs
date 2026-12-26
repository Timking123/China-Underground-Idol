import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { captureHttp } from "../../runtime/private/src/showstart.ts";
import { sha256 } from "../../runtime/private/src/sourceCapture.ts";
import { capture, source, baseline, master, checks } from "./pilot-fixture.mjs";

const entry = fileURLToPath(
  new URL("../../../src/admin/editorial.ts", import.meta.url),
);
const buildResult = await build({
  entryPoints: [entry],
  format: "esm",
  platform: "browser",
  bundle: true,
  write: false,
});
const {
  readCapture,
  verifiedVenues,
  detectStaleVenueInNotes,
  captureExcerpt,
  sameCaptureFields,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(buildResult.outputFiles[0].contents).toString("base64")
);
const read = (data, now) => readCapture(JSON.stringify(data), now);
test("重新摘录只允许合法观察时刻等价，不改编号、正文或来源", async () => {
  const archived = await read(capture());
  const fill = { ...archived.metadata, excerpt: archived.bodyText };
  const saved = {
    ...fill,
    supports: ["venue"],
    observedAt: "2026-01-05T04:30:01.100Z",
  };
  assert.ok(sameCaptureFields({ ...saved, excerpt: "" }, fill, true));
  assert.ok(!sameCaptureFields({ ...saved, excerpt: "" }, fill, false));
  assert.ok(sameCaptureFields({ ...saved, observedAt: "" }, fill, true));
  for (const allowBlank of [true, false]) {
    assert.ok(sameCaptureFields(saved, fill, allowBlank));
    for (const key of [
      "captureId",
      "excerpt",
      "url",
      "label",
      "publisher",
      "kind",
    ])
      assert.equal(
        sameCaptureFields(
          { ...saved, [key]: saved[key] + "改" },
          fill,
          allowBlank,
        ),
        false,
        key,
      );
  }
  assert.equal(fill.observedAt, "2026-01-05T12:30:01.1+08:00");
  assert.equal(saved.observedAt, "2026-01-05T04:30:01.100Z");
});
test("跨日、闰日及毫秒等价，拒绝自动进位、错误时区与毫秒差异", () => {
  const compare = (observedAt, other) =>
    sameCaptureFields({ observedAt }, { observedAt: other }, false);
  const utc = "2026-03-02T04:00:00Z";
  for (const other of [
    "2026-03-02T12:00:00+08:00",
    "2026-03-02T18:00:00+14:00",
    "2026-03-01T14:00:00-14:00",
    "2026-03-02T04:00:00.000Z",
  ]) {
    assert.ok(compare(utc, other));
    assert.ok(compare(other, utc));
  }
  assert.ok(compare("2024-03-01T00:15:01.2+05:45", "2024-02-29T18:30:01.200Z"));
  for (const invalid of [
    "2026-02-30T04:00:00Z",
    "2026-03-02T18:01:00+14:01",
    "2026-03-01T13:59:00-14:01",
    "2026-03-01T24:00:00-04:00",
    "2026-03-02T04:00:00.0000Z",
    "2026-03-02T04:00:00",
    "2026-03-02T12:00:00+0800",
    "2026-02-29T04:00:00Z",
    "0000-01-01T00:00:00Z",
    "0001-01-01T00:00:00+14:00",
    "9999-12-31T23:59:59-14:00",
    "",
  ]) {
    assert.equal(compare(invalid, utc), false, invalid);
    assert.equal(compare(utc, invalid), false, invalid);
    assert.equal(compare(invalid, invalid), false, invalid);
  }
  assert.equal(compare(utc, "2026-03-02T12:00:00.001+08:00"), false);
});
test("选区以浏览器偏移量回到真实归档，保留混合换行和中文扩展字符", () => {
  const raw = "开头\r\n🌇甲馆\r\n乙馆\r丙馆\n结束";
  const visible = raw.replace(/\r\n?/gu, "\n");
  const selected = captureExcerpt(
    raw,
    visible.indexOf("🌇"),
    visible.indexOf("结束"),
  );
  assert.equal(selected, "🌇甲馆\r\n乙馆\r丙馆");
  assert.ok(raw.includes(selected));
  assert.equal(captureExcerpt(raw, 1, 1), "");
  assert.equal(captureExcerpt("地".repeat(3000), 0, 3000).length, 3000);
  assert.equal(captureExcerpt("地".repeat(3001), 0, 3001), "");
});
test("维护端两种归档经浏览器实现回读，正文与观察时间保留，输出不带链接列表", async () => {
  for (const kind of ["organizer", "venue", "official"]) {
    const raw = capture({ kind });
    const result = await read(raw);
    assert.equal(result.bodyText, raw.bodyText);
    assert.equal(result.completeness, "partial");
    assert.deepEqual(result.metadata, {
      label: source.label,
      publisher: source.publisher,
      kind,
      url: raw.source.sourceUrl,
      observedAt: raw.fetchedAt,
      captureId: raw.captureId,
    });
  }
  const html =
    '<main data-server-rendered="true">合成测试售票详情包括时间、地点、入场、交通和演出信息。测试场次不实际开票。</main>';
  const raw = captureHttp(
    {
      schemaVersion: "public-http-source-v1",
      sourceUrl: source.pinnedUrls[0],
      capturedAt: "2026-01-05T04:30:01Z",
      status: 200,
      sanitized: "script-and-style-elements-removed",
      html,
      htmlSha256: sha256(html),
      rawResponseSha256: sha256(html),
    },
    { ...source, kind: "ticketing" },
  );
  assert.equal((await read(raw)).metadata.kind, "ticketing");
});
test("聚合、百科、未知来源、非法参数与凭据不进入证据", async () => {
  const raw = capture();
  for (const kind of ["aggregator", "wiki", "constructor", "other", null])
    await assert.rejects(read(capture({ kind })), /原文/u);
  for (const sourceUrl of [
    "https://example.org/%FF",
    "https://example.org/page?token=test",
    "http://example.org/page",
    "https://example.org/page#extra",
    "https://example.org:9000/page",
    "http://localhost/a",
    "javascript:noop()",
  ]) {
    await assert.rejects(
      read({ ...raw, source: { ...raw.source, sourceUrl } }),
      /公开链接/u,
    );
  }
  for (const input of [
    null,
    [],
    {},
    { ...raw, source: null },
    { ...raw, schemaVersion: "v2" },
    { ...raw, links: [null] },
    { ...raw, method: "raw" },
    { ...raw, articleSha256: "" },
    { ...raw, source: { ...raw.source, label: "合成 contact@example.org" } },
    { ...raw, links: [{ text: "password=test", href: "" }] },
  ])
    await assert.rejects(read(input));
  await assert.rejects(readCapture("{"), /JSON/u);
  await assert.rejects(readCapture("合".repeat(2800000)), /8 MiB/u);
});
test("错配、超时和超限不能靠编号或自行声明核验通过", async () => {
  const raw = capture();
  for (const patch of [
    { bodyText: raw.bodyText + "补写" },
    { registryId: "another" },
    { captureId: "0".repeat(64) },
    { evidenceSha256: "a".repeat(64) },
    { source: { ...raw.source, sourceId: "other" } },
    { source: { ...raw.source, completeness: "complete" } },
  ])
    await assert.rejects(read({ ...raw, ...patch }), /摘要/u);
  await assert.rejects(read(raw, Date.parse(raw.fetchedAt) - 1), /归档时刻/u);
  await assert.rejects(
    read({ ...raw, fetchedAt: "2026-02-30T01:01:01Z" }),
    /归档时刻/u,
  );
  await assert.rejects(
    read({ ...raw, bodyText: "汉".repeat(1400000) }),
    /内容无效/u,
  );
});
test("同版文件按原文与地址双核验，未核、取消、延期不入候选，同名异址不合并", async () => {
  const list = await verifiedVenues(master, checks, baseline.baselineSha256);
  assert.deepEqual(
    list.map((v) => v.venue),
    ["合成甲馆", "合成乙馆", "合成乙馆", "宁波合成馆"],
  );
  assert.notEqual(list[1].address, list[2].address);
  await assert.rejects(
    verifiedVenues(master + " ", checks, baseline.baselineSha256),
    /版本/u,
  );
  await assert.rejects(
    verifiedVenues(
      master,
      checks.replace("合成旧路一号", "另一地址"),
      baseline.baselineSha256,
    ),
    /不符/u,
  );
  await assert.rejects(
    verifiedVenues(
      master,
      checks.replace(source.publisher, "不符"),
      baseline.baselineSha256,
    ),
    /不符/u,
  );
  const partial = JSON.parse(checks);
  partial.records[0].fields.address = "unverified";
  const filtered = await verifiedVenues(
    master,
    JSON.stringify(partial),
    baseline.baselineSha256,
  );
  assert.equal(
    filtered.some((item) => item.venue === "合成甲馆"),
    false,
  );
});
test("改场提示旧地址与旧说明，重填、清空与无关编辑不改原稿", () => {
  const e = baseline.events[0];
  const prev = JSON.stringify(e);
  const patch = { venue: "新馆", notes: "合成 甲馆三楼" };
  assert.match(detectStaleVenueInNotes(e, patch), /旧地址.*公开说明/u);
  assert.match(
    detectStaleVenueInNotes(e, {
      ...patch,
      address: null,
      notes: "在合成旧路一号",
    }),
    /^公开说明/u,
  );
  assert.equal(
    detectStaleVenueInNotes(e, { ...patch, address: null, notes: "" }),
    "",
  );
  assert.equal(detectStaleVenueInNotes(e, { date: "2027-02-01" }), "");
  assert.equal(JSON.stringify(e), prev);
});

test("改场重核省市前缀等价旧址，不混同不同楼层、街道、明确跨城或未知值", () => {
  const original = {
    ...baseline.events[0],
    address: "安徽省合肥市合成路一号",
    notes: "",
  };
  const warn = (address, fields = {}, old = original) =>
    detectStaleVenueInNotes(old, { venue: "新馆", address, ...fields });
  for (const value of [
    "合肥市合成路一号",
    "合成路一号",
    "安徽合肥合成路一号",
    "安徽省，合肥市 合成路一号",
    "安徽省合成路一号",
    "合肥市，合成路一号",
    "安徽省·合肥市，、合成路一号",
    "安徽省 / 合肥市—合成路一号",
  ]) {
    assert.match(warn(value), /省市前缀.*旧地址/u);
    assert.match(
      warn(original.address, {}, { ...original, address: value }),
      /省市前缀/u,
    );
  }
  for (const [province, city, address, short] of [
    ["广西", "南宁", "广西壮族自治区南宁市合成路", "南宁市合成路"],
    ["北京市", "北京", "北京市海淀区一号", "海淀区一号"],
    ["安徽", "合肥", "安徽省合肥市合肥路一号", "合肥路一号"],
    [null, "合肥", "安徽省合肥市合成路一号", "合成路一号"],
    [null, "合肥", "安徽省合肥市合成路一号", "安徽合肥·合成路一号"],
    [null, "南宁市", "广西壮族自治区南宁市合成路", "南宁市合成路"],
    ["浙江", "宁波市", "浙江宁波市合成路１号", "合成路1号"],
  ])
    assert.match(
      warn(short, {}, { ...original, province, city, address }),
      /省市前缀/u,
    );
  assert.match(
    warn("合成路一号", { province: "安徽省" }, { ...original, province: null }),
    /省市前缀/u,
  );
  assert.match(warn(original.address), /请改填新址/u);
  for (const value of [
    null,
    "合肥市合成路二号",
    "合成路一号二楼",
    "合成街一号",
    "合肥市合成路一号B座",
  ])
    assert.equal(warn(value), "");
  const cross = warn("宁波市合成路一号", { city: "宁波", province: "浙江" });
  assert.doesNotMatch(cross, /同址|旧地址|原址/u);
  assert.match(cross, /新城市、场馆和门牌/u);
  assert.equal(warn("合成路一号", { venue: original.venue }), "");
  assert.equal(
    warn(
      "合成路一号",
      {},
      { ...original, province: null, address: "另一省宁波市合成路一号" },
    ),
    "",
  );
  assert.equal(warn("合成路一号", {}, { ...original, address: null }), "");
});

test("跨城同路名用两端各自的地域，简写与全称均只核对新地点", () => {
  const original = {
    ...baseline.events[0],
    address: "安徽省合肥市中山路1号",
    notes: "",
  };
  const warn = (address, fields = {}) =>
    detectStaleVenueInNotes(original, {
      province: "浙江省",
      city: "宁波",
      venue: "乙馆",
      address,
      ...fields,
    });
  for (const address of [
    "中山路1号",
    "宁波市中山路1号",
    "浙江省，宁波市，中山路１号",
    "浙江·宁波市 / 中山路1号",
    "合肥市，中山路1号",
    "合肥中山路1号",
    "安徽省，中山路1号",
    "安徽·合肥，中山路1号",
    "浙江省，合肥中山路1号",
    "安徽省·宁波市，中山路１号",
    "合肥市，蜀山区，中山路1号",
  ]) {
    assert.match(warn(address), /新城市、场馆和门牌/u);
    assert.doesNotMatch(warn(address), /同址|旧地址|原址/u);
  }
  assert.match(
    warn("合肥市中山路1号", { city: "合肥", province: "安徽" }),
    /旧地址/u,
  );
  assert.match(
    warn("中山路1号", { city: "合肥", province: "浙江" }),
    /新城市/u,
  );
  assert.match(warn(original.address), /请改填新址/u);
  for (const address of [
    "宁波市，",
    "浙江省、宁波市 —",
    "合肥市，",
    "安徽省·合肥—",
    "，、",
  ])
    assert.match(warn(address), /缺少具体地点/u);
  for (const address of [
    "宁波市中山路1-2号",
    "宁波市中山路2号",
    "合肥市，中山路12号",
    "浙江省，合肥中山路1号B座",
    "中山路1号4楼",
    null,
  ])
    assert.equal(warn(address), "");
});

test("地名开头的路名不能两端同时截短，仍能识别单侧省略的地域", () => {
  const warn = (from, to) =>
    detectStaleVenueInNotes(
      { ...baseline.events[0], address: from, notes: "" },
      { venue: "乙馆", address: to },
    );
  for (const tail of [
    "路一号",
    "东路一号",
    "北大街2号",
    "大道3号",
    "胡同4号",
  ]) {
    const first = "安徽省·合肥" + tail;
    const second = "安徽" + tail;
    assert.equal(warn(first, second), "");
    assert.equal(warn(second, first), "");
    assert.match(warn(first, "合肥" + tail), /旧地址/u);
    assert.match(warn(second, "合肥市，安徽" + tail), /旧地址/u);
  }
  assert.match(warn("合肥东路1号", "东路1号"), /旧地址/u);
  assert.match(warn("东路1号", "合肥东路1号"), /旧地址/u);
  assert.equal(warn("合肥路1-2号", "安徽路12号"), "");
});

test("跨城复核保留区县差异，覆盖原区、自治区和缺省份的旧地址", () => {
  const warn = (from, to, region = {}) =>
    detectStaleVenueInNotes(
      { ...baseline.events[0], ...region, address: from, notes: "" },
      { venue: "乙馆", city: "宁波市", province: "浙江省", address: to },
    );
  const old = "安徽省合肥市蜀山区中山路1号";
  for (const address of [
    "合肥市，蜀山区，中山路1号",
    "蜀山区·中山路1号",
    "安徽省·合肥蜀山区，中山路1号",
    "宁波市中山路1号",
  ])
    assert.match(warn(old, address), /新城市、场馆和门牌/u);
  for (const address of [
    "包河区中山路1号",
    "宁波市海曙区中山路1号",
    "蜀山区，中山路1-2号",
  ])
    assert.equal(warn(old, address), "");
  assert.match(
    warn("中山路1号", "安徽省，合肥中山路1号", { province: null }),
    /新城市/u,
  );
  assert.match(
    warn("广西壮族自治区南宁市中山路1号", "广西，南宁中山路１号", {
      province: "广西",
      city: "南宁市",
    }),
    /新城市/u,
  );
});
