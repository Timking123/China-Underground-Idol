import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { setup, proposal } from "./correction-fixture.mjs";

test("资料换版不扣投稿次数，跨来源、正常提交与请求总量仍独立计数", async (t) => {
  const f = await setup(t);
  const read = (scope, identity) =>
    f.store.db
      .prepare("SELECT count FROM limits WHERE tag=?")
      .get(f.store.vault.tag(scope, identity))?.count ?? 0;
  const ip = "192.0.2.21";
  const other = "192.0.2.22";
  const priorIds = (await f.list()).map((x) => x.id);
  const body = proposal();
  const first = await f.submit(body);
  assert.equal(first.status, 201);
  assert.equal(
    (await f.submit(proposal(), { "x-console-client-ip": other })).status,
    200,
  );
  const before = read("api-ip", ip);
  f.replace({ venue: "合成换馆" });
  const conflicts = await Promise.all([
    f.submit(proposal()),
    f.submit(proposal()),
  ]);
  assert.deepEqual(
    conflicts.map((x) => x.status),
    [409, 409],
  );
  assert.equal(read("api-ip", ip), before + 2);
  assert.equal(read("feedback", ip), 1);
  assert.equal(read("feedback", other), 1);
  assert.equal(
    (await f.submit({ ...body, details: "复用编号却改写内容" })).status,
    409,
  );
  assert.equal(read("feedback", ip), 1);
  f.replace({ venue: null });
  for (let i = 0; i < 5; i++)
    assert.equal((await f.submit(proposal())).status, 200);
  assert.equal(read("feedback", ip), 6);
  assert.equal(
    (await f.submit({ ...body, requestId: randomUUID() })).status,
    429,
  );
  assert.equal((await f.submit(body)).data.id, first.data.id);
  assert.equal(read("feedback", ip), 6);
  const added = (await f.list()).filter((x) => !priorIds.includes(x.id));
  assert.deepEqual(
    added.map((x) => x.id),
    [first.data.id],
  );
});
