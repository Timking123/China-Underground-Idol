export const editorialFields = [
  "title",
  "date",
  "province",
  "city",
  "venue",
  "address",
  "opensAt",
  "startsAt",
  "endsAt",
  "status",
  "notes",
] as const;
export type EditorialField = (typeof editorialFields)[number];
/** 普通投稿既可以填写活动编号，也可以填写名称或本站活动链接。明确的编号冲突不能靠同名覆盖。 */
export function ordinaryEventTarget(
  feedback: {
    kind: string;
    status: string;
    target: string;
    source: string;
    details: string;
  },
  events: readonly { id: string; title: string | null }[],
): string | undefined {
  if (
    !["pending", "reviewing", "resolved"].includes(feedback.status) ||
    !["event", "submission", "error", "outdated"].includes(feedback.kind)
  )
    return;
  const normalize = (value: string) =>
    value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const target = normalize(feedback.target);
  const page = (value: string) => {
    if (!value) return;
    try {
      const url = new URL(value, "https://chikaidol.cn/");
      if (
        !["https:", "http:"].includes(url.protocol) ||
        !["chikaidol.cn", "www.chikaidol.cn"].includes(url.hostname)
      )
        return;
      const path = decodeURIComponent(url.pathname);
      const detail = /^\/events\/(e-[a-z0-9-]+)\.html$/u.exec(path);
      if (!detail && path !== "/events.html") return;
      // 既有订阅用查询参数，静态详情用路径。审核绑定时有歧义的编号不能靠锚点覆盖。
      const ids = url.searchParams.getAll("event");
      if (ids.length > 1) return false;
      if (detail) ids.push(detail[1]);
      const anchor = decodeURIComponent(url.hash.slice(1));
      if (anchor.startsWith("e-")) ids.push(anchor);
      if (ids.some((id) => !/^e-[a-z0-9-]+$/u.test(id) || id !== ids[0]))
        return false;
      return ids[0] ?? "";
    } catch {
      // 非法链接不参与绑定。普通名称中也可能含有未转义的百分号。
      return /^(?:https?:\/\/|\/|events[./])/iu.test(value) ? false : undefined;
    }
  };
  const fromPage = page(target);
  const source = page(feedback.source);
  if (fromPage === false || source === false) return;
  const explicit = /^e-[a-z0-9-]+$/u.test(target) ? target : fromPage;
  if (explicit) return !source || source === explicit ? explicit : undefined;
  const generic =
    fromPage === "" || ["演出", "演出日历", "活动页面"].includes(target);
  const details = generic ? normalize(feedback.details) : "";
  const matches = events.filter((event) => {
    if (!event.title) return false;
    const title = normalize(event.title);
    return (
      target === title ||
      target === title + " · 演出" ||
      target.endsWith(" · " + title + " · 演出") ||
      (generic && details.includes(title))
    );
  });
  if (source)
    return matches.some((event) => event.id === source) ||
      (generic && !matches.length)
      ? source
      : undefined;
  return matches.length === 1 ? matches[0].id : undefined;
}
/** 只开放随地点变化必须重新核对的下级字段。不能借改场投稿改动时间或状态。 */
export function linkedLocationFields(
  field?: string,
): readonly EditorialField[] {
  if (field === "city") return ["province", "venue", "address"];
  return field === "venue" ? ["address"] : [];
}
/** 旧说明可能包含原场馆楼层或分厅。结构化改场只允许清空或原样复核。 */
export function canClearLocationNotes(field?: string, notes?: string | null) {
  return (field === "city" || field === "venue") && !!notes?.trim();
}
/** 原说明复核绑定当前场次及其基线。旧稿重载时不沿用上次清空或保留的选择。 */
export function locationNotesReview(
  event: { city: string | null; venue: string | null; notes: string | null },
  patch: EditorialPatch,
) {
  return (
    !!event.notes?.trim() &&
    (["city", "venue"] as const).some(
      (name) => Object.hasOwn(patch, name) && patch[name] !== event[name],
    )
  );
}
export const editorialFieldLabels: Record<EditorialField, string> = {
  title: "演出名称",
  date: "日期",
  province: "省份",
  city: "城市",
  venue: "场馆",
  address: "地址",
  opensAt: "入场时间",
  startsAt: "开始时间",
  endsAt: "结束时间",
  status: "活动状态",
  notes: "公开说明",
};
export type EditorialPatch = Partial<Record<EditorialField, string | null>>;
export interface EditorialEvidence {
  captureId: string;
  url: string;
  label: string;
  publisher: string;
  kind: "official" | "organizer" | "venue" | "ticketing";
  observedAt: string;
  excerpt: string;
  supports: EditorialField[];
}
export interface EditorialInput {
  feedbackId: string;
  baselineSha256: string;
  target: { kind: "event"; id: string };
  patch: EditorialPatch;
  evidence: EditorialEvidence[];
  rationale: string;
}
export interface EditorialCandidate extends EditorialInput {
  schemaVersion: "idol-editorial-candidate-v1";
  candidateId: string;
  revisionId: string;
  revisionVersion: number;
  reviewedBy: string;
  reviewedAt: string;
}
export interface EditorialReceipt {
  schemaVersion: "idol-editorial-receipt-v1";
  candidateId: string;
  candidateSha256: string;
  baselineSha256: string;
  resultSha256: string | null;
  status: "applied" | "rejected" | "withdrawn";
  runId: string;
  publicationId: string | null;
  snapshotManifestSha256: string | null;
  message: string;
  completedAt: string;
}
export const editorialStatusLabels = {
  draft: "待审核",
  approved: "已审核待交付",
  rejected: "审核未采纳",
  handed_off: "已交付待维护",
  withdrawal_requested: "等待维护确认撤回",
  withdrawn: "已撤回",
  applied: "维护已应用",
  failed: "维护未应用",
} as const;
export type EditorialStatus = keyof typeof editorialStatusLabels;
export interface EditorialRevision extends EditorialInput {
  /** 仅保存在加密管理库，不增加公开候选字段。 */
  fieldBasis?: string;
  id: string;
  version: number;
  status: EditorialStatus;
  createdAt: number;
  updatedAt: number;
  actor: string;
  reviewNote: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  candidate: EditorialCandidate | null;
  candidateSha256: string | null;
  receipt: EditorialReceipt | null;
  history: { at: number; actor: string; action: string; note: string }[];
}
export interface EditorialDiff {
  field: EditorialField;
  before: string | null;
  after: string | null;
}
export interface EditorialBaseline {
  baselineSha256: string;
  updatedAt: string;
  fields: readonly EditorialField[];
  events: ({ id: string } & Record<EditorialField, string | null>)[];
}
export interface EditorialDetail {
  correctionField?: string;
  // 仅在受限审核页展示，异议和确认令牌均不进入公开候选。
  linkedReview?: {
    token: string;
    conflicts: {
      id: string;
      field: EditorialField;
      details: string;
      source: string;
      reasons: string[];
      manual: boolean;
    }[];
  };
  reviewIssue?: string;
  revision: EditorialRevision;
  diff: EditorialDiff[];
  baselineConflict: boolean;
}
/** 仅重置与旧地点绑定的选择，不改存档，也不丢弃编辑另写的说明或其他证据。 */
export function revisionForReload(
  detail: EditorialDetail,
  current: EditorialBaseline,
) {
  const { revision } = detail;
  if (
    !Object.hasOwn(revision.patch, "city") &&
    !Object.hasOwn(revision.patch, "venue")
  )
    return revision;
  const notes = detail.diff.find((item) => item.field === "notes");
  const retained = !!notes && notes.before === notes.after;
  const staleClear =
    revision.patch.notes === "" &&
    revision.baselineSha256 !== current.baselineSha256;
  if (!retained && !staleClear) return revision;
  const patch = { ...revision.patch };
  delete patch.notes;
  return {
    ...revision,
    patch,
    evidence: revision.evidence.map((row) => ({
      ...row,
      supports: row.supports.filter((name) => name !== "notes"),
    })),
  };
}
