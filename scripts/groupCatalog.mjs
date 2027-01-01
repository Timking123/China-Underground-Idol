import { readFile, writeFile, mkdir, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFollowerObservations } from "./followerObservations.mjs";
import {
  officialProfile,
  profileEvidenceTime,
  readCurrentReview,
  reviewedDirectory,
} from "./reviewedGroups.mjs";
import { safePath } from "./mediaFiles.mjs";
import { groupRecoveryIndex, recoverySource } from "./groupDetailBuild.mjs";
export { groupRecoveryIndex };

/** @typedef {import('../src/catalog/model').GroupCatalog} GroupCatalog */

// 生成与浏览器共用真实验证器；内存编译不产生额外运行时依赖或生成文件。
const modelSource = await readFile(
  new URL("../src/catalog/model.ts", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(modelSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  },
}).outputText;
const model = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`
);

export const { isGroupArchive, archiveCounts } = model;

// 与浏览器共享组合校验器；内存打包不写生成资产。
const followerBuild = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../src/catalog/scopedFollowerObservations.ts", import.meta.url),
    ),
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const followers = await import(
  `data:text/javascript;base64,${Buffer.from(followerBuild.outputFiles[0].text).toString("base64")}`
);

async function readScopedFollowerObservations(root) {
  let target;
  try {
    target = await ordinaryPath(root, "data/follower-observations.v2.json");
  } catch (error) {
    if (error.code === "ENOENT")
      return followers.emptyScopedFollowerObservations();
    throw error;
  }
  return JSON.parse(await readFile(target, "utf8"));
}

async function ordinaryPath(root, relative) {
  const base = await realpath(root);
  let current = base;
  const parts = relative.split("/");
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await lstat(current);
    if (
      stat.isSymbolicLink() ||
      (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())
    ) {
      throw new Error(
        `索引来源或素材必须为普通文件，禁止符号链接：${relative}`,
      );
    }
  }
  const resolved = path.relative(base, await realpath(current));
  if (resolved.startsWith("..") || path.isAbsolute(resolved))
    throw new Error(`索引资源越界：${relative}`);
  return current;
}

function region(slot) {
  return { province: slot?.province ?? null, city: slot?.city ?? null };
}

function avatar(group, officialUrl) {
  const supplementAvatar = group.nationReview?.avatarPath;
  const src = supplementAvatar || group.weiboAvatarPath || group.avatarPath;
  if (!src) return null;
  if (!model.isLocalCatalogImagePath(src))
    throw new Error(`${group.id}: 非法头像路径`);
  const supplement = group.editorialProfileSupplement;
  const reviewed = group.publicReview?.profile;
  const accepted =
    supplement?.state === "accepted_candidate" &&
    supplement.appliedFields?.includes("avatar") &&
    supplement.avatarAssetPath === src;
  if (
    src.startsWith("assets/weibo-api-avatar-candidates/") &&
    !accepted &&
    reviewed?.avatarAssetPath !== src
  ) {
    throw new Error(`${group.id}: 候选头像没有正式采用依据`);
  }
  return {
    src,
    alt: `${group.name}的资料头像`,
    label: "已收录资料头像；不证明当前阵容或转载授权",
    sourceUrl: supplementAvatar
      ? group.nationReview.avatarSourceUrl
      : reviewed?.avatarAssetPath === src
        ? (reviewed.sourceUrl ?? null)
        : accepted
          ? (supplement.avatarSourceUrl ?? null)
          : (officialUrl ?? group.avatarSourcePage ?? null),
  };
}

// 2027-01-01 逐条复查。旧清单保留当时记录，现行页不再引用跳转门户或指向同名剧集的链接。
const invalidLegacyReferences = new Map([
  ["g345", "https://www.sina.cn/news/detail/5323208208425079.html"],
  ["g379", "https://www.sina.cn/news/detail/5331516628666453.html"],
]);

// 以档号和旧链接同时比对。全国页排除误归属及重复的旧引用，所属方的可核材料另按身份注明。
const unrelatedLegacyStyles = new Map([
  ["g053", "https://www.sina.cn/media/1699954981"],
  ["g072", "https://www.sina.cn/media/3607145657"],
  ["g078", "https://www.sina.cn/media/2061171801"],
  ["g084", "https://www.sina.cn/media/3884582747"],
  ["g134", "https://www.sina.cn/media/7647631815"],
  ["g135", "https://www.sina.cn/media/8413017733"],
  ["g136", "https://www.sina.cn/media/7945888606"],
  ["g164", "https://www.sina.cn/media/7364564222"],
  ["g165", "https://www.sina.cn/media/7879504592"],
  ["g168", "https://www.sina.cn/media/3829607799"],
  ["g171", "https://www.sina.cn/media/7741274902"],
  ["g172", "https://www.sina.cn/media/8314782269"],
  ["g176", "https://www.sina.cn/media/7909696897"],
  ["g196", "https://www.sina.cn/media/7565519940"],
  ["g197", "https://www.sina.cn/media/7237515788"],
  ["g229", "https://www.sina.cn/media/8269012059"],
  ["g238", "https://www.sina.cn/media/1816368353"],
  ["g241", "https://www.sina.cn/media/7855890341"],
  ["g252", "https://www.sina.cn/media/5334948653"],
  ["g287", "https://www.sina.cn/media/8467648608"],
  ["g302", "https://www.sina.cn/media/7876864012"],
  ["g306", "https://www.sina.cn/media/5369073846"],
  ["g337", "https://www.sina.cn/media/6305690954"],
  ["g341", "https://www.sina.cn/media/7400583937"],
  ["g361", "https://www.sina.cn/media/7897193485"],
  ["g364", "https://www.sina.cn/media/7340216795"],
  ["g369", "https://www.sina.cn/media/7897193485"],
  ["g372", "https://www.sina.cn/media/5083045606"],
]);

function project(group) {
  const review = group.publicReview;
  const style = group.editorialStyle;
  const officialUrl = officialProfile(group);
  const nation = group.nationReview;
  const identity = group.fieldEvidence?.profileIdentity;
  const memberSource =
    identity?.state === "blocked" &&
    identity.sourceType === "sina_public_misidentified_member_profile" &&
    identity.sourceUrl === style?.sourceUrl;
  const legacyStyleUrl =
    nation &&
    (memberSource || unrelatedLegacyStyles.get(group.id) === style?.sourceUrl)
      ? undefined
      : style?.sourceUrl;
  const wiki = review?.wiki ?? group.wiki;
  const wikiUrl = wiki?.state === "exact_page" ? (wiki.pageUrl ?? null) : null;
  const selected =
    group.preferredVisual?.state === "selected" ? group.preferredVisual : null;
  const visual = selected
    ? {
        src: selected.assetPath,
        alt: `${group.name}的资料图`,
        label:
          selected.kind === "brand_visual"
            ? "品牌资料图；不是当前成员海报；未取得转载授权"
            : "资料图；未核验当前阵容及全员完整性；未取得转载授权",
        sourceUrl: selected.sourceUrl ?? null,
      }
    : null;
  const legacyUnknown =
    style?.epistemicStatus === "uncertain" ||
    model.isUnknownStyleLabel(style?.displayLabel);
  const legacyStyleNote = legacyUnknown
    ? "公开线索不足或冲突，风格暂未判定。"
    : style?.epistemicStatus === "guess"
      ? "基于有限公开线索的编辑猜测，不能视为官宣音乐定位。"
      : "沿用已收录资料的编辑分类；不代表连续测量，也不等同于经严格核验的官宣音乐定位。";
  // 本次未判定不抹掉原分类。只有含明确标签和依据的新判定才替换旧记录。
  const basis = nation?.styleLabel
    ? nation.styleBasis
    : legacyUnknown
      ? "unknown"
      : "editorial";
  const styleNote = nation?.styleNote ?? legacyStyleNote;
  const styleLabel =
    nation?.styleLabel ??
    (style?.displayLabel?.trim() ? style.displayLabel : "风格暂未判定");
  const profileInfo = nation
    ? {
        intro: nation.intro ?? "",
        styleBasis: basis,
        styleNote,
        styleUrl:
          nation.styleUrl ??
          (basis === "editorial" ? (legacyStyleUrl ?? "") : ""),
        observedAt: nation.observedAt,
        website: nation.website ?? "",
      }
    : undefined;
  const regionalSources = (group.regionalEvidence ?? []).map((item, index) => ({
    label: index
      ? "相关公开记录"
      : group.directoryOnly
        ? "收录依据"
        : "粤港澳复核",
    ...item,
  }));
  const nationSources = (nation?.evidence ?? []).map((item, i) => ({
    label: i
      ? "相关公开记录"
      : nation.state
        ? group.directoryOnly &&
          !group.reviewEvidence &&
          !regionalSources.length
          ? "收录依据"
          : "近况复核"
        : "资料补证",
    ...item,
  }));
  const sources = [...nationSources, ...regionalSources];
  if (group.reviewEvidence)
    sources.push({
      label: group.directoryOnly ? "收录依据" : "近况复核",
      ...group.reviewEvidence,
    });
  const add = (label, url, observedAt = null, note = "") => {
    if (url === invalidLegacyReferences.get(group.id)) return;
    if (url !== null && url !== undefined)
      sources.push({ label, url, observedAt, note });
  };
  const profileAt =
    group.nationProfileAt ??
    (group.verifiedGroupProfile
      ? profileEvidenceTime(group.regionalEvidence, officialUrl)
      : review?.profile?.observedAt) ??
    group.profileObservedAt ??
    profileEvidenceTime(nation?.evidence, officialUrl);
  add(
    group.nationProfileAt || group.verifiedGroupProfile || review?.profile
      ? "已复核账号主页"
      : "已收录账号主页",
    officialUrl,
    profileAt,
    review?.profile
      ? "账号范围与原组合的关系请参见补充复核说明。"
      : profileAt
        ? "资料时点的已收录主页；当前账号及团体状态仍以最新来源为准。"
        : "已收录账号链接，暂无该主页的独立查阅时间。",
  );
  add(
    wiki?.label || "社区 Wiki 团体资料",
    wikiUrl,
    wiki?.observedAt ?? null,
    wiki?.scopeNote || "社区整理的历史资料，不等同于官方当前公告。",
  );
  // 账号动态页随时间变化。其他账号的主页不可用作本团的原始证据，独立原帖另行保留。
  const mediaUid = /^https:\/\/www\.sina\.cn\/media\/(\d+)$/u.exec(
    group.evidenceUrl,
  )?.[1];
  if (!mediaUid || officialUrl === "https://weibo.com/u/" + mediaUid)
    add(
      "原始清单资料来源",
      group.evidenceUrl,
      null,
      "资料日期可能是演出或证据日期，不作为本次观察时间。",
    );
  if (nation?.website) add("团体官网", nation.website, nation.observedAt);
  if (nation?.styleUrl) {
    const reference = nationSources.find(
      (item) => item.url === nation.styleUrl,
    );
    add(
      basis === "official" ? "团体自述风格" : "编辑风格参考",
      nation.styleUrl,
      reference.observedAt,
      styleNote,
    );
  }
  add(
    nation?.styleLabel ? "旧档风格参考" : "编辑风格参考",
    legacyStyleUrl,
    null,
    legacyStyleNote,
  );
  add(
    "资料图来源",
    visual?.sourceUrl,
    selected?.observedAt ?? null,
    visual?.label || "",
  );
  const image = group.retiredAccount ? null : avatar(group, officialUrl);
  add(
    "粉丝独立观察来源",
    group.followerObservation?.sourceUrl,
    group.followerObservation?.followersObservedAt ?? null,
    "仅更新粉丝量；不代表团体存续、成员、城市、风格或整个主页资料已刷新。",
  );
  const supplement = group.editorialProfileSupplement;
  const avatarObservedAt = !image
    ? null
    : nation?.avatarPath
      ? (nation.evidence.find((e) => e.url === nation.avatarSourceUrl)
          ?.observedAt ?? nation.observedAt)
      : review?.profile?.avatarAssetPath === image.src
        ? (review.profile.avatarObservedAt ?? null)
        : supplement?.state === "accepted_candidate" &&
            supplement.avatarAssetPath === image?.src
          ? (supplement.observedAt ?? null)
          : group.fieldEvidence?.avatar?.assetPath === image?.src
            ? (group.fieldEvidence.avatar.observedAt ?? null)
            : null;
  add("资料头像来源", image?.sourceUrl, avatarObservedAt, image?.label || "");
  if (review?.summary) {
    // 链接仅提供相关资料；尤其不能把用户确认的解散状态包装成 Wiki 或官宣结论。
    add(
      "补充复核说明（相关资料链接）",
      officialUrl ?? wikiUrl ?? group.evidenceUrl,
      null,
      `${review.reviewedAt ? `复核记录日期：${review.reviewedAt}。` : ""}${review.summary}`,
    );
  }
  for (const link of review?.links ?? [])
    add(link.label, link.url, null, "补充复核收录的相关公开链接。");
  const record = {
    id: group.id,
    name: group.name,
    handle: group.retiredAccount ? "原账号用途已变" : group.handle,
    aliases: [
      ...new Set([
        ...(review?.aliases ?? []),
        ...(group.priorLabels ?? []),
        ...(group.regionalAliases ?? []),
      ]),
    ].filter((v) => v !== group.name && v !== group.handle),
    status: group.status,
    isActive: group.isActive,
    founding: region(group.regionPlacement?.founding),
    activity: region(group.regionPlacement?.activity),
    ...(profileInfo ? { profileInfo } : {}),
    styleLabel,
    styleState: basis === "unknown" ? "uncertain" : "editorial",
    styleNote,
    tags: group.secondaryTags ?? [],
    avatar: image,
    visual: group.retiredAccount ? null : visual,
    officialUrl,
    wikiUrl,
    followers:
      group.followersValue == null || group.retiredAccount
        ? null
        : {
            display:
              typeof (group.followersText ?? group.followersDisplay) !==
              "string"
                ? null
                : `${group.followersText ?? group.followersDisplay}${review?.entityKind?.includes("事务所") ? "（事务所账号）" : group.status === "企划账号" ? "（企划账号）" : ""}`,
            value: group.followersValue,
            observedAt:
              group.followerObservation?.followersObservedAt ??
              group.profileObservedAt ??
              null,
          },
    sources: group.retiredAccount
      ? sources.filter(
          (item) =>
            item.label === "近况复核" ||
            nationSources.includes(item) ||
            regionalSources.includes(item) ||
            item.url === wikiUrl,
        )
      : sources,
  };
  // 与单档恢复入口共用首选依据。只移动完整记录，不改动观察日期、说明或其他来源。
  const preferred = recoverySource(record);
  const index = record.sources.indexOf(preferred);
  if (index > 0) {
    record.sources.splice(index, 1);
    record.sources.unshift(preferred);
  }
  return record;
}

/** 从正式展示对象白名单投影；固定来源产生固定结果，不访问网络或候选原始响应。
 * @param {string} root
 * @param {{through?: "regional" | "nation"}} [options] 旧版固定数量验收可指定截止到区域复核层。
 * @returns {Promise<GroupCatalog>}
 */
export async function buildGroupCatalog(root, { through = "nation" } = {}) {
  const source = await readDisplayMap(root, "current", through);
  return validateGroups(root, source);
}

export async function readDisplayMap(
  root,
  mode = "current",
  through = "nation",
) {
  const input = await readFile(await ordinaryPath(root, "data.js"), "utf8");
  const match = /^\s*window\.IDOL_MAP_DATA\s*=\s*([\s\S]*?)\s*;?\s*$/u.exec(
    input,
  );
  if (!match) throw new Error("data.js 必须为单一正式数据赋值");
  const source = JSON.parse(match[1]);
  if (
    !Array.isArray(source.groups) ||
    !Number.isSafeInteger(source.meta?.population?.total) ||
    source.meta.population.total !== source.groups.length
  )
    throw new Error("来源条数与清单声明不一致");
  const now = new Date();
  const observed = source.groups;
  const current = reviewedDirectory(
    observed,
    await readCurrentReview(root, through),
    mode,
    now,
  );
  const legacy = await readFollowerObservations(root);
  const scoped = await readScopedFollowerObservations(root);
  if (through === "regional" && mode === "current") {
    // 区域金标只展示该代已确认的账号。先用完整全国目录逐笔验身份，不能跳过未知或错绑记录。
    const full = reviewedDirectory(
      observed,
      await readCurrentReview(root),
      mode,
      now,
    );
    followers.overlayCombinedFollowerObservations(
      full.groups,
      legacy,
      scoped,
      now,
      mode,
      source.groups,
    );
    const regional = new Map(current.groups.map((group) => [group.id, group]));
    scoped.records = scoped.records.filter(
      (record) =>
        record.identityGate !== "reviewed_directory" ||
        followers.scopedFollowerIdentity(regional.get(record.groupId), record),
    );
    scoped.updatedAt = scoped.records.reduce(
      (latest, record) =>
        !latest || Date.parse(record.followersObservedAt) > Date.parse(latest)
          ? record.followersObservedAt
          : latest,
      null,
    );
  }
  if (mode === "archive") {
    // 与离线地图同序。修订先按原始档案校验，再叠到历史观察的展示结果上。
    const revisions = new Map(current.changes.map((row) => [row.id, row]));
    current.groups = followers
      .overlayCombinedFollowerObservations(
        source.groups,
        legacy,
        scoped,
        now,
        mode,
      )
      .filter((group) => !group.directoryOnly)
      .map((group) => ({ ...group, ...revisions.get(group.id) }));
  } else {
    current.groups = followers.overlayCombinedFollowerObservations(
      current.groups,
      legacy,
      scoped,
      now,
      mode,
      source.groups,
    );
  }
  const total = current.groups.length,
    active = current.groups.filter((g) => g.isActive).length;
  return {
    ...source,
    ...current,
    meta: {
      ...source.meta,
      population: { total, active, nonActiveOrUnresolved: total - active },
    },
  };
}
async function validateGroups(root, source) {
  const catalog = {
    schemaVersion: "idol-catalog-v1",
    archiveDate: source.meta.archiveCutoffDate,
    groups: source.groups.map(project),
  };
  const result = model.validateCatalog(catalog);
  if (!result.valid)
    throw new Error(`团体索引验证失败：\n${result.errors.join("\n")}`);
  for (const src of new Set(
    catalog.groups.flatMap((group) =>
      [group.avatar?.src, group.visual?.src].filter(Boolean),
    ),
  )) {
    await ordinaryPath(root, src);
  }
  return result.data;
}

// 构建中间文件只供详情脚本内联，既不新增公开路径，也不改写正式目录数据。
export async function writeGroupRecovery(root, catalog) {
  const file = await safePath(root, ".build/group-recovery.json", {
    write: true,
  });
  const state = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (state && state.nlink !== 1) throw new Error("弱网索引不能使用硬链接");
  await writeFile(file, JSON.stringify(groupRecoveryIndex(catalog)), "utf8");
}

/** 仅集成构建调用；所有验证成功后才写入普通脚本产物。
 * @param {string} root
 * @returns {Promise<GroupCatalog>}
 */
export async function writeGroupCatalog(root) {
  const catalog = await buildGroupCatalog(root);
  const assets = path.join(root, "assets");
  await mkdir(assets, { recursive: true });
  if ((await lstat(assets)).isSymbolicLink())
    throw new Error("索引输出目录禁止符号链接");
  const target = path.join(assets, "groups-data.js");
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error("索引输出必须为普通文件");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const json = JSON.stringify(catalog).replace(
    /[<>\u2028\u2029]/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  await writeGroupRecovery(root, catalog);
  await writeFile(target, `window.IDOL_GROUPS_DATA=${json};\n`, "utf8");
  return catalog;
}
