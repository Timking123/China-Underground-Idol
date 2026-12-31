import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  unlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  deferPublication,
  publicationCapacityCode,
  resumePublication,
} from "../server/publicationCapacity.ts";
import { consumePublication } from "../server/publicationReceipt.ts";
import { writeOnce, readOptional } from "../server/state.ts";
import {
  createPublicationPreparer,
  inspectPublicationCandidate,
  PUBLIC_FILES,
  CONSOLE_ONLY_FILES,
} from "../server/publisher.ts";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const INPUT = "data/events.v1.json";
const FOLLOWERS = "data/follower-observations.v2.json";
const FEEDS = [
  "data/event-verifications.v1.json",
  "data/feed-state.v1.json",
  "data/updates.v1.json",
];
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const text = (item) => JSON.stringify(item, null, 2) + "\n";
async function put(root, name, value) {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, value);
}
async function candidate(root) {
  const entries = [];
  for (const name of [...PUBLIC_FILES].sort()) {
    const value =
      name === "assets/public-artifacts.v1.json"
        ? JSON.stringify({
            schemaVersion: "idol-public-artifacts-v1",
            files: [],
          })
        : `synthetic:${name}\n`;
    await put(root, name, value);
    entries.push(`${hash(value)}  ${name}`);
  }
  await put(root, "manifest.sha256", `${entries.join("\n")}\n`);
}
async function fixture(t, overrides = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "idol-publisher-"));
  t.after(async () => {
    assert.equal(path.dirname(base), os.tmpdir());
    assert.ok(path.basename(base).startsWith("idol-publisher-"));
    await rm(base, { recursive: true, force: true });
  });
  const repoRoot = path.join(base, "maintenance/repo");
  const stateRoot = path.join(base, "maintenance/state");
  const stageRoot = path.join(
    base,
    "maintenance/workspace/work/phase3-20260909",
  );
  await mkdir(stateRoot, { recursive: true });
  const tracked = [
    INPUT,
    FOLLOWERS,
    ...FEEDS,
    "index.html",
    "assets/events.js",
  ];
  for (const name of tracked) {
    await put(repoRoot, name, "original\n");
    await put(
      path.join(stageRoot, "site"),
      name,
      name === INPUT ? "updated\n" : "original\n",
    );
  }
  const source = path.join(
    repoRoot,
    overrides.mediaVault ? ".build/site-vault" : ".build/site",
  );
  const calls = [];
  let committed = false;
  const changed = overrides.changed ?? [INPUT, "assets/events.js"];
  const deps = {
    deriveFeeds: overrides.realFeeds ? undefined : async () => [],
    mediaVault: overrides.mediaVault,
    assertEnabled: () => {},
    base,
    now: () => new Date("2026-09-09T18:00:00Z"),
    baseline: async () => ({
      previous: "releases/old-release",
      previousManifestSha256: "c".repeat(64),
      configSha256: "d".repeat(64),
    }),
    browser: async (target) => {
      calls.push(["browser", target]);
      assert.equal(target, source);
    },
    command: async (file, rawArgs, cwd) => {
      assert.equal(cwd, repoRoot);
      const args = file === "git" ? rawArgs.slice(2) : rawArgs;
      calls.push([file, ...args]);
      if (overrides.command) {
        const value = await overrides.command(file, args, {
          repoRoot,
          source,
          committed,
          calls,
        });
        if (value !== undefined) return value;
      }
      if (file === "npm") {
        await candidate(source);
        await put(repoRoot, "assets/events.js", "generated\n");
        return "built";
      }
      if (args[0] === "branch") return "main\n";
      if (args[0] === "status") return "";
      if (args[0] === "fetch") return "";
      if (args[0] === "rev-parse") return `${committed ? NEW : OLD}\n`;
      if (args[0] === "ls-files")
        return args.includes("--others") ? "" : `${tracked.join("\0")}\0`;
      if (args[0] === "diff")
        return args.includes("--cached") && !args.includes("-z")
          ? ""
          : `${changed.join("\0")}\0`;
      if (args[0] === "commit") {
        committed = true;
        return "committed";
      }
      if (args[0] === "ls-remote")
        return `${committed ? NEW : OLD}\trefs/heads/main\n`;
      if (args[0] === "add" || args[0] === "push") return "";
      throw new Error(`unexpected fake command: ${args[0]}`);
    },
  };
  if (overrides.browser) deps.browser = overrides.browser;
  const options = {
    repoRoot,
    stateRoot,
    stageRoot,
    runId: "shows-2026-09-04",
    expectedHead: OLD,
    signed: {
      runId: "shows-2026-09-04",
      path: INPUT,
      beforeSha256: hash("original\n"),
      afterSha256: hash("updated\n"),
    },
  };
  return {
    base,
    deps,
    options,
    source,
    calls,
    prepare: createPublicationPreparer(deps),
  };
}

const inventory = "assets/media-originals.v1.json";
const image = {
  path: "assets/avatars/g001.webp",
  sha256: hash("pixel"),
  bytes: 5,
};
async function compactCandidate(root, files = [image], extra = {}) {
  await candidate(root);
  const raw =
    JSON.stringify({ schemaVersion: "idol-media-originals-v1", files }) + "\n";
  const checksums = await readFile(path.join(root, "manifest.sha256"), "utf8");
  const entries = {
    [inventory]: raw,
    [inventory + ".gz"]: gzipSync(raw),
    ...extra,
  };
  let added = "";
  for (const [name, value] of Object.entries(entries)) {
    if (value === null) continue;
    await put(root, name, value);
    added += hash(value) + "  " + name + "\n";
  }
  await put(root, "manifest.sha256", checksums + added);
  return hash(raw);
}

