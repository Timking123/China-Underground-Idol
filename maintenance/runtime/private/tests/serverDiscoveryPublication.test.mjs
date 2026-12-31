import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import test from "node:test";
import { archiveImport } from "../src/pipeline.ts";
import { createPipelineStore } from "../src/pipelineStore.ts";
import { captureBrowserProof, encode, sha256 } from "../src/sourceCapture.ts";
import {
  registrySource,
  validateSourceRegistry,
} from "../src/sourceRegistry.ts";
import { runDiscoveryBootstrap } from "../server/discoveryBootstrap.ts";
import { prepareDiscoveryPublication } from "../server/discoveryPublication.ts";
import { resumePublication } from "../server/publicationCapacity.ts";
import { consumePublication } from "../server/publicationReceipt.ts";
import {
  createPublicationPreparer,
  PUBLIC_FILES,
} from "../server/publisher.ts";

const head = "a".repeat(40),
  next = "b".repeat(40);
const events = "data/events.v1.json",
  followers = "data/follower-observations.v2.json";
const runId = "server-discovery-bootstrap-2027-01-01";
const instant = new Date("2026-12-31T16:40:00.000Z");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
async function put(file, bytes) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, bytes);
}

// 实际导入、补录及签收。只有公开格式的合成样例，不访问会话和来源网站。
async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: instant });
  const base = await mkdtemp(resolve(tmpdir(), "discovery-publish-"));
  t.after(async () => {
    assert.equal(dirname(base), resolve(tmpdir()));
    assert.ok(basename(base).startsWith("discovery-publish-"));
    await rm(base, { recursive: true, force: true });
  });
  const stageRoot = resolve(base, "stage"),
    stateRoot = resolve(base, "maintenance/state"),
    repoRoot = resolve(base, "maintenance/repo");
  const roots = { stageRoot, stateRoot, repoRoot, runId };
  const registry = validateSourceRegistry(
    await json(new URL("../sources.v1.json", import.meta.url)),
  );
  const source = registrySource(registry, "weibo-board");
  const text = "正文开始\n2027年\n1/2 上海 合成演出 微博正文\n正文结束";
  const proof = {
    schemaVersion: "public-browser-source-v1",
    sourceUrl: source.pinnedUrls[0],
    capturedAt: "2026-12-31T16:39:00.000Z",
    captureMethod: "public-browser-visible-article",
    text,
    textSha256: sha256(text),
    links: [
      {
        text: "微博正文",
        href: "https://weibo.com/7716940453/5340601463603690",
      },
    ],
  };
  const bytes = Buffer.from(encode(proof));
  const capture = captureBrowserProof(
    proof,
    bytes,
    source,
    { start: "正文开始", end: "正文结束", complete: true },
    instant,
  );
  const input = {
    schemaVersion: "idol-capture-import-v1",
    captures: [capture],
    proofs: [
      {
        captureId: capture.captureId,
        sha256: sha256(bytes),
        bytesBase64: bytes.toString("base64"),
      },
    ],
    snapshots: [],
    mappings: [],
  };
  const original = encode({
    schemaVersion: "idol-events-v1",
    coverage: "partial",
    updatedAt: "2026-12-31T15:00:00.000Z",
    events: [],
  });
  const tracked = [
    events,
    followers,
    "data/event-verifications.v1.json",
    "data/feed-state.v1.json",
    "data/updates.v1.json",
  ];
  await put(resolve(stageRoot, "private/sources.v1.json"), encode(registry));
  await put(
    resolve(stageRoot, "site/data.js"),
    'window.IDOL_MAP_DATA = {"groups":[]};\n',
  );
  for (const name of tracked) {
    const value = name === events ? original : "unchanged\n";
    await put(resolve(repoRoot, name), value);
    await put(resolve(stageRoot, "site", name), value);
  }
  const store = await createPipelineStore(resolve(stageRoot, "private/store"));
  await archiveImport(
    store,
    Buffer.from(encode(input)),
    registry,
    "fixture-current-board",
    instant,
  );
  const weekly = resolve(stateRoot, "runs/shows-2027-01-01/receipt.json");
  await put(weekly, "既有周演出回执原件\n");
  const result = await runDiscoveryBootstrap({ stageRoot, stateRoot });
  assert.equal(result.runId, runId);
  assert.equal(result.requests, 0);
  assert.equal(result.discovery.created, 1, JSON.stringify(result.reviews));
  const applied = resolve(stateRoot, "daily/applied", runId + ".json");
  const approval = sha256(await readFile(applied));
  const published = resolve(stateRoot, "publish/pending.json");
  const ticket = resolve(stateRoot, "publish/capacity", runId, "blocked.json");
  const receipt = resolve(stateRoot, "runs", runId, "receipt.json");
  const calls = [];
  // 只替代外部命令、站点基线和预览，运行真实单文件白名单、准备守卫、容量和消费。
  const prepare = (overflow = false) => {
    let committed = false;
    return createPublicationPreparer({
      base,
      assertEnabled: () => {},
      now: () => new Date(),
      deriveFeeds: async () => {
        calls.push("feed");
        return [];
      },
      baseline: async () => ({
        previous: "releases/old",
        previousManifestSha256: "c".repeat(64),
        configSha256: "d".repeat(64),
      }),
      browser: async () => {
        calls.push("browser");
      },
      command: async (file, raw) => {
        if (file === "npm") {
          if (overflow) throw new Error("publication_capacity_entries");
          const root = resolve(repoRoot, ".build/site");
          const lines = [];
          for (const name of PUBLIC_FILES) {
            const value =
              name === "assets/public-artifacts.v1.json"
                ? encode({
                    schemaVersion: "idol-public-artifacts-v1",
                    files: [],
                  })
                : "fixture";
            await put(resolve(root, name), value);
            lines.push(sha256(value) + "  " + name);
          }
          await put(resolve(root, "manifest.sha256"), lines.join("\n") + "\n");
          return "";
        }
        assert.equal(file, "git");
        const args = raw.slice(2);
        const cmd = args[0];
        calls.push(cmd);
        if (cmd === "branch") return "main";
        if (cmd === "rev-parse") return committed ? next : head;
        if (cmd === "ls-files")
          return args.includes("--others") ? "" : tracked.join("\0") + "\0";
        if (cmd === "diff") return args.includes("-z") ? events + "\0" : "";
        if (cmd === "commit") committed = true;
        if (cmd === "ls-remote") return next + "\trefs/heads/main";
        assert.ok(["status", "commit", "push", "fetch", "add"].includes(cmd));
        return "";
      },
    });
  };
  return {
    base,
    roots,
    store,
    capture,
    original,
    weekly,
    applied,
    approval,
    published,
    ticket,
    receipt,
    calls,
    prepare,
  };
}

