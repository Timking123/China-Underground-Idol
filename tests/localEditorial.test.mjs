import assert from "node:assert/strict";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import {
  applyLocalEditorial,
  loadLocalEditorialRuntime,
  localEditorialSite,
  prepareLocalEditorialData,
  readLocalEditorialBaseline,
  verifyLocalEditorialBaseline,
  verifyLocalEditorialPublication,
} from "../maintenance/localEditorial.mjs";
import { localEditorialFixture, root } from "./localEditorialFixtures.mjs";
import {
  recoverLocalEditorialLock,
  localLockName,
} from "../maintenance/localEditorialLock.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("本地快照包型由版本锁定，未知版本、混合字段和缺摘要一律拒绝", () => {
  const current = {
    schemaVersion: "idol-local-editorial-snapshot-v2",
    packageKind: "site-vault",
    publicManifestSha256: "a".repeat(64),
    originalsManifestSha256: "b".repeat(64),
  };
  for (const value of [
    null,
    { ...current, schemaVersion: "idol-local-editorial-snapshot-v1" },
    { ...current, schemaVersion: "idol-local-editorial-snapshot-v3" },
    { ...current, packageKind: "site" },
    { ...current, packageKind: "../site-vault" },
    { ...current, packageKind: undefined },
    { ...current, publicManifestSha256: undefined },
    { ...current, originalsManifestSha256: "" },
  ])
    assert.throws(() => localEditorialSite(root, value), /包型或清单摘要/u);
});

test("本地编辑微样本双验新旧包，拒绝原图损坏、清单跨版和目录回退", async () => {
  const { withTinySite } = await import("./packageSiteFixture.mjs");
  const { packageSite } = await import("../scripts/packageSite.mjs");
  const runtime = await loadLocalEditorialRuntime();
  await withTinySite(async ({ root: source, at, put, read }) => {
    const avatar = "assets/avatars/g001.webp";
    const pixel = await readFile(at(avatar));
    const records = [
      { path: avatar, sha256: digest(pixel), bytes: pixel.length },
    ];
    const check = (snapshot, extra = {}) =>
      verifyLocalEditorialPublication({
        runtime,
        source,
        records,
        snapshot,
        ...extra,
      });
    await packageSite(source);
    await packageSite(source, { mediaVault: true });
    const old = {
      schemaVersion: "idol-local-editorial-snapshot-v1",
      publicManifestSha256: digest(await read(".build/site/manifest.sha256")),
    };
    const current = {
      schemaVersion: "idol-local-editorial-snapshot-v2",
      packageKind: "site-vault",
      ...(await check()),
    };
    assert.equal(
      current.originalsManifestSha256,
      digest(await read(".build/site-vault/assets/media-originals.v1.json")),
    );
    await check(old);
    await check(current);
    await assert.rejects(
      check({ ...current, publicManifestSha256: old.publicManifestSha256 }),
      /封口发行候选/u,
    );
    await assert.rejects(
      check({ ...current, originalsManifestSha256: "f".repeat(64) }),
      /原图清单已变化/u,
    );
    await assert.rejects(
      check(current, {
        records: [
          ...records,
          { ...records[0], path: "assets/avatars/g002.webp" },
        ],
      }),
      /原图清单与封口源码不一致/u,
    );
    // 精简目录完全不动，单独改变源码位图，必须由 Python 的逐文件校验检出。
    for (const [reason, bytes] of [
      ["changed", Buffer.alloc(pixel.length)],
      ["short", pixel.subarray(1)],
    ]) {
      const log = at(reason + ".log");
      await put(avatar, bytes);
      await assert.rejects(check(current, { log }), /本地维护验证失败/u);
      assert.match(await read(reason + ".log"), /local_original_changed/u);
    }
    await put(avatar, pixel);
    await rename(at(avatar), at(avatar + ".missing"));
    await assert.rejects(
      check(current, { log: at("missing-image.log") }),
      /本地维护验证失败/u,
    );
    assert.match(await read("missing-image.log"), /FileNotFoundError/u);
    await rename(at(avatar + ".missing"), at(avatar));
    await rename(at(".build/site-vault"), at(".build/missing-vault"));
    await assert.rejects(check(current), { code: "ENOENT" });
    await check(old);
    await rename(at(".build/missing-vault"), at(".build/site-vault"));
    await rename(at(".build/site"), at(".build/missing-site"));
    await assert.rejects(check(old), { code: "ENOENT" });
    await check(current);

    // 未启用全国层时不依赖城市表，出现新文件也必须按基线变化处理。
    const nation = "data/nation-reviewed.v1.json";
    const cities = "data/geography/cities.v1.json";
    const oldBase = await readLocalEditorialBaseline(source);
    verifyLocalEditorialBaseline(source, oldBase.baseline);
    const supplement = { schemaVersion: "nation-reviewed-v1", records: [] };
    await put(nation, supplement);
    assert.throws(
      () => verifyLocalEditorialBaseline(source, oldBase.baseline),
      /公开基线已变化/u,
    );
    const empty = await readLocalEditorialBaseline(source);
    assert.ok(Object.hasOwn(empty.baseline, nation));
    assert.equal(Object.hasOwn(empty.baseline, cities), false);
    await put(nation, { ...supplement, records: [{}] });
    await assert.rejects(
      readLocalEditorialBaseline(source),
      /ENOENT|地理字典/u,
    );
    await put(cities, await readFile(path.join(root, cities)));
    const loaded = await readLocalEditorialBaseline(source);
    for (const file of [nation, cities]) {
      const raw = loaded.baseline[file];
      assert.deepEqual(raw, await readFile(at(file)));
      await put(file, Buffer.concat([raw, Buffer.from("\n")]));
      assert.throws(
        () => verifyLocalEditorialBaseline(source, loaded.baseline),
        /公开基线已变化/u,
      );
      await put(file, raw);
    }
    verifyLocalEditorialBaseline(source, loaded.baseline);
  });
});

