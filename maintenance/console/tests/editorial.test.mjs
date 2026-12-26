import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ConsoleStore } from "../store.ts";
import { feedbackInput } from "../validation.ts";
import {
  checkCorrection,
  createCorrection,
  fieldReview,
  normalizeEvidenceUrl,
  reviewFeedbackPage,
} from "../corrections.ts";
import { catalog, checked, proposal, ref } from "./correction-fixture.mjs";
import { resolveField } from "../../../src/content/correction.ts";
import { createConsoleServer } from "../server.ts";
import {
  editorialDetail,
  editorialSha256,
  encodeEditorialCandidate,
  getEditorialHandoff,
  prepareEditorialCandidate,
  mutateEditorial,
  recordEditorialReceipt,
} from "../editorial.ts";
import {
  createEditorialFixture,
  editorialBytes,
  editorialDataset,
  editorialTime,
} from "./editorial-fixture.mjs";

const scratch = path.resolve("reports/city-upgrade-e/http-tmp");
mkdirSync(scratch, { recursive: true });
const ORIGIN = "https://editorial.example.invalid";
// 不监听端口，使用合成库和真实的投稿、复核、交付及取件函数。
async function localReview(t, event = editorialDataset.events[0]) {
  const directory = mkdtempSync(path.join(scratch, "local-"));
  const f = await createEditorialFixture(
    directory,
    randomBytes(24).toString("base64url"),
  );
  const { store } = f;
  t.after(() => {
    store.close();
    assert.equal(path.dirname(directory), scratch);
    rmSync(directory, { recursive: true, force: true });
  });
  const data = { ...catalog, ...editorialDataset, events: [event] };
  const bytes = Buffer.from(
    JSON.stringify({ ...editorialDataset, events: [event] }),
  );
  const act = (action, revision, body = {}) =>
    mutateEditorial(
      store,
      action,
      revision?.id ?? null,
      {
        requestId: randomUUID(),
        expectedVersion: revision?.version ?? 0,
        ...body,
      },
      bytes,
      "合成审核",
      editorialTime,
      () => {},
    );
  const ordinary = (change = {}) =>
    store.createFeedback(
      feedbackInput({
        kind: "event",
        target: event.id,
        details: "新增合成演出说明",
        source: "",
        contact: "",
        website: "",
        consent: true,
        requestId: randomUUID(),
        ...change,
      }),
      "192.0.2.51",
      editorialTime,
    );
  const suggest = (field, value, reason = "", source) => {
    const raw = proposal({ ...ref, field }, value, reason);
    if (source) raw.source = source;
    raw.correction.version = editorialSha256(
      resolveField(raw.correction, data).material,
    );
    return createCorrection(
      store,
      feedbackInput(raw),
      "192.0.2.53",
      editorialTime,
      data,
    ).saved;
  };
  const review = (item, status = "reviewing") =>
    store.reviewFeedback(
      item.id,
      status,
      "已核对合成资料",
      "合成审核",
      editorialTime,
      undefined,
      (row) =>
        checkCorrection(
          store,
          row,
          data,
          {
            ...checked,
            checked: status === "reviewing",
            reviewToken: fieldReview(store, row, data, editorialTime).token,
          },
          status,
          "合成审核",
          editorialTime,
        ),
    );
  const draft = (
    patch = f.input.patch,
    feedback = f.feedback,
    evidence = {},
    rationale = f.input.rationale,
  ) =>
    act("create", null, {
      input: {
        ...f.input,
        feedbackId: feedback.id,
        baselineSha256: editorialSha256(bytes),
        patch,
        evidence: [
          { ...f.input.evidence[0], supports: Object.keys(patch), ...evidence },
        ],
        rationale,
      },
    });
  const approve = (row, linkedToken) =>
    act("review", row, {
      decision: "approve",
      note: "已核实原文",
      linkedToken,
    });
  return {
    ...f,
    data,
    ordinary,
    suggest,
    review,
    draft,
    approve,
    handoff: (row) => act("handoff", row),
    detail: (row) => editorialDetail(store, row.id, bytes),
    take: (row) => getEditorialHandoff(store, row.id, bytes),
  };
}

test("本机治理：一页同字段只读一组关联建议，排序、异议和核对依据与逐项查询一致", async (t) => {
  const f = await localReview(t);
  const { store, data } = f;
  const items = Array.from({ length: 32 }, (_, i) =>
    f.suggest("venue", "合成馆" + (i % 3), "", "https://example.org/" + i),
  );
  const open = store.vault.open.bind(store.vault);
  let reads = 0;
  store.vault.open = (scope, payload) => {
    if (scope.startsWith("feedback/")) reads++;
    return open(scope, payload);
  };
  const first = reviewFeedbackPage(store, 1, "", editorialTime, data);
  store.vault.open = open;
  assert.equal(first.items.length, 25);
  // 优先队列和关联核对各允许一轮，不能随页内条目重复读取整个字段。
  assert.ok(reads <= 2 * items.length, String(reads));
  for (const item of first.items) {
    assert.equal(item.review.totalPeers, items.length - 1);
    assert.equal(item.review.same + item.review.conflicts, items.length - 1);
    assert.ok(!item.review.peers.some((peer) => peer.id === item.id));
    assert.deepEqual(
      item.review,
      fieldReview(store, item, data, editorialTime),
    );
  }
  f.review(items[0], "rejected");
  f.review(items[1]);
  f.suggest("address", "合成地址");
  f.suggest("address", "另一地址");
  const changed = { ...data, events: [{ ...data.events[0], venue: "当前馆" }] };
  for (const [index, status, baseline] of [
    [1, "", data],
    [2, "", data],
    [1, "pending", changed],
    [1, "rejected", null],
  ]) {
    const expected = store.feedbackPage(index, status, editorialTime, baseline);
    for (const item of expected.items)
      if (item.correction)
        item.review = fieldReview(store, item, baseline, editorialTime);
    assert.deepEqual(
      reviewFeedbackPage(store, index, status, editorialTime, baseline),
      expected,
    );
  }
});

