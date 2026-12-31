import assert from "node:assert/strict";
import { test } from "node:test";
import { guardedGit, publicationGit } from "../server/gitPublicationCommand.ts";

const prefix = ["-c", "core.hooksPath=/dev/null"];
const read = [...prefix, "ls-remote", "origin", "refs/heads/main"];
const network =
  "Failed to connect to github.com port 443 after 99124 ms: Connection timed out";
const error = (text = network) => ({
  code: 128,
  stderr:
    "fatal: unable to access 'https://private.example/path': " + text + "\n",
});
async function run({
  args = read,
  errors = [error()],
  spent = 0,
  stop = false,
} = {}) {
  const times = [],
    logs = [];
  let checks = 0;
  const request = guardedGit(
    args,
    async (timeout) => {
      times.push(timeout);
      if (times.length <= errors.length) throw errors[times.length - 1];
      return "plain reference";
    },
    () => {
      checks++;
      if (stop) throw Error("maintenance_paused");
    },
    (x) => logs.push(x),
    () => (times.length ? spent : 0),
  );
  let value, problem;
  try {
    value = await request;
  } catch (e) {
    problem = e;
  }
  assert.doesNotMatch(
    JSON.stringify(logs),
    /private\.example|needle|heads\/main|https?:|path|github\.com/i,
  );
  return { times, logs, checks, value, problem };
}
test("一次纯主分支读取可从单一明确连接错误中恢复，原错误不写入日志", async () => {
  for (const code of [
    network,
    "Recv failure: Connection reset by peer",
    "Could not resolve host: github.com",
    "Connection timed out after 12897 milliseconds",
    "Operation timed out after 3500 milliseconds with 0 bytes received",
  ]) {
    const r = await run({ errors: [error(code)] });
    assert.deepEqual(r.times, [600000, 30000]);
    assert.equal(r.checks, 1);
    assert.equal(r.value, "plain reference");
    assert.equal(r.logs[0].retry, true);
    assert.equal(r.logs[0].gitOperation, "ls-remote");
  }
  const no = await run({ errors: [] });
  assert.deepEqual(no.logs, []);
  assert.equal(no.checks, 0);
});
test("任何写操作、本地检查或更换参数均不自动再执行", async () => {
  for (const args of [
    ["push", "origin", "HEAD:main"],
    ["fetch", "origin", "main"],
    ["commit"],
    ["add"],
    ["status"],
    ["branch"],
    ["rev-parse", "HEAD"],
    ["ls-files"],
    ["diff"],
    ["ls-remote", "other", "refs/heads/main"],
    ["ls-remote", "origin", "refs/heads/other"],
    ["ls-remote", "origin", "refs/heads/main", "extra"],
    ["needle"],
  ]) {
    const r = await run({ args: [...prefix, ...args] });
    assert.deepEqual(r.times, [600000]);
    assert.equal(r.checks, 0);
    assert.equal(r.logs[0].retry, false);
    assert.equal(r.problem.code, 128);
  }
});
test("权限、凭据、证书、未知错误、混合错误和被中断的命令保留原错", async () => {
  for (const bad of [
    new Error("needle"),
    error("SSL certificate problem: needle"),
    error("Authentication failed"),
    error("could not read Username"),
    error("The requested URL returned error: 403"),
    error("Permission denied"),
    error("needle"),
    error(network + "\nfatal: another reason"),
    error(network + "\n" + network),
    { ...error(), code: 1 },
    { ...error(), signal: "SIGTERM" },
    { ...error(), killed: true },
  ]) {
    const r = await run({ errors: [bad] });
    assert.deepEqual(r.times, [600000]);
    assert.equal(r.problem, bad);
    assert.equal(r.checks, 0);
    assert.equal(r.logs[0].retry, false);
  }
});
test("总时限、开关和只读重试次数均受约束", async () => {
  assert.deepEqual((await run({ spent: 599000 })).times, [600000]);
  assert.deepEqual((await run({ spent: 597000 })).times, [600000, 3000]);
  const stopped = await run({ stop: true });
  assert.deepEqual(stopped.times, [600000]);
  assert.equal(stopped.problem.message, "maintenance_paused");
  const both = await run({ errors: [error(), error()] });
  assert.equal(both.times.length, 2);
  assert.equal(both.checks, 1);
  assert.equal(both.logs[1].retry, false);
  assert.equal(both.problem.code, 128);
});

test("发布命令如实区分传输失败、暂停和开关失效，不伪报再次执行", async () => {
  for (const blocked of ["maintenance_paused", "maintenance_control_invalid"]) {
    let runs = 0;
    const logs = [];
    await assert.rejects(
      publicationGit(
        read,
        async () => {
          runs++;
          throw error("Recv failure: Connection reset by peer");
        },
        () => {
          throw new Error(blocked);
        },
        (row) => logs.push(row),
      ),
      { message: blocked },
    );
    assert.equal(runs, 1);
    assert.deepEqual(logs, [
      {
        gitOperation: "ls-remote",
        reason: "transport_reset",
        attempt: 1,
        retry: false,
        blocked,
      },
    ]);
  }
  await assert.rejects(
    publicationGit(
      read,
      async () => {
        throw new Error("maintenance_paused");
      },
      () => assert.fail(),
      () => {},
    ),
    { message: "publication_command_failed_git" },
  );
  const times = [0, 5000, 599999];
  const logs = [];
  await assert.rejects(
    publicationGit(
      read,
      async () => {
        throw error();
      },
      () => {},
      (row) => logs.push(row),
      () => times.shift(),
    ),
    { message: "publication_command_failed_git" },
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].retry, false);
});
