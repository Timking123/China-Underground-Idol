import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  resolveField,
  reviewedCurrent,
  correctionError,
} from "../../../src/content/correction.ts";
import { editorialSha256, getEditorialHandoff } from "../editorial.ts";
import { createCorrection } from "../corrections.ts";
import { feedbackInput } from "../validation.ts";
import {
  editorialDataset,
  editorialTime,
  editorialBytes,
} from "./editorial-fixture.mjs";
import {
  setup,
  ref,
  catalog,
  proposal,
  checked,
} from "./correction-fixture.mjs";

async function read(f, id) {
  const item = (await f.list()).find((row) => row.id === id);
  assert.ok(item);
  return item;
}
async function review(f, id, status = "reviewing") {
  const result = await f.review(id, {
    ...checked,
    checked: status !== "rejected",
    status,
    reviewToken: (await read(f, id)).review.token,
  });
  assert.equal(result.status, 200, result.message);
  return result.data;
}
async function submit(f, input, n = 21) {
  const result = await f.submit(input, {
    "x-console-client-ip": "192.0.2." + n,
  });
  assert.ok([200, 201].includes(result.status), result.message);
  return result.data.id;
}
async function handoff(f, id) {
  const created = await f.edit(id);
  assert.equal(created.status, 201, created.message);
  const parent = "admin/editorial/" + created.data.id;
  const approved = await f.request(parent + "/review", "POST", {
    decision: "approve",
    note: "逐条核对",
    expectedVersion: 1,
    requestId: randomUUID(),
  });
  assert.equal(approved.status, 200, approved.message);
  const result = await f.request(parent + "/handoff", "POST", {
    expectedVersion: 2,
    requestId: randomUUID(),
  });
  assert.equal(result.status, 200, result.message);
  return result.data;
}

test("字段投稿换成其他场次一律冲突，原场次在当前基线确已缺失才返回 404", async (t) => {
  const f = await setup(t);
  const id = await submit(f, proposal());
  await review(f, id);
  const target = { kind: "event", id: "e-other" };
  assert.equal((await f.edit(id, { target })).status, 409);
  f.replace({ id: target.id });
  assert.equal((await f.edit(id)).status, 409);
  const baseline = await f.request("admin/editorial/baseline");
  assert.equal(baseline.status, 200);
  const { baselineSha256 } = baseline.data;
  assert.equal((await f.edit(id, { target, baselineSha256 })).status, 409);
  assert.equal((await f.edit(id, { baselineSha256 })).status, 404);
});

test("同源新增理由重新排队，保留所有补充及上次核对，纯重试不重开", async (t) => {
  const f = await setup(t);
  const body = proposal();
  const id = await submit(f, body);
  const done = await review(f, id, "resolved");
  assert.equal(reviewedCurrent(done.correction, done.review), true);
  await submit(f, { ...body, requestId: randomUUID() });
  assert.equal((await read(f, id)).status, "resolved");
  for (let i = 0; i < 7; i++)
    assert.equal(
      await submit(f, proposal(ref, body.details, "补充场馆依据" + i), 30 + i),
      id,
    );
  let changed = await read(f, id);
  assert.equal(changed.status, "pending");
  assert.equal(changed.review.urgent, true);
  assert.equal(changed.correction.otherReasons.length, 7);
  assert.equal(changed.correction.otherReasons[0], "补充场馆依据0");
  assert.deepEqual(
    changed.correction.history.at(1).checked,
    done.correction.checked,
  );
  assert.equal(changed.correction.history.at(1).note, checked.note);
  assert.equal(changed.correction.checked, undefined);
  assert.equal(reviewedCurrent(changed.correction, changed.review), false);
  assert.equal((await f.edit(id)).status, 409);
  await review(f, id, "resolved");
  await submit(f, proposal(ref, body.details, "涉及身份争议"));
  changed = await read(f, id);
  assert.equal(changed.correction.manual, true);
  assert.equal(changed.status, "pending");
  assert.equal(changed.review.urgent, true);
  assert.equal(
    (
      await f.review(id, {
        ...checked,
        status: "resolved",
        reviewToken: changed.review.token,
      })
    ).status,
    409,
  );
});