test("本地维护拒绝未归档证据和提交前撤回，不改主档或伪造应用回执", async () => {
  const f = await localEditorialFixture();
  try {
    await assert.rejects(
      applyLocalEditorial({
        ...f.options,
        evidence: { ...f.evidence, captures: [] },
      }),
      /review_excerpt_not_in_capture/,
    );
    assert.equal(
      f.runtime.getEditorialRevision(f.store, f.revision.id).status,
      "handed_off",
    );
    assert.deepEqual(
      await readFile(path.join(root, "data/events.v1.json")),
      f.baseline,
    );
    f.runtime.mutateEditorial(
      f.store,
      "withdraw",
      f.revision.id,
      {
        requestId: randomUUID(),
        expectedVersion: f.revision.version,
        note: "本地合成撤回",
      },
      f.baseline,
      "合成管理员",
      f.now.getTime(),
      () => {},
    );
    await assert.rejects(applyLocalEditorial(f.options), /交付|撤回|维护/);
    assert.equal(
      f.runtime.getEditorialRevision(f.store, f.revision.id).receipt,
      null,
    );
    assert.deepEqual(await readdir(f.options.workspace), []);
  } finally {
    f.store.close();
  }
});

test("四层资料在封口快照构建并通过两级发布校验，重复应用回读同一快照", async () => {
  const f = await localEditorialFixture();
  try {
    // 即使主档暂时没有指向新增团体的活动，也要走真实更新门验证全量团号。
    const { baseline } = await readLocalEditorialBaseline(root);
    const nation = "data/nation-reviewed.v1.json";
    const cities = "data/geography/cities.v1.json";
    if (baseline[nation]) {
      const added = JSON.parse(baseline[nation]).records.find(
        (row) => row.op === "new",
      );
      if (added) {
        await prepareLocalEditorialData({
          ...f.options,
          baseline,
          runtime: {
            ...f.runtime,
            prepareEventUpdate(...args) {
              assert.ok(args[4].includes(added.id));
              return f.runtime.prepareEventUpdate(...args);
            },
          },
        });
        await assert.rejects(
          prepareLocalEditorialData({
            ...f.options,
            baseline: { ...baseline, [cities]: undefined },
          }),
          /缺少地理字典/u,
        );
      }
    }
    await writeFile(path.join(f.directory, "synthetic.key"), f.key, {
      mode: 0o600,
    });
    await writeFile(
      path.join(f.directory, "evidence.json"),
      JSON.stringify(f.evidence, null, 2),
    );
    const config = path.join(f.directory, "crash-config.json");
    await writeFile(
      config,
      JSON.stringify(
        {
          root,
          directory: f.directory,
          workspace: f.options.workspace,
          revisionId: f.revision.id,
          now: f.now.toISOString(),
        },
        null,
        2,
      ),
    );
    const chunks = [];
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(root, "tests/localEditorialCrashChild.mjs"), config],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      child.stdout.on("data", (value) => chunks.push(value));
      child.stderr.on("data", (value) => chunks.push(value));
      child.once("error", reject);
      child.once("exit", resolve);
    });
    await writeFile(
      path.join(f.directory, "crash-child.log"),
      Buffer.concat(chunks),
    );
    assert.equal(exitCode, 77, Buffer.concat(chunks).toString("utf8"));
    await assert.rejects(applyLocalEditorial(f.options), { code: "EEXIST" });
    const lock = await readFile(path.join(f.options.workspace, localLockName));
    await recoverLocalEditorialLock(
      f.options.workspace,
      createHash("sha256").update(lock).digest("hex"),
    );
    assert.equal(
      f.runtime.getEditorialRevision(f.store, f.revision.id).status,
      "withdrawal_requested",
    );
    assert.equal(
      f.runtime.getEditorialRevision(f.store, f.revision.id).receipt,
      null,
    );
    const result = await applyLocalEditorial(f.options);
    assert.equal(result.replayed, true);
    assert.equal(result.receipt.status, "applied");
    assert.match(result.receipt.snapshotManifestSha256, /^[a-f0-9]{64}$/u);
    assert.deepEqual(
      await readFile(path.join(root, "data/events.v1.json")),
      f.baseline,
    );
    const source = path.join(result.output, "source");
    const events = JSON.parse(
      await readFile(path.join(source, "data/events.v1.json")),
    );
    assert.equal(
      events.events.find((row) => row.id === f.eventId)?.venue,
      "合成星光现场",
    );
    assert.equal(
      events.events.find((row) => row.id === f.eventId)?.notes,
      JSON.parse(f.baseline).events.find((row) => row.id === f.eventId)?.notes,
    );
    const verification = JSON.parse(
      await readFile(path.join(source, "data/event-verifications.v1.json")),
    );
    assert.equal(
      verification.records.some((item) => item.eventId === f.eventId),
      false,
    );
    const updates = JSON.parse(
      await readFile(path.join(source, "data/updates.v1.json")),
    );
    assert.ok(updates.entries.length > 0);
    const snapshot = JSON.parse(
      await readFile(path.join(result.output, "snapshot.json")),
    );
    assert.equal(snapshot.schemaVersion, "idol-local-editorial-snapshot-v2");
    assert.equal(snapshot.packageKind, "site-vault");
    for (const name of [nation, cities]) {
      const entry = snapshot.baseFiles.find((item) => item.path === name);
      if (baseline[name]) {
        assert.equal(entry.sha256, digest(baseline[name]));
        assert.equal(
          digest(await readFile(path.join(source, name))),
          entry.sha256,
        );
      } else assert.equal(entry, undefined);
    }
    const release = localEditorialSite(source, snapshot);
    assert.equal(release, path.join(source, ".build/site-vault"));
    assert.equal(
      snapshot.publicManifestSha256,
      digest(await readFile(path.join(release, "manifest.sha256"))),
    );
    assert.equal(
      snapshot.originalsManifestSha256,
      digest(
        await readFile(path.join(release, "assets/media-originals.v1.json")),
      ),
    );
    for (const name of [
      "publisher-python.log",
      "publisher-python-precommit.log",
    ])
      assert.match(
        await readFile(path.join(result.output, name), "utf8"),
        /Python candidate verification: PASS/u,
      );
    const publishedBytes = await readFile(
      path.join(release, "data/events.v1.json"),
    );
    assert.deepEqual(
      publishedBytes,
      await readFile(path.join(source, "data/events.v1.json")),
    );
    const password = randomUUID();
    f.store.put(
      "account",
      "admin",
      {
        username: "release-reader",
        passwordHash: await f.runtime.hashPassword(password),
      },
      Date.now(),
    );
    const origin = "https://local-editorial.test.cn";
    const server = f.runtime.createConsoleServer({
      store: f.store,
      origin,
      trustedProxy: false,
      adminDirectory: path.join(root, ".build/console/public"),
      siteDirectory: release,
      geo: {
        ready: false,
        async locate() {
          return { country: "未知", province: "未知", city: "未知" };
        },
        close() {},
      },
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const login = await globalThis.fetch(`${base}/api/v1/admin/login`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ username: "release-reader", password }),
      });
      assert.equal(login.status, 200);
      await login.json();
      const cookie = login.headers.get("set-cookie").split(";")[0];
      const baselineResponse = await globalThis.fetch(
        `${base}/api/v1/admin/editorial/baseline`,
        { headers: { cookie } },
      );
      assert.equal(
        baselineResponse.status,
        200,
        "后台必须能读取实际发行目录的原始活动基线",
      );
      const baselineBody = await baselineResponse.json();
      assert.equal(
        baselineBody.data.baselineSha256,
        result.receipt.resultSha256,
      );
      const detailResponse = await globalThis.fetch(
        `${base}/api/v1/admin/editorial/${f.revision.id}`,
        { headers: { cookie } },
      );
      assert.equal(detailResponse.status, 200);
      const detail = await detailResponse.json();
      assert.equal(
        detail.data.revision.receipt.snapshotManifestSha256,
        result.receipt.snapshotManifestSha256,
      );
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    const replay = await applyLocalEditorial(f.options);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, result.receipt);
    const original = await readFile(path.join(source, "data/events.v1.json"));
    try {
      await writeFile(path.join(source, "data/events.v1.json"), "{}");
      await assert.rejects(applyLocalEditorial(f.options), /快照已变化/);
    } finally {
      await writeFile(path.join(source, "data/events.v1.json"), original);
    }
    await writeFile(
      path.join(f.directory, "evidence.json"),
      JSON.stringify(f.evidence, null, 2),
    );
    await writeFile(
      path.join(f.directory, "proof.json"),
      JSON.stringify(f.proof, null, 2),
    );
    await writeFile(path.join(f.directory, "synthetic.key"), f.key, {
      mode: 0o600,
    });
    await writeFile(
      path.join(root, "reports/city-upgrade-f/local-editorial-success.json"),
      JSON.stringify(
        {
          directory: f.directory,
          output: result.output,
          revisionId: f.revision.id,
          snapshotManifestSha256: result.receipt.snapshotManifestSha256,
        },
        null,
        2,
      ),
    );
  } finally {
    f.store.close();
  }
});

test("完整候选构建后提交点前撤回不落完成标识，失败目录不接管", async () => {
  const f = await localEditorialFixture();
  let output;
  try {
    await assert.rejects(
      applyLocalEditorial({
        ...f.options,
        beforeCommit: (context) => {
          output = context.output;
          f.runtime.mutateEditorial(
            f.store,
            "withdraw",
            f.revision.id,
            {
              requestId: randomUUID(),
              expectedVersion: f.revision.version,
              note: "合成提交前撤回",
            },
            f.baseline,
            "合成管理员",
            Date.now(),
            () => {},
          );
        },
      }),
      /交付|撤回|维护/,
    );
    assert.ok(output);
    await assert.rejects(readFile(path.join(output, "completed.json")), {
      code: "ENOENT",
    });
    assert.equal(
      f.runtime.getEditorialRevision(f.store, f.revision.id).receipt,
      null,
    );
    assert.deepEqual(
      await readFile(path.join(root, "data/events.v1.json")),
      f.baseline,
    );
  } finally {
    f.store.close();
  }
});