test("本机治理：分页与核对同读一个快照，下一请求和写入及时看到另一个连接的新异议", async (t) => {
  const f = await localReview(t);
  const { store, data } = f;
  const first = f.suggest("venue", "合成甲馆");
  f.suggest("venue", "合成乙馆");
  const read = () => reviewFeedbackPage(store, 1, "", editorialTime, data);
  const before = read();
  const prior = before.items.find((row) => row.id === first.id).review;
  const writer = new ConsoleStore(path.dirname(store.filename), f.key);
  const page = store.feedbackPage.bind(store);
  try {
    store.feedbackPage = (...args) => {
      const result = page(...args);
      createCorrection(
        writer,
        feedbackInput(proposal(ref, "合成丙馆", "涉及身份争议")),
        "192.0.2.54",
        editorialTime,
        data,
      );
      return result;
    };
    assert.deepEqual(read(), before);
  } finally {
    store.feedbackPage = page;
    writer.close();
  }
  const latest = read().items.find((row) => row.id === first.id).review;
  assert.equal(latest.conflicts, 2);
  assert.ok(latest.peers.some((peer) => peer.manual));
  assert.notEqual(latest.token, prior.token);
  assert.throws(
    () =>
      checkCorrection(
        store,
        first,
        data,
        { reviewToken: prior.token },
        "reviewing",
        "合成审核",
        editorialTime,
      ),
    /已变/u,
  );
  assert.doesNotThrow(() => f.review(first));
});

test("本机治理：同名不同场次的同字段意见隔离，缺失关联记录须报错并释放快照", async (t) => {
  const f = await localReview(t);
  const { store } = f;
  const original = f.suggest("venue", "甲场馆");
  const peer = f.suggest("venue", "另一甲场馆");
  const second = { ...f.data.events[0], id: "e-synthetic-other", city: "广州" };
  const data = { ...f.data, events: [...f.data.events, second] };
  const raw = proposal(ref, "乙场馆");
  raw.target = second.id;
  raw.correction.id = second.id;
  raw.correction.version = editorialSha256(
    resolveField(raw.correction, data).material,
  );
  const other = createCorrection(
    store,
    feedbackInput(raw),
    "192.0.2.55",
    editorialTime,
    data,
  ).saved;
  const read = () => reviewFeedbackPage(store, 1, "", editorialTime, data);
  const rows = read().items;
  assert.deepEqual(
    rows
      .find((item) => item.id === original.id)
      .review.peers.map((item) => item.id),
    [peer.id],
  );
  assert.equal(rows.find((item) => item.id === other.id).review.totalPeers, 0);
  // 模拟队列保留编号但对应反馈密文缺失。不能把无法核对误判为没有冲突。
  store.remove("feedback", peer.id);
  assert.throws(read, (error) => error.status === 503);
  store.transaction(() => store.put("feedback", peer.id, peer, editorialTime));
  assert.deepEqual(read().items, rows);
});

