import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  loadLocalEditorialRuntime,
  prepareLocalEditorialData,
} from "../maintenance/localEditorial.mjs";
import { createFeedRevision } from "../scripts/generateSubscriptions.mjs";
import { buildCalendarIcs } from "../src/events/model.ts";
import {
  calendarRevisions,
  indexEventRevisions,
} from "../src/events/revisions.ts";
import { buildSubscriptionIcs } from "../src/subscriptions/model.ts";
import {
  eventVerificationSnapshot,
  VERIFICATION_FIELDS,
} from "../src/events/verification.ts";
import {
  setup,
  proposal,
  ref,
  checked,
  catalog,
} from "../maintenance/console/tests/correction-fixture.mjs";
import { resolveField } from "../src/content/correction.ts";
import {
  editorialBytes,
  editorialDataset,
  editorialTime,
} from "../maintenance/console/tests/editorial-fixture.mjs";

// 只编译维护领域函数，不读取历史档案、不抓取网页、不构建发行包。
const runtime = await loadLocalEditorialRuntime(path.resolve("."), {
  outputRoot: "reports/field-correction/review/runtime",
});
const hash = (value) => createHash("sha256").update(value).digest("hex");
const now = new Date(editorialTime);
const registry = runtime.validateSourceRegistry({
  schemaVersion: "idol-update-sources-v1",
  timezone: "Asia/Shanghai",
  activities: {
    state: "PAUSED",
    localTime: "08:00",
    firstWindowDays: 30,
    focusDays: 7,
  },
  profiles: {
    state: "PAUSED",
    weekday: "SU",
    localTime: "10:00",
    paidBudgetCredits: 0,
  },
  sources: ["official", "organizer", "venue"].map((kind, i) => ({
    id: "synthetic-" + kind,
    label: "合成公告" + i,
    publisher: "合成发布者" + i,
    kind,
    state: "pilot",
    collector: "manual-browser",
    pinnedUrls: ["https://example.org/announcement-" + i],
    allowedUrlPrefixes: [],
    note: "仅供合成归档对应测试",
  })),
});
function capture(source, minutesAgo, excerpt) {
  const text = "正文开始\n" + excerpt + "\n正文结束";
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt: new Date(editorialTime - minutesAgo * 60000).toISOString(),
    captureMethod: "public-browser-visible-article",
    text,
    textSha256: hash(text),
    links: [],
  };
  return runtime.captureBrowserProof(
    proof,
    Buffer.from(JSON.stringify(proof)),
    source,
    { start: "正文开始", end: "正文结束", complete: true },
    now,
  );
}
const captures = registry.sources.map((source, i) =>
  capture(source, 3 - i, "合成场馆的开演安排由第" + i + "份公告提供。"),
);
const citation = ({ captureId, source, bodyText }) => ({
  captureId,
  url: source.sourceUrl,
  label: source.label,
  publisher: source.publisher,
  kind: source.kind,
  observedAt: source.observedAt,
  excerpt: bodyText.split("\n")[1],
  supports: ["venue"],
});
const evidence = captures.map(citation);
const candidate = {
  schemaVersion: "idol-editorial-candidate-v1",
  candidateId: randomUUID(),
  revisionId: randomUUID(),
  revisionVersion: 2,
  feedbackId: "1".repeat(24),
  baselineSha256: hash(editorialBytes),
  target: { kind: "event", id: editorialDataset.events[0].id },
  reviewedBy: "synthetic-editor",
  reviewedAt: now.toISOString(),
  patch: { venue: "合成场馆" },
  evidence,
  rationale: "按三份合成公告逐一比对同一项场馆信息。",
};
const prepare = (value) =>
  runtime.prepareEditorialCandidate(value, editorialBytes, editorialTime);
const prepared = prepare(candidate);
const apply = (rows, reviewedAt = candidate.reviewedAt) =>
  runtime.prepareEventUpdate(
    editorialBytes,
    {
      schemaVersion: "idol-reviewed-event-update-v1",
      baselineSha256: hash(editorialBytes),
      reviewedAt,
      reviewedBy: candidate.reviewedBy,
      changes: [
        {
          action: "update",
          event: prepared.event,
          evidence: rows,
          rationale: candidate.rationale,
        },
      ],
    },
    captures,
    registry,
    [],
    now,
  );