async function setupFeeds(f, national = false) {
  const { eventVerificationSnapshot, VERIFICATION_FIELDS } =
    await import("../../site/src/events/verification.ts");
  const { createFeedRevision } =
    await import("../../site/scripts/generateSubscriptions.mjs");
  const at = "2026-09-08T00:00:00.000Z";
  const event = {
    id: "e-simulated-organizer",
    title: "隔离复核场次",
    date: "2026-09-19",
    province: "广东",
    city: "深圳",
    venue: "测试场馆",
    address: "测试街1号",
    opensAt: null,
    startsAt: "12:00",
    endsAt: null,
    status: "scheduled",
    performers: [{ groupId: "g1001", name: "模拟团" }],
    notes: "",
    poster: null,
    sources: [
      {
        url: "https://weibo.com/1000000000/SimulatedOnly",
        publisher: "测试主办",
        kind: "organizer",
        label: "测试预告",
        observedAt: at,
      },
    ],
  };
  const verification = {
    schemaVersion: "idol-event-verifications-v1",
    updatedAt: at,
    coverage: "partial",
    records: [
      {
        eventId: event.id,
        snapshot: eventVerificationSnapshot(event),
        checkedAt: at,
        verifiedAt: at,
        outcome: "verified",
        summary: "合成核验样本，仅用于离线回归。",
        fields: Object.fromEntries(
          VERIFICATION_FIELDS.map((field) => [
            field,
            ["opensAt", "endsAt"].includes(field) ? "unverified" : "verified",
          ]),
        ),
        evidence: [
          {
            url: event.sources[0].url,
            publisher: "测试主办",
            role: "organizer",
            observedAt: at,
            result: "read",
            fields: ["date", "status", "venue", "address", "startsAt"],
            note: "仅模拟主办场次。",
          },
        ],
        changes: [],
      },
    ],
  };
  const base = {
    schemaVersion: "idol-events-v1",
    coverage: "partial",
    updatedAt: at,
    events: [event],
  };
  const old = createFeedRevision({
    events: base,
    verification,
    recordedAt: at,
    reason: "合成样本原有订阅",
  });
  const board = {
    ...event,
    id: "e-board-" + "5".repeat(32),
    title: "模拟揭示板新增",
    status: "unconfirmed",
    province: null,
    city: "上海",
    performers: [],
    venue: null,
    address: null,
    startsAt: null,
    sources: [
      { ...event.sources[0], kind: "aggregator", label: "合成聚合来源" },
    ],
  };
  const next = {
    ...base,
    updatedAt: "2026-09-09T00:00:00.000Z",
    events: [{ ...event, startsAt: "13:00" }, board],
  };
  const display = {
    meta: { archiveCutoffDate: "2026-09-01", population: { total: 1 } },
    groups: [
      {
        id: national ? "g001" : "g1001",
        name: national ? "模拟旧团" : "模拟团",
        handle: national ? "@older" : "@sample",
        isActive: true,
        status: "确认存续",
      },
    ],
  };
  for (const root of [
    f.options.repoRoot,
    path.join(f.options.stageRoot, "site"),
  ]) {
    if (national) {
      await put(
        root,
        "data/nation-reviewed.v1.json",
        text({
          schemaVersion: "nation-reviewed-v1",
          records: [
            {
              id: "g1001",
              op: "new",
              state: "active",
              name: "模拟团",
              province: "广东",
              city: "深圳",
              handle: "@sample",
              profileUrl: "https://weibo.com/u/1000000000",
              observedAt: at,
              evidence: [
                {
                  url: "https://example.com/simulated",
                  note: "离线模拟官号核准。",
                },
              ],
            },
          ],
        }),
      );
      await put(
        root,
        "data/geography/cities.v1.json",
        text({
          schemaVersion: "idol-geography-v1",
          provinces: Array.from({ length: 34 }, (_, i) => ({
            id: "p" + i,
            name: i === 0 ? "广东" : "模拟省" + i,
          })),
          cities: [{ name: "深圳", provinceId: "p0" }],
        }),
      );
    }
    await put(
      root,
      "data.js",
      "window.IDOL_MAP_DATA=" + JSON.stringify(display) + ";\n",
    );
    for (const [name, data] of [
      [INPUT, root === f.options.repoRoot ? base : next],
      [FEEDS[0], verification],
      [FEEDS[1], old.state],
      [FEEDS[2], old.history],
    ])
      await put(root, name, text(data));
    await put(
      root,
      FOLLOWERS,
      text({
        schemaVersion: "idol-follower-observations-v2",
        updatedAt: null,
        records: [],
      }),
    );
  }
  f.options.signed.beforeSha256 = hash(text(base));
  f.options.signed.afterSha256 = hash(text(next));
  return { base, next };
}

