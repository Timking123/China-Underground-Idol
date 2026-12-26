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
import { preferredEventSource } from "../src/events/facts.ts";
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
function capture(source, minutesAgo, excerpt, observedAt) {
  const text = "正文开始\n" + excerpt + "\n正文结束";
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt:
      observedAt ?? new Date(editorialTime - minutesAgo * 60000).toISOString(),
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
test("同一原文先核对原档再合并，两种输入顺序均不能引入较早的改场观察", () => {
  const common = {
    ...evidence[0],
    url: editorialDataset.events[0].sources[0].url,
  };
  const address = {
    ...common,
    captureId: "later",
    observedAt: "2026-09-18T09:00:01+08:00",
    supports: ["address"],
  };
  const venue = {
    ...common,
    captureId: "earlier",
    observedAt: "2026-09-18T08:59:59.9+08:00",
    supports: ["venue"],
  };
  for (const rows of [
    [address, venue],
    [venue, address],
  ]) {
    assert.throws(
      () =>
        prepare({
          ...candidate,
          patch: { venue: "合成新馆", address: "合成新址" },
          evidence: rows,
        }),
      /较新的观察/u,
    );
  }
});

test("归档观察保留原时区和小数位，同一瞬间可换算，错时、未来与虚构日期均拒绝", () => {
  for (const stamp of [
    "2026-09-19T03:59:00Z",
    "2026-09-19T11:59:00+08:00",
    "2026-09-19T03:59:00.1Z",
    "2026-09-19T03:59:00.12Z",
    "2026-09-19T11:59:00.123+08:00",
  ]) {
    const record = capture(registry.sources[2], 1, "合成场馆独立归档", stamp);
    const item = citation(record);
    const canonicalTime = new Date(stamp).toISOString();
    const applyAt = (observedAt) => {
      const reviewed = prepare({
        ...candidate,
        evidence: [{ ...item, observedAt }],
      });
      assert.equal(reviewed.candidate.evidence[0].observedAt, observedAt);
      return runtime.prepareEventUpdate(
        editorialBytes,
        {
          schemaVersion: "idol-reviewed-event-update-v1",
          baselineSha256: hash(editorialBytes),
          reviewedAt: candidate.reviewedAt,
          reviewedBy: candidate.reviewedBy,
          changes: [
            {
              action: "update",
              event: reviewed.event,
              evidence: reviewed.candidate.evidence,
              rationale: candidate.rationale,
            },
          ],
        },
        [record],
        registry,
        [],
        now,
      ).dataset.events[0];
    };
    assert.equal(applyAt(stamp).sources[0].observedAt, stamp);
    assert.equal(applyAt(canonicalTime).sources[0].observedAt, stamp);
    assert.throws(
      () => applyAt(new Date(Date.parse(stamp) + 1).toISOString()),
      /review_capture_source_mismatch/u,
    );
  }
  for (const observedAt of [
    "2026-02-30T10:00:00Z",
    "2026-04-31T10:00:00.1+08:00",
    "2026-09-19T12:00:00.001+08:00",
    "2026-09-19T02:00:00.1111Z",
    "2026-09-19T01:00:00+14:01",
    "2026-09-19T01:00:00",
    "2026-09-18T24:00:00Z",
  ]) {
    assert.throws(
      () =>
        prepare({ ...candidate, evidence: [{ ...evidence[2], observedAt }] }),
      /观察时间/u,
    );
  }
});
test("同一公告的等价归档时间合并支持字段，旧候选摘要和真实归档不被改写", () => {
  const address = capture(
    registry.sources[0],
    1,
    "合成场馆的详细地址",
    "2026-09-19T11:59:00+08:00",
  );
  const venue = capture(
    registry.sources[0],
    1,
    "合成场馆名称",
    "2026-09-19T03:59:00Z",
  );
  const other = capture(registry.sources[1], 1, "另一份合成场馆名称");
  const records = [address, other, venue];
  const rows = records.map(citation);
  rows[0].supports = ["address"];
  for (const first of [rows[0].observedAt, "2026-09-19T03:59:00.000Z"]) {
    const value = {
      ...candidate,
      patch: { venue: "合成场馆", address: "合成地址" },
      evidence: [{ ...rows[0], observedAt: first }, ...rows.slice(1)],
    };
    const reviewed = prepare(value);
    assert.deepEqual(reviewed.candidate.evidence, value.evidence);
    assert.deepEqual(
      reviewed.event.sources.map((row) => row.url),
      [rows[0].url, rows[1].url, editorialDataset.events[0].sources[0].url],
    );
    const applied = runtime.prepareEventUpdate(
      editorialBytes,
      {
        schemaVersion: "idol-reviewed-event-update-v1",
        baselineSha256: hash(editorialBytes),
        reviewedAt: candidate.reviewedAt,
        reviewedBy: candidate.reviewedBy,
        changes: [
          {
            action: "update",
            event: reviewed.event,
            evidence: reviewed.candidate.evidence,
            rationale: candidate.rationale,
          },
        ],
      },
      records,
      registry,
      [],
      now,
    );
    assert.equal(
      applied.dataset.events[0].sources[0].observedAt,
      address.source.observedAt,
    );
  }
  assert.equal(address.source.observedAt, "2026-09-19T11:59:00+08:00");
});
test("取消、延期、改期优先本轮直接原文，旧式编号稿也不能把旧改场公告或较晚补址排在前面", () => {
  const [move] = prepared.event.sources.filter(
    (row) => row.url === evidence[0].url,
  );
  const previous = {
    ...editorialDataset.events[0],
    venue: "原改场馆",
    status: "scheduled",
    sources: [{ ...move, primaryFor: "venue" }],
  };
  const bytes = Buffer.from(
    JSON.stringify({ ...editorialDataset, events: [previous] }),
  );
  const notice = capture(registry.sources[1], 10, "本场安排现有调整");
  const address = capture(registry.sources[1], 1, "晚些时候补录合成地址");
  for (const patch of [
    { status: "cancelled" },
    { status: "postponed" },
    { date: "2026-09-21" },
  ]) {
    const rows = [
      { ...citation(address), supports: ["address"] },
      { ...citation(notice), supports: Object.keys(patch) },
    ];
    const { event } = runtime.prepareEditorialCandidate(
      {
        ...candidate,
        baselineSha256: hash(bytes),
        patch: { ...patch, address: "合成地址" },
        evidence: rows,
      },
      bytes,
      editorialTime,
    );
    const [main, extra, history] = event.sources;
    assert.equal(main.observedAt, notice.source.observedAt);
    assert.ok(Date.parse(history.observedAt) > Date.parse(main.observedAt));
    for (const proof of [
      rows,
      rows.map(({ captureId, excerpt, supports }) => ({
        captureId,
        excerpt,
        supports,
      })),
    ]) {
      const check = (sources) =>
        runtime.prepareEventUpdate(
          bytes,
          {
            schemaVersion: "idol-reviewed-event-update-v1",
            baselineSha256: hash(bytes),
            reviewedAt: candidate.reviewedAt,
            reviewedBy: candidate.reviewedBy,
            changes: [
              {
                action: "update",
                event: { ...event, sources },
                evidence: proof,
                rationale: candidate.rationale,
              },
            ],
          },
          [notice, address],
          registry,
          [],
          now,
        );
      const result = check(event.sources).dataset.events[0];
      assert.deepEqual(result.sources[0], main);
      assert.equal(result.sources.at(-1).primaryFor, "venue");
      assert.throws(
        () => check([history, main, extra]),
        /stale_location_priority/u,
      );
      assert.throws(
        () => check([extra, main, history]),
        /schedule_primary_source_mismatch/u,
      );
    }
  }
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
      // 同名连锁场馆跨城必须同时核对新城市和馆名，不能直接继承。
      assert.equal(
        (
          await edit(
            { ...patch, venue: old.venue },
            Object.keys(patch).filter((key) => key !== "venue"),
          )
        ).status,
        400,
      );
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

test("连续核准改场和补址后仍首选改场原文，下一次换馆、取消、清空、通知或改期不复用旧主次", async (t) => {
  const f = await setup(t);
  async function round(baseline, step, patch, sourceIndex, text) {
    const record = capture(registry.sources[sourceIndex], 10 - step, text);
    const when = new Date(editorialTime + step * 1000);
    const bytes = baseline["data/events.v1.json"];
    const input = {
      ...f.input,
      patch,
      baselineSha256: hash(bytes),
      rationale: "逐条复核本轮合成原文与变更字段，保留历史公告。",
      evidence: [{ ...citation(record), supports: Object.keys(patch) }],
    };
    const act = (action, id, expectedVersion, body) =>
      runtime.mutateEditorial(
        f.store,
        action,
        id,
        { requestId: randomUUID(), expectedVersion, ...body },
        bytes,
        "synthetic-editor",
        when.getTime(),
        () => {},
      );
    const revision = act("create", null, 0, { input });
    act("review", revision.id, 1, {
      decision: "approve",
      note: "按本次合成归档核对",
    });
    act("handoff", revision.id, 2, {});
    const { next } = await prepareLocalEditorialData({
      runtime,
      store: f.store,
      revisionId: revision.id,
      baseline,
      evidence: { registry, captures: [record] },
      now: when,
    });
    const row = JSON.parse(next["data/events.v1.json"]).events[0];
    const history = JSON.parse(next["data/updates.v1.json"]);
    const state = JSON.parse(next["data/feed-state.v1.json"]);
    return { row, history, state, baseline: { ...baseline, ...next } };
  }
  const a = await round(
    locationBaseline(),
    1,
    { venue: "合成新馆", address: null },
    0,
    "场馆改为合成新馆，原地址失效。",
  );
  assert.equal(a.row.sources[0].primaryFor, "venue");
  const b = await round(
    a.baseline,
    2,
    { address: "合成新址" },
    1,
    "合成新馆地址为合成新址。",
  );
  const move = a.row.sources[0];
  assert.deepEqual(b.row.sources[0], move);
  assert.equal(b.row.sources[1].url, evidence[1].url);
  assert.equal(preferredEventSource(b.row).url, move.url);
  assert.equal(b.history.entries.at(-1).sources[0].url, move.url);
  assert.equal(b.state.records[0].sequence, 2);
  const manual = buildCalendarIcs(
    [b.row],
    now,
    calendarRevisions([b.row], b.history, b.state),
  ).replace(/\r\n /gu, "");
  const subscription = buildSubscriptionIcs(
    group,
    b.state,
    indexEventRevisions(b.history),
  ).replace(/\r\n /gu, "");
  assert.ok(manual.includes("URL:" + move.url + "\r\n"));
  assert.ok(subscription.includes("优先核对原文：" + move.url));
  for (const ics of [manual, subscription])
    assert.match(ics, /^LOCATION:.*合成新馆.*合成新址/mu);
  for (const [patch, announcement] of [
    [
      { venue: "第二合成馆", address: null },
      "再次改场到第二合成馆，地址未知。",
    ],
    [{ venue: null, address: null }, "原场馆不再使用，新馆待公告。"],
    [{ address: null }, "新地址取消公布。"],
    [{ status: "cancelled" }, "演出已取消。"],
    [{ status: "postponed" }, "演出已延期。"],
    [{ notes: "变更通知" }, "变更通知"],
    [
      { date: "2026-09-21", address: "另一地址" },
      "改期至九月二十一日，地址变更。",
    ],
  ]) {
    const next = await round(b.baseline, 3, patch, 2, announcement);
    assert.equal(preferredEventSource(next.row).url, evidence[2].url);
    assert.equal(
      next.row.sources[0].primaryFor,
      patch.venue ? "venue" : undefined,
    );
    assert.equal(next.history.entries.at(-1).sources[0].url, evidence[2].url);
    if (patch.status === "cancelled") {
      const after = await round(
        next.baseline,
        4,
        { address: "后补地址" },
        1,
        "取消后补记地址。",
      );
      assert.notEqual(after.row.sources[0].url, move.url);
    }
  }
});

test("同名场馆跨城重核城市和馆名，原地址独立清空，归档与旧式编号稿都须有依据", () => {
  const input = {
    ...candidate,
    baselineSha256: hash(bytes),
    patch: {
      city: "广州",
      province: old.province,
      venue: old.venue,
      address: null,
    },
    evidence: [
      { ...evidence[2], supports: ["city", "province", "venue", "address"] },
    ],
  };
  const prepare = (value) =>
    runtime.prepareEditorialCandidate(value, bytes, editorialTime);
  const reviewed = prepare(input);
  assert.deepEqual(
    reviewed.diff.map((row) => row.field),
    ["city", "address"],
  );
  assert.throws(
    () =>
      prepare({
        ...input,
        evidence: [
          { ...evidence[0], supports: ["city", "province"] },
          { ...evidence[2], supports: ["venue", "address"] },
        ],
      }),
    /同时支持/u,
  );
  const apply = (event, proof) =>
    runtime.prepareEventUpdate(
      bytes,
      {
        schemaVersion: "idol-reviewed-event-update-v1",
        baselineSha256: hash(bytes),
        reviewedAt: candidate.reviewedAt,
        reviewedBy: candidate.reviewedBy,
        changes: [
          {
            action: "update",
            event,
            evidence: [proof],
            rationale: candidate.rationale,
          },
        ],
      },
      captures,
      registry,
      [group.id],
      now,
    );
  const { captureId, excerpt, supports } = input.evidence[0];
  for (const proof of [input.evidence[0], { captureId, excerpt, supports }]) {
    const actual = apply(reviewed.event, proof).dataset.events[0];
    assert.equal(actual.city, "广州");
    assert.equal(actual.venue, old.venue);
    assert.equal(actual.address, null);
    assert.equal(actual.sources[0].primaryFor, "city");
    assert.throws(
      () =>
        apply(reviewed.event, {
          ...proof,
          supports: ["city", "province", "address"],
        }),
      /city_inherited_venue/u,
    );
    assert.throws(
      () => apply({ ...reviewed.event, address: old.address }, proof),
      /location_inherited_address/u,
    );
    assert.throws(
      () => apply({ ...reviewed.event, city: null }, proof),
      /unknown_city_with_location/u,
    );
  }
});
test("等价原文合并后逐条核对各自归档，不改动真实链接或采信伪造的同源地址", () => {
  const alias = "https://EXAMPLE.ORG:443/announcement-0";
  const extra = globalThis.structuredClone(registry);
  extra.sources[0].pinnedUrls.unshift(alias);
  const checkedRegistry = runtime.validateSourceRegistry(extra);
  const first = capture(
    checkedRegistry.sources[0],
    1,
    "合成地址公示",
    "2026-09-19T11:59:00+08:00",
  );
  const second = capture(registry.sources[0], 1, "合成场馆公示");
  const proof = [
    { ...citation(first), supports: ["address"] },
    citation(second),
  ];
  const reviewed = prepare({
    ...candidate,
    patch: { venue: "合成场馆", address: "合成地址" },
    evidence: proof,
  });
  assert.deepEqual(
    reviewed.event.sources.map((row) => row.url),
    [alias, editorialDataset.events[0].sources[0].url],
  );
  assert.deepEqual(reviewed.candidate.evidence, proof);
  const apply = (event, rows = proof) =>
    runtime.prepareEventUpdate(
      editorialBytes,
      {
        schemaVersion: "idol-reviewed-event-update-v1",
        baselineSha256: hash(editorialBytes),
        reviewedAt: candidate.reviewedAt,
        reviewedBy: candidate.reviewedBy,
        changes: [
          {
            action: "update",
            event,
            evidence: rows,
            rationale: candidate.rationale,
          },
        ],
      },
      [first, second],
      checkedRegistry,
      [],
      now,
    );
  assert.equal(apply(reviewed.event).dataset.events[0].sources[0].url, alias);
  assert.throws(
    () => apply(reviewed.event, [proof[0], { ...proof[1], url: alias }]),
    /review_capture_source_mismatch/u,
  );
  const invented = globalThis.structuredClone(reviewed.event);
  invented.sources[0].url += "?utm_source=unverified";
  assert.throws(() => apply(invented), /public_source_provenance_mismatch/u);
});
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
