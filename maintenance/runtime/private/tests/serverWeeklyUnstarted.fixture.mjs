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
  const clock = "2027-01-01T02:35:00+08:00";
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
      assert.ok(paths[name]);
      return Buffer.from(JSON.stringify(paths[name]));
    },
    approval: await readFile(approval),
    async prepare(options) {
      assert.equal(options.runId, runId);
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
      assert.equal(options.expectedSlot, slot);
      assert.equal(options.budgetCredits, "auto");
      assert.equal(
        (await recovery.assertWeeklyRunRecovery(state, runId, digest)).cause,
        "legacy_seed_enoent",
      );
      console.log(options.live ? "LIVE_ONCE" : "DRY_FIRST");
      if (mode === "second") throw new Error("weekly_runtime_failed");
      if (!options.live)
        return {
          slotId: slot,
          status: "ready",
          requests: 0,
          pendingBatches: 1,
        };
      await mkdir(
        resolve(stage, "private/weekly-runtime/runs/weekly-plans", slot),
      );
      return {
        slotId: slot,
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
      await writeFile(
        price,
        JSON.stringify({ observedAt: new Date().toISOString() }),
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
        slotId: slot,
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
      /unstarted_original_invalid/,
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
  process.argv[2] = "health";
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