test("单份演出签收派生订阅更新，免费新增保持待确认，已核时间变更先失效，下一轮不误判生成页", async (t) => {
  let second = false;
  const generated = "feeds/v1/groups/g1001.ics";
  const f = await fixture(t, {
    realFeeds: true,
    changed: [INPUT, ...FEEDS, "assets/events.js"],
    command: async (file, args) => {
      if (
        second &&
        file === "git" &&
        args[0] === "ls-files" &&
        !args.includes("--others")
      )
        return (
          [
            INPUT,
            FOLLOWERS,
            ...FEEDS,
            "index.html",
            "assets/events.js",
            "assets/public-artifacts.v1.json",
            generated,
          ].join("\0") + "\0"
        );
    },
  });
  await setupFeeds(f, true);
  const { requestPath } = await f.prepare(f.options);
  const { repoRoot, stageRoot } = f.options;
  for (const name of [INPUT, ...FEEDS])
    assert.deepEqual(
      await readFile(path.join(repoRoot, name)),
      await readFile(path.join(stageRoot, "site", name)),
    );
  const read = async (name) =>
    JSON.parse(await readFile(path.join(repoRoot, name)));
  assert.equal((await read(FEEDS[0])).records.length, 0);
  const state = await read(FEEDS[1]),
    history = await read(FEEDS[2]);
  assert.equal(history.entries.length, 2);
  const added = state.records.find((row) =>
    row.snapshot.event.id.startsWith("e-board-"),
  );
  assert.equal(added.snapshot.event.status, "unconfirmed");
  assert.deepEqual(added.snapshot.event.performers, []);
  const changed = state.records.find(
    (row) => row.snapshot.event.id === "e-simulated-organizer",
  );
  assert.equal(changed.snapshot.verification, null);
  assert.equal(changed.sequence, 1);
  assert.equal(changed.snapshot.event.startsAt, "13:00");
  const { generateFeeds } =
    await import("../../site/scripts/generateSubscriptions.mjs");
  const feed = await generateFeeds(repoRoot, {
    outputRoot: path.join(f.base, "feed-test"),
  });
  assert.ok(feed.files.includes(generated));
  const value = await readFile(path.join(f.base, "feed-test", generated));
  await put(repoRoot, generated, value);
  await put(
    repoRoot,
    "assets/public-artifacts.v1.json",
    text({
      schemaVersion: "idol-public-artifacts-v1",
      files: [{ path: generated, bytes: value.length, sha256: hash(value) }],
    }),
  );
  await put(path.join(stageRoot, "site"), generated, "上一轮旧日历");
  await finish(f, requestPath);
  second = true;
  const check = await f.prepare({
    ...f.options,
    expectedHead: NEW,
    inspectOnly: true,
    runId: "weekly-2027-01-01",
    signed: undefined,
  });
  assert.equal(check.baseSha, NEW);
  // 复用首轮工作副本和发布链。只替换 Git、打包命令与浏览器，真实派生、签收、来源校验不替换。
  const stage = path.join(stageRoot, "site");
  const runNext = async (
    runId,
    baseSha,
    newSha,
    file,
    value,
    derived,
    recordedAt,
  ) => {
    let head = baseSha;
    const changedNames = [file, ...derived, "assets/events.js"];
    const prepare = createPublicationPreparer({
      ...f.deps,
      now: () => new Date(recordedAt),
      command: async (cmd, args, cwd) => {
        if (cmd === "git") {
          const op = args[2];
          if (op === "rev-parse") return head + "\n";
          if (op === "ls-remote") return head + "\trefs/heads/main\n";
          if (
            op === "diff" &&
            (!args.includes("--cached") || args.includes("-z"))
          )
            return changedNames.join("\0") + "\0";
          if (op === "commit") head = newSha;
        }
        return f.deps.command(cmd, args, cwd);
      },
    });
    const options = {
      ...f.options,
      runId,
      expectedHead: baseSha,
      signed: undefined,
    };
    assert.equal(
      (await prepare({ ...options, inspectOnly: true })).baseSha,
      baseSha,
    );
    const beforeSha256 = hash(await readFile(path.join(repoRoot, file)));
    await put(stage, file, value);
    const { requestPath } = await prepare({
      ...options,
      signed: { runId, path: file, beforeSha256, afterSha256: hash(value) },
    });
    await finish(f, requestPath);
    for (const name of [INPUT, FOLLOWERS, ...FEEDS])
      assert.deepEqual(
        await readFile(path.join(stage, name)),
        await readFile(path.join(repoRoot, name)),
      );
  };
  const monthHead = "c".repeat(40),
    nextHead = "d".repeat(40);
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2027-01-08T02:00:00.000Z"),
  });
  const observedAt = "2027-01-01T01:00:00.000Z";
  const monthly = text({
    schemaVersion: "idol-follower-observations-v2",
    updatedAt: observedAt,
    records: [
      {
        groupId: "g1001",
        uid: "1000000000",
        followersValue: 123,
        followersDisplay: "123",
        followersApproximate: false,
        followersObservedAt: observedAt,
        sourceUrl: "https://weibo.com/u/1000000000",
        slotId: "scheduled-2027-01-01",
        identityGate: "reviewed_directory",
        entityKind: "团体账号",
        scopeNote: null,
        responseSha256: "a".repeat(64),
      },
    ],
  });
  await runNext(
    "weekly-2027-01-01",
    NEW,
    monthHead,
    FOLLOWERS,
    monthly,
    [],
    observedAt,
  );
  assert.deepEqual(await read(FEEDS[1]), state);
  assert.deepEqual(await read(FEEDS[2]), history);
  const next = await read(INPUT);
  next.updatedAt = "2027-01-08T01:00:00.000Z";
  const extra = structuredClone(
    next.events.find((e) => e.id.startsWith("e-board-")),
  );
  extra.id = "e-board-" + "8".repeat(32);
  extra.title = "模拟下轮揭示板";
  extra.date = "2027-01-10";
  extra.sources[0].observedAt = next.updatedAt;
  next.events.push(extra);
  await runNext(
    "shows-2027-01-08",
    monthHead,
    nextHead,
    INPUT,
    text(next),
    FEEDS.slice(1),
    next.updatedAt,
  );
  assert.equal((await read(FEEDS[2])).entries.length, 3);
  assert.equal((await read(FOLLOWERS)).records[0].followersValue, 123);
  await put(path.join(stageRoot, "site"), FEEDS[1], "来源漂移");
  await assert.rejects(
    f.prepare({ ...f.options, expectedHead: nextHead, inspectOnly: true }),
    /unexpected_maintenance_change/u,
  );
});

