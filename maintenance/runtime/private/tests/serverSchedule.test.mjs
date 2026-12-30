import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileMonth, showWeek } from "../server/schedule.ts";
import { readMonthlyPolicy } from "../server/maintenanceControl.ts";
import { weeklySlot } from "../src/weeklyScope.ts";

test("上海周五换周，月初两点才到期，跨年和闰日以真实月长闭槽", () => {
  assert.equal(showWeek(new Date("2026-12-31T15:59:59Z")), "2026-12-25");
  assert.equal(showWeek(new Date("2026-12-31T16:00:00Z")), "2027-01-01");
  assert.equal(profileMonth(new Date("2027-01-31T17:59:59Z")).due, false);
  assert.equal(profileMonth(new Date("2027-01-31T18:00:00Z")).due, true);
  for (const [at, slot, close] of [
    ["2026-12-31T15:59:59Z", "2026-12-25", "2026-12-31T16:00:00.000Z"],
    ["2026-12-31T16:00:00Z", "2027-01-01", "2027-01-31T16:00:00.000Z"],
    ["2027-02-26T17:00:00Z", "2027-02-01", "2027-02-28T16:00:00.000Z"],
    ["2028-02-29T15:59:59Z", "2028-02-01", "2028-02-29T16:00:00.000Z"],
    ["2028-02-29T16:00:00Z", "2028-03-01", "2028-03-31T16:00:00.000Z"],
  ]) {
    const value = weeklySlot("scheduled", new Date(at));
    assert.equal(value.date, slot);
    assert.equal(value.closesAt, close);
  }
});

test("独立额度开关拒绝缺失、坏格式、零额度和充值字段", async () => {
  const file = join(
    await mkdtemp(join(tmpdir(), "monthly-policy-")),
    "policy.json",
  );
  const policy = {
    schemaVersion: "idol-maintenance-monthly-v1",
    monthlyBudgetCredits: "balance",
    reserveCredits: 0,
  };
  assert.throws(() => readMonthlyPolicy(file), /monthly_policy_invalid/);
  for (const patch of [
    { reserveCredits: -1 },
    { monthlyBudgetCredits: "auto" },
    { recharge: true },
    { monthlyBudgetCredits: 1.5 },
  ]) {
    await writeFile(file, JSON.stringify({ ...policy, ...patch }));
    assert.throws(() => readMonthlyPolicy(file), /monthly_policy_invalid/);
  }
  if (process.platform === "win32") {
    await writeFile(
      file,
      JSON.stringify({ ...policy, monthlyBudgetCredits: 0 }),
    );
    assert.throws(() => readMonthlyPolicy(file), /monthly_budget_disabled/);
    await writeFile(file, JSON.stringify(policy));
    assert.deepEqual(readMonthlyPolicy(file), {
      monthlyBudgetCredits: "balance",
      reserveCredits: 0,
    });
  }
});

test("交接只认可指定旧末槽与前后两份摘要，不能授权覆盖新月槽", async () => {
  const { matchesApprovedBaseline } =
    await import("../server/maintenanceControl.ts");
  const file = join(
    await mkdtemp(join(tmpdir(), "schedule-approval-")),
    "approval.json",
  );
  const priorSlot = "scheduled-2026-09-18",
    priorOutput = "a".repeat(64),
    nextInput = "b".repeat(64);
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: "idol-maintenance-baseline-v1",
      priorSlot,
      priorOutput,
      nextInput,
    }),
  );
  if (process.platform === "win32")
    assert.equal(
      matchesApprovedBaseline(priorSlot, priorOutput, nextInput, file),
      true,
    );
  assert.equal(
    matchesApprovedBaseline(priorSlot, priorOutput, "c".repeat(64), file),
    false,
  );
  assert.equal(
    matchesApprovedBaseline(
      "scheduled-2027-01-01",
      priorOutput,
      nextInput,
      file,
    ),
    false,
  );
});

test("只有已审只读价格故障可恢复，未知实扣、价差和旧摘要均被隔离", async () => {
  const { approvedPriceRetry } =
    await import("../server/maintenanceControl.ts");
  const file = join(
    await mkdtemp(join(tmpdir(), "schedule-price-")),
    "approval.json",
  );
  const runId = "weekly-2027-01-01",
    receiptSha256 = "a".repeat(64);
  for (const code of [
    "weekly_price_source_http_failure",
    "weekly_price_billing_changed",
    "weekly_uncertain_attempt",
    "maintenance_failure",
  ]) {
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: "idol-maintenance-price-retry-v1",
        runId,
        receiptSha256,
        code,
      }),
    );
    if (
      process.platform === "win32" ||
      code !== "weekly_price_source_http_failure"
    )
      assert.equal(
        approvedPriceRetry(runId, code, receiptSha256, file),
        code === "weekly_price_source_http_failure",
      );
    assert.equal(approvedPriceRetry(runId, code, "b".repeat(64), file), false);
  }
});

