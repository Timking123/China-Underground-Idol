import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  readFileSync,
  linkSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { ConsoleStore } from "../store.ts";
import { hashPassword } from "../crypto.ts";
import { createConsoleServer } from "../server.ts";
import { createSiteFileResolver } from "../security.ts";
import { createGeoLocator } from "../geo.ts";

const origin = "http://127.0.0.1";
const password = "合成发行路径回归专用密码-20260917";
const linkType = process.platform === "win32" ? "junction" : "dir";
async function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), "idol-release-test-"));
  const releases = path.join(root, "releases");
  const current = path.join(root, "current");
  const data = path.join(releases, "private");
  const keys = path.join(releases, "keys");
  const admin = path.join(releases, "admin");
  for (const name of ["A", "B", "private", "keys", "admin"]) {
    const directory = path.join(releases, name);
    mkdirSync(path.join(directory, "assets"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(directory, "index.html"), name);
    writeFileSync(
      path.join(directory, "assets/groups-data.js"),
      `window.IDOL_GROUPS = ${JSON.stringify({ release: name, whole: name.repeat(25000) })};`,
    );
  }
  mkdirSync(path.join(root, "outside/assets"), { recursive: true });
  writeFileSync(path.join(root, "outside/index.html"), "outside");
  writeFileSync(
    path.join(root, "outside/assets/groups-data.js"),
    'window.IDOL_GROUPS = {"release":"outside"};',
  );
  const key = randomBytes(32);
  const keyFile = path.join(keys, "master.key");
  writeFileSync(keyFile, key, { mode: 0o600 });
  let linked = false;
  const switchTo = (target) => {
    if (linked) unlinkSync(current);
    symlinkSync(target, current, linkType);
    linked = true;
  };
  switchTo(path.join(releases, "A"));
  const store = new ConsoleStore(data, key);
  store.put(
    "account",
    "admin",
    { username: "admin", passwordHash: await hashPassword(password) },
    Date.now(),
  );
  const options = {
    store,
    origin,
    trustedProxy: false,
    devStatic: true,
    adminDirectory: admin,
    siteDirectory: current,
    keyFile,
    geo: {
      ready: false,
      locate: async () => ({ country: "未知", province: "未知", city: "未知" }),
      close() {},
    },
  };
  const cleanup = [];
  t.after(async () => {
    for (const action of cleanup) await action();
    store.close();
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    assert.ok(path.basename(root).startsWith("idol-release-test-"));
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    releases,
    current,
    data,
    keys,
    keyFile,
    admin,
    store,
    options,
    switchTo,
    cleanup,
  };
}

async function client(base) {
  const login = await fetch(base + "/api/v1/admin/login", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const csrf = (await login.json()).data.csrf;
  return (route, method = "GET") =>
    fetch(base + route, {
      method,
      headers: { cookie, origin, "x-csrf-token": csrf },
    });
}

async function launch(t, fixture) {
  const server = createConsoleServer(fixture.options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fixture.cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, api: await client(base), base };
}

function pageview(base, page = "/") {
  return fetch(base + "/api/v1/pageviews", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ id: randomUUID(), path: page }),
  });
}

