import { register } from "node:module";
import {
  readFile,
  mkdir,
  rename,
  writeFile,
  utimes,
  unlink,
  rmdir,
} from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const runId = "weekly-2027-01-01";
const slot = "scheduled-2027-01-01";
// 子进程独享合成时钟。只替换固定主机路径、root 文件读取和网络边界，恢复与签收仍走真实实现。
export async function exercise(root, mode, site) {
  const stage = resolve(root, "stage");
  const state = resolve(root, "state");
  const folder = resolve(state, "runs", runId);
  const signed = resolve(state, "weekly-recoveries", runId);
  const approval = resolve(root, "approval.json");
  const price = resolve(stage, "private/provider-price/current.json");
  const original = Date;
  const rollover = mode.startsWith("rollover-");
  const selected = rollover ? "weekly-2027-02-01" : runId;
  const active = rollover ? "scheduled-2027-02-01" : slot;
  const clock = rollover
    ? mode === "rollover-early"
      ? "2027-02-01T01:59:59+08:00"
      : "2027-02-01T08:35:00+08:00"
    : "2027-01-01T02:35:00+08:00";
  globalThis.Date = class extends original {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
    static now() {
      return original.parse(clock);
    }
  };
  const head = "a".repeat(40);
  const paths = {
    "maintenance-control.json": {
      schemaVersion: "idol-maintenance-control-v1",
      mode: mode === "inspect" ? "paused" : "enabled",
    },
    "maintenance-monthly.json": {
      schemaVersion: "idol-maintenance-monthly-v1",
      monthlyBudgetCredits: mode === "zero" ? 0 : "balance",
      reserveCredits: 0,
    },
  };
  const prefix = "/etc/china-underground-idol/";
  globalThis.fixture = {
    read(filename) {
      assert.ok(filename.startsWith(prefix));
      const name = filename.slice(prefix.length);
      if (name === "maintenance-retry-" + runId + ".json") return this.approval;
      if (name === "maintenance-rollover-" + (this.reviewId ?? runId) + ".json")
        return this.rollover;
      assert.ok(paths[name]);
      return Buffer.from(JSON.stringify(paths[name]));
    },
    approval: await readFile(approval),
    rollover: rollover ? await readFile(resolve(root, "rollover.json")) : null,
    async prepare(options) {
      assert.equal(options.runId, selected);
      assert.equal(options.stageRoot.replace(/[\\/]$/u, ""), stage);
      if (options.inspectOnly) {
        if (mode === "git") throw new Error("publication_command_failed_git");
        if (options.expectedHead) assert.equal(options.expectedHead, head);
        console.log("HEAD_OK");
        return { changed: false, baseSha: head };
      }
      assert.equal(options.expectedHead, head);
      assert.equal(options.signed.path, "data/follower-observations.v2.json");
      console.log("SIGNED_OK");
      if (mode === "capacity") {
        await writeOnce(resolve(state, "publish/preparing.json"), {
          schemaVersion: "idol-publication-preparing-v1",
          runId,
          baseSha: head,
          repoRoot: options.repoRoot,
          recordedAt: new Date().toISOString(),
        });
        throw new Error("publication_capacity_bytes");
      }
      return { changed: true };
    },
    async run(options) {
      assert.equal(options.resumeSlot, undefined);
      assert.equal(options.expectedHead, head);
      assert.equal(options.expectedSlot, active);
      assert.equal(options.budgetCredits, "auto");
      if (rollover) {
        assert.equal(
          (await recovery.readWeeklyRunReceipt(state, runId)).status,
          "blocked",
        );
        await assert.rejects(readFile(resolve(signed, "request.json")), {
          code: "ENOENT",
        });
      } else
        assert.equal(
          (await recovery.assertWeeklyRunRecovery(state, runId, digest)).cause,
          "legacy_seed_enoent",
        );
      console.log(options.live ? "LIVE_ONCE" : "DRY_FIRST");
      if (mode === "second") throw new Error("weekly_runtime_failed");
      if (!options.live)
        return {
          slotId: active,
          status: "ready",
          requests: 0,
          pendingBatches: 1,
        };
      await mkdir(
        resolve(stage, "private/weekly-runtime/runs/weekly-plans", active),
      );
      await mkdir(
        resolve(
          stage,
          "private/weekly-runtime/runs/weekly-collections",
          active,
        ),
      );
      return {
        slotId: active,
        status: "complete",
        requests: 1,
        pendingBatches: 0,
        plan: {
          scope: { review: [] },
          monthly: { deferred: [], current: [], reserveCredits: 0 },
        },
        snapshot: { policy: { actualChargedCredits: 9, balanceAfter: 11 } },
      };
    },
    async price() {
      console.log("PRICE_ONCE");
      if (mode === "rollover-failure")
        throw new Error("weekly_price_login_required");
      const bytes = JSON.stringify({
        schemaVersion: "idol-weekly-provider-price-v1",
        observedAt: new Date().toISOString(),
      });
      await writeFile(price, bytes);
      if (rollover)
        await writeFile(
          resolve(
            price,
            "../observations/11111111-1111-1111-1111-111111111111.json",
          ),
          bytes,
        );
    },
    async apply() {
      const destination = resolve(stage, "private/weekly-application-v2");
      await rename(resolve(root, "ready"), destination);
      const output = resolve(stage, "site/data/follower-observations.v2.json");
      const beforeSha256 = sha256(await readFile(output));
      const after = await readFile(resolve(root, "output"));
      await writeFile(output, after);
      return {
        slotId: active,
        status: "complete",
        changed: true,
        publicWrites: 1,
        review: [],
        beforeSha256,
        outputSha256: sha256(after),
      };
    },
    async review() {
      const { persistMonthlyProfileReview } =
        await import("../server/monthlyProfiles.ts");
      return persistMonthlyProfileReview(
        state,
        JSON.parse(await readFile(resolve(root, "review.json"), "utf8")),
      );
    },
  };
  const stubs = {
    "publisher.ts":
      "export const preparePublication=globalThis.fixture.prepare;",
    "weeklyRuntime.ts":
      "export const runWeeklyRuntime=globalThis.fixture.run;export const weeklyFailureCode=()=>{throw Error('unexpected_adapter')};export const withWeeklyRuntimeInspection=weeklyFailureCode;",
    "weeklyProbe.ts":
      "export const refreshWeeklyPrice=globalThis.fixture.price;",
    "incident.ts":
      "export const sendMaintenanceIncident=async()=>({status:'blocked',code:'SYNTHETIC'});export const sendMaintenanceNotice=sendMaintenanceIncident;",
  };
  const overlays = {
    "weeklyRuntimeApplication.ts":
      "export const runWeeklyRuntimeApplication=globalThis.fixture.apply;",
    "monthlyProfiles.ts":
      "export const saveMonthlyProfileReview=globalThis.fixture.review;",
  };
  const controlFs = [
    "import path from 'node:path';",
    "export const readFileSync=file=>globalThis.fixture.read(file);",
    "export const lstatSync=file=>({uid:0,mode:0o600,nlink:1,size:256,isDirectory:()=>true,isSymbolicLink:()=>false,isFile:()=>path.extname(file)==='.json'});",
  ].join("\n");
  const loader = [
    "import { readFile } from 'node:fs/promises';",
    "import { stripTypeScriptTypes } from 'node:module';",
    "const root=" +
      JSON.stringify(root) +
      ", stage=" +
      JSON.stringify(stage) +
      ";",
    "const stubs=" +
      JSON.stringify(stubs) +
      ", overlays=" +
      JSON.stringify(overlays) +
      ";",
    "export async function resolve(name,c,next){",
    "if(name==='node:fs' && c.parentURL?.endsWith('/maintenanceControl.ts')) return {url:'data:text/javascript,'+encodeURIComponent(" +
      JSON.stringify(controlFs) +
      "),shortCircuit:true};",
    "if(name.startsWith('.') && c.parentURL?.startsWith('file:')){ const url=new URL(name,c.parentURL).href;",
    "if(url.startsWith(" +
      JSON.stringify(new URL("../../site/src/", import.meta.url).href) +
      "))return next(" +
      JSON.stringify(site) +
      "+url.split('/site/src/')[1],c);}",
    "return next(name,c);}",
    "export async function load(url,c,next){",
    "const name=url.split('/').at(-1);",
    "const module=source=>({format:'module',shortCircuit:true,source});",
    "if(stubs[name])return module(stubs[name]);",
    "if(overlays[name])return module('export * from '+JSON.stringify(url+'?real')+';'+overlays[name]);",
    "if(['runner.ts','weeklyScope.ts','inspectSchedule.ts'].includes(name)){",
    "let source=await readFile(new URL(url),'utf8');",
    "source=source.replaceAll('fileURLToPath(new URL(\"../../\", import.meta.url))',JSON.stringify(stage));",
    "source=source.replaceAll('/srv/china-underground-idol/maintenance',root.replaceAll('\\\\','/'));",
    "if(name!=='weeklyScope.ts' && !source.includes(root.replaceAll('\\\\','/')))throw Error('synthetic_root_missing');",
    "return module(stripTypeScriptTypes(source));}",
    "return next(url,c);}",
  ].join("\n");
  register(
    "data:text/javascript," + encodeURIComponent(loader),
    import.meta.url,
  );
  globalThis.fetch = async () => ({
    ok: true,
    text: async () => "a".repeat(64) + "  " + "b".repeat(1200),
  });
  const { writeOnce } = await import("../server/state.ts");
  const { sha256 } = await import("../src/sourceCapture.ts");
  const recovery = await import("../server/weeklyRunRecovery.ts");
  const digest = sha256(await readFile(resolve(folder, "receipt.json")));
  if (mode === "inspect") return import("../server/inspectSchedule.ts");
  if (mode === "guards") {
    const { selectWeeklyRunId, assertWeeklyApplicationReady } =
      await import("../server/weeklyPreflight.ts");
    const { isPriceReadFailure, approvedPriceRetry } =
      await import("../server/maintenanceControl.ts");
    const select = (now = new Date()) => selectWeeklyRunId(state, now);
    const request = () =>
      recovery.requestWeeklyRunRecovery(state, runId, digest, true);
    assert.equal(isPriceReadFailure("weekly_runtime_failed"), false);
    assert.equal(
      approvedPriceRetry(runId, "weekly_runtime_failed", digest),
      false,
    );
    assert.equal(await select(), runId);
    await assertWeeklyApplicationReady(stage, state);
    const raw = globalThis.fixture.approval;
    for (const change of [
      { schemaVersion: "idol-maintenance-price-retry-v1" },
      { runId: "weekly-2027-02-01" },
      { cause: "unknown" },
      { extra: true },
      { zeroCharge: false },
      { priceUnchanged: false },
      { attemptSha256: "1".repeat(64) },
      { receiptSha256: "1".repeat(64) },
    ]) {
      globalThis.fixture.approval = Buffer.from(
        JSON.stringify({ ...JSON.parse(raw), ...change }),
      );
      await assert.rejects(select(), /prior_weekly_server_run_failed/);
    }
    globalThis.fixture.approval = null;
    await assert.rejects(request(), /prior_weekly_server_run_failed/);
    globalThis.fixture.approval = raw;
    await assert.rejects(
      select(new Date("2027-02-01T02:30:00+08:00")),
      /monthly_rollover_unverified/,
    );
    await assert.rejects(
      recovery.requestWeeklyRunRecovery(state, runId, digest),
      /ineligible_original/,
    );
    await assert.rejects(
      recovery.requestWeeklyRunRecovery(state, runId, "2".repeat(64), true),
      /original_hash_mismatch/,
    );
    await exerciseGuards(root, select, request);
    await request();
    await assert.rejects(select(), /already_requested/);
    await assert.rejects(request(), /already_requested/);
    assert.equal(
      (await recovery.readWeeklyRunReceipt(state, runId)).status,
      "blocked",
    );
    await assert.rejects(
      assertWeeklyApplicationReady(stage, state),
      /already_requested/,
    );
    assert.ok(await readFile(resolve(signed, "request.json")));
    console.log("GUARDS_OK");
    return;
  }
  if (mode === "rollover-matrix") {
    console.log(
      "ROLLOVER_MATRIX " + JSON.stringify(await rolloverMatrix(stage, state)),
    );
    return;
  }
  if (mode === "rollover-following") {
    const { selectWeeklyRunId, assertWeeklyApplicationReady } =
      await import("../server/weeklyPreflight.ts");
    for (const date of ["2027-03-01", "2028-01-01"]) {
      const now = new Date(date + "T02:00:00+08:00");
      assert.equal(
        await selectWeeklyRunId(state, now, stage),
        "weekly-" + date,
      );
      await assertWeeklyApplicationReady(stage, state, now);
    }
    console.log("ROLLOVER_FOLLOWING_OK");
    return;
  }
  if (mode === "rollover-guards") {
    await rolloverGuards(stage, state, selected);
    console.log("ROLLOVER_GUARDS_OK");
    return;
  }
  process.argv[2] = mode === "rollover-service" ? "weekly" : "health";
  return import("../server/runner.ts");
}

