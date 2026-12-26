import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { loadLocalEditorialRuntime } from "../maintenance/localEditorial.mjs";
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
const captures = registry.sources.map((source, i) => {
  const text =
    "正文开始\n合成场馆的开演安排由第" + i + "份公告提供。\n正文结束";
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt: new Date(editorialTime - (3 - i) * 60000).toISOString(),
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
});
const evidence = captures.map(({ captureId, source, bodyText }) => ({
  captureId,
  url: source.sourceUrl,
  label: source.label,
  publisher: source.publisher,
  kind: source.kind,
  observedAt: source.observedAt,
  excerpt: bodyText.split("\n")[1],
  supports: ["venue"],
}));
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
      evidence[1].url,
      evidence[0].url,
      editorialDataset.events[0].sources[0].url,
      evidence[2].url,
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