test("并发动态统计共享清单，回切、等长改写、硬链接和清单漂移均重新判定", async (t) => {
  const f = await setup(t);
  const page = "groups/g001.html";
  const manifest = "assets/public-artifacts.v1.json";
  const a = path.join(f.releases, "A");
  const b = path.join(f.releases, "B");
  const writeManifest = (folder, body) => {
    const filename = path.join(folder, manifest);
    writeFileSync(
      filename,
      JSON.stringify({
        schemaVersion: "idol-public-artifacts-v1",
        files: [
          {
            path: page,
            bytes: body.length,
            sha256: createHash("sha256").update(body).digest("hex"),
          },
        ],
      }),
    );
    utimesSync(filename, 1e9, 1e9);
  };
  for (const release of [a, b]) {
    mkdirSync(path.join(release, "groups"));
    writeFileSync(path.join(release, page), "AAAA");
    writeManifest(release, release === a ? "AAAA" : "BBBB");
  }
  const { base } = await launch(t, f);
  const request = async () => (await pageview(base, "/" + page)).status;
  const original = fsPromises.readFile;
  let reads = 0;
  const mock = t.mock.method(fsPromises, "readFile", async (file, ...args) => {
    if (path.basename(file) === path.basename(manifest)) reads++;
    return original(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(
      await Promise.all(Array.from({ length: 8 }, request)),
      Array(8).fill(200),
    );
    assert.equal(reads, 1);
    const html = path.join(a, page);
    writeFileSync(html, "CCCC");
    utimesSync(html, 1e9, 1e9);
    assert.equal(await request(), 400);
    assert.equal((await fetch(base + "/" + page)).status, 404);
    writeFileSync(html, "AAAA");
    assert.equal(await request(), 200);
    assert.equal(reads, 1);
    writeManifest(a, "CCCC");
    assert.equal(await request(), 400);
    writeManifest(a, "AAAA");
    assert.equal(await request(), 200);
    f.switchTo(b);
    assert.equal(await request(), 400);
    f.switchTo(a);
    assert.equal(await request(), 200);
    linkSync(html, path.join(f.data, "linked.html"));
    assert.equal(await request(), 400);
    assert.equal(
      f.store.db.prepare("SELECT count(*) AS n FROM visits").get().n,
      11,
    );
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("公开统计占满可用槽位仍可进入后台，会话可用且限额继续生效", async (t) => {
  const f = await setup(t);
  const full = Promise.withResolvers();
  const release = Promise.withResolvers();
  let entered = 0;
  f.options.geo.locate = async () => {
    if (++entered === 30) full.resolve(true);
    await release.promise;
    return { country: "测试", province: "未知", city: "未知" };
  };
  const { base, api } = await launch(t, f);
  const pending = Array.from({ length: 30 }, () => pageview(base));
  try {
    assert.equal(await Promise.race([full.promise, ...pending]), true);
    assert.equal((await pageview(base)).status, 503);
    assert.equal((await fetch(base + "/admin/")).status, 200);
    assert.equal((await api("/api/v1/admin/session")).status, 200);
  } finally {
    release.resolve();
    const responses = await Promise.all(pending);
    assert.ok(responses.every((response) => response.status === 200));
  }
  for (let i = 0; i < 30; i++) assert.equal((await pageview(base)).status, 200);
  assert.equal((await pageview(base)).status, 429);
  assert.equal((await api("/api/v1/admin/session")).status, 200);
});

test("地域库启动时验证并读入 IPv4/IPv6，查询不依赖原文件，关闭后不再返回地域", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "idol-geo-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // 每个合成 XDB 仅有一个向量条目和一个覆盖全范围的匹配段。
  for (const [version, prefix, country] of [
    [4, 0xc000, "甲"],
    [6, 0x2001, "乙"],
  ]) {
    const width = version === 4 ? 4 : 16;
    const pointer = 256 + 65536 * 8;
    const text = Buffer.from(country + "|省|市");
    const offset = pointer + width * 2 + 6;
    const db = Buffer.alloc(offset + text.length);
    db.writeUInt16LE(3, 0);
    db.writeUInt16LE(version, 16);
    db.writeUInt16LE(4, 18);
    for (const position of [8, 12, 256 + prefix * 8, 260 + prefix * 8])
      db.writeUInt32LE(pointer, position);
    db.fill(255, pointer + width, pointer + width * 2);
    db.writeUInt16LE(text.length, offset - 6);
    db.writeUInt32LE(offset, offset - 4);
    text.copy(db, offset);
    writeFileSync(path.join(folder, "ip2region_v" + version + ".xdb"), db);
  }
  const geo = createGeoLocator(folder);
  try {
    assert.equal(geo.ready, true);
    for (const version of [4, 6])
      writeFileSync(path.join(folder, "ip2region_v" + version + ".xdb"), "");
    const results = await Promise.all(
      ["192.0.2.1", "2001:db8::1", "127.0.0.1", "198.51.100.2"].map((ip) =>
        geo.locate(ip),
      ),
    );
    assert.deepEqual(
      results.map((region) => region.country),
      ["甲", "乙", "本地网络", "未知"],
    );
  } finally {
    geo.close();
  }
  assert.equal((await geo.locate("192.0.2.1")).country, "未知");
});

test("登录入口和管理工作台各自页脚均提供安全的备案链接", () => {
  const html = readFileSync(
    new URL("../public/index.html", import.meta.url),
    "utf8",
  );
  const footers = [
    ...html.matchAll(
      /<footer class="(login|console)-footer">([\s\S]*?)<\/footer>/gu,
    ),
  ];
  assert.deepEqual(
    footers.map((match) => match[1]),
    ["login", "console"],
  );
  for (const [, , body] of footers)
    assert.match(
      body,
      /<a\s+href="https:\/\/beian\.miit\.gov\.cn\/"\s+target="_blank"\s+rel="noopener noreferrer"\s*>粤ICP备2026186202号-2<\/a\s*>/u,
    );
});

test("同一HTTP服务随current A→B→A切换，catalog/system/devStatic读取一致", async (t) => {
  const fixture = await setup(t);
  const { api, base } = await launch(t, fixture);
  for (const name of ["A", "B", "A"]) {
    fixture.switchTo(path.join(fixture.releases, name));
    const response = await api("/api/v1/admin/catalog");
    assert.equal(response.status, 200);
    const data = (await response.json()).data;
    assert.equal(data.release, name);
    assert.equal(data.whole, name.repeat(25000));
    assert.equal(
      (await (await api("/api/v1/admin/system")).json()).data.siteAvailable,
      true,
    );
    assert.equal(await (await fetch(base + "/index.html")).text(), name);
    assert.equal((await fetch(base + "/api/v1/admin/catalog")).status, 401);
    assert.equal((await fetch(base + "/master.key")).status, 404);
  }
});

test("断链、越界、允许根本身和私人目录均失败关闭，包括发行文件内部链接", async (t) => {
  const fixture = await setup(t);
  const { api, base } = await launch(t, fixture);
  for (const target of [
    path.join(fixture.root, "missing"),
    path.join(fixture.root, "outside"),
    fixture.releases,
    fixture.data,
    fixture.keys,
    fixture.admin,
  ]) {
    fixture.switchTo(target);
    assert.equal((await api("/api/v1/admin/catalog")).status, 503);
    assert.equal(
      (await (await api("/api/v1/admin/system")).json()).data.siteAvailable,
      false,
    );
    assert.equal((await fetch(base + "/index.html")).status, 503);
  }
  fixture.switchTo(path.join(fixture.releases, "A"));
  const index = path.join(fixture.releases, "A/index.html");
  unlinkSync(index);
  linkSync(path.join(fixture.keys, "index.html"), index);
  assert.equal((await fetch(base + "/index.html")).status, 503);
  assert.equal(
    (await (await api("/api/v1/admin/system")).json()).data.siteAvailable,
    false,
  );
  const assets = path.join(fixture.releases, "A/assets");
  // 只删除本测试创建的公开合成目录，然后链接到同样是合成的私人目录。
  assert.ok(assets.startsWith(fixture.root + path.sep));
  rmSync(assets, { recursive: true });
  symlinkSync(path.join(fixture.keys, "assets"), assets, linkType);
  assert.equal((await api("/api/v1/admin/catalog")).status, 503);
  assert.equal((await fetch(base + "/assets/groups-data.js")).status, 503);
});

test("一次解析返回具体发行路径，current随后切换不改变本次读取", async (t) => {
  const fixture = await setup(t);
  const resolve = createSiteFileResolver(fixture.current, [
    fixture.data,
    fixture.keys,
    fixture.admin,
  ]);
  for (let index = 0; index < 30; index++) {
    const name = index % 2 ? "A" : "B";
    fixture.switchTo(path.join(fixture.releases, name));
    const filename = await resolve("assets/groups-data.js");
    fixture.switchTo(path.join(fixture.releases, name === "A" ? "B" : "A"));
    assert.equal(
      filename,
      path.join(fixture.releases, name, "assets/groups-data.js"),
    );
    assert.ok(readFileSync(filename, "utf8").includes(name.repeat(25000)));
  }
  await assert.rejects(resolve("../keys/master.key"));
});

test("公开目录异步解析期间注销，会话复查仍阻止catalog/system响应", async (t) => {
  const fixture = await setup(t);
  const { api } = await launch(t, fixture);
  const original = fsPromises.realpath;
  let release;
  let entered;
  const barrier = new Promise((resolve) => {
    entered = resolve;
  });
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const mock = t.mock.method(fsPromises, "realpath", async (...args) => {
    if (args[0] === fixture.current) {
      entered();
      await wait;
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const pending = [api("/api/v1/admin/catalog"), api("/api/v1/admin/system")];
    await barrier;
    assert.equal((await api("/api/v1/admin/logout-all", "POST")).status, 200);
    release();
    for (const result of await Promise.all(pending))
      assert.equal(result.status, 401);
  } finally {
    release();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test(
  "真实main子进程保留current配置并在运行中跟随A→B→A",
  { timeout: 15000 },
  async (t) => {
    const fixture = await setup(t);
    const reservation = createNetServer();
    await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const port = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        process.env.CONSOLE_TEST_MAIN ??
          path.resolve("maintenance/console/main.ts"),
        "serve",
        "--data-dir",
        fixture.data,
        "--key-file",
        fixture.keyFile,
        "--admin-dir",
        fixture.admin,
        "--site-dir",
        fixture.current,
        "--origin",
        origin,
        "--port",
        String(port),
        "--dev",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const closed = new Promise((resolve) => child.once("close", resolve));
    fixture.cleanup.push(async () => {
      child.kill();
      await closed;
    });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("已监听")) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`服务提前退出，退出码 ${code}`)),
      );
    });
    const api = await client(`http://127.0.0.1:${port}`);
    for (const name of ["A", "B", "A"]) {
      fixture.switchTo(path.join(fixture.releases, name));
      const result = await api("/api/v1/admin/catalog");
      assert.equal(result.status, 200);
      assert.equal((await result.json()).data.release, name);
    }
  },
);
