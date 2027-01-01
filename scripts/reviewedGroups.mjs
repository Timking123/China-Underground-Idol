import path from "node:path";
import { lstat, readFile } from "node:fs/promises";

// 仅投影编辑已确认的团体资料。新团没有旧图坐标、音乐轴或历史采集资格。
const states = new Map([
  ["active", ["有活动记录", true]],
  ["debut", ["已公布初披露", false]],
  ["ending", ["已公告后续安排", true]],
  ["return", ["已恢复活动", true]],
  ["disbanded", ["已解散", false]],
  ["paused", ["暂停活动", false]],
  ["lineupEnded", ["原体制已结束", false]],
  ["accountChanged", ["账号用途变更，团体状态待核", false]],
  ["check", ["近况待核", false]],
  ["historical", ["历史活动记录", false]],
  ["announced", ["有演出预告", false]],
  ["agency", ["事务所账号", false]],
  ["programme", ["企划账号", false]],
  ["limited", ["限定组合", false]],
  ["preparing", ["筹备中", false]],
  ["transition", ["已公布新体制", true]],
]);
function check(ok, id) {
  if (!ok) throw new Error("团体增量复核失败：" + id);
}
function keys(item, names) {
  return (
    !!item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    Object.keys(item).length === names.length &&
    names.every((k) => Object.hasOwn(item, k))
  );
}
function time(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function text(value, limit = 128) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= limit &&
    value.trim() === value &&
    !/[<>]/u.test(value) &&
    ![...value].some((c) => c.charCodeAt(0) < 32)
  );
}
async function readReviewFile(dir, name) {
  const filename = path.join(dir, name);
  const info = await lstat(filename).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  check(info.isFile() && !info.isSymbolicLink(), "复核源");
  return readFile(filename);
}

// 只有在全国补证存在时才依赖城市字典，旧版独立活动档案仍可单独读取。
export async function readCurrentReview(root, through = "nation", capture) {
  const dir = path.join(root, "data");
  const parent = await lstat(dir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!parent) return undefined;
  check(!parent.isSymbolicLink(), "data 禁止符号链接");
  check(parent.isDirectory(), "data");
  // 快照必须封存解析所用的原字节，不能再读一次可能已经换版的文件。
  return readReviewLayers(async (name) => {
    if (name.startsWith("geography/")) {
      const folder = await lstat(path.join(dir, "geography"));
      check(folder.isDirectory() && !folder.isSymbolicLink(), "地理目录");
    }
    const bytes = await readReviewFile(dir, name);
    if (bytes === undefined) return undefined;
    capture?.("data/" + name, bytes);
    return bytes.toString("utf8");
  }, through);
}

// 维护端的独立合成基线与真实文件沿用完全相同的解析规则。
export async function readReviewLayers(read, through = "nation") {
  const original = await read("公开补充复核.json");
  const review = original === undefined ? undefined : parseReview(original);
  if (through === "regional") return review;
  const supplement = await read("nation-reviewed.v1.json");
  if (supplement === undefined) return review;
  const nation = JSON.parse(supplement);
  check(
    keys(nation, ["schemaVersion", "records"]) &&
      nation.schemaVersion === "nation-reviewed-v1" &&
      Array.isArray(nation.records),
    "全国复核清单",
  );
  if (!nation.records.length) return review;
  const cities = await read("geography/cities.v1.json");
  check(cities, "缺少地理字典");
  return { ...review, nation, geography: JSON.parse(cities) };
}
export function parseReview(value) {
  const input = JSON.parse(value);
  check(input?.schemaVersion === "public-reviewed-supplement-v1", "版本");
  return Object.hasOwn(input, "current") ? input.current : undefined;
}

// 活动录入、日历构建与发布均通过同一身份核准门。原图坐标仍只在旧档案中存在。
export function eventGroupIds(displayText, review, expected) {
  const match = /^\s*window\.IDOL_MAP_DATA\s*=\s*([\s\S]*?)\s*;?\s*$/u.exec(
    displayText,
  );
  check(match, "档案格式");
  const { groups } = JSON.parse(match[1]);
  check(
    Array.isArray(groups) &&
      groups.length === new Set(groups.map((g) => g.id)).size &&
      groups.every((g) => text(g.id)),
    "档案编号",
  );
  if (expected)
    check(
      groups.length === expected.length &&
        groups.every((g, i) => g.id === expected[i]),
      "历史目录错位",
    );
  return reviewedDirectory(groups, review, "current").groups.map((g) => g.id);
}
export function reviewedDirectory(groups, review, mode, now = new Date()) {
  if (!Object.hasOwn(review ?? {}, "nation"))
    return historicalDirectory(groups, review, mode, now);
  const { nation, geography, ...previous } = review;
  const base = historicalDirectory(
    groups,
    Object.keys(previous).length ? previous : undefined,
    "current",
    now,
  );
  const updated = applyNation(
    base.groups,
    nation,
    geography,
    now,
    previous.revisions ?? [],
  );
  if (mode !== "archive") return { ...base, groups: updated };

  // 新档不进历史坐标系，既有档案仅同步有来源的状态，不覆盖历史资料和观察值。
  const changes = new Map(base.changes.map((item) => [item.id, item]));
  for (const group of updated) {
    // 历史图仍对应旧账号，不能把新号的活动状态标到旧号上。
    if (
      group.directoryOnly ||
      group.nationReview?.accountMove ||
      !group.nationReview?.state
    )
      continue;
    const { id, status, isActive } = group;
    changes.set(id, {
      ...changes.get(id),
      id,
      status,
      isActive,
      reviewEvidence: group.nationReview.evidence[0],
    });
  }
  return {
    groups: groups.map((g) =>
      changes.has(g.id) ? { ...g, ...changes.get(g.id) } : g,
    ),
    changes: [...changes.values()],
  };
}