async function exerciseGuards(root, select, request) {
  const runtime = resolve(root, "stage/private/weekly-runtime");
  const runs = resolve(runtime, "runs");
  const state = resolve(root, "state");
  const price = resolve(root, "stage/private/provider-price");
  const file = resolve(price, "current.json");
  const old = new Date("2026-09-15T00:00:00Z");
  const bytes = await readFile(file);
  const original = JSON.parse(
    await readFile(resolve(root, "approval.json"), "utf8"),
  );
  const { sha256, encode } = await import("../src/sourceCapture.ts");
  for (const [name, change] of [
    ["attempt", { startedAt: "2027-01-01T01:59:59+08:00" }],
    ["receipt", { monthly: { actualChargedCredits: 0 } }],
    ["receipt", { notices: [{}] }],
    ["receipt", { code: "weekly_price_timeout" }],
  ]) {
    const path = resolve(state, "runs", runId, name + ".json");
    const before = await readFile(path);
    const modified = encode({ ...JSON.parse(before), ...change });
    await writeFile(path, modified);
    await assert.rejects(select());
    globalThis.fixture.approval = Buffer.from(
      JSON.stringify({ ...original, [name + "Sha256"]: sha256(modified) }),
    );
    await assert.rejects(select());
    await writeFile(path, before);
    globalThis.fixture.approval = Buffer.from(JSON.stringify(original));
  }
  await utimes(file, new Date(), new Date());
  await assert.rejects(request(), /price_refreshed/);
  await utimes(file, old, old);
  const refreshed = resolve(
    price,
    "observations/11111111-1111-1111-1111-111111111111.json",
  );
  await writeFile(
    refreshed,
    JSON.stringify({
      ...JSON.parse(bytes),
      observedAt: new Date().toISOString(),
    }),
  );
  await utimes(refreshed, old, old);
  await assert.rejects(select(), /price_refreshed/);
  await unlink(refreshed);
  await writeFile(file, Buffer.concat([bytes, Buffer.from(" ")]));
  await utimes(file, old, old);
  await assert.rejects(select(), /price_unbound/);
  await writeFile(file, bytes);
  await utimes(file, old, old);
  for (const name of [
    "plans",
    "collections",
    "attempts",
    "responses",
    "receipts",
    "reconciliations",
  ]) {
    const suffix = ["plans", "collections"].includes(name)
      ? ""
      : "-" + "a".repeat(16);
    const child = resolve(runs, "weekly-" + name, slot + suffix);
    await mkdir(child);
    await assert.rejects(select(), /orphan_business_intent/);
    await rmdir(child);
  }
  // 手工槽的名称前缀可能排在 scheduled 之前，必须按日期判断。
  const manual = ["plans", "collections"].map((kind) =>
    resolve(runs, "weekly-" + kind, "manual-2027-01-01"),
  );
  for (const dir of manual) await mkdir(dir);
  await assert.rejects(select(), /orphan_business_intent/);
  for (const dir of manual) await rmdir(dir);
  const unresolved = resolve(
    runs,
    "weekly-attempts",
    "scheduled-2026-09-11-" + "a".repeat(16),
  );
  await mkdir(unresolved);
  await assert.rejects(select(), /orphan_business_intent/);
  await rmdir(unresolved);
  const { createPipelineStore } = await import("../src/pipelineStore.ts");
  const store = await createPipelineStore(runtime);
  const guard = Buffer.from(
    encode({
      schemaVersion: "idol-weekly-guard-v2",
      slotId: slot,
      checkedAt: new Date().toISOString(),
    }),
  );
  await store.withStoreLock("weekly", () =>
    store.commitRun(
      "weekly-guards",
      sha256(guard),
      { "guard.json": guard },
      { mode: "provider" },
    ),
  );
  await assert.rejects(request(), /orphan_business_intent/);
  await rename(
    resolve(runs, "weekly-guards", sha256(guard)),
    resolve(root, "rejected-guard"),
  );
  for (const path of [
    "state/publish/pending.json",
    "state/publish/preparing.json",
    "state/publish/.prepare.lock",
    "state/publish/capacity/" + runId,
    "state/monthly-profile-review/" + slot + ".json",
    "stage/private/weekly-runtime/.locks/weekly.lock.json",
    "stage/private/weekly-runtime/.staging/pending",
    "stage/private/weekly-runtime/.run-failures/pending",
    "stage/private/provider-price/.refresh.lock",
  ]) {
    const target = resolve(root, path);
    await mkdir(resolve(target, ".."), { recursive: true, mode: 0o700 });
    await writeFile(target, "{}");
    await assert.rejects(
      request(),
      /unstarted_pending|orphan_business_intent|price_pending/,
    );
    await unlink(target);
  }
  await assert.rejects(
    readFile(resolve(state, "weekly-recoveries", runId, "request.json")),
    { code: "ENOENT" },
  );
  assert.equal(await select(), runId);
}

