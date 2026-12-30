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