test("关联建议理由改变但数量不变仍使审核令牌、上次核对和已交付候选失效", async (t) => {
  const f = await setup(t);
  const id = await submit(f, proposal());
  const other = proposal(ref, "另一地点");
  await submit(f, other);
  const first = await review(f, id, "resolved");
  const revision = await handoff(f, id);
  const take = () => getEditorialHandoff(f.store, revision.id, editorialBytes);
  assert.equal(take().candidateSha256, revision.candidateSha256);
  assert.equal(Object.hasOwn(take().candidate, "fieldBasis"), false);
  await submit(f, proposal(ref, other.details, "补充主办方新说明"));
  const current = await read(f, id);
  assert.equal(current.review.conflicts, first.review.conflicts);
  assert.notEqual(current.review.basis, first.review.basis);
  assert.equal(
    (await f.review(id, { ...checked, reviewToken: first.review.token }))
      .status,
    409,
  );
  assert.throws(take, /人工复核|核对/u);
  await review(f, id);
  // 即使重新核对了投稿，也不能让旧修订复用新依据。提交事务必须再检查一次。
  assert.throws(() => f.store.transaction(take), /依据已变化/u);
  assert.equal(f.store.get("editorial", revision.id).receipt, null);
});

for (const reason of ["冲突建议", "风险升级", "退回投稿"])
  test("取件后至最终提交之间发生" + reason + "，事务拒绝旧候选", async (t) => {
    const f = await setup(t);
    const id = await submit(f, proposal());
    await review(f, id);
    const revision = await handoff(f, id);
    const take = () =>
      getEditorialHandoff(f.store, revision.id, editorialBytes);
    assert.equal(take().candidateSha256, revision.candidateSha256);
    if (reason === "冲突建议") await submit(f, proposal(ref, "其他合成场馆"));
    if (reason === "风险升级")
      await submit(f, proposal(ref, proposal().details, "身份存疑"));
    if (reason === "退回投稿") await review(f, id, "rejected");
    assert.throws(() => f.store.transaction(take), /人工复核|核对/u);
  });

function save(f, patch, updatedAt = editorialDataset.updatedAt) {
  const data = {
    ...editorialDataset,
    updatedAt,
    events: [{ ...editorialDataset.events[0], ...patch }],
  };
  writeFileSync(path.join(f.site, "data/events.v1.json"), JSON.stringify(data));
  return { ...catalog, ...data };
}
function versioned(target, details, data, legacy = false) {
  const body = proposal(target, details);
  const field = resolveField(target, data);
  body.correction.version = editorialSha256(
    legacy ? field.legacyMaterial : field.material,
  );
  return body;
}

// 同一场次的修订只允许原字段与联动地点，但每个实际写入项都可能在交付前收到独立异议。
async function linkedDraft(
  f,
  field = "venue",
  ordinary = false,
  clear = false,
) {
  const patch = {
    ...(field === "city" ? { city: "广州", province: "广东" } : {}),
    venue: "合成星光现场",
    address: clear ? null : "合成新址",
  };
  const events = clear
    ? {
        ...editorialDataset,
        events: [
          {
            ...editorialDataset.events[0],
            venue: "合成旧馆",
            address: "合成旧址",
          },
        ],
      }
    : editorialDataset;
  const bytes = clear ? Buffer.from(JSON.stringify(events)) : editorialBytes;
  if (clear) f.replace(events.events[0]);
  const data = { ...catalog, ...events };
  const suggest = (name, value, reason = "") => {
    const body = versioned({ ...ref, field: name }, value, data);
    body.correction.reason = reason;
    return body;
  };
  const id = ordinary
    ? f.feedback.id
    : await submit(f, suggest(field, patch[field]));
  if (!ordinary) await review(f, id);
  const input = {
    ...f.input,
    feedbackId: id,
    baselineSha256: editorialSha256(bytes),
    patch,
    evidence: [
      {
        ...f.input.evidence[0],
        supports: Object.keys(patch),
        excerpt: "合成星光现场已公布改场，原址失效。",
      },
    ],
  };
  const created = await f.edit(id, input);
  assert.equal(created.status, 201, created.message);
  const revision = created.data.id;
  const url = "admin/editorial/" + revision;
  const request = (route, version, body = {}) =>
    f.request(url + route, route ? "POST" : "PATCH", {
      expectedVersion: version,
      requestId: randomUUID(),
      ...body,
    });
  return {
    id,
    patch,
    suggest,
    detail: async () => (await f.request(url)).data,
    approve: (linkedToken, version = 1) =>
      request("/review", version, {
        decision: "approve",
        note: "已核对改场公告和其他地点意见",
        linkedToken,
      }),
    edit: (version) => request("", version, { input }),
    handoff: (version = 2, requestId = randomUUID()) =>
      request("/handoff", version, { requestId }),
    take: () => getEditorialHandoff(f.store, revision, bytes),
  };
}