test("本机治理：普通反馈按编号、活动页或名称绑定，退回或不相干的反馈不能交付", async (t) => {
  const f = await localReview(t);
  const event = editorialDataset.events[0];
  const link = "https://chikaidol.cn/events.html?period=all#" + event.id;
  for (const [kind, target] of [
    ["event", event.id],
    ["submission", event.title],
    ["error", link],
    ["outdated", "合成团 · " + event.title + " · 演出"],
  ]) {
    assert.equal(
      f.draft(undefined, f.ordinary({ kind, target })).status,
      "draft",
    );
  }
  for (const change of [
    { kind: "rights" },
    { kind: "suggestion" },
    { kind: "feedback" },
    { target: "e-unrelated" },
    { target: "其他演出" },
    { source: "https://chikaidol.cn/events.html#e-other" },
  ]) {
    assert.throws(() => f.draft(undefined, f.ordinary(change)), /未退回/u);
  }
  const parent = f.ordinary();
  const sent = f.handoff(f.approve(f.draft(undefined, parent)));
  f.review(parent, "rejected");
  assert.throws(() => f.take(sent), /未退回/u);
  assert.throws(() => f.draft(undefined, parent), /未退回/u);
});
test("本机治理：普通投稿、修订值、依据和摘录的高风险均不能由单人通过", async (t) => {
  const f = await localReview(t);
  for (const make of [
    () => f.draft(undefined, f.ordinary({ details: "声明认领团体账号" })),
    () => f.draft({ notes: "团体解散" }),
    () => f.draft(undefined, undefined, {}, "请核实活动主办方是否已经易主。"),
    () => f.draft(undefined, undefined, { excerpt: "原文涉及身份争议" }),
  ])
    assert.throws(make, /人工复核/u);
  for (const [field, value] of [
    ["title", "合成标题变更"],
    ["status", "cancelled"],
    ["date", "2026-09-21"],
    ["notes", "合成补充内容"],
  ]) {
    const row = f.draft({ [field]: value });
    f.suggest(field, value, "仍有身份争议");
    const detail = f.detail(row);
    assert.match(detail.reviewIssue, /人工复核/u);
    assert.throws(() => f.approve(row, detail.linkedReview.token), /人工复核/u);
  }
});
for (const field of ["venue", "date"]) {
  test(
    "本机治理：待确认状态的异议会暂停" + field + "交付，退回后恢复",
    async (t) => {
      const f = await localReview(t, {
        ...editorialDataset.events[0],
        status: "scheduled",
        venue: "原合成场馆",
      });
      const patch =
        field === "venue" ? { venue: "新合成场馆" } : { date: "2026-09-21" };
      const change = f.draft(patch);
      const approved = f.approve(change);
      const doubt = f.suggest("status", "unconfirmed");
      const review = f.detail(change).linkedReview;
      assert.deepEqual(
        review?.conflicts.map((row) => [row.id, row.field]),
        [[doubt.id, "status"]],
      );
      assert.throws(() => f.handoff(approved), /依据已变化/u);
      f.review(doubt, "rejected");
      assert.equal(f.detail(change).linkedReview, undefined);
    },
  );
}
test("本机治理：交付后出现待确认异议时停发取件，不影响无关的修改", async (t) => {
  const f = await localReview(t, {
    ...editorialDataset.events[0],
    status: "scheduled",
    venue: "原合成场馆",
  });
  const place = f.handoff(f.approve(f.draft({ venue: "合成新场馆" })));
  const notes = f.draft({ notes: "凭票入场" }, f.ordinary());
  f.suggest("status", "unconfirmed");
  assert.throws(() => f.take(place), /依据已变化/u);
  assert.equal(f.detail(notes).linkedReview, undefined);
});
test("本机治理：门牌上行、跨省下行及取消延期异议会撤销旧审核依据", async (t) => {
  const f = await localReview(t);
  const address = f.handoff(f.approve(f.draft({ address: "合成门牌" })));
  const move = f.suggest("venue", "另一场馆");
  assert.throws(() => f.take(address), /依据已变化/u);
  const province = f.draft({ province: "广西" });
  const linked = f.detail(province).linkedReview;
  assert.deepEqual(
    linked.conflicts.map((row) => row.id),
    [move.id],
  );
  assert.throws(() => f.approve(province), /异议已变化/u);
  const approved = f.approve(province, linked.token);
  f.suggest("status", "postponed");
  assert.throws(() => f.handoff(approved), /依据已变化/u);
  assert.deepEqual(
    f.detail(province).linkedReview.conflicts.map((row) => row.field),
    ["venue", "status"],
  );
  const assignment = f.suggest("address", "新建议门牌");
  f.review(assignment);
  const linkedAddress = f.draft({ address: "新建议门牌" }, assignment);
  const hazard = f.suggest("address", "另一门牌", "涉及身份争议");
  f.review(assignment);
  assert.ok(
    f
      .detail(linkedAddress)
      .linkedReview.conflicts.some((row) => row.id === hazard.id && row.manual),
  );
});
test("本机治理：结构化改场可凭证据清空旧说明，不得代写新说明，无城市不能补入具体地址", async (t) => {
  const f = await localReview(t, {
    ...editorialDataset.events[0],
    venue: "旧馆",
    notes: "二楼 B 厅",
  });
  const venue = f.suggest("venue", "合成新馆");
  f.review(venue);
  const patch = { venue: "合成新馆", notes: "" };
  assert.throws(
    () => f.draft({ ...patch, notes: "夹带文字" }, venue),
    /原字段/u,
  );
  assert.throws(
    () => f.draft(patch, venue, { supports: ["venue"] }),
    /缺少证据/u,
  );
  assert.equal(
    f.handoff(f.approve(f.draft(patch, venue))).candidate.patch.notes,
    "",
  );
  const unknown = await localReview(t, {
    ...editorialDataset.events[0],
    city: null,
  });
  assert.throws(
    () => unknown.draft({ address: "无城市门牌" }),
    /城市尚未公布/u,
  );
});
test("本机治理：历史场馆缺城市可更正其他事实、清空旧馆，不能借此更换到另一馆", async (t) => {
  const f = await localReview(t, {
    ...editorialDataset.events[0],
    city: null,
    venue: "原公告所列旧馆",
    address: null,
  });
  const fix = f.handoff(f.approve(f.draft({ title: "合成更正演出名称" })));
  assert.equal(fix.candidate.patch.title, "合成更正演出名称");
  assert.throws(() => f.draft({ venue: "无城市的新馆" }), /城市尚未公布/u);
  assert.throws(
    () => f.draft({ address: "未经核实的新门牌" }),
    /城市尚未公布/u,
  );
  assert.equal(
    f.handoff(f.approve(f.draft({ venue: null }))).candidate.patch.venue,
    null,
  );
});
test("本机治理：跟踪参数不拆分受理或交付，跨反馈仍逐项比较归档、实质查询和锚点", async (t) => {
  const f = await localReview(t);
  const url = "https://example.org/proof?show=1#part-a";
  const alias = "https://EXAMPLE.ORG:443/proof?utm_source=home&show=1#part-a";
  assert.equal(normalizeEvidenceUrl(alias), url);
  const first = f.suggest("venue", "合成星光现场", "", alias);
  const next = f.suggest("venue", "合成星光现场", "补充另一条理由", url);
  assert.equal(next.id, first.id);
  assert.equal(next.source, alias);
  assert.deepEqual(next.correction.otherReasons, ["补充另一条理由"]);
  const deliver = (proof) =>
    f.handoff(f.approve(f.draft(undefined, f.ordinary(), proof)));
  assert.equal(deliver({ url: alias }).candidate.evidence[0].url, alias);
  assert.throws(() => deliver({ url }), /已有交付记录/u);
  for (const proof of [
    { url: url.replace("show=1", "show=2") },
    { url: url.replace("part-a", "part-b") },
    { url, captureId: "distinct-archive" },
    { url, excerpt: "本次为实质不同的原文摘录" },
  ]) {
    assert.equal(deliver(proof).status, "handed_off");
  }
});
async function fixture(t, extra = {}) {
  const directory = mkdtempSync(path.join(scratch, "run-"));
  const password = randomBytes(24).toString("base64url");
  const f = await createEditorialFixture(directory, password);
  let time = editorialTime;
  const server = createConsoleServer({
    store: f.store,
    origin: ORIGIN,
    trustedProxy: false,
    adminDirectory: path.join(directory, "admin"),
    siteDirectory: f.site,
    geo: {
      ready: false,
      locate: async () => ({ country: "未知", province: "未知", city: "未知" }),
      close() {},
    },
    now: () => time,
    ...extra,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let auth = {};
  async function request(route, method = "GET", body, overrides = {}) {
    const response = await fetch(base + route, {
      method,
      headers: {
        origin: extra.origin ?? ORIGIN,
        "content-type": "application/json",
        ...auth,
        ...overrides,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    return { status: response.status, ...result, headers: response.headers };
  }
  const login = await request("/api/v1/admin/login", "POST", {
    username: "editorial-admin",
    password,
  });
  assert.equal(login.status, 200);
  auth = {
    cookie: login.headers.get("set-cookie").split(";")[0],
    "x-csrf-token": login.data.csrf,
  };
  const api = (suffix, method = "GET", body, overrides) =>
    request(`/api/v1/admin/editorial${suffix}`, method, body, overrides);
  const create = (input = f.input, requestId = randomUUID()) =>
    api("", "POST", { requestId, expectedVersion: 0, input });
  const action = (revision, operation, body = {}) =>
    api(`/${revision.id}/${operation}`, "POST", {
      requestId: randomUUID(),
      expectedVersion: revision.version,
      ...body,
    });
  const approved = async (input = f.input) => {
    const created = await create(input);
    assert.equal(created.status, 201, created.message);
    const result = await action(created.data, "review", {
      decision: "approve",
      note: "已核实受信维护归档及字段证据",
    });
    assert.equal(result.status, 200, result.message);
    return result.data;
  };
  const handedOff = async () => {
    const result = await action(await approved(), "handoff");
    assert.equal(result.status, 200, result.message);
    return result.data;
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
    // 仅删除本测试刚创建、位于独占 scratch 内的目录。
    assert.ok(directory.startsWith(scratch + path.sep));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    ...f,
    directory,
    base,
    api,
    request,
    create,
    action,
    approved,
    handedOff,
    advance: (milliseconds) => {
      time += milliseconds;
    },
  };
}
function receipt(revision, status = "applied") {
  return {
    schemaVersion: "idol-editorial-receipt-v1",
    candidateId: revision.candidate.candidateId,
    candidateSha256: revision.candidateSha256,
    baselineSha256: revision.baselineSha256,
    resultSha256: status === "applied" ? "2".repeat(64) : null,
    status,
    runId: "synthetic-maintenance-run",
    publicationId: status === "applied" ? "local-snapshot-synthetic" : null,
    snapshotManifestSha256: status === "applied" ? "3".repeat(64) : null,
    message:
      status === "applied"
        ? "合成维护回执：完整快照已核验"
        : "合成维护已确认未应用",
    completedAt: new Date(editorialTime).toISOString(),
  };
}

test("真实 HTTP 投稿→结构化修订→差异→审核→受限交付→可信回执回读", async (t) => {
  const f = await fixture(t);
  const submission = await f.request("/api/v1/feedback", "POST", {
    kind: "event",
    target: editorialDataset.events[0].id,
    source: "https://example.org/editorial-proof",
    details: "此为真实HTTP合成投稿，请更新场馆资料。",
    contact: "private-reader@example.invalid",
    consent: true,
    website: "",
    requestId: randomUUID(),
  });
  assert.equal(submission.status, 201);
  const created = await f.create({
    ...f.input,
    feedbackId: submission.data.id,
  });
  assert.equal(created.status, 201, created.message);
  const detail = await f.api(`/${created.data.id}`);
  assert.equal(detail.data.diff[0].before, null);
  assert.equal(detail.data.diff[0].after, "合成星光现场");
  const reviewed = await f.action(created.data, "review", {
    decision: "approve",
    note: "已核对真实测试归档",
  });
  assert.equal(reviewed.status, 200);
  const handoff = await f.action(reviewed.data, "handoff");
  assert.equal(handoff.data.status, "handed_off");
  const candidate = getEditorialHandoff(f.store, handoff.data.id);
  assert.equal(
    editorialSha256(encodeEditorialCandidate(candidate.candidate)),
    candidate.candidateSha256,
  );
  const prepared = prepareEditorialCandidate(
    candidate.candidate,
    editorialBytes,
    editorialTime,
  );
  assert.equal(prepared.event.venue, "合成星光现场");
  assert.doesNotMatch(
    encodeEditorialCandidate(candidate.candidate),
    /private-reader|contact|192\.0\.2|reviewNote/u,
  );
  assert.deepEqual(
    readFileSync(path.join(f.site, "data/events.v1.json")),
    editorialBytes,
    "控制台没有覆写公开基线",
  );
  recordEditorialReceipt(
    f.store,
    handoff.data.id,
    receipt(handoff.data),
    "synthetic-maintenance",
    editorialTime,
  );
  const result = await f.api(`/${handoff.data.id}`);
  assert.equal(result.data.revision.status, "applied");
  assert.equal(
    result.data.revision.receipt.snapshotManifestSha256,
    "3".repeat(64),
  );
});
test("所有新增 HTTP 入口保留鉴权、CSRF、Origin 和过期会话边界", async (t) => {
  const f = await fixture(t);
  const revision = await f.approved();
  for (const [suffix, method] of [
    ["", "GET"],
    ["/baseline", "GET"],
    [`/${revision.id}`, "GET"],
    ["", "POST"],
    [`/${revision.id}`, "PATCH"],
    [`/${revision.id}/review`, "POST"],
    [`/${revision.id}/handoff`, "POST"],
    [`/${revision.id}/withdraw`, "POST"],
  ]) {
    assert.equal(
      (
        await f.api(suffix, method, method === "GET" ? undefined : {}, {
          cookie: "",
        })
      ).status,
      401,
    );
  }
  assert.equal(
    (await f.api("", "POST", {}, { "x-csrf-token": "" })).status,
    403,
  );
  assert.equal(
    (await f.api("", "POST", {}, { origin: "https://attacker.invalid" }))
      .status,
    403,
  );
  f.advance(31 * 60000);
  assert.equal((await f.api("/baseline")).status, 401);
});
test("未知身份、字段、缺证据、恶意 URL、未来时间与凭据内容拒绝", async (t) => {
  const f = await fixture(t);
  for (const change of [
    { target: { kind: "event", id: "e-missing" } },
    { feedbackId: "f".repeat(24) },
    { patch: { sources: [] } },
    { patch: { id: "e-replaced" } },
    { patch: { venue: "合成星光现场", status: "cancelled" } },
    { evidence: [] },
    { evidence: [{ ...f.input.evidence[0], url: "javascript:alert(1)" }] },
    {
      evidence: [
        { ...f.input.evidence[0], url: "https://reader:password@example.org/" },
      ],
    },
    { evidence: [{ ...f.input.evidence[0], url: "http://127.0.0.1/private" }] },
    {
      evidence: [
        { ...f.input.evidence[0], observedAt: "2099-01-01T00:00:00Z" },
      ],
    },
    { patch: { venue: "password=private-value" } },
    { patch: { venue: null } },
  ])
    assert.ok(
      [400, 404].includes((await f.create({ ...f.input, ...change })).status),
      JSON.stringify(change),
    );
});
test("未归档证据可以保存为待核验，但不能通过审核或交付", async (t) => {
  const f = await fixture(t);
  const created = await f.create({
    ...f.input,
    evidence: [{ ...f.input.evidence[0], captureId: "" }],
  });
  assert.equal(created.status, 201);
  const result = await f.action(created.data, "review", {
    decision: "approve",
    note: "未归档测试",
  });
  assert.equal(result.status, 409);
  assert.match(result.message, /受信维护归档/u);
  assert.equal((await f.action(created.data, "handoff")).status, 409);
});
test("同请求幂等重放、不同内容冲突、并发版本只有一个成功", async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  const [one, two] = await Promise.all([
    f.create(f.input, id),
    f.create(f.input, id),
  ]);
  assert.equal(one.status, 201);
  assert.deepEqual(one.data, two.data);
  assert.equal(f.store.recordPage("editorial", 1, 20).total, 1);
  assert.equal(
    (
      await f.create(
        {
          ...f.input,
          rationale: "这是不同的修订依据，不允许复用相同请求编号。",
        },
        id,
      )
    ).status,
    409,
  );
  const edits = await Promise.all(
    ["第一次说明已核验原文", "第二次说明已核验原文"].map((note) =>
      f.action(one.data, "review", { decision: "approve", note }),
    ),
  );
  assert.deepEqual(edits.map((item) => item.status).sort(), [200, 409]);
});
test("不同请求键的相同修订只交付一次，原键可重试，撤回确认后方可重新交付", async (t) => {
  const f = await fixture(t);
  const a = await f.approved(),
    b = await f.approved();
  assert.notEqual(a.id, b.id);
  const keys = [randomUUID(), randomUUID()];
  const send = (row, index) =>
    f.action(row, "handoff", { requestId: keys[index] });
  const results = await Promise.all([send(a, 0), send(b, 1)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const index = results.findIndex((r) => r.status === 200);
  const sent = results[index].data;
  assert.equal(
    (await send([a, b][index], index)).data.candidateSha256,
    sent.candidateSha256,
  );
  const retry = () => send([a, b][1 - index], 1 - index);
  assert.match(results[1 - index].message, /已有交付记录/u);
  assert.equal(
    (await f.action(sent, "withdraw", { note: "合成演出原候选申请撤回" }))
      .status,
    200,
  );
  assert.equal((await retry()).status, 409);
  recordEditorialReceipt(
    f.store,
    sent.id,
    receipt(sent, "withdrawn"),
    "合成维护",
    editorialTime,
  );
  assert.equal((await retry()).status, 200);
});
test("新修订只能写入旧版可读取的 UTC 时间，整秒和零毫秒等价查重", async (t) => {
  const f = await fixture(t);
  const proof = {
    ...f.input.evidence[0],
    observedAt: "2026-09-19T01:00:00Z",
    supports: ["venue", "address"],
  };
  const input = (row) => ({
    ...f.input,
    patch: { ...f.input.patch, address: "合成路一号" },
    evidence: [row],
  });
  const send = async (row) => f.action(await f.approved(input(row)), "handoff");
  for (const observedAt of [
    "2026-09-19T09:00:00+08:00",
    "2026-09-19T01:00:00.1Z",
    "2026-09-19T01:00:00.12Z",
    "2026-09-19T09:00:00.123+08:00",
  ]) {
    const invalid = await f.create(input({ ...proof, observedAt }));
    assert.equal(invalid.status, 400);
    assert.match(invalid.message, /UTC/u);
  }
  const first = await send(proof);
  assert.equal(first.status, 200, first.message);
  assert.deepEqual(first.data.candidate.evidence, [proof]);
  // 过渡版本曾允许带时区的草稿获批，回退兼容门仍应拦住新签发。
  const earlier = await f.approved();
  earlier.evidence[0].observedAt = "2026-09-19T09:00:00+08:00";
  f.store.put("editorial", earlier.id, earlier, editorialTime);
  const refused = await f.action(earlier, "handoff");
  assert.equal(refused.status, 400);
  assert.match(refused.message, /UTC/u);
  assert.equal(f.store.get("editorial", earlier.id).status, "approved");
  for (const equivalent of [
    { ...proof, observedAt: "2026-09-19T01:00:00.000Z" },
    { ...proof, supports: ["address", "venue"] },
    {
      ...proof,
      observedAt: "2026-09-19T01:00:00.000Z",
      supports: ["address", "venue"],
    },
  ]) {
    const duplicate = await send(equivalent);
    assert.equal(duplicate.status, 409);
    assert.ok(duplicate.message.includes(first.data.id));
  }
  assert.equal(
    (await send({ ...proof, captureId: "synthetic-distinct-archive" })).status,
    200,
  );
});
test("同刻 A 地址、B 场馆、A 场馆等价写法合并一次，公开与交付查重共用顺序", async (t) => {
  const f = await fixture(t);
  const a = f.input.evidence[0];
  const b = { ...a, captureId: "second", url: "https://example.org/second" };
  const send = async (observedAt) =>
    f.action(
      await f.approved({
        ...f.input,
        patch: { ...f.input.patch, address: "合成路二号" },
        evidence: [
          { ...a, supports: ["address"] },
          b,
          { ...a, captureId: "third", observedAt },
        ],
      }),
      "handoff",
    );
  const first = await send("2026-09-19T01:00:00Z");
  assert.equal(first.status, 200, first.message);
  const prepared = prepareEditorialCandidate(
    first.data.candidate,
    editorialBytes,
    editorialTime,
  );
  assert.deepEqual(
    prepared.event.sources.map((row) => row.url),
    [a.url, b.url],
  );
  const again = await send(a.observedAt);
  assert.equal(again.status, 409);
  assert.ok(again.message.includes(first.data.id));
});
test("多来源交付保留同一时刻编辑选择的主原文，仅调换不同时间的证据仍查重", async (t) => {
  const f = await fixture(t);
  const a = f.input.evidence[0];
  const b = {
    ...a,
    url: "https://example.org/other-proof",
    captureId: "synthetic-other-proof",
  };
  const send = async (evidence) =>
    f.action(await f.approved({ ...f.input, evidence }), "handoff");
  for (const pair of [
    [a, b],
    [b, a],
  ]) {
    const delivered = await send(pair);
    assert.equal(delivered.status, 200, delivered.message);
    const { event } = prepareEditorialCandidate(
      delivered.data.candidate,
      editorialBytes,
      editorialTime,
    );
    assert.equal(event.sources[0].url, pair[0].url);
  }
  const later = { ...b, observedAt: "2026-09-19T01:00:00.001Z" };
  const delivered = await send([a, later]);
  assert.equal(delivered.status, 200, delivered.message);
  const duplicate = await send([later, a]);
  assert.equal(duplicate.status, 409);
  assert.ok(duplicate.message.includes(delivered.data.id));
});
test("编辑使审批失效；不能改变关联投稿/目标或修改已交付版本", async (t) => {
  const f = await fixture(t);
  const approved = await f.approved();
  const edited = await f.api(`/${approved.id}`, "PATCH", {
    requestId: randomUUID(),
    expectedVersion: approved.version,
    input: {
      ...f.input,
      rationale: "重新核验后的另一份修订依据，仍须再次审核。",
    },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.status, "draft");
  assert.equal(edited.data.reviewedAt, null);
  assert.equal((await f.action(edited.data, "handoff")).status, 409);
  const handoff = await f.handedOff();
  assert.equal(
    (
      await f.api(`/${handoff.id}`, "PATCH", {
        requestId: randomUUID(),
        expectedVersion: handoff.version,
        input: f.input,
      })
    ).status,
    409,
  );
});
test("审核、交付和维护应用均拒绝漂移基线；详情保留原始差异", async (t) => {
  const f = await fixture(t);
  const approved = await f.approved();
  const other = await f.handedOff();
  const changed = Buffer.from(editorialBytes.toString() + " ");
  writeFileSync(path.join(f.site, "data/events.v1.json"), changed);
  assert.equal((await f.action(approved, "handoff")).status, 409);
  assert.throws(
    () => prepareEditorialCandidate(other.candidate, changed, editorialTime),
    /基线已变化/u,
  );
  const detail = await f.api(`/${approved.id}`);
  assert.equal(detail.data.baselineConflict, true);
  assert.equal(detail.data.diff[0].before, null);
});
test("撤回交付候选阻止维护消费，回执确认前不宣称已撤回", async (t) => {
  const f = await fixture(t);
  const handoff = await f.handedOff();
  const withdrawn = await f.action(handoff, "withdraw", {
    note: "来源发生争议，暂停交付",
  });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.data.status, "withdrawal_requested");
  assert.throws(() => getEditorialHandoff(f.store, handoff.id), /已撤回/u);
  const saved = recordEditorialReceipt(
    f.store,
    handoff.id,
    receipt(handoff, "withdrawn"),
    "maintenance",
    editorialTime,
  );
  assert.equal(saved.status, "withdrawn");
  assert.equal((await f.action(saved, "handoff")).status, 409);
});
test("历史达到100条仍允许撤回和维护终结，总历史最多102条", async (t) => {
  const f = await fixture(t);
  let revision = (await f.create()).data;
  for (let index = 0; index < 97; index++)
    revision = mutateEditorial(
      f.store,
      "edit",
      revision.id,
      {
        requestId: randomUUID(),
        expectedVersion: revision.version,
        input: f.input,
      },
      editorialBytes,
      "合成管理员",
      editorialTime,
      () => {},
    );
  revision = (
    await f.action(revision, "review", {
      decision: "approve",
      note: "核实后交付",
    })
  ).data;
  revision = (await f.action(revision, "handoff")).data;
  assert.equal(revision.history.length, 100);
  const result = await f.action(revision, "withdraw", {
    note: "历史虽满仍须撤回不应继续消费的候选",
  });
  assert.equal(result.status, 200, result.message);
  assert.equal(result.data.status, "withdrawal_requested");
  assert.equal(result.data.history.length, 101);
  assert.throws(() => getEditorialHandoff(f.store, revision.id), /已撤回/u);
  const saved = recordEditorialReceipt(
    f.store,
    revision.id,
    receipt(revision, "withdrawn"),
    "maintenance",
    editorialTime,
  );
  assert.equal(saved.status, "withdrawn");
  assert.equal(saved.history.length, 102);
  assert.equal(
    (await f.action(saved, "withdraw", { note: "重复终结不能增加历史" }))
      .status,
    409,
  );
  assert.equal(f.store.get("editorial", revision.id).history.length, 102);
});
test("维护已越过提交点时撤回请求保留，真实应用回执为最终结果", async (t) => {
  const f = await fixture(t);
  const handoff = await f.handedOff();
  f.advance(1000);
  await f.action(handoff, "withdraw", { note: "此测试模拟提交点后的撤回请求" });
  const saved = recordEditorialReceipt(
    f.store,
    handoff.id,
    receipt(handoff),
    "maintenance",
    editorialTime + 2000,
  );
  assert.equal(saved.status, "applied");
  assert.ok(saved.history.some((item) => item.action === "withdraw"));
  assert.equal(
    (await f.action(saved, "withdraw", { note: "重复撤回" })).status,
    409,
  );
});
test("回执绑定候选、基线、完整快照；重复回执幂等且无HTTP自报成功入口", async (t) => {
  const f = await fixture(t);
  const handoff = await f.handedOff();
  for (const change of [
    { candidateId: randomUUID() },
    { candidateSha256: "1".repeat(64) },
    { baselineSha256: "1".repeat(64) },
    { snapshotManifestSha256: null },
    { resultSha256: handoff.baselineSha256 },
    { publicationId: null },
  ])
    assert.throws(() =>
      recordEditorialReceipt(
        f.store,
        handoff.id,
        { ...receipt(handoff), ...change },
        "maintenance",
        editorialTime,
      ),
    );
  assert.equal(
    (await f.api(`/${handoff.id}/receipt`, "POST", receipt(handoff))).status,
    404,
  );
  const first = recordEditorialReceipt(
    f.store,
    handoff.id,
    receipt(handoff),
    "maintenance",
    editorialTime,
  );
  assert.deepEqual(
    recordEditorialReceipt(
      f.store,
      handoff.id,
      receipt(handoff),
      "maintenance",
      editorialTime,
    ),
    first,
  );
  assert.throws(
    () =>
      recordEditorialReceipt(
        f.store,
        handoff.id,
        { ...receipt(handoff), message: "不同结果" },
        "maintenance",
        editorialTime,
      ),
    /不能覆盖/u,
  );
});
test("加密 SQLite/WAL 不出现修订、摘录、联系信息，错误密钥失败", async (t) => {
  const f = await fixture(t);
  await f.handedOff();
  for (const name of readdirSync(path.join(f.directory, "private-data"))) {
    const bytes = readFileSync(path.join(f.directory, "private-data", name));
    for (const secret of [
      "合成星光现场",
      "合成验收演出将于",
      "synthetic-private@example.invalid",
      "192.0.2.215",
    ])
      assert.equal(
        bytes.includes(Buffer.from(secret)),
        false,
        `${name} 泄漏 ${secret}`,
      );
  }
  assert.throws(
    () =>
      new ConsoleStore(path.join(f.directory, "private-data"), randomBytes(32)),
  );
});
test("新固定页、清单动态页和日历预览可访问，未列出/哈希错/私有路径拒绝", async (t) => {
  const f = await fixture(t, { devStatic: true, origin: "http://127.0.0.1" });
  for (const name of ["city", "favorites", "subscriptions", "updates"])
    writeFileSync(path.join(f.site, `${name}.html`), `合成${name}`);
  for (const directory of ["groups", "events", "assets", "feeds/v1/groups"])
    mkdirSync(path.join(f.site, directory), { recursive: true });
  const files = [
    ["groups/g001.html", "<p>合成团体</p>"],
    ["groups/index.html", "<p>合成团体索引</p>"],
    ["events/index.html", "<p>合成活动索引</p>"],
    ["events/e-synthetic.html", "<p>合成活动</p>"],
    ["feeds/v1/groups/g001.ics", "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"],
  ];
  for (const [name, bytes] of files)
    writeFileSync(path.join(f.site, name), bytes);
  writeFileSync(path.join(f.site, "groups/g999.html"), "未登记文件");
  writeFileSync(
    path.join(f.site, "assets/public-artifacts.v1.json"),
    JSON.stringify({
      schemaVersion: "idol-public-artifacts-v1",
      files: files.map(([name, bytes]) => ({
        path: name,
        sha256: editorialSha256(bytes),
        bytes: Buffer.byteLength(bytes),
      })),
    }),
  );
  for (const route of [
    "/city.html",
    "/favorites.html",
    "/subscriptions.html",
    "/updates.html",
    "/groups/g001.html",
    "/groups/index.html",
    "/events/index.html",
    "/events/e-synthetic.html",
  ])
    assert.equal((await fetch(f.base + route)).status, 200, route);
  const ics = await fetch(f.base + "/feeds/v1/groups/g001.ics");
  assert.match(ics.headers.get("content-type"), /^text\/calendar/u);
  for (const route of [
    "/groups/g999.html",
    "/maintenance/console/store.ts",
    "/console.sqlite",
    "/assets/page-data/private.json",
  ])
    assert.equal((await fetch(f.base + route)).status, 404, route);
  for (const route of [
    "/city.html",
    "/groups/g001.html",
    "/groups/index.html",
    "/events/index.html",
  ])
    assert.equal(
      (
        await f.request("/api/v1/pageviews", "POST", {
          id: randomUUID(),
          path: route,
          referrer: "",
        })
      ).status,
      200,
    );
  assert.equal(
    (
      await f.request("/api/v1/pageviews", "POST", {
        id: randomUUID(),
        path: "/groups/g999.html",
        referrer: "",
      })
    ).status,
    400,
  );
  writeFileSync(path.join(f.site, "groups/g001.html"), "篡改内容");
  assert.equal((await fetch(f.base + "/groups/g001.html")).status, 404);
});
