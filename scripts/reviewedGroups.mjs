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
export async function readCurrentReview(root) {
  const dir = path.join(root, "data");
  const filename = path.join(dir, "公开补充复核.json");
  try {
    const parent = await lstat(dir);
    check(parent.isDirectory() && !parent.isSymbolicLink(), "data");
    const info = await lstat(filename);
    check(info.isFile() && !info.isSymbolicLink(), "复核源");
    return parseReview(await readFile(filename, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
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
      profileObservedAt: capturedAt ?? regional.reviewedAt,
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
