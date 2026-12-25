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
      review?.revisions?.length >= 31 && review?.additions?.length >= 86,
      "缺少本轮复核记录",
    );
  if (review === undefined) return { groups, changes: [] };
  check(
    keys(review, ["schemaVersion", "reviewedAt", "revisions", "additions"]) &&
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
  return {
    groups: mode === "archive" ? projected : [...projected, ...added],
    changes,
  };
}
