import assert from "node:assert/strict";
import { test } from "node:test";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ConsoleStore } from "../store.ts";
import { packageMigration } from "../../../scripts/packageMigration.mjs";

const python = process.platform === "linux" ? "/usr/bin/python3" : "python";

// 只在本次合成夹具内模拟工具安装，不改共享构建目录的权限或属主。
function privateTools(root, tools) {
  const directory = path.join(root, "tools");
  mkdirSync(directory, { mode: 0o700 });
  if (process.platform !== "win32") {
    const info = lstatSync(directory);
    assert.equal(info.uid, process.geteuid());
    assert.equal(info.mode & 0o777, 0o700);
  }
  const names = ["snapshot.py", "verify-release.py", "verify-store.mjs"];
  const files = ["manifest.json", ...names];
  assert.deepEqual(readdirSync(tools.output).sort(), files);
  for (const name of files)
    copyFileSync(path.join(tools.output, name), path.join(directory, name));
  // 非 root 的生产入口先拒绝工具目录，夹具仍须逐项验证本次打包的完整性。
  const manifest = JSON.parse(
    readFileSync(path.join(directory, "manifest.json"), "utf8"),
  );
  assert.deepEqual(manifest, {
    schemaVersion: "idol-migration-tools-v1",
    files: tools.files,
  });
  assert.deepEqual(Object.keys(manifest.files).sort(), names);
  for (const name of names) {
    const bytes = readFileSync(path.join(directory, name));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      manifest.files[name],
      name,
    );
  }
  return directory;
}

test("在线 backup 纳入 WAL，原 key 验证旧新 bucket 与原始到期；只读核验拒绝错 key/空库", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "idol-migration-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, "live"),
    copy = path.join(root, "snapshot"),
    key = randomBytes(32);
  mkdirSync(copy, { mode: 0o700 });
  const keyFile = path.join(root, "master.key");
  writeFileSync(keyFile, key, { mode: 0o600 });
  const store = new ConsoleStore(live, key);
  const time = 1_700_000_000_000;
  try {
    store.db.exec("PRAGMA wal_autocheckpoint=0");
    store.put(
      "account",
      "admin",
      { username: "synthetic", passwordHash: "synthetic" },
      time,
    );
    store.put(
      "sessions",
      "old-session",
      { createdAt: time, touchedAt: time + 1 },
      time,
    );
    store.put(
      "editorial-revisions",
      "new-revision",
      { status: "draft", details: "合成迁移隐私哨兵" },
      time + 2,
    );
    store.put(
      "future-encrypted-bucket",
      "future-id",
      { preserved: true },
      time + 3,
    );
    store.db
      .prepare("INSERT INTO limits VALUES (?,?,?)")
      .run("synthetic-limit", time + 999, 3);
    assert.ok(readFileSync(`${store.filename}-wal`).length > 0);
    const source = fileURLToPath(
      new URL("../../migration/snapshot.py", import.meta.url),
    );
    const py =
      "import importlib.util,sys;from pathlib import Path;s=importlib.util.spec_from_file_location('migration',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.online_database_copy(Path(sys.argv[2]),Path(sys.argv[3]))";
    const result = spawnSync(
      python,
      [
        "-B",
        "-c",
        py,
        source,
        store.filename,
        path.join(copy, "console.sqlite"),
      ],
      { encoding: "utf8", timeout: 20000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const restored = new ConsoleStore(copy, key, { readOnly: true });
    try {
      assert.deepEqual(restored.get("future-encrypted-bucket", "future-id"), {
        preserved: true,
      });
      assert.equal(
        restored.get("editorial-revisions", "new-revision").status,
        "draft",
      );
      assert.equal(restored.get("sessions", "old-session").touchedAt, time + 1);
      assert.equal(
        restored.db.prepare("SELECT expires FROM limits").get().expires,
        time + 999,
      );
      assert.equal(
        restored.db
          .prepare("SELECT updated_at FROM records WHERE bucket='sessions'")
          .get().updated_at,
        time,
      );
    } finally {
      restored.close();
    }
    const before = readFileSync(path.join(copy, "console.sqlite"));
    assert.throws(
      () => new ConsoleStore(copy, randomBytes(32), { readOnly: true }),
    );
    assert.deepEqual(readFileSync(path.join(copy, "console.sqlite")), before);
    assert.equal(before.includes(Buffer.from("合成迁移隐私哨兵")), false);
    const tools = await packageMigration(
      fileURLToPath(new URL("../../../", import.meta.url)),
    );
    const directory = privateTools(root, tools);
    const validate =
      "import importlib.util,sys,json;from pathlib import Path;s=importlib.util.spec_from_file_location('migration',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(json.dumps(m.inspect_database(Path(sys.argv[2]),Path(sys.argv[3]),Path(sys.argv[4]),sys.argv[5])))";
    const cli = spawnSync(
      python,
      [
        "-B",
        "-c",
        validate,
        path.join(directory, "snapshot.py"),
        copy,
        keyFile,
        directory,
        process.execPath,
      ],
      { encoding: "utf8", timeout: 20000 },
    );
    // 账户、会话、修订、未知桶及原库的密钥校验记录均须可读。
    const expected = {
      status: "verified",
      records: 5,
      visits: 0,
      initialized: false,
    };
    if (process.platform !== "win32" && process.geteuid() !== 0) {
      assert.equal(cli.status, 1, cli.stderr);
      assert.match(
        cli.stderr.trimEnd(),
        /(?:^|\n)RuntimeError: tool_directory_not_private_root$/u,
      );
      assert.equal(cli.stdout, "");
    } else {
      assert.equal(cli.status, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout), expected);
    }
    // 各平台均独立执行本次生成的只读工具，只传入合成副本与原测试密钥。
    const verified = spawnSync(
      process.execPath,
      [
        path.join(directory, "verify-store.mjs"),
        "--data-dir",
        copy,
        "--key-file",
        keyFile,
      ],
      { encoding: "utf8", timeout: 20000 },
    );
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(JSON.parse(verified.stdout), expected);
    assert.deepEqual(readFileSync(path.join(copy, "console.sqlite")), before);
    const empty = path.join(root, "empty");
    mkdirSync(empty, { mode: 0o700 });
    writeFileSync(path.join(empty, "console.sqlite"), Buffer.alloc(0), {
      mode: 0o600,
    });
    assert.throws(() => new ConsoleStore(empty, key, { readOnly: true }));
    assert.equal(readFileSync(path.join(empty, "console.sqlite")).length, 0);
  } finally {
    store.close();
  }
});