test("已审核改场新增地址异议暂停交付，旧确认、补充理由及风险升级均需复核", async (t) => {
  const f = await setup(t);
  const draft = await linkedDraft(f);
  assert.equal((await draft.approve()).status, 200);
  const proposalB = draft.suggest("address", "另一个合成地址");
  const b = await submit(f, proposalB);
  assert.equal((await draft.handoff()).status, 409);
  const stale = await draft.detail();
  assert.match(stale.reviewIssue, /依据已变化/u);
  assert.equal(stale.linkedReview.conflicts[0].id, b);
  assert.equal(stale.linkedReview.conflicts[0].field, "address");
  assert.equal((await draft.edit(2)).status, 200);
  assert.equal((await draft.approve(undefined, 3)).status, 409);
  const old = (await draft.detail()).linkedReview.token;
  await submit(
    f,
    draft.suggest("address", proposalB.details, "新增楼层公告"),
    32,
  );
  assert.equal((await draft.approve(old, 3)).status, 409);
  const { token, conflicts } = (await draft.detail()).linkedReview;
  assert.notEqual(token, old);
  assert.deepEqual(conflicts[0].reasons, ["新增楼层公告"]);
  assert.equal((await draft.approve(token, 3)).status, 200);
  await submit(
    f,
    draft.suggest("address", proposalB.details, "新增楼层公告"),
    33,
  );
  const key = randomUUID();
  assert.equal((await draft.handoff(4, key)).status, 200);
  assert.equal(Object.hasOwn(draft.take().candidate, "linkedReview"), false);
  await submit(
    f,
    draft.suggest("address", proposalB.details, "另有身份争议"),
    34,
  );
  assert.throws(draft.take, /依据已变化|人工复核/u);
  assert.equal((await draft.handoff(4, key)).status, 409);
  assert.match((await draft.detail()).reviewIssue, /人工复核/u);
});

for (const [field, value] of [
  ["province", "广西"],
  ["venue", "其他合成场馆"],
  ["address", "另一个合成地址"],
]) {
  test("跨城候选取件后新增" + field + "异议，最终事务拒绝写入", async (t) => {
    const f = await setup(t);
    const draft = await linkedDraft(f, "city");
    assert.equal((await draft.approve()).status, 200);
    assert.equal((await draft.handoff()).status, 200);
    const candidate = draft.take();
    assert.ok(candidate.candidateSha256);
    await submit(f, draft.suggest(field, value));
    assert.throws(draft.take, /依据已变化/u);
    assert.throws(() => f.store.transaction(draft.take), /依据已变化/u);
  });
}

test("清空地址也核对上级城市，旧版、无关字段和已退回意见不阻塞", async (t) => {
  const f = await setup(t);
  await submit(f, proposal({ ...ref, field: "address" }, "旧版意见"));
  const draft = await linkedDraft(f, "venue", false, true);
  const city = await submit(f, draft.suggest("city", "广州"));
  await submit(f, draft.suggest("title", "无关的合成标题"), 31);
  const retired = await submit(f, draft.suggest("address", "已退回的地址"), 24);
  await review(f, retired, "rejected");
  const linked = (await draft.detail()).linkedReview;
  assert.deepEqual(
    linked.conflicts.map((item) => item.id),
    [city],
  );
  assert.equal((await draft.approve()).status, 409);
  assert.equal((await draft.approve(linked.token)).status, 200);
  await submit(f, draft.suggest("address", "新公告的地址"), 25);
  assert.equal((await draft.handoff()).status, 409);
  assert.equal((await draft.detail()).linkedReview.conflicts.length, 2);
});

test("无字段旧投稿的同值意见可继续交付，联动异议不能绕过审核或人工复核", async (t) => {
  const f = await setup(t);
  const draft = await linkedDraft(f, "venue", true);
  await submit(f, draft.suggest("address", draft.patch.address));
  assert.equal((await draft.approve()).status, 200);
  assert.equal((await draft.handoff()).status, 200);
  assert.ok(draft.take().candidateSha256);
  await submit(f, draft.suggest("address", "待核地址", "存在身份争议"));
  assert.throws(draft.take, /依据已变化|人工复核/u);
  const second = await linkedDraft(f, "venue", true);
  const detail = await second.detail();
  assert.equal(detail.linkedReview.conflicts.length, 1);
  assert.match(detail.reviewIssue, /人工复核/u);
  assert.equal((await second.approve(detail.linkedReview.token)).status, 409);
});