test("多份新公告导入后最新官宣在前，原有公告保留，同一原文不可混淆归属或回退时间", () => {
  const updated = apply(prepared.candidate.evidence).dataset.events[0];
  assert.deepEqual(
    updated.sources.map((row) => row.url),
    [
      evidence[2].url,
      evidence[1].url,
      evidence[0].url,
      editorialDataset.events[0].sources[0].url,
    ],
  );
  assert.equal(updated.venue, "合成场馆");
  assert.equal(editorialDataset.events[0].venue, null);
  const repeated = prepare({
    ...candidate,
    evidence: [
      evidence[0],
      {
        ...evidence[0],
        captureId: "second-observation",
        observedAt: evidence[1].observedAt,
      },
    ],
  });
  assert.deepEqual(
    repeated.event.sources
      .filter((row) => row.url === evidence[0].url)
      .map((row) => row.observedAt),
    [evidence[1].observedAt, evidence[0].observedAt],
  );
  assert.throws(
    () =>
      prepare({
        ...candidate,
        evidence: [evidence[0], { ...evidence[1], url: evidence[0].url }],
      }),
    /同一原文/u,
  );
  assert.throws(
    () =>
      prepare({
        ...candidate,
        evidence: [
          {
            ...evidence[0],
            url: editorialDataset.events[0].sources[0].url,
            observedAt: "2026-09-17T01:00:00.000Z",
          },
        ],
      }),
    /较新/u,
  );
});
test("归档和摘录成对交换、发布者错位、来源或字段错配都无法通过维护校验", () => {
  const altered = globalThis.structuredClone(evidence);
  for (const key of ["captureId", "excerpt"])
    [altered[0][key], altered[1][key]] = [altered[1][key], altered[0][key]];
  assert.throws(() => apply(altered), /review_capture_source_mismatch/u);
  for (const key of ["url", "label", "publisher", "kind", "observedAt"]) {
    const rows = globalThis.structuredClone(evidence);
    rows[0][key] = rows[1][key];
    assert.throws(() => apply(rows), /review_capture_source_mismatch/u);
  }
  const rows = globalThis.structuredClone(evidence);
  rows[0].supports = ["address"];
  assert.throws(() => apply(rows), /review_capture_field_mismatch/u);
  rows[0].excerpt = "并未写在归档中的句子";
  assert.throws(() => apply(rows), /review_excerpt_not_in_capture/u);
});
test("实际归档观察不能晚于审核，旧式只带编号的维护稿继续可读", () => {
  const legacy = evidence.map(({ captureId, excerpt, supports }) => ({
    captureId,
    excerpt,
    supports,
  }));
  assert.equal(apply(legacy).dataset.events[0].venue, "合成场馆");
  assert.throws(
    () => apply(legacy, new Date(editorialTime - 90000).toISOString()),
    /capture_observed_after_review/u,
  );
});

