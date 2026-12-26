import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import test from "node:test";
import { fieldVersion } from "../src/content/field-version.ts";
import {
  correctionError,
  correctionQuery,
  resolveField,
} from "../src/content/correction.ts";

const expected = (material) =>
  createHash("sha256").update(material).digest("hex");

test("空串、多字节、分块边界及长材料在原生和离线环境中均与维护端版本一致", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  t.after(() => Object.defineProperty(globalThis, "crypto", original));
  let attempts = 0;
  const materials = [
    "",
    "中文🎫𠮷\n剧场",
    "a".repeat(55),
    "b".repeat(56),
    "c".repeat(64),
    "主办方".repeat(18000),
  ];
  for (const crypto of [
    webcrypto,
    undefined,
    {},
    {
      get subtle() {
        throw new Error("接口受限");
      },
    },
    {
      subtle: {
        digest() {
          throw new Error("同步拒绝");
        },
      },
    },
    {
      subtle: {
        async digest() {
          attempts++;
          throw new Error("异步拒绝");
        },
      },
    },
    {
      subtle: {
        async digest() {
          return new ArrayBuffer(31);
        },
      },
    },
  ]) {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: crypto,
    });
    for (const material of materials)
      assert.equal(await fieldVersion(material), expected(material));
  }
  assert.equal(attempts, materials.length);
});

test("字段版本只取公开记录，链接不能设置现值、版本或账号私密信息", async () => {
  const search = "?kind=group&id=g001&field=handle";
  const ref = correctionQuery(
    search + "&before=伪造&version=" + "f".repeat(64),
  );
  assert.deepEqual(ref, { kind: "group", id: "g001", field: "handle" });
  const group = {
    id: "g001",
    name: "合成乐团🎫",
    handle: "@公开账号",
    aliases: [],
    activity: { city: "深圳" },
    founding: { city: null },
    sources: [],
  };
  const resolve = (record) =>
    resolveField(ref, {
      groups: [record],
      events: [],
      archiveDate: "2026-12-26",
    });
  const current = resolve(group);
  assert.equal(current.snapshot.before, group.handle);
  assert.equal(
    await fieldVersion(current.material),
    expected(JSON.stringify(["group", "g001", "handle", [group]])),
  );
  const changed = resolve({ ...group, name: "合成团体🎫" });
  assert.notEqual(
    await fieldVersion(changed.material),
    await fieldVersion(current.material),
  );
  for (const invalid of [
    search + "&id=g002",
    search + "&field=name",
    search + "&contact=private",
    "?kind=group&id=g001&field=constructor",
    "?kind=group&id=g001%00&field=name",
    "?kind=event&id=%3Cscript%3E&field=venue",
    search + "&before=" + "x".repeat(2048),
  ])
    assert.equal(correctionQuery(invalid), null);
  assert.match(
    correctionError(ref, "建议账号", "", "https://example.org/notice"),
    /人工复核/u,
  );
  assert.match(
    correctionError(
      ref,
      "建议账号",
      "private@example.org",
      "https://example.org/notice",
    ),
    /私人联系方式/u,
  );
  assert.match(
    correctionError(
      ref,
      "建议账号",
      "合成说明",
      "https://user:secret@example.org/",
    ),
    /公开原文/u,
  );
});