test("新增团体仅接受已复核的数字主页，重复归属隔离，归档不增加新坐标", async () => {
  const {
    directoryFollowerUid,
    scopedFollowerBaselineSources,
    overlayCombinedFollowerObservations,
  } = await import("../../site/src/catalog/scopedFollowerObservations.ts");
  const { latestFollowerBaseline } =
    await import("../../site/src/catalog/followerObservations.ts");
  const now = new Date("2027-01-09T08:00:00Z");
  const group = {
    id: "g491",
    directoryOnly: true,
    profileUrl: "https://weibo.com/u/8000012345",
    regionalEvidence: [{ observedAt: "2026-12-26T00:00:00Z" }],
    profileObservedAt: "2026-12-26T00:00:00Z",
    followersValue: 300,
  };
  const uid = directoryFollowerUid(group);
  assert.equal(uid, "8000012345");
  for (const patch of [
    { retiredAccount: true },
    { weiboUid: "9000012345" },
    { profileUrl: "https://weibo.com/name" },
    { regionalEvidence: [] },
  ]) {
    assert.equal(directoryFollowerUid({ ...group, ...patch }), null);
  }
  assert.equal(
    latestFollowerBaseline(scopedFollowerBaselineSources(group), now).conflict,
    false,
  );
  const record = {
    groupId: group.id,
    uid,
    followersValue: 320,
    followersDisplay: "320",
    followersApproximate: false,
    followersObservedAt: now.toISOString(),
    sourceUrl: group.profileUrl,
    slotId: "scheduled-2027-01-08",
    identityGate: "reviewed_directory",
    entityKind: "团体账号",
    scopeNote: null,
    responseSha256: "a".repeat(64),
  };
  const scoped = {
    schemaVersion: "idol-follower-observations-v2",
    updatedAt: now.toISOString(),
    records: [record],
  };
  assert.equal(
    overlayCombinedFollowerObservations([group], undefined, scoped, now)[0]
      .followersValue,
    320,
  );
  assert.throws(
    () =>
      overlayCombinedFollowerObservations(
        [group, { ...group, id: "g492" }],
        undefined,
        scoped,
        now,
      ),
    /identity_mismatch/,
  );
  assert.deepEqual(
    overlayCombinedFollowerObservations([], undefined, scoped, now, "archive"),
    [],
  );
});

test("暂停检查遇到非法配置失败退出，合法零预算仍核验账本", () => {
  for (const code of ["monthly_policy_invalid", "monthly_budget_disabled"]) {
    const stubs = {
      "maintenanceControl.ts":
        "export const readMaintenanceControl=()=>({code:'maintenance_paused'});export const readMonthlyPolicy=()=>{throw Error('" +
        code +
        "')};",
      "weeklyPreflight.ts":
        "export const selectWeeklyRunId=async()=>'weekly-2027-01-01';export const assertWeeklyApplicationReady=async()=>{};",
      "state.ts":
        "export const readOptional=async()=>null;export const safeFailure=e=>e.message;",
      "node:fs/promises":
        "export const lstat=async()=>{throw Object.assign(Error('missing'),{code:'ENOENT'})};export const readFile=async()=>Buffer.from('synthetic');",
    };
    const loader = [
      "const stubs=" + JSON.stringify(stubs) + ";",
      "export async function resolve(name,c,next){",
      "const key=Object.keys(stubs).find(k=>name.endsWith(k));",
      "if(c.parentURL?.endsWith('/inspectSchedule.ts') && key)return {url:'data:text/javascript,'+encodeURIComponent(stubs[key]),shortCircuit:true};",
      "return next(name,c);}",
    ].join("\n");
    const script = [
      "import { register } from 'node:module';",
      "register('data:text/javascript,'+encodeURIComponent(" +
        JSON.stringify(loader) +
        "),import.meta.url);",
      "await import(" +
        JSON.stringify(
          new URL("../server/inspectSchedule.ts", import.meta.url).href,
        ) +
        ");",
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 15000 },
    );
    assert.equal(
      result.status,
      code === "monthly_policy_invalid" ? 1 : 0,
      result.stderr,
    );
    assert.ok((result.stdout + result.stderr).includes(code));
    assert.equal(
      result.stdout.includes("application_ledger_verified"),
      code === "monthly_budget_disabled",
    );
  }
});