// 使用同一组真实服务、归档校验、维护写入前的数据准备函数和日历导出器，只替换输入资料。
const group = { type: "group", id: "g101", label: "合成星团" };
const old = {
  ...editorialDataset.events[0],
  venue: "合成旧馆",
  address: "合成旧址",
  status: "scheduled",
  startsAt: "19:00",
  performers: [{ groupId: group.id, name: group.label }],
};
const events = { ...editorialDataset, events: [old] };
const bytes = Buffer.from(JSON.stringify(events));
function locationBaseline() {
  const stamp = events.updatedAt;
  const verification = {
    schemaVersion: "idol-event-verifications-v1",
    coverage: "partial",
    updatedAt: stamp,
    records: [
      {
        eventId: old.id,
        snapshot: eventVerificationSnapshot(old),
        checkedAt: stamp,
        verifiedAt: stamp,
        outcome: "verified",
        summary: "合成旧馆和旧址均有原公告支持。",
        fields: Object.fromEntries(
          VERIFICATION_FIELDS.map((field) => [
            field,
            old[field] === null ? "unverified" : "verified",
          ]),
        ),
        evidence: [
          {
            url: old.sources[0].url,
            publisher: old.sources[0].publisher,
            role: "organizer",
            observedAt: stamp,
            result: "read",
            fields: ["date", "status", "venue", "address", "startsAt"],
            note: "原文已确认旧馆和地址。",
          },
        ],
        changes: [],
      },
    ],
  };
  const prior = createFeedRevision({
    events,
    verification,
    recordedAt: stamp,
    reason: "合成基线",
  });
  const directory = JSON.stringify({ groups: [{ id: group.id }] });
  return {
    "data/events.v1.json": bytes,
    "data/event-verifications.v1.json": JSON.stringify(verification),
    "data/feed-state.v1.json": JSON.stringify(prior.state),
    "data/updates.v1.json": JSON.stringify(prior.history),
    "data.js": "window.IDOL_MAP_DATA=" + directory + ";",
    "data/公开补充复核.json": JSON.stringify({
      schemaVersion: "public-reviewed-supplement-v1",
    }),
    "data/群体分布数据.json": directory,
  };
}
for (const [label, field, patch, index, announcement, supplement] of [
  [
    "同城改馆，清空失效地址",
    "venue",
    { venue: "合成场馆", address: null },
    2,
    "合成验收演出改到合成场馆，原地址失效，新地址尚未公布。",
  ],
  [
    "同城改馆，较晚的地址补充不取代改场原文",
    "venue",
    { venue: "合成场馆", address: "合成新址" },
    2,
    "合成验收演出改到合成场馆。",
    "本次合成验收演出的详细地址为合成新址。",
  ],
  [
    "官号先发改场，主办随后仅补充详细地址",
    "venue",
    { venue: "合成场馆", address: "合成街九号" },
    0,
    "合成验收演出改到合成场馆。",
    "本次合成验收演出的详细地址为合成街九号。",
  ],
  [
    "同省跨城，复核省份，清空旧馆和地址",
    "city",
    { city: "广州", province: "广东", venue: null, address: null },
    1,
    "合成验收演出改到广东广州，原场馆与地址失效，新场馆和地址尚未公布。",
  ],
  [
    "跨省变更，逐项核验新地点",
    "city",
    { city: "成都", province: "四川", venue: "合成新馆", address: "合成新址" },
    0,
    "合成验收演出改到四川成都合成新馆，详细地址为合成新址。",
  ],
]) {
  test("字段投稿到维护与两类日历：" + label, async (t) => {
    const f = await setup(t);
    f.replace(old);
    const target = { ...ref, field };
    const body = proposal(target, patch[field]);
    body.correction.version = hash(
      resolveField(target, { ...catalog, ...events }).material,
    );
    const result = await f.submit(body);
    assert.equal(result.status, 201, result.message);
    const id = result.data.id;
    const feedback = (await f.list()).find((row) => row.id === id);
    const review = await f.review(id, {
      ...checked,
      reviewToken: feedback.review.token,
    });
    assert.equal(review.status, 200, review.message);
    const primary = capture(registry.sources[index], 2, announcement);
    const extra = supplement
      ? capture(registry.sources[1], 1, supplement)
      : null;
    const records = extra ? [primary, extra] : [primary];
    const edit = (changes, supports = Object.keys(changes)) =>
      f.edit(id, {
        baselineSha256: hash(bytes),
        patch: changes,
        evidence:
          extra && supports.includes("address")
            ? [
                { ...citation(extra), supports: ["address"] },
                {
                  ...citation(primary),
                  supports: supports.filter((key) => key !== "address"),
                },
              ]
            : [{ ...citation(primary), supports }],
        rationale: "已对照合成更正公告逐项核对新的地点及尚未公布的信息。",
      });
    assert.equal((await edit({ [field]: patch[field] })).status, 409);
    assert.equal((await edit({ ...patch, notes: "附带修改" })).status, 409);
    assert.equal((await edit({ ...patch, address: old.address })).status, 400);
    assert.equal((await edit(patch, [field])).status, 400);
    if (field === "city") {
      assert.equal((await edit({ ...patch, venue: old.venue })).status, 400);
      assert.equal(
        (await edit({ city: patch.city, venue: null, address: null })).status,
        409,
      );
    }
    const created = await edit(patch);
    assert.equal(created.status, 201, created.message);
    const revisionId = created.data.id;
    const parent = "admin/editorial/" + revisionId;
    const approved = await f.request(parent + "/review", "POST", {
      decision: "approve",
      note: "逐项核对地点及原文",
      expectedVersion: 1,
      requestId: randomUUID(),
    });
    assert.equal(approved.status, 200, approved.message);
    const handed = await f.request(parent + "/handoff", "POST", {
      expectedVersion: 2,
      requestId: randomUUID(),
    });
    assert.equal(handed.status, 200, handed.message);
    const { next } = await prepareLocalEditorialData({
      runtime,
      store: f.store,
      revisionId,
      baseline: locationBaseline(),
      evidence: { registry, captures: records },
      now,
    });
    const row = JSON.parse(next["data/events.v1.json"]).events[0];
    assert.deepEqual(row, {
      ...old,
      ...patch,
      sources: [
        ...records.map(({ source }, i) => ({
          ...(i === 0 ? { primaryFor: field } : {}),
          url: source.sourceUrl,
          label: source.label,
          publisher: source.publisher,
          kind: source.kind,
          observedAt: source.observedAt,
        })),
        ...old.sources,
      ],
    });
    assert.equal(row.sources[0].url, evidence[index].url);
    assert.deepEqual(
      JSON.parse(next["data/event-verifications.v1.json"]).records,
      [],
    );
    const state = JSON.parse(next["data/feed-state.v1.json"]);
    const history = JSON.parse(next["data/updates.v1.json"]);
    assert.equal(
      state.records[0].snapshot.event.sources[0].url,
      evidence[index].url,
    );
    assert.equal(history.entries[0].sources[0].url, evidence[index].url);
    const manual = buildCalendarIcs(
      [row],
      now,
      calendarRevisions([row], history, state),
    );
    const subscription = buildSubscriptionIcs(
      group,
      state,
      indexEventRevisions(history),
    );
    for (const [ics, location] of [
      [
        manual,
        [row.province, row.city, row.venue, row.address]
          .filter(Boolean)
          .join(" "),
      ],
      [
        subscription,
        [row.city, row.venue, row.address].filter(Boolean).join(" · "),
      ],
    ]) {
      const unfolded = ics.replace(/\r\n /gu, "");
      const url = evidence[index].url;
      if (ics === manual) assert.ok(unfolded.includes("URL:" + url + "\r\n"));
      else assert.ok(unfolded.includes("优先核对原文：" + url));
      assert.deepEqual(unfolded.match(/^LOCATION:[^\r\n]+/gmu), [
        "LOCATION:" + location,
      ]);
      assert.doesNotMatch(location, /合成旧馆|合成旧址/u);
      assert.ok(unfolded.includes("UID:" + old.id + "@idol-events.local\r\n"));
      assert.match(unfolded, /SEQUENCE:1\r\n/u);
      assert.match(unfolded, /STATUS:CONFIRMED\r\n/u);
    }
  });
}