async function rolloverGuards(stage, state, selected) {
  const { selectWeeklyRunId, assertWeeklyApplicationReady } =
    await import("../server/weeklyPreflight.ts");
  const { sha256, encode } = await import("../src/sourceCapture.ts");
  const select = (now = new Date()) => selectWeeklyRunId(state, now, stage);
  const check = () => assertWeeklyApplicationReady(stage, state);
  const fixture = globalThis.fixture;
  const review = JSON.parse(fixture.rollover);
  const bind = (changes) => {
    fixture.rollover = Buffer.from(encode({ ...review, ...changes }));
  };
  assert.equal(await select(), selected);
  await check();
  for (const date of ["2027-03-01", "2028-01-01"]) {
    const now = new Date(date + "T02:00:00+08:00");
    assert.equal(await select(now), "weekly-" + date);
    await assertWeeklyApplicationReady(stage, state, now);
  }
  for (const changes of [
    { schemaVersion: "idol-maintenance-unstarted-retry-v1" },
    { runId: selected },
    { code: "weekly_price_timeout" },
    { cause: "other" },
    { attemptSha256: "0".repeat(64) },
    { receiptSha256: "0".repeat(64) },
    { paidRequests: 1 },
    { paidRequests: null },
    { paidRequests: "0" },
    { actualChargedCredits: 1 },
    { actualChargedCredits: null },
    { actualChargedCredits: undefined },
    { reviewedBy: " " },
    { extra: true },
    { reviewedAt: "2027-01-01T02:00:03+08:00" },
    { reviewedAt: "2027-02-01T08:35:01+08:00" },
  ]) {
    bind(changes);
    await assert.rejects(select(), /monthly_rollover_unverified/);
  }
  await assert.rejects(check(), /monthly_rollover_unverified/);
  fixture.rollover = fixture.approval;
  await assert.rejects(select(), /monthly_rollover_unverified/);
  bind({});
  const earlier = resolve(state, "runs/weekly-2026-09-11");
  await mkdir(earlier);
  await assert.rejects(select(), /prior_weekly_server_run_incomplete/);
  await rmdir(earlier);
  const runs = resolve(stage, "private/weekly-runtime/runs");
  for (const kind of [
    "plans",
    "collections",
    "attempts",
    "responses",
    "receipts",
    "reconciliations",
  ]) {
    const key =
      slot +
      (["plans", "collections"].includes(kind) ? "" : "-" + "a".repeat(16));
    const target = resolve(runs, "weekly-" + kind, key);
    await mkdir(target);
    await assert.rejects(select(), /orphan_business_intent/);
    await rmdir(target);
  }
  const path = resolve(state, "runs", runId, "receipt.json");
  const before = await readFile(path);
  const price = encode({ ...JSON.parse(before), code: "weekly_price_timeout" });
  await writeFile(path, price);
  const sameMonth = fixture.approval;
  fixture.approval = Buffer.from(
    encode({
      schemaVersion: "idol-maintenance-price-retry-v1",
      runId,
      code: "weekly_price_timeout",
      receiptSha256: sha256(price),
    }),
  );
  const { requestWeeklyRunRecovery } =
    await import("../server/weeklyRunRecovery.ts");
  await assert.rejects(
    requestWeeklyRunRecovery(state, runId, sha256(price)),
    /monthly_price_retry_expired/,
  );
  fixture.approval = sameMonth;
  await assert.rejects(select(), /monthly_rollover_unverified/);
  bind({
    code: "weekly_price_timeout",
    cause: "price_read_failed",
    receiptSha256: sha256(price),
  });
  assert.equal(await select(), selected);
  await check();
  const altered = encode({
    ...JSON.parse(before),
    monthly: { actualChargedCredits: 0 },
  });
  await writeFile(path, altered);
  bind({ receiptSha256: sha256(altered) });
  await assert.rejects(select(), /unstarted_original_invalid/);
  await writeFile(path, before);
  bind({});
  const recovery = resolve(state, "weekly-recoveries", runId);
  await mkdir(recovery, { recursive: true });
  await assert.rejects(select(), /unstarted_pending/);
  const request = resolve(recovery, "request.json");
  await writeFile(
    request,
    encode({
      schemaVersion: "idol-weekly-run-recovery-request-v1",
      runId,
      originalAttemptSha256: review.attemptSha256,
      originalReceiptSha256: review.receiptSha256,
      requestedAt: "2027-01-01T02:15:00+08:00",
      cause: "legacy_seed_enoent",
    }),
  );
  await assert.rejects(select(), /already_requested/);
  await assert.rejects(check(), /already_requested/);
  await unlink(request);
  await rmdir(recovery);
  assert.equal(await select(), selected);
}

