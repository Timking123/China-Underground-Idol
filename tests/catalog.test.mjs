import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import {
  buildGroupCatalog,
  writeGroupCatalog,
} from "../scripts/groupCatalog.mjs";
import {
  reviewedDirectory,
  eventGroupIds,
} from "../scripts/reviewedGroups.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const report = path.resolve(root, ".build/input-tests/catalog");
await mkdir(report, { recursive: true });
const modelText = await readFile(
  new URL("../src/catalog/model.ts", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(modelText, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  },
}).outputText;
const model = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`
);
// 本组金标锁定区域复核截止时点。全国叠加逐条由 nationCatalog.test 对照。
const catalog = await buildGroupCatalog(root, { through: "regional" });
const raw = await readFile(path.join(root, "data.js"), "utf8");
const source = JSON.parse(
  raw.replace(/^window.IDOL_MAP_DATA\s*=\s*/u, "").replace(/;\s*$/u, ""),
);
const observations = JSON.parse(
  await readFile(path.join(root, "data/follower-observations.v2.json"), "utf8"),
);
function checkDirectoryFollowers(group, entry) {
  const observed = observations.records.find(
    (item) =>
      item.groupId === group.id &&
      item.identityGate === "reviewed_directory" &&
      item.sourceUrl === group.officialUrl,
  );
  assert.equal(
    group.followers?.observedAt ?? null,
    observed?.followersObservedAt ?? entry.capturedAt,
    group.id,
  );
  assert.equal(
    group.followers?.value ?? null,
    observed?.followersValue ?? entry.followers,
    group.id,
  );
}
const current = JSON.parse(
  await readFile(path.join(root, "data/公开补充复核.json"), "utf8"),
).current;
const clone = (value) => JSON.parse(JSON.stringify(value));
const filters = (overrides) => ({
  ...model.defaultCatalogFilters(),
  ...overrides,
});
const one = () => ({ ...clone(catalog), groups: [clone(catalog.groups[0])] });
const known = (id) => catalog.groups.find((group) => group.id === id);
const ids = (groups) => groups.map((group) => group.id);

async function fixture(mutate = () => {}) {
  const directory = await mkdtemp(path.join(report, "catalog-"));
  const group = clone(source.groups[0]);
  group.weiboAvatarPath = null;
  group.avatarPath = null;
  group.preferredVisual = null;
  const input = {
    meta: { archiveCutoffDate: "2026-09-01", population: { total: 1 } },
    groups: [group],
  };
  mutate(input);
  await writeFile(
    path.join(directory, "data.js"),
    `window.IDOL_MAP_DATA=${JSON.stringify(input)};\n`,
    "utf8",
  );
  return directory;
}

test("完整保留399个稳定ID、375条历史存续与两个独立Lumina档案", () => {
  assert.equal(source.groups.length, 399);
  assert.equal(source.groups.filter((g) => g.isActive).length, 375);
  assert.equal(current.additions.length, 86);
  assert.equal(current.revisions.length, 31);
  assert.deepEqual(ids(catalog.groups), [
    ...ids(source.groups),
    ...ids(current.additions),
    ...ids(current.regional.newGroups),
  ]);
  assert.equal(current.regional.edits.length, 57);
  assert.equal(current.regional.newGroups.length, 297);
  assert.equal(catalog.groups.length, 782);
  assert.equal(
    model.filterCatalogGroups(catalog.groups, filters()).length,
    562,
  );
  assert.equal(
    model.filterCatalogGroups(catalog.groups, filters({ status: "all" }))
      .length,
    782,
  );
  assert.equal(known("g303").isActive, false);
  assert.equal(known("g123").isActive, false);
  assert.equal(known("g123").status, "暂停活动");
  assert.equal(
    known("g303").status,
    source.groups.find((g) => g.id === "g303").status,
  );
  assert.equal(known("g303").followers, null);
  assert.equal(
    model.parseCatalogGroupLink("?group=g303", catalog.groups).state,
    "valid",
  );
  assert.match(
    known("g303")
      .sources.map((s) => s.note)
      .join(" "),
    /依据用户确认，未取得官号解散公告/u,
  );
});

test("白名单投影没有UID、内部缓存或候选原始字段", () => {
  const blocked = new Set([
    "uid",
    "weiboUid",
    "candidateEvidence",
    "strictSnapshot",
    "rawResponse",
    "observationPackage",
    "sourceArchive",
    "baseX",
    "x",
    "y",
  ]);
  function inspect(value) {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      assert.equal(blocked.has(key), false, key);
      inspect(child);
    }
  }
  inspect(catalog);
  assert.ok(
    Buffer.byteLength(JSON.stringify(catalog)) < Buffer.byteLength(raw) / 3,
  );
});

test("粉丝沿用已采用观察时间，其他来源与未知地区不变，猜测标签不升级", () => {
  assert.equal(catalog.archiveDate, "2026-09-01");
  for (const group of catalog.groups) {
    const original = source.groups.find((item) => item.id === group.id);
    const area = current.regional.edits.find((item) => item.id === group.id);
    const entry = current.regional.newGroups.find(
      (item) => item.id === group.id,
    );
    if (entry) {
      assert.ok(
        !original && !current.additions.some((item) => item.id === group.id),
      );
      assert.equal(group.officialUrl, entry.profileUrl);
      checkDirectoryFollowers(group, entry);
      assert.equal(group.styleState, "uncertain");
      assert.deepEqual(group.founding, { province: null, city: null });
      assert.deepEqual(group.activity, {
        province: entry.province,
        city: entry.city,
      });
      for (const item of entry.evidence)
        assert.ok(
          group.sources.some((s) => s.url === item.url && s.note === item.note),
          entry.id,
        );
      continue;
    }
    if (!original) {
      const extra = current.additions.find((item) => item.id === group.id);
      assert.ok(extra);
      assert.equal(group.officialUrl, "https://weibo.com/u/" + extra.uid);
      checkDirectoryFollowers(group, extra);
      assert.equal(group.styleState, "uncertain");
      assert.deepEqual(group.founding, { province: null, city: null });
      assert.deepEqual(group.activity, {
        province: extra.province,
        city: extra.city,
      });
      assert.ok(group.sources.some((s) => s.url.endsWith("/" + extra.post)));
      continue;
    }
    for (const role of ["founding", "activity"]) {
      assert.deepEqual(group[role], {
        province: original.regionPlacement[role].province,
        city:
          role === "activity" && area
            ? area.city
            : original.regionPlacement[role].city,
      });
    }
    const observed = observations.records.find(
      (item) => item.groupId === group.id,
    );
    if (
      current.revisions.some(
        (r) => r.id === group.id && r.state === "accountChanged",
      )
    ) {
      assert.equal(group.officialUrl, null);
      assert.equal(group.followers, null);
      assert.ok(group.sources.every((s) => s.url !== original.profileUrl));
    } else {
      assert.equal(
        group.followers?.observedAt ?? null,
        observed?.followersObservedAt ??
          (original.followersValue == null
            ? null
            : (original.profileObservedAt ?? null)),
      );
      if (observed)
        assert.equal(group.followers.value, observed.followersValue);
    }
    assert.equal(group.styleLabel, original.editorialStyle.displayLabel);
    if (original.editorialStyle.epistemicStatus === "guess")
      assert.match(group.styleNote, /猜测/u);
  }
});

test("区域基线全档案可查，城市与省份按单团身份计数", () => {
  assert.deepEqual(model.archiveCounts(catalog.groups), {
    archives: 782,
    groups: 780,
    active: 562,
    accounts: 2,
  });
  const all = filters({ status: "all" });
  const singles = catalog.groups.filter(model.isGroupArchive);
  assert.deepEqual(
    ids(catalog.groups.filter((g) => !model.isGroupArchive(g))),
    ["g060", "g360"],
  );
  assert.equal(model.filterCatalogGroups(catalog.groups, all).length, 782);
  for (const id of ["g060", "g360"]) {
    const account = known(id);
    const search = (q) =>
      ids(model.filterCatalogGroups(catalog.groups, { ...all, q }));
    assert.deepEqual(search(id.toUpperCase()), [id]);
    for (const phrase of [account.name, account.handle, ...account.aliases])
      assert.ok(search(phrase).includes(id));
    for (const key of ["province", "city"]) {
      const name = account.activity[key];
      const restored = model.parseCatalogFilters(
        "?status=all&" + key + "=" + encodeURIComponent(name),
        catalog,
      );
      assert.equal(restored.ignored, false);
      const local = model.filterCatalogGroups(catalog.groups, restored.filters);
      assert.deepEqual(
        ids(local),
        ids(singles.filter((g) => g.activity[key] === name)),
      );
      assert.ok(local.length);
    }
  }
});

test("事务所沿革、明确别名、粉丝口径及品牌图保留", () => {
  const group = known("g060");
  assert.deepEqual(group.aliases, ["neokoro", "ne♡koro", "糖心SugarHeart"]);
  assert.match(group.followers.display, /事务所账号/u);
  assert.equal(
    group.followers.observedAt,
    observations.records.find((item) => item.groupId === "g060")
      ?.followersObservedAt ?? "2026-09-05T03:46:13.026Z",
  );
  assert.match(group.visual.src, /g060-brand-20260905/u);
  assert.match(group.visual.label, /不是当前成员海报/u);
  assert.ok(group.sources.some((item) => item.label === "组合更名通告"));
  assert.ok(
    group.sources.some((item) => /不是 neokoro 的粉丝量/u.test(item.note)),
  );
  assert.deepEqual(
    ids(model.filterCatalogGroups(catalog.groups, filters({ q: "NEOKORO" }))),
    ["g408"],
  );
  assert.deepEqual(
    ids(
      model.filterCatalogGroups(
        catalog.groups,
        filters({ q: "neokoro", status: "all" }),
      ),
    ).sort(),
    ["g060", "g408"],
  );
});

test("头像沿用已采用小图、保留观察日期且不放开身份阻塞", () => {
  const retired = ["g105", "g169", "g320", "g330", "g391"];
  const avatars = source.groups.filter(
    (g) => g.weiboAvatarPath || g.avatarPath,
  );
  const visuals = source.groups.filter((g) => g.preferredVisual?.assetPath);
  assert.equal(avatars.length, 398);
  assert.equal(visuals.length, 263);
  const currentIds = (rows) => ids(rows.filter((g) => !retired.includes(g.id)));
  assert.deepEqual(
    ids(catalog.groups.filter((g) => g.avatar)),
    currentIds(avatars),
  );
  assert.deepEqual(
    ids(catalog.groups.filter((g) => g.visual)),
    currentIds(visuals),
  );
  for (const id of retired) {
    const g = known(id);
    assert.equal(g.isActive, false);
    assert.equal(g.handle, "原账号用途已变");
    assert.equal(g.officialUrl, null);
    assert.equal(g.followers, null);
    assert.ok(g.sources.some((s) => s.label === "近况复核"));
    assert.ok(
      g.sources.every(
        (s) =>
          s.label === "近况复核" ||
          (g.wikiUrl && s.url === g.wikiUrl) ||
          current.regional.edits.some(
            (e) =>
              e.id === id &&
              e.evidence.some((a) => a.url === s.url && a.note === s.note),
          ),
      ),
    );
  }
  assert.equal(
    known("g057").avatar.src,
    "assets/weibo-api-avatar-candidates/g057.jpg",
  );
  assert.equal(
    known("g057").sources.find((s) => s.label === "资料头像来源").observedAt,
    "2026-09-02T13:04:46.191Z",
  );
  assert.equal(
    source.groups.find((g) => g.id === "g153").fieldEvidence.profileIdentity
      .state,
    "blocked",
  );
  assert.equal(known("g153").officialUrl, "https://weibo.com/u/8447113873");
  for (const g of source.groups.filter(
    (g) =>
      g.id !== "g153" &&
      g.fieldEvidence?.profileIdentity?.state === "blocked" &&
      !g.publicReview?.profile?.sourceUrl,
  ))
    assert.equal(known(g.id).officialUrl, null, g.id);
  assert.equal(known("g057").wikiUrl, null);
  for (const group of catalog.groups.filter((g) => g.visual))
    assert.match(group.visual.label, /未取得转载授权/u);
});

test("十二月复核只更新有证据的条目，不给新团虚构归档坐标", () => {
  const before = JSON.stringify(source.groups);
  const map = reviewedDirectory(source.groups, current, "archive");
  assert.deepEqual(
    eventGroupIds(raw, current, ids(source.groups)),
    ids(catalog.groups),
  );
  assert.throws(
    () => eventGroupIds(raw, current, ids(source.groups).reverse()),
    /历史目录错位/u,
  );
  assert.equal(JSON.stringify(source.groups), before);
  assert.deepEqual(ids(map.groups), ids(source.groups));
  assert.equal(map.groups.filter((g) => g.isActive).length, 345);
  assert.deepEqual(ids(map.changes.filter((g) => g.status === "已解散")), [
    "g038",
    "g171",
    "g201",
    "g261",
    "g266",
    "g340",
    "g172",
  ]);
  for (const id of ["g060", "g360"]) assert.equal(known(id).isActive, false);
  for (const r of current.additions) {
    const g = known(r.id);
    assert.equal(g.officialUrl, "https://weibo.com/u/" + r.uid);
    checkDirectoryFollowers(g, r);
    assert.ok(
      g.sources.some(
        (s) =>
          s.url === "https://weibo.com/detail/" + r.post &&
          s.observedAt === r.observedAt,
      ),
    );
    assert.equal(g.styleState, "uncertain");
  }
});

test("增量拒绝遗漏、错绑、账号复用、伪造时点、公司企划新团及额外字段", () => {
  const reject = (data) =>
    assert.throws(
      () => reviewedDirectory(source.groups, data, "current"),
      /团体增量复核失败/u,
    );
  reject(undefined);
  for (const mutate of [
    (c) => c.revisions.pop(),
    (c) => c.additions.pop(),
    (c) => {
      c.revisions[0].uid = c.revisions[1].uid;
    },
    (c) => {
      c.revisions[1] = c.revisions[0];
    },
    (c) => {
      c.additions[0].id = "g095";
    },
    (c) => {
      c.additions[0].id = "g001";
    },
    (c) => {
      c.additions[0].uid = c.revisions[0].uid;
    },
    (c) => {
      c.additions[0].uid = c.additions[1].uid;
    },
    (c) => {
      c.additions[0].handle = c.additions[1].handle.toUpperCase();
    },
    (c) => {
      c.additions[0].state = "agency";
    },
    (c) => {
      c.additions[0].state = "programme";
    },
    (c) => {
      c.additions[0].state = "accountChanged";
    },
    (c) => {
      c.additions[0].followers = -1;
    },
    (c) => {
      c.additions[0].post = "bad";
    },
    (c) => {
      c.additions[0].rawResponse = {};
    },
    (c) => {
      c.revisions[0].observedAt = "2026-02-30T00:00:00.000Z";
    },
    (c) => {
      c.additions[0].capturedAt = "2099-12-26T00:00:00.000Z";
    },
    (c) => {
      c.reviewedAt = "2099-12-26T00:00:00.000Z";
    },
  ]) {
    const c = clone(current);
    mutate(c);
    reject(c);
  }
});

test("搜索覆盖团名、官号和别名，多个词交集且不搜索内部内容", () => {
  assert.deepEqual(
    ids(
      model.filterCatalogGroups(
        catalog.groups,
        filters({ q: "ＣｈｕＰｉｄ OFFICIAL" }),
      ),
    ),
    ["g057"],
  );
  assert.equal(
    model.filterCatalogGroups(
      catalog.groups,
      filters({ q: "candidateEvidence" }),
    ).length,
    0,
  );
  assert.equal(
    model.filterCatalogGroups(
      catalog.groups,
      filters({ q: "ChuPid 不存在的词" }),
    ).length,
    0,
  );
});

const regional = [
  {
    ...known("g001"),
    id: "g901",
    activity: { province: "北京市", city: "北京市" },
    founding: { province: "广东省", city: "广州市" },
  },
  {
    ...known("g001"),
    id: "g902",
    activity: { province: "广东省", city: "广州市" },
    founding: { province: "北京市", city: "北京市" },
  },
  {
    ...known("g001"),
    id: "g903",
    activity: { province: "广东省", city: "深圳市" },
    founding: { province: null, city: null },
  },
  {
    ...known("g001"),
    id: "g904",
    activity: { province: null, city: null },
    founding: { province: null, city: null },
  },
];

test("省市条件取并集、与存续和搜索交集；未知城市只在不限时纳入", () => {
  assert.deepEqual(
    ids(
      model.filterCatalogGroups(
        regional,
        filters({ province: ["北京"], city: ["广州"] }),
      ),
    ),
    ["g901", "g902"],
  );
  assert.deepEqual(
    ids(model.filterCatalogGroups(regional, filters({ city: ["广州市"] }))),
    ["g902"],
  );
  assert.deepEqual(
    ids(model.filterCatalogGroups(regional, filters({ province: ["广东"] }))),
    ["g902", "g903"],
  );
  assert.deepEqual(ids(model.filterCatalogGroups(regional, filters())), [
    "g901",
    "g902",
    "g903",
    "g904",
  ]);
  assert.deepEqual(
    ids(
      model.filterCatalogGroups(
        regional,
        filters({ regionRole: "founding", city: ["北京"] }),
      ),
    ),
    ["g902"],
  );
  assert.deepEqual(
    model.filterCatalogGroups(
      regional,
      filters({ city: ["广州"], style: "不存在" }),
    ),
    [],
  );
});

test("地区后缀只等名归一，不推断归属或合并不同城市", () => {
  for (const [left, right] of [
    ["北京市", "北京"],
    ["广西壮族自治区", "广西"],
    ["广东省", "广东"],
  ]) {
    assert.equal(model.normalizeRegionName(left), right);
  }
  assert.notEqual(
    model.normalizeRegionName("广州市"),
    model.normalizeRegionName("深圳市"),
  );
  assert.equal(model.normalizeRegionName("constructor"), "constructor");
  assert.equal(model.normalizeRegionName("沙市"), "沙市");
});

test("查询参数按地区角色校验，序列化稳定并支持恢复同一结果", () => {
  const local = { ...catalog, groups: regional };
  const parsed = model.parseCatalogFilters(
    "?status=all&province=北京&city=广州市&city=广州",
    local,
  );
  assert.equal(parsed.ignored, false);
  const serialized = model.serializeCatalogFilters(parsed.filters);
  assert.equal(serialized.startsWith("?"), false);
  const restored = model.parseCatalogFilters(serialized, local);
  assert.deepEqual(ids(model.filterCatalogGroups(regional, restored.filters)), [
    "g901",
    "g902",
  ]);
  assert.equal(model.serializeCatalogFilters(restored.filters), serialized);
  assert.equal(model.serializeCatalogFilters(filters()), "");
  assert.equal(
    model.serializeCatalogFilters(
      filters({ city: ["深圳市", "广州", "广州市"] }),
    ),
    model.serializeCatalogFilters(filters({ city: ["广州市", "深圳"] })),
  );
  assert.equal(
    model.parseCatalogFilters("?regionRole=founding&city=深圳", local).ignored,
    true,
  );
});

test("恶意、超长、重复和未知参数明确降级", () => {
  for (const query of [
    "?q=a&q=b",
    "?status=bad",
    "?regionRole=bad",
    "?style=不存在",
    "?city=火星",
    "?uid=123",
    "?q=%00",
    "?q=%E0%A4",
    `?q=${"a".repeat(201)}`,
    `?${"a".repeat(4097)}`,
    `?${Array(65).fill("city=北京").join("&")}`,
  ]) {
    assert.equal(
      model.parseCatalogFilters(query, catalog).ignored,
      true,
      query.slice(0, 80),
    );
  }
  assert.equal(
    model.parseCatalogFilters("?q=one&q=two", catalog).filters.q,
    "",
  );
  for (const query of [
    "?group=g99999999",
    "?group=g001&group=g001",
    "?group=G001",
    "?group=../g001",
    "?group=g000000000",
    "?group=%00",
    "?group=%E0%A4",
  ]) {
    assert.equal(
      model.parseCatalogGroupLink(query, catalog.groups).state,
      "invalid",
      query,
    );
  }
  assert.equal(
    model.parseCatalogGroupLink("?q=x", catalog.groups).state,
    "none",
  );
});

test("安全链接拒绝执行协议、凭据、控制字符、反斜杠和编码攻击", () => {
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,x",
    "//example.com",
    "https://user:pass@example.com",
    "https://user@example.com",
    " https://example.com",
    "https://example.com/%0a",
    "https://example.com/\\x",
    "https://example.com/%5c",
    "https://example.com/%zz",
    "https://example.com/\t",
  ]) {
    assert.equal(model.isSafeCatalogUrl(url), false, url);
    const value = one();
    value.groups[0].officialUrl = url;
    assert.equal(model.validateCatalog(value).valid, false, url);
  }
  assert.equal(
    model.isSafeCatalogUrl("https://example.com/中文?q=1&x=2"),
    true,
  );
});

test("图片路径只接受公开资源，穿越与执行内容失败关闭", () => {
  for (const src of [
    "assets/avatars/../g001.jpg",
    "/assets/avatars/g001.jpg",
    "//x/g001.jpg",
    "data:image/svg+xml,x",
    "assets/avatars/g001.svg",
    "assets/avatars/%2e%2e.jpg",
    "assets/private/g001.jpg",
    "assets/avatars/g001.jpg?x=1",
  ]) {
    const value = one();
    value.groups[0].avatar.src = src;
    assert.equal(model.validateCatalog(value).valid, false, src);
  }
});

test("未知字段、缺字段、类型漂移、重复ID和非法日期失败关闭", () => {
  const mutations = [
    (c) => {
      c.secret = "x";
    },
    (c) => {
      c.groups[0].uid = "x";
    },
    (c) => {
      delete c.groups[0].handle;
    },
    (c) => {
      c.groups[0].isActive = "true";
    },
    (c) => {
      c.groups.push(clone(c.groups[0]));
    },
    (c) => {
      c.groups[0].activity = "北京";
    },
    (c) => {
      c.groups[0].avatar.extra = 1;
    },
    (c) => {
      c.groups[0].followers.value = -1;
    },
    (c) => {
      c.groups[0].followers.value = 1.5;
    },
    (c) => {
      c.groups[0].followers.observedAt = "2026-02-30";
    },
    (c) => {
      c.archiveDate = "2026-02-30";
    },
    (c) => {
      c.groups[0].sources[0].observedAt = "2026-09-01T00:00:00";
    },
    (c) => {
      c.groups[0].sources[0].extra = 1;
    },
    (c) => {
      c.groups[0].aliases = ["a", "a"];
    },
    (c) => {
      c.groups[0].styleState = "verified";
    },
    (c) => {
      c.groups = {};
    },
    (c) => {
      c.groups = new Array(1);
    },
    (c) => {
      c.groups[0].sources = new Array(1);
    },
    (c) => {
      c.groups[0].tags = new Array(1);
    },
  ];
  for (const mutate of mutations) {
    const value = one();
    mutate(value);
    const result = model.validateCatalog(value);
    assert.equal(result.valid, false);
    assert.ok(result.errors.length > 0);
    assert.equal(Object.hasOwn(result, "data"), false);
  }
});

test("合法空列表与空值仍可辨别，十倍合成规模保留全部条目", () => {
  assert.equal(model.validateCatalog({ ...catalog, groups: [] }).valid, true);
  const value = one();
  Object.assign(value.groups[0], {
    avatar: null,
    visual: null,
    followers: null,
    officialUrl: null,
    wikiUrl: null,
    aliases: [],
    tags: [],
    sources: [],
    founding: { province: null, city: null },
  });
  assert.equal(model.validateCatalog(value).valid, true);
  const groups = Array.from({ length: 10 }, (_, batch) =>
    catalog.groups.map((g, i) => ({
      ...g,
      id: `g${String(batch * catalog.groups.length + i + 1).padStart(4, "0")}`,
    })),
  ).flat();
  assert.equal(model.validateCatalog({ ...catalog, groups }).valid, true);
  assert.equal(
    model.filterCatalogGroups(groups, filters({ status: "all" })).length,
    10 * catalog.groups.length,
  );
});

test("运行入口缺失或损坏返回可读错误且不访问网络", async () => {
  const text = await readFile(
    new URL("../src/catalog/runtime.ts", import.meta.url),
    "utf8",
  );
  const js = ts.transpileModule(text, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  for (const supplied of [undefined, null, { bad: true }, catalog]) {
    let network = 0;
    const exports = {};
    const context = {
      exports,
      require: (name) => {
        assert.equal(name, "./model");
        return model;
      },
      window: { IDOL_GROUPS_DATA: supplied },
      fetch: () => {
        network += 1;
        throw new Error("禁止网络");
      },
    };
    vm.runInNewContext(js, context);
    const result = exports.readCatalog();
    assert.equal(result.valid, supplied === catalog);
    if (!result.valid) assert.ok(result.errors.length);
    assert.equal(network, 0);
  }
});

test("固定输入重复生成一致，写入仅在测试目录并可作为普通脚本读取", async () => {
  assert.deepEqual(
    await buildGroupCatalog(root, { through: "regional" }),
    catalog,
  );
  const directory = await fixture((input) => {
    input.groups[0].name = "</script><script>坏内容</script>";
  });
  await writeGroupCatalog(directory);
  const output = path.join(directory, "assets/groups-data.js");
  const first = await readFile(output, "utf8");
  await writeGroupCatalog(directory);
  assert.equal(await readFile(output, "utf8"), first);
  assert.equal(first.includes("</script>"), false);
  const context = { window: {} };
  vm.runInNewContext(first, context);
  assert.equal(
    context.window.IDOL_GROUPS_DATA.groups[0].name,
    "</script><script>坏内容</script>",
  );
  assert.equal(
    model.validateCatalog(context.window.IDOL_GROUPS_DATA).valid,
    true,
  );
});

test("来源脚本尾随执行、条数截断、未采用候选、缺资产均拒绝且不覆盖已有产物", async () => {
  const mutations = [
    (input) => {
      input.meta.population.total = 399;
    },
    (input) => {
      input.groups[0].weiboAvatarPath =
        "assets/weibo-api-avatar-candidates/g001.jpg";
      input.groups[0].editorialProfileSupplement = null;
    },
    (input) => {
      input.groups[0].weiboAvatarPath = "assets/avatars/missing.jpg";
    },
    (input) => {
      input.groups[0].profileUrl = "javascript:alert(1)";
    },
  ];
  for (const mutate of mutations) {
    const directory = await fixture(mutate);
    await mkdir(path.join(directory, "assets"));
    const output = path.join(directory, "assets/groups-data.js");
    await writeFile(output, "原产物", "utf8");
    await assert.rejects(writeGroupCatalog(directory));
    assert.equal(await readFile(output, "utf8"), "原产物");
  }
  const directory = await fixture();
  await writeFile(
    path.join(directory, "data.js"),
    `${raw}\nglobalThis.BAD=true;`,
    "utf8",
  );
  await assert.rejects(buildGroupCatalog(directory), SyntaxError);
  const candidateOnly = await fixture((input) => {
    input.groups[0].candidateEvidence = {
      avatarPath: "assets/avatars/missing.jpg",
      profileUrl: "javascript:alert(1)",
    };
  });
  assert.equal((await buildGroupCatalog(candidateOnly)).groups[0].avatar, null);
});
