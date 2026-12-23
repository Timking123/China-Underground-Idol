import { createHash } from "node:crypto";
// 搜索、定位、筛选均同步可用。仅展开特定团体时才载入证据正文。
export function projectMap(source) {
  const { world, bands, followerDomain, meta, groups } = source;
  const preferred =
    groups.find((g) => g.name === "惑星VORTEX") ||
    groups.find((g) => g.isActive);
  const keys =
    "id name sourceOrder shortName initials x y baseX baseY isActive status followersText followersValue followersKnown uidConfidence weiboAvatarPath avatarPath profileCoverPath handle handleKey profileDisplayName primaryStyle originalPrimaryStyle secondaryTags stylePlacement styleBand styleScore region regionPlacement regionNormalized".split(
      " ",
    );
  return {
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
      const summary = Object.fromEntries(
        keys
          .filter((key) => Object.hasOwn(group, key))
          .map((key) => [key, group[key]]),
      );
      if (style)
        summary.editorialStyle = {
          displayLabel: style.displayLabel,
          conclusion: style.conclusion,
          axisBand: style.axisBand,
          epistemicStatus: style.epistemicStatus,
          evidenceSummary: style.evidenceSummary,
        };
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

// 已公开的完整源文件保留离线可用。历史快照仅供构建期核验，不重复装入每份详情。
export function dossier(group) {
  const detail = { ...group };
  delete detail.strictSnapshot;
  return detail;
}
