import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  correctionError,
  correctionQuery,
  resolveField,
  manualReview,
} from "../../../src/content/correction.ts";
import { feedbackInput } from "../validation.ts";
import { editorialDataset, editorialTime } from "./editorial-fixture.mjs";
import {
  setup,
  ref,
  catalog,
  proposal,
  checked,
} from "./correction-fixture.mjs";

test("深链只定位可信字段，重复、原型键、无关 ID 不进入结构化投稿", () => {
  const data = { ...catalog, ...editorialDataset };
  for (const field of [
    "venue",
    "address",
    "status",
    "date",
    "opensAt",
    "startsAt",
    "endsAt",
    "performers",
  ]) {
    const target = correctionQuery(
      "?kind=event&id=" + ref.id + "&field=" + field + "&old=假值&version=假版",
    );
    assert.deepEqual(target, { ...ref, field });
    const resolved = resolveField(target, data);
    assert.equal(
      resolved.snapshot.before,
      field === "date"
        ? "2026-09-20"
        : field === "status"
          ? "unconfirmed"
          : null,
    );
    assert.ok(!resolved.material.includes("假值"));
  }
  for (const query of [
    "?kind=group&id=g101&field=__proto__",
    "?kind=constructor&id=g101&field=name",
    "?kind=city&id=深圳&id=合肥",
    "?kind=group&id=g101&field=name&field=status",
    "?kind=event&id=g101&field=status",
    "?kind=city&id=%0A深圳",
    "?kind=city&id=%2525",
    "?kind=event&id=e-test&field=notes&source=bad",
  ])
    assert.equal(correctionQuery(query), null);
  assert.equal(resolveField({ ...ref, id: "e-gone" }, data), null);
  assert.equal(
    resolveField(correctionQuery("?kind=city&id=深圳市"), data).snapshot.before,
    "深圳",
  );
  assert.equal(
    resolveField(correctionQuery("?kind=group&id=g101&field=name"), data)
      .snapshot.before,
    "合成星团",
  );
  assert.equal(
    resolveField(correctionQuery("?kind=city&id=深圳&field=groups"), data)
      .snapshot.before,
    "合成星团",
  );
  for (const text of ["解散", "争议", "账号转移", "合并", "认领"])
    assert.equal(manualReview(ref, text, ""), true);
});

test("票务编号可用，普通反馈与字段投稿同样只接受公开链接", () => {
  const full = proposal();
  const plain = { ...full };
  delete plain.correction;
  for (const input of [plain, full]) {
    const link = "https://www.showstart.com/event/18923456789";
    assert.equal(feedbackInput({ ...input, source: link }).source, link);
    for (const source of [
      "http://127.0.0.1:8788/admin/",
      "http://[::1]/",
      "https://www.showstart.com.invalid/event/18923456789",
      link + "?phone=13800138000",
      link + "#13900000000",
      link + "?token=abc",
      "https://example.org/18923456789",
    ]) {
      assert.throws(() => feedbackInput({ ...input, source }), { status: 400 });
    }
  }
});