for (const missing of [true, false])
  test(
    "既有订阅台账拒绝重新初始化" + (missing ? "缺卷" : "篡改"),
    async (t) => {
      const f = await fixture(t, { realFeeds: true });
      await setupFeeds(f);
      for (const root of [
        f.options.repoRoot,
        path.join(f.options.stageRoot, "site"),
      ]) {
        if (missing) await unlink(path.join(root, FEEDS[2]));
        else await put(root, FEEDS[2], "{}");
      }
      await assert.rejects(f.prepare(f.options));
      assert.equal(
        f.calls.some(([file, op]) => file === "npm" || op === "push"),
        false,
      );
    },
  );

async function finish(f, requestPath) {
  const raw = await readFile(requestPath);
  const request = JSON.parse(raw);
  const receipts = path.join(f.base, "receipts");
  const value = {
    schemaVersion: "idol-publication-receipt-v1",
    status: "published",
    requestSha256: hash(raw),
    newSha: request.newSha,
    manifestSha256: request.manifestSha256,
    runId: request.runId,
  };
  await writeOnce(path.join(receipts, request.release + ".json"), value);
  assert.equal(
    (await consumePublication(f.options.stateRoot, receipts, () => {})).status,
    "published",
  );
}

test("容量分类只保留确定的固定失败码，不泄露 npm 输出", () => {
  for (const [reason, code] of [
    ["发布清单超过 10000 项", "entries"],
    ["发布单文件字节数无效或超限", "file"],
    ["发布清单过大", "manifest"],
    ["紧凑候选含清单必须小于 60 MB", "vault"],
    ["发布容量超限，停止写入。发布包 512000001 / 512000000 字节", "bytes"],
  ]) {
    assert.equal(
      publicationCapacityCode(
        Object.assign(Error(), {
          stderr: "敏感上下文\nError: " + reason + "\n",
        }),
      ),
      "publication_capacity_" + code,
    );
  }
  assert.equal(publicationCapacityCode({ stderr: "其他错误\n" }), null);
});

for (const monthly of [false, true])
  test(
    "容量待办保持中止，只续发签收差量并等待 root 回执 " +
      (monthly ? "月度" : "周演出"),
    async (t) => {
      let blocked = true;
      const file = monthly ? FOLLOWERS : INPUT;
      const runId = monthly ? "weekly-2027-01-01" : "shows-2027-01-01";
      const f = await fixture(t, {
        realFeeds: !monthly,
        changed: [file, ...(monthly ? [] : FEEDS), "assets/events.js"],
        command: async (cmd, _args, { source, repoRoot }) => {
          if (cmd === "npm" && blocked) {
            // 仅构造清单文本，真实检查器在枚举文件、调用浏览器和推送前拒绝超项。
            const manifest = Array.from(
              { length: 10001 },
              (_, i) =>
                "c".repeat(64) +
                "  groups/g" +
                String(i).padStart(5, "0") +
                ".html\n",
            ).join("");
            await put(source, "manifest.sha256", manifest);
            await put(repoRoot, "assets/events.js", "generated\n");
            return "synthetic";
          }
        },
      });
      const stage = path.join(f.options.stageRoot, "site");
      const original = monthly ? null : await setupFeeds(f);
      if (monthly) {
        await put(stage, INPUT, "original\n");
        await put(stage, FOLLOWERS, "updated\n");
      }
      const options = {
        ...f.options,
        runId,
        signed: { ...f.options.signed, runId, path: file },
      };
      const root = options.stateRoot;
      await writeOnce(path.join(root, "runs", runId, "attempt.json"), {
        runId,
        kind: monthly ? "weekly" : "daily",
      });
      const queue = text({ slotId: "scheduled-2027-01-01", pending: [] });
      if (monthly)
        await put(
          root,
          "monthly-profile-review/scheduled-2027-01-01.json",
          queue,
        );
      await assert.rejects(f.prepare(options), /publication_capacity_entries/u);
      const ticket = await deferPublication(options, {
        signed: options.signed,
        expectedHead: OLD,
        code: "publication_capacity_entries",
        result: { changed: true },
        notices: [],
        notificationFailures: [],
        monthly: monthly
          ? {
              actualChargedCredits: 3,
              profileReview: { sha256: hash(queue), count: 0 },
            }
          : undefined,
      });
      const receipt = path.join(root, "runs", runId, "receipt.json");
      assert.equal(await readOptional(receipt), null);
      assert.equal(
        f.calls.some(
          ([cmd, op]) => cmd === "browser" || op === "commit" || op === "push",
        ),
        false,
      );
      await assert.rejects(
        f.prepare({ ...options, inspectOnly: true }),
        /preparing_requires_review/u,
      );
      await assert.rejects(
        resumePublication(options, "e".repeat(64), OLD, f.prepare),
        /ticket_mismatch/u,
      );
      // 模拟封存失败工作副本、从校验过的干净前像重新建立维护树。原业务输入仍保留。
      const expectedFeeds = new Map();
      if (original) {
        await put(options.repoRoot, file, text(original.base));
        for (const name of FEEDS) {
          expectedFeeds.set(
            name,
            await readFile(path.join(options.repoRoot, name)),
          );
          await put(
            options.repoRoot,
            name,
            await readFile(path.join(stage, name)),
          );
        }
      } else await put(options.repoRoot, file, "original\n");
      blocked = false;
      if (monthly) {
        await put(
          root,
          "monthly-profile-review/scheduled-2027-01-01.json",
          queue + " ",
        );
        await assert.rejects(
          resumePublication(options, ticket, OLD, f.prepare),
          /review_mismatch/u,
        );
        await put(
          root,
          "monthly-profile-review/scheduled-2027-01-01.json",
          queue,
        );
      }
      await assert.rejects(
        resumePublication(options, ticket, NEW, f.prepare),
        /publication_head_changed/u,
      );
      assert.equal(
        (await resumePublication(options, ticket, OLD, f.prepare)).status,
        "awaiting_publication",
      );
      for (const [name, bytes] of expectedFeeds) {
        assert.deepEqual(await readFile(path.join(stage, name)), bytes);
        assert.deepEqual(
          await readFile(path.join(options.repoRoot, name)),
          bytes,
        );
      }
      assert.equal(await readOptional(receipt), null);
      await assert.rejects(
        consumePublication(root, path.join(f.base, "receipts"), () => {}),
        /not_confirmed/u,
      );
      assert.equal(await readOptional(receipt), null);
      await finish(f, path.join(root, "publish/pending.json"));
      const closed = await readOptional(receipt);
      assert.equal(closed.status, "complete");
      assert.equal(closed.publication.capacityTicketSha256, ticket);
      if (monthly) assert.equal(closed.monthly.actualChargedCredits, 3);
      await assert.rejects(resumePublication(options, ticket, OLD, f.prepare));
      assert.equal(f.calls.filter(([, op]) => op === "push").length, 1);
    },
  );