function historicalDirectory(groups, review, mode, now) {
  if (groups.length === 399)
    check(
      review?.revisions?.length >= 31 &&
        review?.additions?.length >= 86 &&
        review?.regional?.edits?.length >= 57 &&
        review?.regional?.newGroups?.length >= 297,
      "缺少本轮复核记录",
    );
  if (review === undefined) return { groups, changes: [] };
  check(
    keys(review, [
      "schemaVersion",
      "reviewedAt",
      "revisions",
      "additions",
      ...(Object.hasOwn(review ?? {}, "regional") ? ["regional"] : []),
    ]) &&
      review.schemaVersion === "idol-current-groups-v1" &&
      time(review.reviewedAt) &&
      Date.parse(review.reviewedAt) <= now.getTime() &&
      Array.isArray(review.revisions) &&
      Array.isArray(review.additions),
    "清单",
  );
  const prev = new Map(groups.map((g) => [g.id, g]));
  const known = new Set(groups.map((g) => String(g.weiboUid)));
  const verifiedAccount = new Map(
    groups.filter((g) => g.weiboUid).map((g) => [String(g.weiboUid), g.id]),
  );
  const handles = new Set(groups.map((g) => g.handle?.toLowerCase()));
  const byId = new Set(),
    changes = [];
  const common = ["id", "uid", "state", "post", "observedAt", "note"];
  const verify = (r, extras) => {
    check(
      keys(r, [...common, ...extras]) &&
        typeof r.id === "string" &&
        /^g\d{3,8}$/u.test(r.id) &&
        !byId.has(r.id) &&
        typeof r.uid === "string" &&
        /^\d{6,20}$/u.test(r.uid) &&
        states.has(r.state) &&
        typeof r.post === "string" &&
        /^\d{14,20}$/u.test(r.post) &&
        time(r.observedAt) &&
        r.observedAt <= review.reviewedAt &&
        text(r.note, 500),
      r?.id || "条目",
    );
    byId.add(r.id);
    const [status, isActive] = states.get(r.state);
    return {
      status,
      isActive,
      reviewEvidence: {
        url: "https://weibo.com/detail/" + r.post,
        note: r.note,
        observedAt: r.observedAt,
      },
    };
  };
  for (const r of review.revisions) {
    const patch = verify(r, ["name", "handle"]);
    const group = prev.get(r.id);
    check(
      group &&
        verifiedAccount.get(r.uid) === r.id &&
        String(group.weiboUid) === r.uid &&
        (r.name === null || text(r.name)) &&
        (r.handle === null ||
          (text(r.handle) && /^@[\p{L}\p{N}_-]+$/u.test(r.handle))) &&
        (!r.handle ||
          group.handle.toLowerCase() === r.handle.toLowerCase() ||
          !handles.has(r.handle.toLowerCase())),
      r.id,
    );
    if (r.handle) handles.add(r.handle.toLowerCase());
    const identity =
      r.name || r.handle
        ? {
            name: r.name || group.name,
            handle: r.handle || group.handle,
            handleKey: (r.handle || group.handle).replace(/^@/u, ""),
            priorLabels: [group.name, group.handle],
          }
        : {};
    if (r.state === "accountChanged")
      Object.assign(patch, {
        retiredAccount: true,
        profileUrl: null,
        followerObservation: null,
        editorialProfileSupplement: null,
        candidateEvidence: null,
        profileBio: null,
        profileDisplayName: null,
        avatarSourcePage: null,
        profileCoverSourcePage: null,
        notes: null,
      });
    changes.push({ id: r.id, ...patch, ...identity });
  }
  const added = review.additions.map((r) => {
    const state = verify(r, [
      "name",
      "handle",
      "province",
      "city",
      "followers",
      "capturedAt",
    ]);
    check(
      !prev.has(r.id) &&
        r.id !== "g095" &&
        !["agency", "programme", "accountChanged"].includes(r.state) &&
        !known.has(r.uid) &&
        text(r.name) &&
        text(r.handle) &&
        /^@[\p{L}\p{N}_-]+$/u.test(r.handle) &&
        !handles.has(r.handle.toLowerCase()) &&
        (r.province === null || text(r.province, 40)) &&
        (r.city === null || (!!r.province && text(r.city, 48))) &&
        Number.isSafeInteger(r.followers) &&
        r.followers >= 0 &&
        time(r.capturedAt) &&
        r.capturedAt <= review.reviewedAt,
      r.id,
    );
    known.add(r.uid);
    handles.add(r.handle.toLowerCase());
    return {
      id: r.id,
      name: r.name,
      handle: r.handle,
      ...state,
      profileUrl: "https://weibo.com/u/" + r.uid,
      profileObservedAt: r.capturedAt,
      followersValue: r.followers,
      followersDisplay: String(r.followers),
      regionPlacement: { activity: { province: r.province, city: r.city } },
      editorialStyle: { epistemicStatus: "uncertain" },
      directoryOnly: true,
    };
  });
  const index = new Map(changes.map((c) => [c.id, c]));
  const projected = groups.map((group) =>
    index.has(group.id) ? { ...group, ...index.get(group.id) } : group,
  );
  if (Object.hasOwn(review, "regional"))
    return applyRegional(
      [...projected, ...added],
      changes,
      review.regional,
      review.reviewedAt,
      now,
      mode,
    );
  return {
    groups: mode === "archive" ? projected : [...projected, ...added],
    changes,
  };
}