test("补录签收拒绝异日、仿冒、未核准、未签收、未决、原件漂移和混杂差量", async (t) => {
  const f = await fixture(t);
  const { stageRoot, stateRoot } = f.roots;
  const prepare = f.prepare();
  const start = () =>
    prepareDiscoveryPublication(f.roots, f.approval, head, prepare);
  for (const other of [
    runId + "-1",
    runId.replace("01-01", "01-02"),
    "shows-2027-01-01",
    "weekly-2027-01-01",
  ]) {
    await assert.rejects(
      prepareDiscoveryPublication(
        { ...f.roots, runId: other },
        f.approval,
        head,
        prepare,
      ),
      /day_mismatch/u,
    );
  }
  await assert.rejects(
    prepareDiscoveryPublication(f.roots, "0".repeat(64), head, prepare),
    /not_approved/u,
  );
  await assert.rejects(
    prepareDiscoveryPublication(f.roots, f.approval, "", prepare),
    /approval_required/u,
  );
  const output = resolve(stageRoot, "site", events);
  const appliedBytes = await readFile(f.applied);
  await rm(f.applied);
  await assert.rejects(start(), /applied_missing/u);
  await writeFile(f.applied, appliedBytes);
  const supplement = resolve(stageRoot, "site/data/nation-reviewed.v1.json");
  await put(supplement, "{}");
  await assert.rejects(start(), /application_mismatch/u);
  await rm(supplement);
  const signed = {
    runId,
    path: events,
    beforeSha256: sha256(f.original),
    afterSha256: sha256(await readFile(output)),
  };
  await assert.rejects(
    prepare({ ...f.roots, expectedHead: head, signed }),
    /attempt_mismatch/u,
  );
  const result = resolve(
    stateRoot,
    "discovery-bootstrap/2027-01-01/result.json",
  );
  const archive = resolve(
    stageRoot,
    "private/store/runs/activities",
    runId,
    "files/proofs",
    f.capture.captureId + ".json",
  );
  const application = resolve(
    stageRoot,
    "private/store/runs/applications",
    (await json(f.applied)).applicationId,
    "complete.json",
  );
  for (const [target, replacement, reason] of [
    [
      result,
      encode({ ...(await json(result)), pendingIntentIds: ["unfinished"] }),
      /result_mismatch/u,
    ],
    [
      result,
      encode({ ...(await json(result)), changed: false }),
      /result_mismatch/u,
    ],
    [archive, "{}", /archive_mismatch/u],
    [application, "{}", /application_mismatch/u],
    [output, "{}", /application_mismatch/u],
  ]) {
    const bytes = await readFile(target);
    await writeFile(target, replacement);
    await assert.rejects(start(), reason);
    await writeFile(target, bytes);
  }
  await put(resolve(stageRoot, "site", followers), "other change");
  await assert.rejects(start(), /publication_unsigned_change/u);
  assert.equal((await json(f.receipt)).status, "blocked");
  assert.equal(f.calls.includes("fetch"), false);
  assert.equal(await readFile(f.weekly, "utf8"), "既有周演出回执原件\n");
});

