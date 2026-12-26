import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalEditorialRuntime } from "../../localEditorial.mjs";
import {
  createFeedRevision,
  validateFeedLedger,
} from "../../../scripts/generateSubscriptions.mjs";
import { buildSubscriptionIcs } from "../../../src/subscriptions/model.ts";
import {
  calendarRevisions,
  indexEventRevisions,
} from "../../../src/events/revisions.ts";
import { buildCalendarIcs } from "../../../src/events/model.ts";
import { preferredEventSource } from "../../../src/events/facts.ts";
import {
  ordinaryEventTarget,
  revisionForReload,
} from "../../../src/admin/editorial-contracts.ts";
import {
  editorialDataset,
  editorialTime,
  createEditorialFixture,
} from "./editorial-fixture.mjs";
import {
  editorialDetail,
  editorialSha256,
  mutateEditorial,
  getEditorialHandoff,
} from "../editorial.ts";
import {
  checkCorrection,
  createCorrection,
  fieldReview,
} from "../corrections.ts";
import { feedbackInput } from "../validation.ts";
import { proposal, ref, checked } from "./correction-fixture.mjs";
import { resolveField } from "../../../src/content/correction.ts";

// 只编译现有维护函数，合成三份可独立回查的公告。不启动 HTTP 或读取站点数据。
const root = path.resolve("reports/field-correction/editorial-evidence");
const runtime = await loadLocalEditorialRuntime(
  fileURLToPath(new URL("../../../", import.meta.url)),
  { outputRoot: path.join(root, "runtime") },
);
const now = new Date(editorialTime);
const original = {
  ...editorialDataset.events[0],
  status: "scheduled",
  venue: "合成连锁馆",
  startsAt: "19:00",
  performers: [{ groupId: "g101", name: "合成星团" }],
};
const data = (event) => ({ ...editorialDataset, events: [event] });
const bytes = (event) => Buffer.from(JSON.stringify(data(event)));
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
  sources: ["organizer", "official", "venue"].map((kind, i) => ({
    id: "synthetic-" + kind,
    label: "合成公告" + i,
    publisher: "合成发布者" + i,
    kind,
    state: "pilot",
    collector: "manual-browser",
    pinnedUrls: ["https://example.org/notice/" + i],
    allowedUrlPrefixes: [],
    note: "仅供合成核对",
  })),
});
function capture(i, minutes = i + 1) {
  const source = registry.sources[i];
  const text =
    "正文开始\n合成公告说明安排、城市、场馆、原说明与地址。\n正文结束";
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt: new Date(editorialTime - 60000 * minutes).toISOString(),
    captureMethod: "public-browser-visible-article",
    text,
    textSha256: editorialSha256(text),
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
const captures = registry.sources.map((_, i) => capture(i));
function proof(index, supports) {
  const { captureId, source, bodyText } = captures[index];
  return {
    captureId,
    url: source.sourceUrl,
    label: source.label,
    publisher: source.publisher,
    kind: source.kind,
    observedAt: source.observedAt,
    excerpt: bodyText.split("\n")[1],
    supports,
  };
}
const bare = ({ captureId, excerpt, supports }) => ({
  captureId,
  excerpt,
  supports,
});
const rationale = "已逐项核对合成主办公告及各场次公开依据。";
function prepare(old, patch, evidence) {
  const current = bytes(old);
  return runtime.prepareEditorialCandidate(
    {
      schemaVersion: "idol-editorial-candidate-v1",
      candidateId: randomUUID(),
      revisionId: randomUUID(),
      revisionVersion: 2,
      feedbackId: "1".repeat(24),
      baselineSha256: editorialSha256(current),
      target: { kind: "event", id: old.id },
      reviewedBy: "合成审核",
      reviewedAt: now.toISOString(),
      patch,
      evidence,
      rationale,
    },
    current,
    editorialTime,
  );
}
function apply(old, event, evidence) {
  const current = bytes(old);
  return runtime.prepareEventUpdate(
    current,
    {
      schemaVersion: "idol-reviewed-event-update-v1",
      baselineSha256: editorialSha256(current),
      reviewedBy: "合成审核",
      reviewedAt: now.toISOString(),
      changes: [{ action: "update", event, evidence, rationale }],
    },
    captures,
    registry,
    ["g101"],
    now,
  ).dataset.events[0];
}
test("跨城同名馆首项必须来自同时核实城市和场馆的归档，较晚的单独城市公告不覆盖", () => {
  const old = { ...original, address: "原门牌" };
  const patch = {
    city: "广州",
    province: "广东",
    venue: old.venue,
    address: null,
  };
  const both = proof(1, ["city", "venue", "province", "address"]);
  const city = proof(0, ["city"]);
  for (const evidence of [
    [city, both],
    [both, city],
  ]) {
    const { event } = prepare(old, patch, evidence);
    assert.equal(event.sources[0].url, both.url);
    for (const rows of [evidence, evidence.map(bare)]) {
      assert.equal(apply(old, event, rows).sources[0].primaryFor, "city");
      assert.throws(
        () =>
          apply(
            old,
            { ...event, sources: [event.sources[1], event.sources[0]] },
            rows,
          ),
        /location_primary_source_mismatch/u,
      );
    }
    const scheduled = [...evidence, proof(2, ["date"])];
    const shifted = prepare(
      old,
      { ...patch, date: "2026-09-21" },
      scheduled,
    ).event;
    assert.equal(
      apply(old, shifted, scheduled).sources[0].url,
      scheduled[2].url,
    );
  }
});
test("取消、延期后补址保留状态公告，手动与城市、团体订阅采用同一首选原文", () => {
  for (const status of ["cancelled", "postponed"]) {
    const change = (old, patch, i) => {
      const rows = [proof(i, Object.keys(patch))];
      return apply(old, prepare(old, patch, rows).event, rows);
    };
    const stopped = change(original, { status }, 2);
    const address = change(stopped, { address: "补记的门牌" }, 1);
    const url = proof(2, ["status"]).url;
    const same = change(stopped, { address: "公告中的原址" }, 2);
    assert.deepEqual(same.sources, stopped.sources);
    assert.equal(preferredEventSource(address).url, url);
    assert.equal(address.sources[1].url, proof(1, ["address"]).url);
    const reverse = {
      ...address,
      sources: [address.sources[1], address.sources[0]],
    };
    for (const row of [proof(1, ["address"]), bare(proof(1, ["address"]))])
      assert.throws(
        () => apply(stopped, reverse, [row]),
        /status_notice_replaced/u,
      );
    const moved = change(address, { venue: "另一合成馆", address: null }, 0);
    assert.equal(preferredEventSource(moved).url, url);
    assert.equal(
      change(address, { date: "2026-09-22" }, 0).sources[0].url,
      proof(0, ["date"]).url,
    );
    assert.equal(
      change(address, { status: "scheduled" }, 0).sources[0].url,
      proof(0, ["status"]).url,
    );
    let ledger;
    for (const [step, event] of [original, stopped, address].entries()) {
      ledger = createFeedRevision({
        events: data(event),
        previousState: ledger?.state,
        previousUpdates: ledger?.history,
        recordedAt: new Date(editorialTime + step * 1000).toISOString(),
        reason: rationale,
      });
    }
    const { state, history } = ledger;
    validateFeedLedger(state, history);
    assert.equal(history.entries.at(-1).sources[0].url, url);
    const unfold = (text) => text.replace(/\r\n /gu, "");
    const manual = unfold(
      buildCalendarIcs(
        [address],
        now,
        calendarRevisions([address], history, state),
      ),
    );
    assert.ok(manual.includes("URL:" + url + "\r\n"));
    assert.deepEqual(state.records[0].scopes.map((row) => row.type).sort(), [
      "city",
      "group",
    ]);
    for (const scope of state.records[0].scopes) {
      const ics = unfold(
        buildSubscriptionIcs(scope, state, indexEventRevisions(history)),
      );
      assert.ok(ics.includes("优先核对原文：" + url));
      assert.match(ics, /^SEQUENCE:2/mu);
      if (status === "cancelled") assert.match(ics, /^STATUS:CANCELLED/mu);
    }
  }
});
async function edit(t, old) {
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(path.join(root, "probe-"));
  const f = await createEditorialFixture(
    directory,
    randomBytes(24).toString("hex"),
  );
  t.after(() => {
    f.store.close();
    assert.equal(path.dirname(directory), root);
    rmSync(directory, { recursive: true, force: true });
  });
  const current = bytes(old);
  const action = (name, row, body = {}) =>
    mutateEditorial(
      f.store,
      name,
      row?.id ?? null,
      { expectedVersion: row?.version ?? 0, requestId: randomUUID(), ...body },
      current,
      "合成审核",
      editorialTime,
      () => {},
    );
  const draft = (id, patch) =>
    action("create", null, {
      input: {
        ...f.input,
        feedbackId: id,
        baselineSha256: editorialSha256(current),
        patch,
        evidence: [proof(1, Object.keys(patch))],
      },
    });
  return { ...f, action, draft, current };
}
test("原说明保留需显式核对原文，写入审批和候选，重新载入不沿用旧勾选", async (t) => {
  const old = { ...original, notes: "原馆二楼 B 厅" };
  const f = await edit(t, old);
  const fieldData = { ...data(old), groups: [], archiveDate: "" };
  const raw = proposal(ref, "新馆");
  raw.correction.version = editorialSha256(
    resolveField(ref, fieldData).material,
  );
  const { saved } = createCorrection(
    f.store,
    feedbackInput(raw),
    "192.0.2.15",
    editorialTime,
    fieldData,
  );
  f.store.reviewFeedback(
    saved.id,
    "reviewing",
    "合成复核",
    "合成审核",
    editorialTime,
    undefined,
    (row) =>
      checkCorrection(
        f.store,
        row,
        fieldData,
        {
          ...checked,
          reviewToken: fieldReview(f.store, row, fieldData, editorialTime)
            .token,
        },
        "reviewing",
        "合成审核",
        editorialTime,
      ),
  );
  assert.throws(() => f.draft(saved.id, { venue: "新馆" }), /核对原说明/u);
  assert.throws(
    () => f.draft(saved.id, { venue: "新馆", notes: "夹带信息" }),
    /原字段/u,
  );
  for (const notes of [old.notes, ""]) {
    const draft = f.draft(saved.id, { venue: "新馆", notes });
    const detail = editorialDetail(f.store, draft.id, f.current);
    assert.ok(
      detail.diff.some(
        (row) =>
          row.field === "notes" &&
          row.before === old.notes &&
          row.after === notes,
      ),
    );
    const refreshed = revisionForReload(detail, {
      baselineSha256: "b".repeat(64),
    });
    assert.ok(!Object.hasOwn(refreshed.patch, "notes"));
    assert.deepEqual(refreshed.evidence[0].supports, ["venue"]);
    const reloaded = revisionForReload(detail, {
      baselineSha256: detail.revision.baselineSha256,
    });
    assert.equal(reloaded.patch.notes, notes === "" ? "" : undefined);
    assert.equal(detail.revision.patch.notes, notes);
    const approved = f.action("review", draft, {
      decision: "approve",
      note: "原文已核对",
    });
    const sent = f.action("handoff", approved);
    const { candidate } = getEditorialHandoff(f.store, sent.id, f.current);
    const { event } = runtime.prepareEditorialCandidate(
      candidate,
      f.current,
      editorialTime,
    );
    assert.equal(apply(old, event, candidate.evidence).notes, notes);
    for (const rows of [[proof(1, ["venue"])], [bare(proof(1, ["venue"]))]])
      assert.throws(
        () => apply(old, event, rows),
        /missing_location_evidence_notes/u,
      );
  }
  const lengthy = { ...old, notes: " " + "合".repeat(2001) + "\n" };
  const rows = [proof(1, ["notes", "venue"])];
  assert.equal(
    prepare(lengthy, { venue: "新馆", notes: lengthy.notes }, rows).event.notes,
    lengthy.notes,
  );
  assert.throws(
    () => prepare(lengthy, { venue: "新馆", notes: "另".repeat(2001) }, rows),
    { status: 400 },
  );
});
test("普通反馈的本站查询、静态详情和锚点交叉核对，同名不混绑", async (t) => {
  const f = await edit(t, original);
  const other = { ...original, id: "e-other", city: "广州" };
  const events = [original, other];
  const target = (target, source = "") =>
    ordinaryEventTarget({ ...f.feedback, target, source }, events);
  const site = "https://chikaidol.cn/";
  const links = [
    "events.html?event=e-other",
    "events/e-other.html",
    "events.html#e-other",
    "events.html?event=e-%6fther",
  ];
  for (const link of links) {
    const source = site + link;
    assert.equal(target(original.id, source), undefined);
    assert.equal(target(original.title, source), other.id);
    assert.equal(target(link), other.id);
    const item = f.store.createFeedback(
      feedbackInput({
        kind: "event",
        target: original.id,
        details: "合成纠错",
        source,
        contact: "",
        website: "",
        consent: true,
        requestId: randomUUID(),
      }),
      "192.0.2.7",
      editorialTime,
    );
    assert.throws(() => f.draft(item.id, { address: "合成地址" }), {
      status: 409,
    });
  }
  assert.equal(target(original.title), undefined);
  const title = "合成 100% 演出";
  assert.equal(
    ordinaryEventTarget({ ...f.feedback, target: title, source: "" }, [
      { ...original, title },
    ]),
    original.id,
  );
  assert.equal(
    target(original.id, "https://example.org/events/e-other.html"),
    original.id,
  );
  for (const link of [
    "events.html?event=e-other&event=e-other",
    "events.html?event=e-other#" + original.id,
    "events/e-other.html?event=" + original.id,
  ])
    assert.equal(target("e-other", site + link), undefined);
});
test("缺城市的历史原馆仅允许不涉及新地点的更正", () => {
  const old = { ...original, city: null };
  const rows = [proof(1, ["title"])];
  const event = prepare(old, { title: "合成新标题" }, rows).event;
  assert.equal(apply(old, event, rows).venue, old.venue);
  assert.throws(
    () => apply(old, { ...event, venue: "其他馆" }, rows),
    /unknown_city_with_location/u,
  );
  assert.throws(
    () => apply(old, { ...event, address: "新门牌" }, rows),
    /unknown_city_with_location/u,
  );
});