test("紧凑发布显式开启，已入仓版本全验通过才允许预览和提交", async (t) => {
  for (const available of [true, false]) {
    let version;
    const f = await fixture(t, {
      mediaVault: true,
      async command(file, args, { source, repoRoot }) {
        if (file === "npm") {
          assert.deepEqual(args, [
            "run",
            "package:site",
            "--",
            "--media-vault",
          ]);
          version = await compactCandidate(source);
          await put(repoRoot, "assets/events.js", "generated\n");
          return "built";
        }
        if (file === "/usr/bin/python3") {
          assert.deepEqual(args, [
            "-I",
            "/usr/local/libexec/sync_media_vault.py",
            "verify",
            "--manifest",
            path.join(source, inventory),
            "--manifest-sha256",
            version,
            "--vault",
            path.join(f.base, "media-vault"),
          ]);
          if (!available) throw Error("vault_missing");
          return "verified";
        }
      },
    });
    if (available) {
      const result = await f.prepare(f.options);
      const request = JSON.parse(await readFile(result.requestPath, "utf8"));
      assert.equal(request.source, f.source);
      assert.equal(request.publicFileCount, PUBLIC_FILES.size + 2);
      assert.deepEqual(
        (await inspectPublicationCandidate(f.source)).originals,
        { [image.path]: { sha256: image.sha256, bytes: image.bytes } },
      );
      const commands = f.calls.map((call) => call[0]);
      assert.ok(
        commands.includes("/usr/bin/python3") &&
          commands.indexOf("/usr/bin/python3") < commands.indexOf("browser"),
      );
    } else {
      await assert.rejects(f.prepare(f.options), /vault_missing/);
      assert.ok(
        !f.calls.some(
          ([file, cmd]) =>
            file === "browser" || cmd === "commit" || cmd === "push",
        ),
      );
    }
  }
});

test("拒绝原图与紧凑清单混装、截断副本、危险地址和异版 gzip", async (t) => {
  for (const [files, extra, expected] of [
    [[image], { [image.path]: "pixel" }, /mixed_or_incomplete/],
    [
      [image],
      {
        "assets/media-optimized/manifest.v1.json": JSON.stringify({
          schemaVersion: "idol-media-v1",
          images: { [image.path]: { ...image, sha256: hash("other") } },
        }),
      },
      /vault_media_version/,
    ],
    [[image], { [inventory + ".gz"]: null }, /mixed_or_incomplete/],
    [
      [image],
      { [inventory + ".gz"]: gzipSync("stale") },
      /compressed_mismatch/,
    ],
    [[image, image], {}, /vault_path/],
    [[{ ...image, path: "assets/avatars/../g001.webp" }], {}, /vault_path/],
    [[{ ...image, bytes: 0 }], {}, /vault_digest/],
    [[{ ...image, sha256: "a".repeat(63) }], {}, /vault_digest/],
    [[], {}, /vault_schema/],
  ]) {
    const { source } = await fixture(t, { mediaVault: true });
    await compactCandidate(source, files, extra);
    await assert.rejects(inspectPublicationCandidate(source), expected);
  }
  const { source } = await fixture(t);
  await compactCandidate(source);
  await assert.rejects(
    inspectPublicationCandidate(source),
    /mixed_or_incomplete/,
  );
});