test("优先队列在分页前综合核对明日建议与当前安排，变更后展示新影响范围和出处", async (t) => {
  const f = await setup(t);
  const data = save(f, { date: "2026-10-20" });
  const dateId = await submit(
    f,
    versioned({ ...ref, field: "date" }, "2026-09-20", data),
  );
  const placeId = await submit(f, versioned(ref, "合成建议", data));
  assert.equal((await read(f, placeId)).review.urgent, false);
  for (let i = 0; i < 26; i++)
    f.store.createFeedback(
      { ...proposal(), correction: undefined, requestId: randomUUID() },
      "192.0.2.230",
      editorialTime + 1,
    );
  assert.equal((await f.list())[0].id, dateId);
  assert.equal((await read(f, dateId)).review.urgent, true);
  save(f, {
    date: "2026-09-20",
    city: "广州",
    venue: "新版场馆",
    sources: [
      {
        ...editorialDataset.events[0].sources[0],
        url: "https://example.org/new",
      },
    ],
  });
  const current = await read(f, placeId);
  assert.equal(current.review.urgent, true);
  assert.equal(current.review.current.value, "新版场馆");
  assert.match(current.review.current.affected, /广州/u);
  assert.match(current.correction.affected, /深圳/u);
  assert.equal(
    current.review.current.sources[0].url,
    "https://example.org/new",
  );
  save(f, { date: "2026-10-18" });
  assert.equal(
    (await f.list()).some((item) => item.id === placeId),
    false,
  );
});

test("全站更新时间不拆分同一建议，兼容旧页面摘要。当前异议优先，旧版与退回记录可翻页", async (t) => {
  const f = await setup(t);
  const first = await submit(f, proposal());
  const data = save(f, {}, "2026-09-18T02:00:00.000Z");
  assert.equal(
    await submit(f, versioned(ref, proposal().details, data, true)),
    first,
  );
  assert.equal(
    await submit(f, versioned(ref, proposal().details, data)),
    first,
  );
  for (let i = 0; i < 9; i++)
    await submit(f, proposal(ref, "旧地点" + i), 40 + i);
  const next = save(f, { title: "更新活动名" });
  const id = await submit(f, versioned(ref, "新建议", next));
  await submit(f, versioned(ref, "新异议", next));
  const rejected = await submit(f, versioned(ref, "退回的地点", next));
  await review(f, rejected, "rejected");
  const item = await read(f, id);
  assert.equal(item.review.conflicts, 1);
  assert.equal(item.review.same, 0);
  assert.equal(item.review.peers[0].details, "新异议");
  assert.equal(item.review.peers[0].active, true);
  assert.equal(item.review.totalPeers, 12);
  const more = await f.request("admin/feedback?related=" + id + "&page=2");
  const all = [...item.review.peers, ...more.data.peers];
  assert.equal(new Set(all.map((peer) => peer.id)).size, 12);
  assert.ok(all.every((peer) => peer.version.length === 64));
  assert.equal(all.find((peer) => peer.id === rejected).status, "rejected");
  assert.equal(
    (
      await f.request(
        "admin/feedback?related=" + id + "&page=2",
        "GET",
        undefined,
        { cookie: "" },
      )
    ).status,
    401,
  );
});

test("换版复核后的建议被新证据重开，仍在当前冲突中，退回或再次换版才退出", async (t) => {
  const f = await setup(t);
  const a = await submit(f, proposal());
  const next = save(f, { venue: "修订后的场馆" });
  const checkedA = await review(f, a);
  assert.notEqual(checkedA.correction.version, checkedA.review.current.version);
  assert.equal(
    checkedA.correction.applicableVersion,
    checkedA.review.current.version,
  );
  const b = await submit(f, versioned(ref, "另一场馆", next));
  const reopened = await read(f, a);
  const latest = await read(f, b);
  assert.equal(reopened.status, "pending");
  assert.equal(reopened.correction.checked, undefined);
  assert.equal(reopened.review.conflicts, 1);
  assert.equal(latest.review.conflicts, 1);
  assert.equal(latest.review.peers[0].version, checkedA.review.current.version);
  assert.equal(latest.review.peers[0].active, true);
  // 模拟升级前已被重新打开、只有历史记录保存复核版本的投稿。
  const legacy = f.store.get("feedback", a);
  delete legacy.correction.applicableVersion;
  f.store.put("feedback", a, legacy, editorialTime);
  assert.equal((await read(f, b)).review.conflicts, 1);
  assert.equal((await read(f, a)).correction.checked, undefined);
  assert.equal((await f.edit(a)).status, 409);
  await review(f, a, "rejected");
  assert.equal((await read(f, b)).review.conflicts, 0);
  await review(f, a);
  save(f, { venue: "再次换馆" });
  assert.equal((await read(f, b)).review.conflicts, 0);
});