test("拒绝执行内容、异常来源、越界长度和伪造字段，日期时间使用真实边界", () => {
  const valid = proposal();
  for (const source of [
    "",
    "javascript:confirm(1)",
    "data:text/html,bad",
    "https://localhost/x",
    "https://127.1/x",
    "https://[::1]/",
    "https://name:pass@example.org/a",
    "https://proof.local./post",
    "https://example.org/x?%74oken=bad",
    "https://example.org/%0D",
    "https://example.org/%3Cscript%3E",
    "https://example.org/a b",
    "https://example.org/" + "a".repeat(800),
  ])
    assert.throws(() => feedbackInput({ ...valid, source }), { status: 400 });
  for (const details of [
    "",
    " ",
    "<img src=x onerror=bad>",
    " javaScript:alert(1)",
    "java\nscript:alert(1)",
    "onload=bad",
    "a".repeat(1001),
    "\ud800",
  ])
    assert.throws(() => feedbackInput({ ...valid, details }), { status: 400 });
  for (const patch of [
    { before: "伪值" },
    { version: "x" },
    { reason: "长".repeat(401) },
    { reason: "<script>" },
    { field: "constructor" },
    { id: "e-other" },
  ])
    assert.throws(
      () =>
        feedbackInput({
          ...valid,
          correction: { ...valid.correction, ...patch },
        }),
      { status: 400 },
    );
  for (const [field, text] of [
    ["date", "2026-02-29"],
    ["startsAt", "24:00"],
    ["status", "sold-out"],
  ])
    assert.ok(correctionError({ ...ref, field }, text, "", valid.source));
  for (const [field, text] of [
    ["date", "2028-02-29"],
    ["opensAt", "00:00"],
    ["endsAt", "23:59"],
    ["status", "cancelled"],
    ["venue", "字".repeat(1000)],
  ])
    assert.equal(
      correctionError({ ...ref, field }, text, "", valid.source),
      null,
    );
});
test("合成 HTTP 并发去重与跨来源冲突并列，近 48 小时先于分页且不增加公开负载", async (t) => {
  const f = await setup(t);
  const body = proposal();
  const results = await Promise.all([f.submit(body), f.submit(body)]);
  assert.deepEqual(results.map((x) => x.status).sort(), [200, 201]);
  const id = results[0].data.id;
  assert.equal(results[1].data.id, id);
  assert.deepEqual(Object.keys(results[0].data).sort(), [
    "duplicate",
    "id",
    "status",
  ]);
  assert.equal((await f.submit({ ...body, details: "不同建议" })).status, 409);
  const duplicate = await f.submit(
    { ...body, requestId: randomUUID() },
    { "x-console-client-ip": "192.0.2.42" },
  );
  assert.deepEqual(duplicate.data, { id, status: "pending", duplicate: true });
  const original = (await f.list()).find((item) => item.id === id);
  assert.equal(original.correction.submissions, 2);
  assert.equal(original.correction.before, null);
  assert.equal(
    original.correction.sources[0].observedAt,
    "2026-09-18T01:00:00.000Z",
  );
  assert.equal(
    (
      await f.submit({
        ...body,
        source: "https://example.org/other",
        requestId: randomUUID(),
      })
    ).status,
    201,
  );
  assert.equal((await f.submit(proposal(ref, "合成另一场馆"))).status, 201);
  for (let i = 0; i < 27; i++)
    f.store.createFeedback(
      {
        kind: "error",
        target: "普通意见",
        details: "新到普通反馈",
        contact: "",
        source: "",
        requestId: randomUUID(),
      },
      "192.0.2.100",
      editorialTime + 1,
    );
  const items = await f.list();
  assert.equal(items.length, 25);
  const item = items.find((entry) => entry.id === id);
  assert.equal(item.review.urgent, true);
  assert.equal(item.review.same, 1);
  assert.equal(item.review.conflicts, 1);
  assert.equal(item.review.peers[0].details, "合成另一场馆");
  assert.equal(
    f.store.feedbackPage(1, "", Date.parse("2026-09-18T00:00:00+08:00") - 1)
      .items[0].target,
    "普通意见",
  );
  assert.equal(
    f.store.feedbackPage(1, "", Date.parse("2026-09-18T00:00:00+08:00"))
      .items[0].kind,
    "event",
  );
  assert.equal(
    (await f.review(id, { ...checked, reviewToken: original.review.token }))
      .status,
    409,
  );
  const review = await f.review(id, {
    ...checked,
    reviewToken: item.review.token,
  });
  assert.equal(review.status, 200);
  assert.equal(review.data.correction.checked.by, "editorial-admin");
  assert.equal((await f.submit(body)).data.status, "reviewing");
  assert.equal((await f.submit(body)).status, 200);
  // 并发首投可能同时进入限频，再由写事务去重。把剩余额度耗尽后单独验证网络重放。
  for (let i = 0; i < 6; i++)
    f.store.allow("feedback", "192.0.2.21", 6, 3600000, editorialTime);
  assert.equal(
    (await f.submit({ ...body, requestId: randomUUID() })).status,
    429,
  );
  assert.equal((await f.submit(body)).data.status, "reviewing");
  f.store.put(
    "settings",
    "main",
    { ...f.store.settings(), acceptFeedback: false },
    editorialTime,
  );
  assert.deepEqual((await f.submit(body)).data, {
    id,
    status: "reviewing",
    duplicate: true,
  });
  assert.equal(
    (await f.submit({ ...body, requestId: randomUUID() })).status,
    503,
  );
  assert.equal((await f.submit({ ...body, details: "改写正文" })).status, 409);
  for (const filename of [f.store.filename, f.store.filename + "-wal"]) {
    if (!existsSync(filename)) continue;
    const bytes = readFileSync(filename);
    for (const secret of [
      body.details,
      body.source,
      "192.0.2.21",
      "合成另一场馆",
      ref.id,
    ])
      assert.ok(!bytes.includes(Buffer.from(secret)));
  }
});
test("新旧版本分别保护，异步换版、过期意见、缺失原档和跨站写入均不能结案", async (t) => {
  const f = await setup(t);
  const body = proposal();
  const { id } = (await f.submit(body)).data;
  const item = (await f.list()).find((x) => x.id === id);
  const payload = { ...checked, reviewToken: item.review.token };
  assert.equal((await f.review(id, payload, { cookie: "" })).status, 401);
  assert.equal(
    (await f.review(id, payload, { "x-csrf-token": "none" })).status,
    403,
  );
  assert.equal(
    (await f.review(id, payload, { origin: "https://other.invalid" })).status,
    403,
  );
  assert.equal(
    (await f.review(id, { ...payload, observedAt: "2099-01-01T00:00:00.000Z" }))
      .status,
    400,
  );
  assert.equal((await f.edit(id)).status, 409);
  const reviewed = await f.review(id, payload);
  assert.equal(reviewed.status, 200);
  assert.equal((await f.edit(id)).status, 201);
  assert.equal(
    (await f.edit(id, { target: { kind: "event", id: "e-other" } })).status,
    409,
  );
  assert.equal((await f.review(id, payload)).status, 409);
  f.replace({ venue: "合成换馆" });
  assert.equal(
    (await f.submit({ ...body, requestId: randomUUID() })).status,
    409,
  );
  assert.equal((await f.submit(body)).data.id, id);
  assert.equal(
    (
      await f.review(id, {
        ...payload,
        status: "resolved",
        reviewToken: reviewed.data.review.token,
      })
    ).status,
    409,
  );
  const latest = (await f.list()).find((x) => x.id === id);
  assert.equal(latest.correction.before, null);
  assert.equal(latest.review.current.value, "合成换馆");
  assert.equal(
    (
      await f.review(id, {
        ...payload,
        status: "resolved",
        reviewToken: latest.review.token,
      })
    ).status,
    409,
  );
  const rechecked = await f.review(id, {
    ...payload,
    reviewToken: latest.review.token,
  });
  assert.equal(rechecked.status, 200);
  assert.equal(
    (
      await f.review(id, {
        ...payload,
        status: "resolved",
        reviewToken: rechecked.data.review.token,
      })
    ).status,
    200,
  );
  writeFileSync(
    path.join(f.site, "assets/groups-data.js"),
    "throw new Error('不可执行')",
  );
  assert.equal((await f.submit(proposal())).status, 503);
  const unreadable = (await f.list()).find((x) => x.id === id);
  assert.equal(unreadable.review.current, null);
  assert.equal(
    (
      await f.review(id, {
        ...payload,
        status: "resolved",
        reviewToken: unreadable.review.token,
      })
    ).status,
    409,
  );
});
test("身份、阵容与解散须转人工；城市建议仍能核对，普通意见保留原契约", async (t) => {
  const f = await setup(t);
  for (const target of [
    { kind: "group", id: "g101", field: "name" },
    { kind: "group", id: "g101", field: "status" },
    { ...ref, field: "performers" },
  ]) {
    const result = await f.submit(
      proposal(
        target,
        target.field === "status" ? "解散" : "合成新名称",
        "合成原帖有最新说明",
      ),
    );
    assert.equal(result.status, 201);
    const item = (await f.list()).find((x) => x.id === result.data.id);
    assert.equal(item.correction.manual, true);
    const payload = { ...checked, reviewToken: item.review.token };
    assert.equal(
      (await f.review(item.id, { ...payload, status: "resolved" })).status,
      409,
    );
    assert.equal((await f.review(item.id, payload)).status, 200);
    assert.equal((await f.edit(item.id)).status, 409);
  }
  assert.equal(
    (
      await f.submit(
        proposal({ kind: "city", id: "深圳", field: "name" }, "合成城市"),
      )
    ).status,
    201,
  );
  assert.equal(
    (await f.submit({ ...proposal(), details: "<script>alert(1)</script>" }))
      .status,
    400,
  );
  assert.equal((await f.submit({ ...proposal(), consent: false })).status, 400);
  assert.equal(
    (await f.submit({ ...proposal(), website: "spam" })).status,
    400,
  );
  assert.equal(
    (
      await f.submit({
        ...proposal(),
        target: "e-other",
        correction: { ...proposal().correction, id: "e-other" },
      })
    ).status,
    404,
  );
  assert.equal(
    (await f.request("admin/feedback", "GET", undefined, { cookie: "" }))
      .status,
    401,
  );
  assert.equal(
    (
      await f.review(f.feedback.id, {
        status: "resolved",
        note: "旧入口仍能处理",
      })
    ).status,
    200,
  );
  assert.equal(f.store.recordPage("editorial", 1, 20).total, 0);
});
test("核对后又有矛盾公告或风险升级，旧候选不得继续审批，保留原记录及新增理由", async (t) => {
  const f = await setup(t);
  const { id } = (await f.submit(proposal())).data;
  const item = (await f.list()).find((x) => x.id === id);
  assert.equal(
    (await f.review(id, { ...checked, reviewToken: item.review.token })).status,
    200,
  );
  const draft = await f.edit(id);
  assert.equal(draft.status, 201);
  const approve = () =>
    f.request("admin/editorial/" + draft.data.id + "/review", "POST", {
      decision: "approve",
      expectedVersion: draft.data.version,
      note: "核对原文",
      requestId: randomUUID(),
    });
  assert.equal((await f.submit(proposal(ref, "合成不同意见"))).status, 201);
  assert.equal((await approve()).status, 409);
  const next = (await f.list()).find((x) => x.id === id);
  assert.equal(
    (await f.review(id, { ...checked, reviewToken: next.review.token })).status,
    200,
  );
  const risk = await f.submit(
    proposal(ref, proposal().details, "涉及账号转移，请人工核对"),
  );
  assert.equal(risk.data.id, id);
  const updated = (await f.list()).find((x) => x.id === id);
  assert.equal(updated.correction.manual, true);
  assert.equal(updated.correction.otherReasons.length, 1);
  assert.equal((await approve()).status, 409);
  f.store.cleanup(editorialTime + 91 * 86400000);
  assert.equal(f.store.list("correction-request").length, 0);
  assert.equal(f.store.get("feedback", id).ip, "");
  assert.equal(f.store.get("feedback", id).correction.submissions, 2);
});