test("准备顺序绑定真实候选清单、提交推送及上海日期请求", async (t) => {
  const { prepare, options, calls, source } = await fixture(t);
  const result = await prepare(options);
  assert.equal(result.changed, true);
  const request = JSON.parse(await readFile(result.requestPath, "utf8"));
  assert.equal(request.schemaVersion, "idol-publish-request-v1");
  assert.equal(request.source, source);
  assert.equal(request.baseSha, OLD);
  assert.equal(request.newSha, NEW);
  assert.equal(request.release, `auto-2026-09-10-${NEW.slice(0, 12)}`);
  assert.equal(request.publicFileCount, PUBLIC_FILES.size);
  const verified = await readFile(
    path.join(options.stateRoot, "publish/verified", `${options.runId}.json`),
  );
  assert.equal(hash(verified), request.verificationSha256);
  const browserIndex = calls.findIndex((call) => call[0] === "browser");
  const commitIndex = calls.findIndex((call) => call[1] === "commit");
  const pushIndex = calls.findIndex((call) => call[1] === "push");
  assert.ok(
    browserIndex >= 0 && commitIndex > browserIndex && pushIndex > commitIndex,
  );
  assert.deepEqual(calls[pushIndex], ["git", "push", "origin", "HEAD:main"]);
  await assert.rejects(
    lstat(path.join(options.stateRoot, "publish/.prepare.lock")),
    { code: "ENOENT" },
  );
  await assert.rejects(
    lstat(path.join(options.stateRoot, "publish/preparing.json")),
    { code: "ENOENT" },
  );
});

test("提交推送后请求落盘前失败：未闭合准备标记阻止次日无变化成功", async (t) => {
  const f = await fixture(t);
  const baseline = f.deps.baseline;
  let calls = 0;
  f.deps.baseline = async () => {
    if (++calls === 3)
      throw new Error("synthetic_post_push_baseline_unavailable");
    return baseline();
  };
  await assert.rejects(
    f.prepare(f.options),
    /synthetic_post_push_baseline_unavailable/u,
  );
  assert.equal(f.calls.filter((call) => call[1] === "commit").length, 1);
  assert.equal(f.calls.filter((call) => call[1] === "push").length, 1);
  const file = path.join(f.options.stateRoot, "publish/preparing.json");
  const guard = await readFile(file);
  const value = JSON.parse(guard);
  assert.equal(value.runId, f.options.runId);
  assert.equal(value.baseSha, OLD);
  assert.deepEqual(value.inputs, [
    {
      path: INPUT,
      beforeSha256: hash("original\n"),
      afterSha256: hash("updated\n"),
    },
  ]);
  await assert.rejects(
    lstat(path.join(f.options.stateRoot, "publish/pending.json")),
    { code: "ENOENT" },
  );
  assert.deepEqual(
    await readFile(path.join(f.options.repoRoot, INPUT)),
    await readFile(path.join(f.options.stageRoot, "site", INPUT)),
  );
  const beforeRetry = f.calls.length;
  await assert.rejects(
    f.prepare({ ...f.options, runId: "synthetic-20260911" }),
    /publication_preparing_requires_review/u,
  );
  assert.equal(f.calls.length, beforeRetry);
  assert.deepEqual(await readFile(file), guard);
});

test("准备写入前失败不制造标记，次日不能沿用上次差量", async (t) => {
  const f = await fixture(t);
  const baseline = f.deps.baseline;
  let calls = 0;
  f.deps.baseline = async () => {
    if (++calls === 1)
      throw new Error("synthetic_initial_baseline_unavailable");
    return baseline();
  };
  await assert.rejects(
    f.prepare(f.options),
    /synthetic_initial_baseline_unavailable/u,
  );
  assert.equal(
    await readFile(path.join(f.options.repoRoot, INPUT), "utf8"),
    "original\n",
  );
  await assert.rejects(
    lstat(path.join(f.options.stateRoot, "publish/preparing.json")),
    { code: "ENOENT" },
  );
  await assert.rejects(
    f.prepare({ ...f.options, runId: "shows-2026-09-11" }),
    /publication_unsigned_change/,
  );
  await assert.rejects(
    f.prepare({ ...f.options, inspectOnly: true }),
    /publication_unreceipted_change/,
  );
});

test("commit、push及pending写入失败均保留准备标记，重入不重推", async (t) => {
  for (const point of ["commit", "push", "pending"]) {
    await t.test(point, async (subtest) => {
      const f = await fixture(subtest, {
        command: async (_file, args) => {
          if (args[0] === point) throw new Error(`synthetic_${point}_failure`);
        },
      });
      if (point === "pending") {
        const baseline = f.deps.baseline;
        let calls = 0;
        f.deps.baseline = async () => {
          if (++calls === 3)
            await put(
              f.options.stateRoot,
              "publish/pending.json",
              "其他请求前像\n",
            );
          return baseline();
        };
      }
      await assert.rejects(
        f.prepare(f.options),
        point === "pending"
          ? /EEXIST/u
          : new RegExp(`synthetic_${point}_failure`, "u"),
      );
      const file = path.join(f.options.stateRoot, "publish/preparing.json");
      const guard = await readFile(file);
      const callCount = f.calls.length;
      await assert.rejects(
        f.prepare({ ...f.options, runId: "synthetic-20260911" }),
        /publication_preparing_requires_review/u,
      );
      assert.equal(f.calls.length, callCount);
      assert.deepEqual(await readFile(file), guard);
      if (point === "pending")
        assert.equal(
          await readFile(
            path.join(f.options.stateRoot, "publish/pending.json"),
            "utf8",
          ),
          "其他请求前像\n",
        );
    });
  }
});

