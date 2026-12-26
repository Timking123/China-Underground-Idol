import { createHash } from "node:crypto";

// validateMedia 已校验同一原图各尺寸共用文件名前缀。图集中有位置的头像
// 直接复用它的编号，其余图片（包括图集失效时的头像）按原路径查找。
export function projectMapMedia(images, avatarPaths, atlas) {
  const tiles = [];
  const paths = Object.create(null);
  for (const [source, image] of Object.entries(images)) {
    const thumbnail = Object.hasOwn(avatarPaths, source)
      ? image.variants[0].width
      : 0;
    const last = image.variants.at(-1);
    const detail = last && last.bytes < image.bytes ? last.width : 0;
    if (!thumbnail && !detail) continue;
    const entry = [image.sha256.slice(0, 20), thumbnail, detail];
    if (atlas && Object.hasOwn(atlas.positions, source))
      tiles[atlas.positions[source]] = entry;
    else paths[source] = entry;
  }
  return { tiles, paths };
}

// 地域筛选只消费地名、解析状态和冲突标记。来源、候选及复核正文留在完整档案。
function regionSlot(slot) {
  if (!slot || typeof slot !== "object") return slot;
  const { province, city, resolutionState, conflict, manualReview } = slot;
  return {
    province: province || slot.provinceName || slot.provinceLabel,
    city: city || slot.cityName || slot.cityLabel,
    resolutionState,
    conflict: conflict || undefined,
    manualReview: manualReview || undefined,
    cityKey: slot.cityKey === "__city_unresolved__" ? slot.cityKey : undefined,
  };
}

// 搜索、定位、筛选均同步可用。仅展开特定团体时才载入证据正文。
export function mapPreview(source, manifest) {
  const { world, bands, followerDomain, meta, groups } = source;
  const preferred =
    groups.find((g) => g.name === "惑星VORTEX") ||
    groups.find((g) => g.isActive);
  const keys =
    "id name sourceOrder initials x y baseX baseY isActive followersText followersKnown uidConfidence weiboAvatarPath avatarPath profileCoverPath handle handleKey priorLabels retiredAccount profileDisplayName primaryStyle secondaryTags stylePlacement styleBand styleScore".split(
      " ",
    );
  return {
    // 变体路径由构建的媒体校验器约束；缺少任一中档时继续沿用原高清策略。
    detail320:
      manifest?.images &&
      Object.values(manifest.images).every(
        ({ variants }) =>
          variants.at(-1).width <= 320 ||
          variants.some(({ width }) => width === 320),
      ),
    world,
    bands,
    followerDomain,
    meta: {
      archiveCutoffDate: meta.archiveCutoffDate,
      profileObservedAt: meta.profileObservedAt,
    },
    groups: groups.map((group) => {
      if (group === preferred) return dossier(group);
      const { editorialStyle: style, candidateEvidence: evidence } = group;
      const summary = {};
      for (const key of keys)
        if (Object.hasOwn(group, key)) summary[key] = group[key];
      if (group.shortName !== group.name) summary.shortName = group.shortName;
      const placement = group.regionPlacement;
      if (placement) {
        summary.regionPlacement = {
          ...regionSlot(placement),
          primaryRole: placement.primaryRole,
          founding: regionSlot(placement.founding),
          activity: regionSlot(placement.activity),
        };
      }
      if (!placement?.province) summary.region = group.region;
      const normalized = group.regionNormalized;
      if (
        !placement ||
        typeof normalized === "string" ||
        normalized?.province !== placement.province ||
        normalized?.city !== placement.city ||
        normalized?.resolutionState
      )
        summary.regionNormalized = normalized;
      if (style)
        summary.editorialStyle = {
          displayLabel: style.displayLabel,
          conclusion: style.conclusion,
          axisBand: style.axisBand,
          epistemicStatus: style.epistemicStatus,
          evidenceSummary: style.evidenceSummary,
        };
      else summary.originalPrimaryStyle = group.originalPrimaryStyle;
      if (group.publicReview)
        summary.publicReview = { aliases: group.publicReview.aliases };
      if (group.preferredVisual)
        summary.preferredVisual = { state: group.preferredVisual.state };
      if (group.fieldEvidence?.style)
        summary.fieldEvidence = {
          style: { state: group.fieldEvidence.style.state },
        };
      if (evidence)
        summary.candidateEvidence = Object.fromEntries(
          ["profile", "timeline", "search"]
            .filter((key) => evidence[key])
            .map((key) => {
              const { gateState, summaries } = evidence[key];
              return [
                key,
                {
                  gateState,
                  summaries:
                    Array.isArray(summaries) && summaries.length
                      ? [
                          {
                            candidateAvatarPath:
                              summaries[0]?.candidateAvatarPath,
                          },
                        ]
                      : [],
                },
              ];
            }),
        );
      summary.hasWeiboUid = Boolean(group.weiboUid);
      summary.mapSummary = true;
      summary.mapDigest = createHash("sha256")
        .update(JSON.stringify(dossier(group)))
        .digest("hex");
      return summary;
    }),
  };
}

// 只压缩新生成的摘要。首次选中的整档与逐团摘要指纹仍取自原资料。
export function projectMap(source, manifest) {
  const preview = mapPreview(source, manifest);
  const placements = {
    stylePlacement: [],
    regionPlacement: [],
    editorialStyle: [],
  };
  for (const [field, values] of Object.entries(placements)) {
    const indices = new Map();
    for (const group of preview.groups) {
      if (!group.mapSummary || group[field] === undefined) continue;
      const value = group[field];
      // 与最终内联的 JSON 使用同一口径，保留缺项、空值与字段顺序的区别。
      const key = JSON.stringify(value);
      let index = indices.get(key);
      if (index === undefined) {
        index = values.length;
        indices.set(key, index);
        values.push(value);
      }
      group[field] = index;
    }
  }
  return { ...preview, placements };
}

// 已公开的完整源文件保留离线可用。历史快照仅供构建期核验，不重复装入每份详情。
export function dossier(group) {
  const detail = { ...group };
  delete detail.strictSnapshot;
  return detail;
}