for (const overflow of [false, true]) {
  test(
    overflow
      ? "已签收补录容量延后，仅恢复同日原签收，root 核销后闭合"
      : "正常补录只发布单一活动差量，已核销不可重放",
    async (t) => {
      const f = await fixture(t);
      const { repoRoot, stateRoot, stageRoot } = f.roots;
      const start = () =>
        prepareDiscoveryPublication(
          f.roots,
          f.approval,
          head,
          f.prepare(overflow),
        );
      let prepared;
      if (overflow) {
        await assert.rejects(start(), /publication_capacity_entries/u);
        await assert.rejects(readFile(f.receipt), { code: "ENOENT" });
        const bytes = await readFile(f.ticket);
        const original = JSON.parse(bytes);
        const resume = () =>
          resumePublication(f.roots, sha256(bytes), head, f.prepare());
        assert.equal(original.signed.path, events);
        await put(resolve(repoRoot, events), f.original);
        const bad = encode({
          ...original,
          signed: { ...original.signed, path: followers },
        });
        await writeFile(f.ticket, bad);
        await assert.rejects(
          resumePublication(f.roots, sha256(bad), head, f.prepare()),
          /discovery_ticket/u,
        );
        await writeFile(f.ticket, bytes);
        const saved = await readFile(f.applied);
        await writeFile(f.applied, "{}");
        await assert.rejects(resume(), /not_approved/u);
        await writeFile(f.applied, saved);
        t.mock.timers.setTime(instant.getTime() + 86400000);
        await assert.rejects(resume(), /day_mismatch/u);
        t.mock.timers.setTime(instant.getTime());
        assert.equal(f.calls.includes("push"), false);
        prepared = await resume();
        // 首次续发已移除 preparing，第二次在核查该守卫时即被拒绝。
        await assert.rejects(resume(), /publication_capacity_missing_record/u);
        await assert.rejects(readFile(f.receipt), { code: "ENOENT" });
      } else {
        prepared = await start();
        assert.equal((await json(f.receipt)).status, "complete");
      }
      assert.equal(prepared.status, "awaiting_publication");
      assert.equal(f.calls.filter((c) => c === "push").length, 1);
      assert.ok(
        f.calls.indexOf("feed") < f.calls.indexOf("browser") &&
          f.calls.indexOf("browser") < f.calls.indexOf("push"),
      );
      const request = await json(f.published);
      assert.equal(request.runId, runId);
      const root = resolve(f.base, "maintenance-receipts");
      const consume = () => consumePublication(stateRoot, root, () => {});
      await assert.rejects(consume(), /publication_not_confirmed/u);
      await put(
        resolve(root, request.release + ".json"),
        encode({
          schemaVersion: "idol-publication-receipt-v1",
          status: "published",
          runId,
          newSha: request.newSha,
          manifestSha256: request.manifestSha256,
          requestSha256: sha256(await readFile(f.published)),
        }),
      );
      assert.equal((await consume()).status, "published");
      assert.equal((await consume()).status, "noop");
      assert.equal((await json(f.receipt)).result.approvedSha256, f.approval);
      await assert.rejects(start(), /already_attempted/u);
      assert.equal(
        (await runDiscoveryBootstrap({ stageRoot, stateRoot })).reused,
        true,
      );
      assert.equal((await f.store.listRuns("applications")).length, 1);
      assert.equal(await readFile(f.weekly, "utf8"), "既有周演出回执原件\n");
    },
  );
}