test("无数据变化不构建、不打开浏览器、不提交", async (t) => {
  const { prepare, options, calls } = await fixture(t);
  await put(path.join(options.stageRoot, "site"), INPUT, "original\n");
  // 物化区旧构建产物不会阻断下一轮，维护源仍严格比对。
  await put(
    path.join(options.stageRoot, "site"),
    "assets/events.js",
    "old generated\n",
  );
  assert.deepEqual(await prepare({ ...options, signed: undefined }), {
    changed: false,
  });
  assert.ok(
    calls.every(
      (call) =>
        call[0] !== "npm" && call[0] !== "browser" && call[1] !== "commit",
    ),
  );
});

test("已有pending停止且不覆盖", async (t) => {
  const { prepare, options, calls } = await fixture(t);
  await put(options.stateRoot, "publish/pending.json", "pending sentinel");
  await assert.rejects(prepare(options), /publication_pending_exists/u);
  assert.equal(
    await readFile(
      path.join(options.stateRoot, "publish/pending.json"),
      "utf8",
    ),
    "pending sentinel",
  );
  assert.equal(calls.length, 0);
});

for (const [name, override, expected] of [
  [
    "工作树脏",
    async (_file, args) => (args[0] === "status" ? " M index.html" : undefined),
    /publication_repo_dirty/u,
  ],
  [
    "origin漂移",
    async (_file, args) =>
      args[0] === "rev-parse" && args[1] === "refs/remotes/origin/main"
        ? "c".repeat(40)
        : undefined,
    /publication_origin_drift/u,
  ],
  [
    "构建修改越界",
    async (_file, args) =>
      args[0] === "diff" && !args.includes("--cached")
        ? "index.html\0"
        : undefined,
    /publication_unexpected_build_change/u,
  ],
]) {
  test(`${name}不会提交或推送`, async (t) => {
    const { prepare, options, calls } = await fixture(t, { command: override });
    await assert.rejects(prepare(options), expected);
    assert.ok(
      calls.every((call) => call[1] !== "commit" && call[1] !== "push"),
    );
  });
}

test("非授权维护源变化先停止且仓库数据不变", async (t) => {
  const { prepare, options } = await fixture(t);
  await put(
    path.join(options.stageRoot, "site"),
    "index.html",
    "unrelated edit",
  );
  await assert.rejects(
    prepare(options),
    /publication_unexpected_maintenance_change/u,
  );
  assert.equal(
    await readFile(path.join(options.repoRoot, INPUT), "utf8"),
    "original\n",
  );
});

test("浏览器失败不会提交、推送或生成pending", async (t) => {
  const { prepare, options, calls } = await fixture(t, {
    browser: async () => {
      throw new Error("synthetic_browser_failure");
    },
  });
  await assert.rejects(prepare(options), /synthetic_browser_failure/u);
  assert.ok(calls.every((call) => call[1] !== "commit" && call[1] !== "push"));
  await assert.rejects(
    lstat(path.join(options.stateRoot, "publish/pending.json")),
    { code: "ENOENT" },
  );
});