test("独立维护入口不能绕过地点联动、清空依据和实际改场公告", () => {
  const event = {
    ...old,
    venue: "合成场馆",
    address: null,
    sources: prepared.event.sources,
  };
  const proof = { ...evidence[2], supports: ["venue", "address"] };
  const check = (row, record = proof) =>
    runtime.prepareEventUpdate(
      bytes,
      {
        schemaVersion: "idol-reviewed-event-update-v1",
        baselineSha256: hash(bytes),
        reviewedAt: now.toISOString(),
        reviewedBy: candidate.reviewedBy,
        changes: [
          {
            action: "update",
            event: row,
            evidence: [record],
            rationale: candidate.rationale,
          },
        ],
      },
      captures,
      registry,
      [group.id],
      now,
    );
  assert.throws(
    () => check({ ...event, address: old.address }),
    /location_inherited_address/u,
  );
  assert.throws(
    () => check({ ...event, city: "广州", venue: old.venue }),
    /city_inherited_venue/u,
  );
  assert.throws(
    () => check(event, evidence[2]),
    /missing_location_evidence_address/u,
  );
  assert.throws(
    () => check({ ...event, sources: [...old.sources, event.sources[0]] }),
    /location_primary_source_mismatch/u,
  );
  assert.throws(
    () =>
      check(
        {
          ...event,
          sources: [
            { ...event.sources[0], primaryFor: "city" },
            ...event.sources.slice(1),
          ],
        },
        { ...proof, supports: ["venue", "address"] },
      ),
    /unverified_location_priority/u,
  );
});