async function rolloverMatrix(stage, state) {
  const { selectWeeklyRunId, assertWeeklyApplicationReady } =
    await import("../server/weeklyPreflight.ts");
  const { sha256, encode } = await import("../src/sourceCapture.ts");
  const f = globalThis.fixture;
  const raw = f.rollover;
  const review = JSON.parse(raw);
  const outcomes = {};
  async function inspect(key, now = new Date()) {
    const results = [];
    for (const call of [
      () => selectWeeklyRunId(state, now, stage),
      () => assertWeeklyApplicationReady(stage, state, now),
    ]) {
      try {
        results.push((await call()) ?? "ready");
      } catch (err) {
        results.push(err.message);
      }
    }
    outcomes[key] = results;
  }
  for (const name of [
    "paidRequests",
    "actualChargedCredits",
    "\\u0070aidRequests",
    "actual\\u0043hargedCredits",
  ]) {
    f.rollover = Buffer.from(
      '{"' + name + '":1,' + raw.toString("utf8").slice(1),
    );
    await inspect(name);
  }
  f.rollover = raw;
  const march = new Date("2027-03-01T02:00:00+08:00");
  const orphan = resolve(state, "weekly-recoveries/weekly-2027-02-01");
  await mkdir(orphan, { recursive: true });
  await writeFile(resolve(orphan, "request.json"), "{}");
  await inspect("orphanRecovery", march);
  await unlink(resolve(orphan, "request.json"));
  await rmdir(orphan);
  const runs = resolve(stage, "private/weekly-runtime/runs");
  const feb = "scheduled-2027-02-01";
  const plan = resolve(runs, "weekly-plans", feb);
  const collection = resolve(runs, "weekly-collections", feb);
  await mkdir(plan);
  await inspect("unclosedFebruary", march);
  await mkdir(collection);
  await inspect("noFebruaryServer", march);
  await rename(resolve(state, "runs"), resolve(state, "saved-runs"));
  await inspect("missingRuns", march);
  await rename(resolve(state, "saved-runs"), resolve(state, "runs"));
  await rmdir(plan);
  await rmdir(collection);
  const application = resolve(stage, "private/weekly-application-v2/runs");
  for (const kind of ["weekly-application-plans", "weekly-applications"]) {
    const target = resolve(application, kind, slot);
    await mkdir(target, { recursive: true });
    await inspect(kind);
    await rmdir(target);
    await rmdir(resolve(application, kind));
  }
  await rmdir(application);
  await rmdir(resolve(application, ".."));
  const current = resolve(stage, "private/provider-price/current.json");
  const savedPrice = sha256(await readFile(current));
  await utimes(current, new Date(), new Date());
  await inspect("restoredPrice");
  assert.equal(sha256(await readFile(current)), savedPrice);
  const old = new Date("2026-09-15T00:00:00Z");
  await utimes(current, old, old);
  const original = resolve(state, "runs", runId);
  const beforeAttempt = await readFile(resolve(original, "attempt.json"));
  const beforeReceipt = await readFile(resolve(original, "receipt.json"));
  for (const [month, next] of [
    ["2027-01", "2027-02"],
    ["2027-12", "2028-01"],
  ]) {
    const id = "weekly-" + month + "-01";
    const folder = resolve(state, "runs", id);
    if (id !== runId) await rename(original, folder);
    f.reviewId = id;
    const attempt = encode({
      ...JSON.parse(beforeAttempt),
      runId: id,
      startedAt: month + "-31T23:59:50+08:00",
    });
    await writeFile(resolve(folder, "attempt.json"), attempt);
    for (const code of [
      "weekly_price_login_required",
      "weekly_price_timeout",
      "weekly_price_source_http_failure",
      "weekly_price_unavailable",
      "weekly_runtime_failed",
      "weekly_price_billing_changed",
    ]) {
      const receipt = encode({
        ...JSON.parse(beforeReceipt),
        runId: id,
        code,
        finishedAt: next + "-01T00:00:08+08:00",
      });
      await writeFile(resolve(folder, "receipt.json"), receipt);
      f.rollover = Buffer.from(
        encode({
          ...review,
          runId: id,
          attemptSha256: sha256(attempt),
          receiptSha256: sha256(receipt),
          code,
          cause:
            code === "weekly_runtime_failed"
              ? "legacy_seed_enoent"
              : "price_read_failed",
          reviewedAt: next + "-01T00:10:00+08:00",
        }),
      );
      await inspect(next + ":" + code, new Date(next + "-01T02:00:00+08:00"));
    }
    if (id !== runId) await rename(folder, original);
  }
  await writeFile(resolve(original, "attempt.json"), beforeAttempt);
  await writeFile(resolve(original, "receipt.json"), beforeReceipt);
  f.reviewId = runId;
  f.rollover = raw;
  await inspect("noFurtherTask", march);
  return outcomes;
}