test("候选拒绝清单篡改、未知文件和符号链接", async (t) => {
  const { source, base } = await fixture(t);
  await candidate(source);
  const expected = await inspectPublicationCandidate(source);
  assert.equal(expected.publicFileCount, PUBLIC_FILES.size);
  await put(source, "assets/events.js", "tampered");
  await assert.rejects(
    inspectPublicationCandidate(source),
    /publication_candidate_hash/u,
  );
  await candidate(source);
  await put(source, "private.json", "private sentinel");
  await assert.rejects(
    inspectPublicationCandidate(source),
    /publication_candidate_file_set/u,
  );
  const alternate = path.join(base, "alternative");
  await mkdir(alternate);
  await symlink(
    alternate,
    path.join(source, "escape"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    inspectPublicationCandidate(source),
    /publication_candidate_link/u,
  );
});

test("浏览器后来源修改被冻结hash拦截", async (t) => {
  const state = await fixture(t);
  const prepare = createPublicationPreparer({
    ...state.deps,
    browser: async () => {
      await put(state.options.repoRoot, INPUT, "racing writer\n");
    },
  });
  await assert.rejects(
    prepare(state.options),
    /publication_changed_file_drift/u,
  );
  assert.ok(
    state.calls.every((call) => call[1] !== "commit" && call[1] !== "push"),
  );
});

test("固定路径与runId验证阻止任意目标", async (t) => {
  const { prepare, options } = await fixture(t);
  await assert.rejects(
    prepare({ ...options, runId: "../escape" }),
    /publication_run_id/u,
  );
  await assert.rejects(
    prepare({ ...options, repoRoot: path.dirname(options.repoRoot) }),
    /publication_fixed_paths/u,
  );
});

test("统计资产必须完整且后台资产不能加入公开清单", async (t) => {
  const { source } = await fixture(t);
  await candidate(source);
  const raw = await readFile(path.join(source, "manifest.sha256"), "utf8");
  await unlink(path.join(source, "assets/metrics.js"));
  await put(
    source,
    "manifest.sha256",
    raw
      .split("\n")
      .filter((line) => !line.endsWith("  assets/metrics.js"))
      .join("\n"),
  );
  await assert.rejects(
    inspectPublicationCandidate(source),
    /publication_missing_entry/u,
  );
  await candidate(source);
  for (const name of [
    "assets/admin.js",
    "assets/arbitrary.js",
    "console.sqlite",
    "master.key",
    "console/server.mjs",
  ]) {
    await put(source, name, "synthetic");
    await put(
      source,
      "manifest.sha256",
      raw + `${hash("synthetic")}  ${name}\n`,
    );
    await assert.rejects(
      inspectPublicationCandidate(source),
      /publication_nonpublic_file/u,
    );
    await unlink(path.join(source, name));
  }
});

test("提交后的后台专属文件缺席于独立site不会导致ENOENT，公开契约仍核验", async (t) => {
  const { prepare, options, calls } = await fixture(t, {
    command: async (_file, args) => {
      if (args[0] === "ls-files" && !args.includes("--others"))
        return (
          [
            INPUT,
            FOLLOWERS,
            ...FEEDS,
            "index.html",
            "assets/events.js",
            ...CONSOLE_ONLY_FILES,
          ].join("\0") + "\0"
        );
    },
  });
  for (const name of CONSOLE_ONLY_FILES)
    await put(options.repoRoot, name, "后台源码\n");
  assert.equal((await prepare(options)).changed, true);
  assert.ok(calls.some((call) => call[1] === "push"));
});

test("未排除的反馈类型契约和未知源码仍须完全相同", async (t) => {
  for (const name of [
    "src/admin/contracts.ts",
    "src/admin/unregistered.ts",
    "scripts/typecheck.mjs",
  ]) {
    const { prepare, options } = await fixture(t, {
      command: async (_file, args) => {
        if (args[0] === "ls-files" && !args.includes("--others"))
          return (
            [INPUT, FOLLOWERS, "index.html", "assets/events.js", name].join(
              "\0",
            ) + "\0"
          );
      },
    });
    await put(options.repoRoot, name, "original\n");
    await put(path.join(options.stageRoot, "site"), name, "changed\n");
    await assert.rejects(
      prepare(options),
      /publication_unexpected_maintenance_change/u,
    );
  }
});

test("收费前拒绝未结准备、残留差量及维护分支漂移，无构建与发布", async (t) => {
  const f = await fixture(t);
  const check = () => f.prepare({ ...f.options, inspectOnly: true });
  await assert.rejects(check(), /publication_unreceipted_change/);
  await put(path.join(f.options.stageRoot, "site"), INPUT, "original\n");
  assert.deepEqual(await check(), { changed: false, baseSha: OLD });
  await assert.rejects(
    f.prepare({ ...f.options, inspectOnly: true, expectedHead: NEW }),
    /publication_head_changed/,
  );
  await put(f.options.stateRoot, "publish/preparing.json", "{}");
  await assert.rejects(check(), /publication_preparing_requires_review/);
  assert.ok(
    !f.calls.some(
      (c) => c[0] === "npm" || ["push", "fetch", "commit"].includes(c[1]),
    ),
  );
});

test("收费前逐次核对远端主分支，拒绝过期、缺失或多义响应", async (t) => {
  let reply = `${OLD}\trefs/heads/main\n`;
  const f = await fixture(t, {
    command: async (file, args) => {
      if (file === "git" && args[0] === "ls-remote") {
        assert.deepEqual(args, ["ls-remote", "origin", "refs/heads/main"]);
        return reply;
      }
    },
  });
  await put(path.join(f.options.stageRoot, "site"), INPUT, "original\n");
  const check = () =>
    f.prepare({ ...f.options, inspectOnly: true, runId: "weekly-2027-01-01" });
  assert.equal((await check()).baseSha, OLD);
  for (reply of [
    `${NEW}\trefs/heads/main\n`,
    "",
    reply + reply,
    `${OLD}\trefs/heads/other`,
  ])
    await assert.rejects(check(), /publication_remote_changed/);
  assert.equal(f.calls.filter((c) => c[1] === "ls-remote").length, 5);
  assert.ok(
    !f.calls.some(
      (c) => c[0] === "npm" || ["push", "fetch", "commit"].includes(c[1]),
    ),
  );
});

test("发布仅接受当轮签收的单一文件和前后摘要", async (t) => {
  const f = await fixture(t);
  const o = f.options;
  for (const signed of [
    undefined,
    { ...o.signed, runId: "shows-2026-09-11" },
    { ...o.signed, path: FOLLOWERS },
    { ...o.signed, beforeSha256: hash("stale") },
    { ...o.signed, afterSha256: hash("stale") },
  ]) {
    await assert.rejects(
      f.prepare({ ...o, signed }),
      /publication_unsigned_change/,
    );
  }
  await put(path.join(o.stageRoot, "site"), FOLLOWERS, "unexpected");
  await assert.rejects(f.prepare(o), /publication_unsigned_change/);
  assert.ok(
    !f.calls.some(
      (c) => c[0] === "npm" || ["push", "fetch", "commit"].includes(c[1]),
    ),
  );
});