test("分页前排列取消、改场、阵容、身份风险，新增理由重开后按风险重新入队", async (t) => {
  const f = await setup(t);
  const status = { ...ref, field: "status" };
  const cancel = await submit(f, proposal(status, "cancelled"));
  const move = await submit(f, proposal());
  const performers = await submit(
    f,
    proposal(
      { ...ref, field: "performers" },
      "合成星团退演",
      "主办方发布阵容变化",
    ),
  );
  const identity = await submit(
    f,
    proposal(
      { kind: "group", field: "name", id: "g101" },
      "合成新名",
      "可疑认领",
    ),
  );
  await review(f, cancel, "resolved");
  const plain = { ...ref, field: "notes" };
  for (let i = 0; i < 27; i++)
    createCorrection(
      f.store,
      feedbackInput(proposal(plain, "普通文字建议" + i)),
      "192.0.2." + (50 + i),
      editorialTime + 100 + i,
      { ...catalog, ...editorialDataset },
    );
  assert.deepEqual(
    (await f.list()).slice(0, 3).map((row) => row.id),
    [move, performers, identity],
  );
  assert.equal(
    await submit(f, proposal(status, "cancelled", "新增取消依据")),
    cancel,
  );
  for (const route of ["admin/feedback", "admin/feedback?status=pending"]) {
    const page = (await f.request(route)).data;
    assert.equal(page.items.length, 25);
    assert.deepEqual(
      page.items.slice(0, 4).map((row) => row.id),
      [cancel, move, performers, identity],
    );
    assert.equal(page.items[3].review.urgent, false);
    assert.equal(page.items[4].correction.field, "notes");
  }
  const second = (await f.request("admin/feedback?page=2")).data;
  assert.equal(
    second.items.some((row) =>
      [cancel, move, performers, identity].includes(row.id),
    ),
    false,
  );
});

test("私人联系方式在公开说明、修订依据与编码后的来源网址都被拦截", async (t) => {
  const f = await setup(t);
  const phone = "１３８ ００００ ００００";
  for (const value of [
    phone,
    "微信号：synthetic123",
    "synthetic@example.invalid",
    "QQ 12345678",
  ]) {
    assert.match(
      correctionError({ ...ref, field: "notes" }, value, "", proposal().source),
      /私人联系方式/u,
    );
    assert.equal(
      (
        await f.edit(f.feedback.id, {
          patch: { notes: value },
          evidence: [{ ...f.input.evidence[0], supports: ["notes"] }],
        })
      ).status,
      400,
    );
  }
  assert.equal(
    (
      await f.edit(f.feedback.id, {
        rationale: "合成修订依据，不得公开" + phone,
      })
    ).status,
    400,
  );
  const url = proposal().source + "?text=" + encodeURIComponent(phone);
  assert.equal((await f.submit({ ...proposal(), source: url })).status, 400);
  assert.equal(
    (
      await f.edit(f.feedback.id, {
        evidence: [{ ...f.input.evidence[0], url }],
      })
    ).status,
    400,
  );
});

test("普通反馈仅允许原请求原内容在暂停期间重放，保留原返回契约", async (t) => {
  const f = await setup(t);
  const { correction, ...legacy } = proposal();
  const first = await f.submit(legacy);
  assert.equal(first.status, 201);
  f.store.put(
    "settings",
    "main",
    { ...f.store.settings(), acceptFeedback: false },
    editorialTime,
  );
  assert.deepEqual((await f.submit(legacy)).data, first.data);
  assert.equal(
    (await f.submit({ ...legacy, details: "其他内容" })).status,
    409,
  );
  assert.equal(
    (await f.submit(legacy, { "x-console-client-ip": "192.0.2.18" })).status,
    503,
  );
});