// 同一份可复核名录同时服务目录、活动绑定、城市统计。区域复核不改成立地、图位或旧关注数。
const citiesByProvince = new Map([
  [
    "广东省",
    new Set(
      "广州 深圳 珠海 东莞 佛山 惠州 中山 江门 肇庆 汕头 汕尾 梅州 潮州 揭阳 韶关 阳江 湛江 茂名 云浮 清远 河源"
        .split(" ")
        .map((name) => name + "市"),
    ),
  ],
  ["香港特别行政区", new Set(["香港"])],
  ["澳门特别行政区", new Set(["澳门"])],
]);

function evidenceLink(url) {
  if (
    !text(url, 2048) ||
    !/^https:\/\/[a-z0-9.-]+\//u.test(url) ||
    /[\s\\]/u.test(url)
  )
    return false;
  try {
    const link = new URL(url);
    if (
      [...decodeURIComponent(url)].some(
        (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
      )
    )
      return false;
    return (
      !link.username &&
      !link.password &&
      link.hostname.includes(".") &&
      !link.port &&
      !/^[\d.]+$/u.test(link.hostname) &&
      !/[\s\\<>]/u.test(decodeURIComponent(url).replaceAll(" ", ""))
    );
  } catch {
    return false;
  }
}

function validateRegionalProfile(record) {
  const { profileUrl: url, handle, id } = record;
  if (url === null) {
    check(
      handle === null &&
        record.followers === null &&
        record.evidence.length >= 2,
      id,
    );
    return;
  }
  check(
    evidenceLink(url) &&
      text(handle) &&
      /^@[\p{L}\p{M}\p{N}_.-]+$/u.test(handle),
    id,
  );
  const slug = handle.slice(1);
  // 主页按平台核对，不能把任意活动链接或成员链接自动当作团体官号。
  check(
    (/^https:\/\/weibo\.com\/u\/[1-9]\d{5,19}$/u.test(url) &&
      !handle.includes(".")) ||
      (record.followers === null &&
        /^[A-Za-z0-9_.-]+$/u.test(slug) &&
        !/^\.+$/u.test(slug) &&
        [
          "https://www.instagram.com/" + slug + "/",
          "https://www.youtube.com/@" + slug,
          "https://www.facebook.com/" + slug + "/",
          "https://x.com/" + slug,
        ].includes(url)),
    id,
  );
}

function applyRegional(groups, changes, regional, baselineAt, now, mode) {
  check(
    keys(regional, ["schemaVersion", "reviewedAt", "edits", "newGroups"]) &&
      regional.schemaVersion === "idol-regional-review-v1" &&
      time(regional.reviewedAt) &&
      regional.reviewedAt >= baselineAt &&
      Date.parse(regional.reviewedAt) <= now.getTime() &&
      Array.isArray(regional.edits) &&
      Array.isArray(regional.newGroups),
    "区域复核清单",
  );
  const byId = new Map(groups.map((g) => [g.id, g]));
  const profiles = new Map();
  const handles = new Set();
  const norm = (s) => s.normalize("NFKC").toLowerCase();
  const localName = (name, province) =>
    [province, norm(name).replace(/[\s\p{P}]+/gu, "")].join("/");
  const localNames = new Set(
    groups.map((g) => localName(g.name, g.regionPlacement?.activity?.province)),
  );
  for (const g of groups) {
    if (g.handle) handles.add(norm(g.handle));
    if (g.weiboUid) profiles.set("https://weibo.com/u/" + g.weiboUid, g);
    if (g.profileUrl) profiles.set(norm(g.profileUrl), g);
  }
  const seen = new Set();
  const common = ["id", "city", "state", "aliases", "evidence"];
  const read = (row, fields, province) => {
    const hasAlsoIn = Object.hasOwn(row ?? {}, "alsoIn");
    check(
      keys(row, [...common, ...fields, ...(hasAlsoIn ? ["alsoIn"] : [])]) &&
        typeof row.id === "string" &&
        /^g[1-9]\d{2,7}$/u.test(row.id) &&
        !seen.has(row.id),
      row?.id ?? "区域条目",
    );
    const { id, aliases, evidence, city, state } = row;
    seen.add(id);
    check(
      citiesByProvince.has(province) &&
        (city === null || citiesByProvince.get(province).has(city)) &&
        Array.isArray(aliases) &&
        aliases.length <= 24 &&
        aliases.every((a) => text(a)) &&
        new Set(aliases.map(norm)).size === aliases.length &&
        (state === null ||
          (states.has(state) &&
            !["agency", "programme", "accountChanged"].includes(state))) &&
        Array.isArray(evidence) &&
        evidence.length &&
        evidence.length <= (hasAlsoIn ? 12 : 8) &&
        evidence.every(
          (e) =>
            keys(e, ["url", "note"]) &&
            evidenceLink(e.url) &&
            text(e.note, 500),
        ) &&
        new Set(evidence.map((e) => e.url)).size === evidence.length,
      id,
    );
    // 跨城活动独立列明，保持团体仅计入一个主要城市。仅有客演记录不自动生成跨城标签。
    const list = Array.isArray(row.alsoIn);
    const otherCities = list ? [...row.alsoIn] : [row.alsoIn];
    if (hasAlsoIn)
      check(
        city !== null &&
          (!list || otherCities.length >= 2) &&
          new Set(otherCities).size === otherCities.length &&
          otherCities.every(
            (other) =>
              citiesByProvince.get(province).has(other) &&
              other !== city &&
              evidence.some((e) => e.note.includes(other.replace(/市$/u, ""))),
          ),
        id,
      );
    // 保留原来的八条一般依据。只有独立的跨城记录可以使用额外位置。
    if (evidence.length > 8)
      check(
        evidence.filter(
          (e) =>
            !otherCities.some((c) => e.note.includes(c.replace(/市$/u, ""))),
        ).length <= 8,
        id,
      );
    const [status, isActive] = states.get(state) ?? [];
    return {
      ...(state !== null ? { status, isActive } : {}),
      regionalEvidence: evidence.map((e) => ({
        ...e,
        observedAt: regional.reviewedAt,
      })),
      regionalAliases: aliases,
      ...(hasAlsoIn
        ? {
            secondaryTags: [
              ...new Set([
                ...(byId.get(id)?.secondaryTags ?? []),
                ...otherCities.map((other) => "跨城活动 · " + other),
              ]),
            ],
          }
        : {}),
    };
  };

  const mapChanges = new Map(changes.map((v) => [v.id, v]));
  for (const edit of regional.edits) {
    const old = byId.get(edit?.id);
    const activity = old?.regionPlacement?.activity;
    const patch = read(edit, ["uid", "restoreProfile"], activity?.province);
    const { id, uid, city, restoreProfile } = edit;
    check(
      old &&
        typeof uid === "string" &&
        /^\d{6,20}$/u.test(uid) &&
        (old.weiboUid
          ? String(old.weiboUid) === uid
          : old.profileUrl === "https://weibo.com/u/" + uid) &&
        (activity.city == null || activity.city === city) &&
        typeof restoreProfile === "boolean" &&
        (!old.retiredAccount || (edit.state === null && !restoreProfile)),
      id,
    );
    if (restoreProfile) {
      // 历史档中被阻断的个人资料仍不可用。只接受另经核准、同 UID 的团体主页。
      check(
        old.fieldEvidence?.profileIdentity?.state === "blocked" &&
          old.profileUrl === "https://weibo.com/u/" + uid &&
          edit.evidence.some(
            (e) => e.url === "https://www.sina.cn/media/" + uid,
          ) &&
          edit.evidence.some((e) =>
            /^https:\/\/idol\.schoid\.cn\/idols\/[\w-]+$/u.test(e.url),
          ),
        id,
      );
      patch.verifiedGroupProfile = old.profileUrl;
    }
    byId.set(id, {
      ...old,
      ...patch,
      regionPlacement: {
        ...old.regionPlacement,
        activity: { province: activity.province, city },
      },
    });
    if (edit.state !== null && !old.directoryOnly) {
      mapChanges.set(id, {
        ...mapChanges.get(id),
        id,
        isActive: patch.isActive,
        status: patch.status,
        reviewEvidence: patch.regionalEvidence[0],
      });
    }
  }
  for (const item of regional.newGroups) {
    const patch = read(
      item,
      [
        "name",
        "province",
        "profileUrl",
        "handle",
        "previousId",
        "followers",
        "capturedAt",
      ],
      item?.province,
    );
    const {
      id,
      name,
      province,
      city,
      profileUrl,
      handle,
      previousId,
      followers,
      capturedAt,
    } = item;
    check(
      !byId.has(id) &&
        item.state !== null &&
        text(name) &&
        !localNames.has(localName(name, province)) &&
        ((followers === null && capturedAt === null) ||
          (Number.isSafeInteger(followers) &&
            followers >= 0 &&
            time(capturedAt) &&
            capturedAt <= regional.reviewedAt)),
      id,
    );
    localNames.add(localName(name, province));
    validateRegionalProfile(item);
    const existing = profileUrl && profiles.get(norm(profileUrl));
    // 仅在原档明确冻结旧账号，且指明原档时才可复用同一主页。禁止把两段观察合并。
    check(
      existing
        ? existing.retiredAccount === true &&
            previousId === existing.id &&
            followers === null &&
            profileUrl === "https://weibo.com/u/" + existing.weiboUid
        : previousId === null,
      id,
    );
    if (handle) {
      check(!handles.has(norm(handle)), id);
      handles.add(norm(handle));
      profiles.set(norm(profileUrl), { id });
    }
    byId.set(id, {
      id,
      name,
      handle: handle ?? "团体官号待核",
      profileUrl,
      ...patch,
      profileObservedAt:
        capturedAt ?? profileEvidenceTime(patch.regionalEvidence, profileUrl),
      followersValue: followers,
      followersDisplay: followers === null ? null : String(followers),
      regionPlacement: { activity: { province, city } },
      editorialStyle: { epistemicStatus: "uncertain" },
      directoryOnly: true,
    });
  }
  if (mode === "archive") {
    return {
      groups: groups
        .filter((g) => !g.directoryOnly)
        .map((g) =>
          mapChanges.has(g.id) ? { ...g, ...mapChanges.get(g.id) } : g,
        ),
      changes: [...mapChanges.values()],
    };
  }
  return { groups: [...byId.values()], changes: [...mapChanges.values()] };
}

// 全国复核仅接受公开字段。地区由同版本地图字典核对，旧区域增量仍按原合同重放。
const nationFields = new Set([
  "op",
  "id",
  "previousId",
  "accountMove",
  "name",
  "aliases",
  "province",
  "city",
  "alsoIn",
  "state",
  "observedAt",
  "evidence",
  "profileUrl",
  "handle",
  "followers",
  "capturedAt",
  "avatarPath",
  "avatarSourceUrl",
  "intro",
  "website",
  "styleBasis",
  "styleLabel",
  "direction",
  "styleNote",
  "styleUrl",
]);

function nationRegions(data) {
  check(
    data?.schemaVersion === "idol-geography-v1" &&
      Array.isArray(data.provinces) &&
      data.provinces.length === 34 &&
      Array.isArray(data.cities),
    "全国地理字典",
  );
  const provinces = new Map();
  for (const p of data.provinces) {
    check(text(p?.id) && text(p.name, 40) && !provinces.has(p.id), "省级字典");
    provinces.set(p.id, p.name);
  }
  const names = new Set(provinces.values());
  check(names.size === provinces.size, "省级重名");
  const cities = new Map();
  for (const c of data.cities) {
    check(
      text(c?.name, 48) && provinces.has(c.provinceId) && !cities.has(c.name),
      "城市字典",
    );
    cities.set(c.name, provinces.get(c.provinceId));
  }
  return { names, cities };
}

export function officialProfile(group) {
  if (group.retiredAccount) return null;
  return (
    group.verifiedGroupProfile ??
    group.publicReview?.profile?.sourceUrl ??
    (group.fieldEvidence?.profileIdentity?.state === "blocked"
      ? null
      : (group.profileUrl ?? null))
  );
}

function nationEvidence(row, now, old) {
  const url = row.profileUrl ?? (old && officialProfile(old));
  const profile = evidenceLink(url) ? evidencePage({ url }) : null;
  const { id, observedAt, evidence } = row;
  check(
    time(observedAt) &&
      Date.parse(observedAt) <= now.getTime() &&
      Array.isArray(evidence) &&
      evidence.length >= 1 &&
      evidence.length <= 12,
    id + " 观察与来源",
  );
  const links = new Set();
  return evidence.map((record) => {
    const dated = Object.hasOwn(record ?? {}, "observedAt");
    check(
      keys(record, dated ? ["url", "note", "observedAt"] : ["url", "note"]) &&
        evidenceLink(record.url) &&
        !links.has(record.url) &&
        text(record.note, 500) &&
        (!dated ||
          (time(record.observedAt) && record.observedAt <= observedAt)),
      id + " 来源",
    );
    links.add(record.url);
    // 目录或演出信息的整批时间不能当作该账号的读取时间。
    return {
      ...record,
      observedAt:
        record.observedAt ??
        (profile && evidencePage(record) === profile ? null : observedAt),
    };
  });
}

function nationFieldsForProfile(row, evidence) {
  const {
    id,
    intro,
    website,
    styleBasis,
    styleNote,
    styleUrl,
    styleLabel,
    direction,
    avatarPath,
    avatarSourceUrl,
  } = row;
  check(
    (intro === undefined || text(intro, 500)) &&
      (website === undefined || evidenceLink(website)),
    id + " 简介或官网",
  );
  if (avatarPath !== undefined || avatarSourceUrl !== undefined)
    check(
      text(avatarPath, 240) &&
        /^assets\/(?:avatars|weibo-avatars)\/[a-z0-9_-]+\.(?:jpe?g|png|webp)$/u.test(
          avatarPath,
        ) &&
        evidenceLink(avatarSourceUrl),
      id + " 头像",
    );
  const label = styleLabel ?? direction;
  if (styleBasis === "official" || styleBasis === "editorial") {
    check(
      text(label, 200) &&
        (styleLabel === undefined || label === styleLabel) &&
        (direction === undefined || label === direction) &&
        text(styleNote, 500) &&
        evidence.some((e) => e.url === styleUrl),
      id + " 风格依据",
    );
  } else {
    check(
      (styleBasis === undefined || styleBasis === "unknown") &&
        [styleLabel, direction, styleNote, styleUrl].every(
          (v) => v === undefined,
        ),
      id + " 风格未核",
    );
  }
  return {
    intro,
    website,
    styleBasis,
    styleLabel: label,
    styleNote,
    styleUrl,
    avatarPath,
    avatarSourceUrl,
    evidence,
    observedAt: row.observedAt,
    state: row.state,
  };
}

// 同篇公开记录的移动版、镜像、查询参数和页内锚点只计一次，内容独立性由编辑复核。
function evidencePage({ url }) {
  const { hostname, pathname } = new URL(url);
  const host = hostname.replace(/^www\./u, "");
  const page = decodeURIComponent(pathname).replace(/\/+$/u, "");
  const post = /^\/(?:(?:news|2)\/)?(?:detail|status)\/(\d+)(?:\.html)?$/u.exec(
    page,
  );
  if (post && /^(?:m\.)?(?:weibo\.(?:cn|com)|sina\.cn)$/u.test(host))
    return "weibo/" + post[1];
  const account = /^\/(?:u|media)\/(\d+)$/u.exec(page);
  if (
    account &&
    ((host === "sina.cn" && page.startsWith("/media/")) ||
      (/^(?:m\.)?weibo\.(?:cn|com)$/u.test(host) && page.startsWith("/u/")))
  )
    return "weibo-account/" + account[1];
  return host + page;
}

// 精确主页优先，同账号规范化链接次之。无逐条观察时刻时只保留链接。
export function profileEvidenceTime(evidence, url) {
  if (!url || !evidence?.length) return null;
  const page = evidencePage({ url });
  return (
    evidence.find((e) => e.url === url && e.observedAt)?.observedAt ??
    evidence.find((e) => e.observedAt && evidencePage(e) === page)
      ?.observedAt ??
    null
  );
}

function nationActivity(row, old, regions, evidence) {
  const prior = old?.regionPlacement?.activity;
  const { id, alsoIn } = row;
  const province = row.province === undefined ? prior?.province : row.province;
  const city = row.city === undefined ? prior?.city : row.city;
  // 多地出演只能佐证团体身份。仅新团可显式声明两级未知，不能据此建跨城关系。
  if (!old && row.province === null && row.city === null) {
    check(
      alsoIn === undefined && new Set(evidence.map(evidencePage)).size >= 2,
      id + " 主活动地未知",
    );
  } else if (
    !old ||
    row.province !== undefined ||
    row.city !== undefined ||
    alsoIn !== undefined
  )
    check(
      regions.names.has(province) &&
        (city === null || regions.cities.get(city) === province) &&
        (prior?.province == null || prior.province === province) &&
        (prior?.city == null || prior.city === city),
      id + " 主活动地",
    );
  const tags = new Set(old?.secondaryTags);
  if (alsoIn !== undefined) {
    const list = Array.isArray(alsoIn) ? alsoIn : [alsoIn];
    check(city && list.length && list.length <= 32, id + " 跨城");
    const seen = new Set([city]);
    for (const other of list) {
      const name = typeof other === "string" ? other : other?.city;
      check(
        regions.cities.has(name) &&
          !seen.has(name) &&
          (typeof other === "string" ||
            (keys(other, ["province", "city"]) &&
              regions.cities.get(name) === other.province)) &&
          evidence.some((item) => item.note.includes(name.replace(/市$/u, ""))),
        id + " 跨城依据",
      );
      seen.add(name);
      tags.add("跨城活动 · " + name);
    }
  }
  return {
    regionPlacement: { ...old?.regionPlacement, activity: { province, city } },
    secondaryTags: [...tags],
  };
}

// 旧档误收成员号时，原拒绝仍然生效。只有另经编辑采纳的同一团号，
// 且本期同时复核该主页和独立团页，才恢复已核准的链接。保留原 UID 和观察链。
const confirmedProfileEvidence = new Map([
  [
    "g205",
    {
      uid: "9052165462",
      page: "https://idol.schoid.cn/idols/chanming-zhouyu-zhihou",
    },
  ],
]);
// 以档号、团号与审定过的团页为一组核对。两次查阅均须晚于采用候选账号的时点，
// 不能用资料总时间补齐缺失的单项查阅时间。
function reconfirmedGroupProfile(row, old) {
  const confirmed = confirmedProfileEvidence.get(row.id);
  const identity = old?.fieldEvidence?.profileIdentity;
  const supplement = old?.editorialProfileSupplement;
  const rejected = old?.rejectedIdentityCandidates;
  const uid = String(old?.weiboUid ?? "");
  const homepage = "https://weibo.com/u/" + uid;
  const excluded = /^https:\/\/www\.sina\.cn\/media\/([1-9]\d{5,19})$/u.exec(
    identity?.sourceUrl ?? "",
  )?.[1];
  return (
    row.op === "update" &&
    !old?.directoryOnly &&
    !old?.retiredAccount &&
    old?.id === row.id &&
    confirmed?.uid === uid &&
    identity?.state === "blocked" &&
    identity.sourceType === "sina_public_misidentified_member_profile" &&
    excluded !== undefined &&
    excluded !== uid &&
    Array.isArray(rejected) &&
    rejected.some((claim) => String(claim.uid) === excluded) &&
    rejected.every((claim) => String(claim.uid) !== uid) &&
    old.uidSource === "editorial_profile_supplement" &&
    old.uidConfidence === "high" &&
    /^[1-9]\d{5,19}$/u.test(uid) &&
    old.profileUrl === homepage &&
    supplement?.state === "accepted_candidate" &&
    time(supplement.observedAt) &&
    String(supplement.uid) === uid &&
    supplement.profileUrl === homepage &&
    Array.isArray(supplement.appliedFields) &&
    supplement.appliedFields.includes("identity") &&
    row.profileUrl === homepage &&
    row.handle === old.handle &&
    (row.name === undefined || row.name === old.name) &&
    row.evidence.some(
      (e) =>
        e.url === "https://www.sina.cn/media/" + uid &&
        time(e.observedAt) &&
        Date.parse(e.observedAt) > Date.parse(supplement.observedAt),
    ) &&
    row.evidence.some(
      (e) =>
        e.url === confirmed.page &&
        time(e.observedAt) &&
        Date.parse(e.observedAt) > Date.parse(supplement.observedAt),
    ) &&
    !row.evidence.some((e) => evidencePage(e) === "weibo-account/" + excluded)
  );
}

function nationAccount(row, old, accounts, handles, previousId) {
  const { id, profileUrl, handle, followers, capturedAt, observedAt } = row;
  const url = old && officialProfile(old);
  const patch = {};
  if (profileUrl != null || handle != null) {
    const confirmed = !url && reconfirmedGroupProfile(row, old);
    check(
      !old?.retiredAccount &&
        (!old ||
          url ||
          confirmed ||
          old.fieldEvidence?.profileIdentity?.state !== "blocked") &&
        (!url || url === profileUrl) &&
        text(handle) &&
        /^@[\p{L}\p{M}\p{N}_.-]+$/u.test(handle) &&
        evidenceLink(profileUrl),
      id + " 官号",
    );
    if (!/^https:\/\/space\.bilibili\.com\/[1-9]\d{0,19}$/u.test(profileUrl))
      validateRegionalProfile({ ...row, followers: null });
    const key = normalizeIdentity(profileUrl);
    const tag = normalizeIdentity(handle);
    check(
      (!accounts.has(key) ||
        accounts.get(key) === id ||
        (previousId && accounts.get(key) === previousId)) &&
        (!handles.has(tag) || handles.get(tag) === id),
      id + " 官号重复",
    );
    accounts.set(key, id);
    handles.set(tag, id);
    if (confirmed) patch.verifiedGroupProfile = profileUrl;
    Object.assign(patch, {
      profileUrl,
      handle,
      handleKey: handle.slice(1),
      // 补充团体定位不代表重新打开过账号主页。
      nationProfileAt: profileEvidenceTime(row.evidence, profileUrl),
    });
  } else {
    check(
      profileUrl === handle &&
        (!url || profileUrl === undefined) &&
        (old || new Set(row.evidence.map(evidencePage)).size >= 2),
      id + " 官号待核",
    );
    if (!old)
      Object.assign(patch, { profileUrl: null, handle: "团体官号待核" });
  }
  check(
    (followers === undefined && capturedAt === undefined) ||
      (followers === null && capturedAt === null) ||
      (Number.isSafeInteger(followers) &&
        followers >= 0 &&
        time(capturedAt) &&
        capturedAt <= observedAt &&
        (url || patch.profileUrl)),
    id + " 粉丝观察",
  );
  if (followers != null) {
    const last =
      old?.followerObservation?.followersObservedAt ?? old?.profileObservedAt;
    check(
      old?.followersValue == null ||
        !last ||
        Date.parse(capturedAt) > Date.parse(last) ||
        (Date.parse(capturedAt) === Date.parse(last) &&
          followers === old.followersValue),
      id + " 粉丝观察倒序或冲突",
    );
    Object.assign(patch, {
      followersValue: followers,
      followersText: String(followers),
      followerObservation: {
        followersObservedAt: capturedAt,
        sourceUrl: url || patch.profileUrl,
      },
    });
  }
  return patch;
}

const normalizeIdentity = (v) => v.normalize("NFKC").toLowerCase();
const identityName = (name) =>
  normalizeIdentity(name).replace(/[\s\p{P}]+/gu, "");

function registeredProfiles(group) {
  return [
    group.weiboUid && "https://weibo.com/u/" + group.weiboUid,
    group.profileUrl,
    officialProfile(group),
  ]
    .filter(Boolean)
    .map(normalizeIdentity);
}

// 换代只转移当前主页的归属。原始账号变更公告、现名主页和独立介绍均须可追溯。
// 身份与证据内容先由编辑核对，不能由相似团名或相同 UID 自动认领。
function checkedPredecessor(row, old, groups, revisions, evidence) {
  if (!Object.hasOwn(row, "previousId")) return;
  const { previousId, profileUrl, name } = row;
  const prior = groups.find((g) => g.id === previousId);
  const change = revisions.find((r) => r.id === previousId);
  check(
    !old &&
      row.op === "new" &&
      change?.state === "accountChanged" &&
      prior?.retiredAccount === true &&
      !prior.directoryOnly &&
      !prior.isActive &&
      prior.profileUrl === null &&
      prior.status === states.get("accountChanged")[0] &&
      String(prior.weiboUid) === change.uid &&
      profileUrl === "https://weibo.com/u/" + change.uid &&
      row.followers == null &&
      row.capturedAt == null &&
      !groups.some(
        (g) =>
          g.id !== previousId && registeredProfiles(g).includes(profileUrl),
      ),
    row.id + " 换代归属",
  );
  const label = text(name) && identityName(name);
  const handle = text(row.handle) && identityName(row.handle);
  check(
    label &&
      handle &&
      label !== identityName(prior.name) &&
      identityName(change.note).includes(label) &&
      evidence.some(
        (e) =>
          evidencePage(e) === "weibo/" + change.post &&
          identityName(e.note).includes(label),
      ) &&
      evidence.some(
        (e) =>
          evidencePage(e) === "weibo-account/" + change.uid &&
          e.observedAt >= change.observedAt &&
          identityName(e.note).includes(label) &&
          identityName(e.note).includes(handle),
      ) &&
      evidence.some(
        (e) =>
          !/(?:^|\.)(?:weibo\.(?:com|cn)|sina\.(?:com\.)?cn|t\.cn)$/u.test(
            new URL(e.url).hostname.replace(/\.$/u, ""),
          ) && identityName(e.note).includes(label),
      ),
    row.id + " 换代依据",
  );
  return previousId;
}

// 同团改号只更新当前档案。旧号仍在占用表，不能由其他团接手，也不能继承其采集资格。
// 账号、公告日期和独立团页由编辑逐项核实。这里核对已签认的字段与可追溯的证据。
function currentIdentity(row, old, groups, accounts) {
  if (!Object.hasOwn(row, "accountMove")) return old;
  const { id, accountMove: move, profileUrl, name, handle, evidence } = row;
  check(
    keys(move, [
      "fromUid",
      "toUid",
      "effectiveDate",
      "post",
      "confirmationUrl",
    ]),
    id + " 换号字段",
  );
  const { fromUid, toUid, effectiveDate, post, confirmationUrl } = move;
  const original = "https://weibo.com/u/" + fromUid;
  check(
    row.op === "update" &&
      !Object.hasOwn(row, "previousId") &&
      old &&
      !old.directoryOnly &&
      !old.retiredAccount &&
      !old.publicReview?.profile &&
      old.uidConfidence === "high" &&
      old.fieldEvidence?.profileIdentity?.state !== "blocked" &&
      [fromUid, toUid].every(
        (v) => typeof v === "string" && /^[1-9]\d{5,19}$/u.test(v),
      ) &&
      String(old.weiboUid) === fromUid &&
      old.profileUrl === original &&
      officialProfile(old) === original &&
      fromUid !== toUid &&
      profileUrl === "https://weibo.com/u/" + toUid &&
      accounts.get(original) === id &&
      !accounts.has(profileUrl) &&
      !groups.some(
        (g) => g.id !== id && registeredProfiles(g).includes(original),
      ) &&
      !old.rejectedIdentityCandidates?.some(
        (item) => String(item.uid) === toUid,
      ) &&
      row.followers == null &&
      row.capturedAt == null,
    id + " 换号归属",
  );
  const label = text(name) && identityName(name);
  const prior = identityName(old.name);
  const start = effectiveDate + "T00:00:00.000Z";
  const verified = (e) =>
    time(e.observedAt) &&
    Date.parse(e.observedAt) >= Date.parse(start) - 8 * 3600000 &&
    identityName(e.note).includes(label);
  check(
    label &&
      text(handle) &&
      identityName(handle) === label &&
      (label === prior ||
        row.aliases?.some((a) => identityName(a) === prior)) &&
      typeof effectiveDate === "string" &&
      time(start) &&
      typeof post === "string" &&
      /^[1-9]\d{14,19}$/u.test(post) &&
      evidence.some((e) => e.url === profileUrl && verified(e)) &&
      evidence.some(
        (e) =>
          evidencePage(e) === "weibo/" + post &&
          verified(e) &&
          e.note.includes(effectiveDate) &&
          identityName(e.note).includes(prior),
      ) &&
      evidence.some(
        (e) =>
          e.url === confirmationUrl &&
          verified(e) &&
          !/(?:^|\.)(?:weibo\.(?:com|cn)|sina\.(?:com\.)?cn|t\.cn)$/u.test(
            new URL(e.url).hostname.replace(/\.$/u, ""),
          ) &&
          e.note.match(/\d+/gu)?.includes(toUid),
      ) &&
      ![...evidence.map((e) => e.url), row.website].some(
        (url) => url && evidencePage({ url }) === "weibo-account/" + fromUid,
      ) &&
      (!row.avatarPath ||
        (row.avatarPath === "assets/avatars/" + id + "-profile.jpg" &&
          ![
            old.weiboAvatarPath,
            old.avatarPath,
            old.preferredVisual?.assetPath,
          ].includes(row.avatarPath) &&
          evidence.some(
            (e) =>
              e.url === row.avatarSourceUrl &&
              verified(e) &&
              evidencePage(e) === "weibo-account/" + toUid,
          ))),
    id + " 换号依据",
  );
  // 白名单保留团级资料。旧号的粉丝、头像、候选、证据快照及高置信身份只留在历史层。
  return {
    id,
    weiboUid: toUid,
    followersValue: null,
    followersKnown: false,
    editorialStyle: old.editorialStyle,
    wiki: old.wiki,
    evidenceUrl: old.evidenceUrl,
  };
}

function applyNation(groups, nation, geography, now, revisions) {
  check(
    keys(nation, ["schemaVersion", "records"]) &&
      nation.schemaVersion === "nation-reviewed-v1" &&
      Array.isArray(nation.records) &&
      nation.records.length <= 20000,
    "全国复核清单",
  );
  const regions = nationRegions(geography);
  const accounts = new Map(),
    handles = new Map(),
    names = new Map(),
    seen = new Set();
  const index = new Map(groups.map((g) => [g.id, g]));
  for (const g of groups) {
    const name = identityName(g.name);
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(g.regionPlacement?.activity?.province ?? null);
    if (g.handle) handles.set(normalizeIdentity(g.handle), g.id);
    for (const key of registeredProfiles(g)) accounts.set(key, g.id);
  }
  for (const row of nation.records) {
    check(
      typeof row?.id === "string" &&
        /^g\d{3,8}$/u.test(row.id) &&
        row.id !== "g095" &&
        !seen.has(row.id) &&
        Object.keys(row).every((key) => nationFields.has(key)),
      "全国编号或字段",
    );
    const { id, state, aliases = [] } = row;
    seen.add(id);
    const old = index.get(id);
    check(
      row.op === undefined || row.op === (old ? "update" : "new"),
      id + " 操作",
    );
    check(
      (old && state === undefined) ||
        (states.has(state) &&
          !["agency", "programme", "accountChanged"].includes(state) &&
          !old?.retiredAccount),
      id + " 状态",
    );
    check(
      Array.isArray(aliases) &&
        aliases.length <= 24 &&
        aliases.every((a) => text(a)) &&
        new Set(aliases.map(normalizeIdentity)).size === aliases.length,
      id + " 别名",
    );
    const evidence = nationEvidence(row, now, old);
    const nationReview = nationFieldsForProfile(row, evidence);
    const activity = nationActivity(row, old, regions, evidence);
    const previousId = checkedPredecessor(
      row,
      old,
      groups,
      revisions,
      evidence,
    );
    if (previousId) nationReview.previousId = previousId;
    const identity = currentIdentity(row, old, groups, accounts);
    if (row.accountMove) {
      nationReview.accountMove = { ...row.accountMove };
      if (states.get(state)?.[1])
        activity.secondaryTags = activity.secondaryTags.filter(
          (tag) => tag !== "截止日后无有效存续证据",
        );
    }
    const account = nationAccount(row, identity, accounts, handles, previousId);
    const name = row.name === undefined ? old?.name : row.name;
    check(
      text(name) &&
        (!old?.retiredAccount ||
          (row.name === undefined && !row.avatarPath && !row.website)),
      id + " 团体身份",
    );
    const key = identityName(name);
    const province = activity.regionPlacement.activity.province ?? null;
    const occupied = names.get(key) ?? new Set();
    const sameName = old && key === identityName(old.name);
    const prior = old?.regionPlacement?.activity?.province ?? null;
    // 无省份不能用于区分同名团。允许同一旧档补齐省份，仍保留旧名防止误建新档。
    check(
      (sameName && prior === province) ||
        !occupied.size ||
        (province !== null &&
          !occupied.has(province) &&
          (!occupied.has(null) || (sameName && prior === null))),
      id + " 同名冲突",
    );
    occupied.add(province);
    names.set(key, occupied);
    const [status, isActive] = states.get(state) ?? [old.status, old.isActive];
    const priorLabels = new Set(old?.priorLabels);
    if (old && old.name !== name) priorLabels.add(old.name);
    if (
      account.handle &&
      old?.handle?.startsWith("@") &&
      old.handle !== account.handle
    )
      priorLabels.add(old.handle);
    index.set(id, {
      ...(identity ?? {
        id,
        directoryOnly: true,
        editorialStyle: { epistemicStatus: "uncertain" },
      }),
      ...activity,
      ...account,
      name,
      status,
      isActive,
      nationReview,
      priorLabels: [...priorLabels],
      regionalAliases: [
        ...new Set([...(old?.regionalAliases ?? []), ...aliases]),
      ],
    });
  }
  return [...index.values()];
}
