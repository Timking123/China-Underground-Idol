import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const NOW = "2027-02-06T08:00:00+08:00";
const DAILY = "shows-2027-02-05";
const WEEKLY = "weekly-2027-02-01";
const complete = (finishedAt = NOW) => ({
  schemaVersion: "idol-server-run-v1",
  runId: DAILY,
  status: "complete",
  finishedAt,
});

// 执行真实 health 入口，仅隔离文件、周更及网络边界；禁止触碰服务器状态或发送通知。
function runHealth({
  names = [],
  receipts,
  catchUp = false,
  disabled = false,
  failed = false,
  local = false,
  publishing = false,
  siteDown = false,
  invalidKey = false,
}) {
  const stubs = {
    "/server/maintenanceControl.ts": `
      export const readMaintenanceControl = () => ({ paused: false, code: 'maintenance_enabled' });
      export const assertMaintenanceEnabled = () => {};
      export const readMonthlyPolicy = () => {if(${!local || disabled}) throw new Error("monthly_budget_disabled")};
    `,
    "/server/state.ts": `
      const receipts = ${JSON.stringify(receipts)};
      export const privateDirectory = async () => {};
      export const listDirectories = async () => ${JSON.stringify([...names].sort())};
      export const readOptional = async (p) => {
        const path = p.replaceAll(String.fromCharCode(92), '/');
        if (path.includes('/publish/')) return ${publishing} ? {pending:true} : null;
        if(path.endsWith('/attempt.json'))return ${catchUp || disabled}?null:{pending:true};
        const name = path.match(/\\/runs\\/([^/]+)\\/receipt\\.json$/)?.[1];
        if (!name) throw new Error('unexpected_state_read');
        console.log('TEST_RECEIPT ' + name);
        return receipts[name] ?? null;
      };
      export const writeOnce = async (p,row) => {
        if(!${catchUp})throw new Error('unexpected_state_write');
        console.log("TEST_WRITE "+row.runId+" "+row.schemaVersion);
        if (${local} && row.status) console.log("TEST_SAVED "+JSON.stringify(row));
      };
      export const safeFailure = (error) => error.message;
    `,
    "/server/weeklyRunRecovery.ts": `
      export const readWeeklyRunReceipt = async (state, name) => {
        if (name !== '${WEEKLY}') throw new Error('unexpected_weekly_run');
        if (${local}) console.log("TEST_MONTH_RECEIPT");
        return ${JSON.stringify(local ? (receipts[WEEKLY] ?? null) : disabled ? null : complete())};
      };
      export const requestWeeklyRunRecovery = async () => { throw new Error('unexpected_recovery'); };
      export const completeWeeklyRunRecovery = async () => { throw new Error('unexpected_recovery'); };
    `,
    "/server/weeklyPreflight.ts": `
      export const selectWeeklyRunId = async () => { if(${failed})throw new Error('prior_weekly_server_run_failed'); return '${WEEKLY}'; };
      export const assertWeeklyApplicationReady = async () => { if (${!local}) throw new Error('unexpected_weekly_apply'); };
    `,
    "/server/daily.ts":
      'export const runDaily=async()=>{console.log("TEST_FREE_SHOWS");return {changed:false,sources:[{status:"complete"}],incidents:[]};};',
    "/server/publisher.ts":
      "export const preparePublication=async()=>({changed:false,baseSha:'a'.repeat(40)});",
    "/server/incident.ts": `
      export const sendMaintenanceNotice = async () => { throw new Error('unexpected_notice'); };
      export const sendMaintenanceIncident = async (incident) => {
        console.log('TEST_INCIDENT ' + JSON.stringify(incident));
        return { status: 'sent', code: 'DELIVERED' };
      };
    `,
  };
  if (local) {
    // 真实通知两层入口只接收空环境或无效占位值；业务、状态、网络均留在隔离器内。
    delete stubs["/server/incident.ts"];
    stubs["/server/daily.ts"] = `
      export const runDaily=async()=>{console.log("TEST_FREE_SHOWS");return {changed:false,sources:[{status:"complete"}],incidents:[{code:"aggregation_possible_duplicate"}]};};
    `;
    stubs["/src/weeklyRuntime.ts"] = `
      export const runWeeklyRuntime = async () => {throw new Error("unexpected_collection")};
      export const reconcileRecurringWeeklyBatch = runWeeklyRuntime;
    `;
    stubs["/server/weeklyProbe.ts"] =
      "export const refreshWeeklyPrice=async()=>{throw new Error('unexpected_probe')};";
    stubs["/server/weeklyCollection.ts"] = `
      export const collectWeeklyWithRecovery=async(slotId)=>{
        console.log("TEST_MONTH_COLLECTION");
        return {status:"complete",slotId,unspentBalance:0,plan:{monthly:{deferred:[],current:[],reserveCredits:0},scope:{review:[]}}};
      };
    `;
    stubs["/src/weeklyRuntimeApplication.ts"] = `
      export const runWeeklyRuntimeApplication=async({slotId})=>({status:"complete",changed:false,publicWrites:0,slotId,review:[]});
    `;
  }
  const loader = `
    const stubs = ${JSON.stringify(stubs)};
    export async function resolve(specifier, context, next) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const url = new URL(specifier, context.parentURL);
        const key = Object.keys(stubs).find((item) => url.pathname.endsWith('/private' + item));
        if (key) return { url: 'health-test:' + key, shortCircuit: true };
      }
      return next(specifier, context);
    }
    export async function load(url, context, next) {
      if (url.startsWith('health-test:')) return { format: 'module', source: stubs[url.slice(12)], shortCircuit: true };
      return next(url, context);
    }
  `;
  const script = `
    import { register } from 'node:module';
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), import.meta.url);
    const RealDate = Date;
    globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : ['${NOW}'])); } };
    globalThis.fetch = async (url) => {
      if (url !== 'https://chikaidol.cn/manifest.sha256') {console.log("TEST_EXTERNAL");throw new Error('network_forbidden');}
      console.log('TEST_MANIFEST');
      if(${siteDown}) return new Response("",{status:503});
      return new Response(('a'.repeat(64) + '  index.html\\n').repeat(20));
    };
    process.argv[2] = 'health';
    await import(${JSON.stringify(new URL("../server/runner.ts", import.meta.url).href)});
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      encoding: "utf8",
      timeout: 15000,
      env: invalidKey ? { SERVERCHAN_SENDKEY: "invalid" } : {},
    },
  );
  assert.equal(result.error, undefined);
  assert.doesNotMatch(result.stdout, /TEST_EXTERNAL/u);
  if (local) {
    assert.doesNotMatch(result.stdout, /DELIVERED|"notification":"sent"/u);
    return result;
  }
  if (failed) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /prior_weekly_server_run_failed/);
    assert.match(result.stdout, /TEST_MANIFEST/);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  if (catchUp) assert.doesNotMatch(result.stdout, /TEST_MANIFEST/);
  else assert.match(result.stdout, /TEST_MANIFEST/);
  assert.match(result.stdout, /"status":"complete"/);
  return {
    stdout: result.stdout,
    incidents: result.stdout
      .split("\n")
      .filter((line) => line.startsWith("TEST_INCIDENT "))
      .map((line) => JSON.parse(line.slice("TEST_INCIDENT ".length))),
  };
}

test("health 只选择完整日期运行目录，内部周演出意图和带后缀目录不会遮蔽成功回执", () => {
  const result = runHealth({
    names: [
      "shows-2027-01-29",
      DAILY,
      "daily-application-intents",
      "shows-2027-02-05-backup",
      WEEKLY,
    ],
    receipts: { [DAILY]: complete() },
  });
  assert.deepEqual(result.incidents, []);
  assert.match(result.stdout, new RegExp(`TEST_RECEIPT ${DAILY}`));
  assert.doesNotMatch(result.stdout, /TEST_RECEIPT .*?(?:intents|backup)/);
});

test("health 对月更也排除内部状态目录", () => {
  const result = runHealth({
    names: [DAILY, WEEKLY, "weekly-application-intents"],
    receipts: { [DAILY]: complete() },
  });
  assert.deepEqual(result.incidents, []);
});

test("health 仍提示已完成周演出的通知投递失败", () => {
  const result = runHealth({
    names: [DAILY, "daily-application-intents", WEEKLY],
    receipts: {
      [DAILY]: {
        ...complete(),
        notificationFailures: [{ code: "synthetic_failure" }],
      },
    },
  });
  assert.deepEqual(
    result.incidents.map(({ code, source }) => ({ code, source })),
    [{ code: "notification_pending", source: "shows" }],
  );
});

for (const [name, names, receipt] of [
  ["缺少当轮回执", [DAILY], null],
  ["本轮明确失败", [DAILY], { status: "blocked", finishedAt: NOW }],
  ["最新完成回执已过期", [DAILY], complete("2026-09-10T00:00:00+08:00")],
  ["只有内部目录", [], null],
]) {
  test(`health 仍告警真正的周演出异常：${name}`, () => {
    const result = runHealth({
      names: [...names, "daily-application-intents", WEEKLY],
      receipts: { [DAILY]: receipt },
    });
    assert.deepEqual(
      result.incidents.map(({ code, source }) => ({ code, source })),
      [{ code: "scheduled_run_missing", source: "shows" }],
    );
  });
}

test("health 不以旧成功回执掩盖最新日期运行缺少回执", () => {
  const result = runHealth({
    names: ["shows-2027-01-29", DAILY, WEEKLY],
    receipts: { "shows-2027-01-29": complete() },
  });
  assert.deepEqual(
    result.incidents.map(({ code, source }) => ({ code, source })),
    [{ code: "scheduled_run_missing", source: "shows" }],
  );
});

test("health 漏跑只补本周演出，运行意图和完成回执各一次", () => {
  const { stdout } = runHealth({ names: [], receipts: {}, catchUp: true });
  assert.equal(stdout.match(/TEST_FREE_SHOWS/gu).length, 1);
  assert.equal(stdout.match(/TEST_WRITE shows-2027-02-05/gu).length, 2);
  assert.match(stdout, /showMaintenance/u);
  assert.doesNotMatch(stdout, /weeklyMaintenance/u);
});
test("health 零预算保持站点检查且不写收费意图", () => {
  const { stdout } = runHealth({
    names: [DAILY],
    receipts: { [DAILY]: complete() },
    disabled: true,
  });
  assert.match(stdout, /"monthly":"disabled"/u);
  assert.doesNotMatch(stdout, /TEST_WRITE|TEST_FREE_SHOWS/u);
});

test("月度未结失败保留失败退出，仍独立探测站点", () => {
  runHealth({
    names: [DAILY],
    receipts: { [DAILY]: complete() },
    failed: true,
  });
});

test("无外推配置时以真实运行器的周、月回执检查补跑、去重与故障", async (t) => {
  function collect(receipts, runId, code) {
    const { status, stdout, stderr } = runHealth({
      local: true,
      catchUp: true,
      receipts,
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
      stdout
        .split(/\r?\n/u)
        .filter((line) => /^TEST_(?:WRITE|FREE|MONTH_COLLECTION)/u.test(line)),
      [
        "TEST_WRITE " + runId + " idol-server-attempt-v1",
        runId === DAILY ? "TEST_FREE_SHOWS" : "TEST_MONTH_COLLECTION",
        "TEST_WRITE " + runId + " idol-server-run-v1",
      ],
    );
    const receipt = JSON.parse(
      stdout
        .split(/\r?\n/u)
        .find((line) => line.startsWith("TEST_SAVED "))
        .slice(11),
    );
    assert.equal(receipt.status, "complete");
    assert.deepEqual(receipt.notificationFailures, [
      { code, status: "blocked", notificationCode: "SEND_KEY_MISSING" },
    ]);
    assert.deepEqual(receipt.notices, receipt.notificationFailures);
    return { receipt, stdout };
  }
  const review = "aggregation_possible_duplicate",
    balance = "monthly_balance_exhausted";
  const show = collect({}, DAILY, review).receipt;
  const month = collect({ [DAILY]: complete() }, WEEKLY, balance).receipt;
  const done = { [DAILY]: show, [WEEKLY]: month };
  await t.test("周演出有待审，仅补月度，保留余额告警", () => {
    const { stdout } = collect({ [DAILY]: show }, WEEKLY, balance);
    assert.match(stdout, /"localOnly":true.*\nTEST_MONTH_RECEIPT/u);
  });
  await t.test("月度有余额告警，仅补周演出，不重查月度", () => {
    assert.doesNotMatch(
      collect({ [WEEKLY]: month }, DAILY, review).stdout,
      /TEST_MONTH/u,
    );
  });
  await t.test("均已完成，只记录本地提醒并探测站点", () => {
    const { status, stdout, stderr } = runHealth({
      local: true,
      receipts: done,
    });
    assert.equal(status, 0, stderr);
    assert.equal(stdout.match(/"localOnly":true/gu)?.length, 2);
    assert.match(stdout, /TEST_MANIFEST/u);
    assert.doesNotMatch(stdout, /TEST_WRITE|TEST_FREE|TEST_MONTH_COLLECTION/u);
  });
  await t.test("月度预算关闭保持原策略", () => {
    const { status, stdout, stderr } = runHealth({
      local: true,
      disabled: true,
      receipts: { [DAILY]: show },
    });
    assert.equal(status, 0, stderr);
    assert.match(stdout, /"monthly":"disabled"/u);
    assert.doesNotMatch(stdout, /TEST_WRITE|TEST_MONTH_COLLECTION/u);
  });
  const failure = {
    code: "other",
    status: "blocked",
    notificationCode: "FETCH_FAILED",
  };
  for (const [name, receipts, options, code] of [
    ["周演出在途", { [WEEKLY]: month }, {}, "scheduled_run_missing"],
    [
      "周演出失败",
      { ...done, [DAILY]: { ...show, status: "blocked" } },
      {},
      "scheduled_run_missing",
    ],
    [
      "周演出回执错槽",
      { ...done, [DAILY]: { ...show, runId: WEEKLY } },
      {},
      "scheduled_run_missing",
    ],
    ["月度在途", { [DAILY]: show }, {}, "scheduled_run_missing"],
    ["月度前次失败", done, { failed: true }, "prior_weekly_server_run_failed"],
    ["发布未决", done, { publishing: true }, "publication_unconfirmed"],
    ["站点不可用", done, { siteDown: true }, "public_site_unavailable"],
    [
      "通知回执不全",
      { ...done, [DAILY]: { ...show, notices: [] } },
      {},
      "notification_pending",
    ],
    [
      "业务结果缺失",
      { ...done, [DAILY]: { ...show, result: null } },
      {},
      "notification_pending",
    ],
    [
      "混有投递事故",
      {
        ...done,
        [WEEKLY]: {
          ...month,
          notices: [...month.notices, failure],
          notificationFailures: [...month.notificationFailures, failure],
        },
      },
      {},
      "notification_pending",
    ],
    ["已配无效外推", done, { invalidKey: true }, "notification_pending"],
  ]) {
    await t.test(name + "仍阻塞且记录首因", () => {
      const { status, stdout, stderr } = runHealth({
        local: true,
        receipts,
        ...options,
      });
      assert.equal(status, 1, stderr);
      assert.match(stderr, new RegExp(code, "u"));
      assert.match(stdout, /TEST_MANIFEST/u);
      assert.doesNotMatch(
        stdout,
        /TEST_WRITE|TEST_FREE|TEST_MONTH_COLLECTION/u,
      );
    });
  }
});
