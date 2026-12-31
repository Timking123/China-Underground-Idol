import assert from "node:assert/strict";
import test from "node:test";
import { buildMonthlyProfileReview } from "../server/monthlyProfiles.ts";
import { encode, sha256 } from "../src/sourceCapture.ts";
import { weeklyObjectHash } from "../src/weeklyContract.ts";

const uid = "9000091001";
const id = "g790";
const key = "b".repeat(64);
const first = "scheduled-2027-01-01";
const later = "scheduled-2027-03-01";
function fixture(slotId = first, values = {}) {
  const target = { uid, id, name: "档案名", handle: "@原昵称" };
  const user = {
    idstr: uid,
    screen_name: "原昵称",
    description: "新体制，演出联系测试",
    avatar_large: "https://img.example.org/g.jpg?v=1",
    followers_count: 123,
    status: {
      text: "解散",
      user: { idstr: "9000012345", screen_name: "正文嵌套用户" },
    },
    ...values,
  };
  const raw = {
    cliVersion: "0.9.1",
    exitCode: 0,
    signal: null,
    stderr: "",
    timedOut: false,
    stdout: JSON.stringify({
      total_number: 1,
      states: [{ [uid]: 1 }],
      users: [user],
    }),
  };
  const bytes = Buffer.from(encode(raw));
  const responseSha256 = sha256(bytes);
  const responsePath = `runs/weekly-responses/${slotId}-${key.slice(0, 16)}/files/response.json`;
  const plan = {
    slot: { id: slotId },
    monthly: {},
    scope: { targets: [target] },
    batches: [{ key, uids: [uid], groupIds: [id] }],
  };
  const snapshot = {
    slotId,
    complete: true,
    planSha256: weeklyObjectHash(plan),
    candidates: [
      {
        uid,
        id,
        requestKey: key,
        responseSha256,
        responsePath,
        followersValue: user.followers_count,
        displayNameCandidate: user.screen_name,
        followersObservedAt: "2027-01-01T19:00:00.000Z",
      },
    ],
    responseReferences: [
      { requestKey: key, responseSha256, reconciliationSha256: "a".repeat(64) },
    ],
    policy: { actualChargedCredits: 3, automaticPublishing: false },
  };
  const calls = [];
  const run = (prior = new Map()) =>
    buildMonthlyProfileReview(plan, snapshot, prior, async (path) => {
      calls.push(path);
      assert.equal(path, responsePath);
      return bytes;
    });
  return { run, plan, snapshot, bytes, calls };
}

test("月更资料候选只读签收响应，首次与变化分开，重复及临时图参不入队", async () => {
  const f = fixture();
  const baseline = await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(baseline.automaticPublishing, false);
  assert.equal(baseline.candidateOnly, true);
  assert.deepEqual(
    baseline.pending.map((x) => x.field),
    ["bio", "avatar", "statusEvidence"],
  );
  assert.ok(baseline.pending.every((x) => x.reason === "first"));
  const record = baseline.records[0];
  assert.equal(record.rowIndex, 0);
  assert.equal(record.responseSha256, sha256(f.bytes));
  assert.doesNotMatch(
    encode(baseline),
    /9000091001|原昵称|演出联系|解散|嵌套用户|https:|followers_count/u,
  );
  const prior = new Map([[record.identitySha256, { slotId: first, record }]]);
  const unchanged = await fixture(later, {
    avatar_large: "https://img.example.org/g.jpg?v=2",
  }).run(prior);
  assert.deepEqual(unchanged.pending, []);
  const changed = await fixture(later, {
    avatar_large: "https://img.example.org/new.jpg",
    description: "近期休止",
    screen_name: "改名",
  }).run(prior);
  assert.deepEqual(
    changed.pending.map((x) => x.field),
    ["nickname", "bio", "avatar", "statusEvidence"],
  );
  assert.ok(
    changed.pending.every(
      (x) => x.reason === "changed" && x.priorSlot === first,
    ),
  );
  const plain = await fixture(later, {
    description: "普通介绍",
    avatar_large: null,
  }).run();
  assert.deepEqual(
    plain.pending.map((x) => x.field),
    ["bio"],
  );
});

test("月更资料候选拒绝未核账、身份错位和原件漂移，不查缺失账号", async () => {
  for (const mutate of [
    (f) => (f.snapshot.policy.actualChargedCredits = null),
    (f) => (f.snapshot.responseReferences[0].reconciliationSha256 = null),
    (f) => (f.snapshot.candidates[0].id = "g791"),
    (f) => (f.snapshot.candidates[0].responsePath = "../raw.json"),
    (f) => (f.snapshot.candidates[0].displayNameCandidate = "擅改昵称"),
    (f) => f.bytes[0]++,
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.run(), /monthly_review_/u);
    assert.ok(f.calls.length <= 1);
  }
  const f = fixture();
  f.plan.batches = [];
  f.plan.scope.targets = [];
  f.snapshot.planSha256 = weeklyObjectHash(f.plan);
  f.snapshot.policy.actualChargedCredits = 0;
  f.snapshot.responseReferences = [];
  f.snapshot.candidates = [];
  assert.deepEqual((await f.run()).pending, []);
  assert.deepEqual(f.calls, []);
});
