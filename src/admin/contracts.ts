import type {
  Correction,
  CorrectionInput,
  FieldReview,
} from "../content/correction.ts";

export const feedbackKinds = [
  "submission",
  "error",
  "event",
  "outdated",
  "rights",
  "feedback",
  "suggestion",
] as const;
export type FeedbackKind = (typeof feedbackKinds)[number];
export const feedbackStatuses = [
  "pending",
  "reviewing",
  "resolved",
  "rejected",
] as const;
export type FeedbackStatus = (typeof feedbackStatuses)[number];
export const kindLabels: Record<FeedbackKind, string> = {
  submission: "资料投稿",
  error: "资料纠错",
  event: "活动补充",
  outdated: "过时资料",
  rights: "素材权利",
  feedback: "意见反馈",
  suggestion: "功能建议",
};
export const statusLabels: Record<FeedbackStatus, string> = {
  pending: "待处理",
  reviewing: "核实中",
  resolved: "已处理",
  rejected: "未采纳",
};
export interface FeedbackInput {
  correction?: CorrectionInput;
  kind: FeedbackKind;
  target: string;
  source: string;
  details: string;
  contact: string;
  consent: boolean;
  website: string;
  requestId: string;
}
export interface Feedback extends Omit<
  FeedbackInput,
  "website" | "consent" | "requestId" | "correction"
> {
  // 适用版本与批准记录分开保存。证据变化要重审，已经纳入当前版本的异议仍参与冲突比较。
  correction?: Correction & { applicableVersion?: string };
  // 仅管理员响应带回本次重读的核对信息，不能作为投稿入库。
  review?: FieldReview;
  id: string;
  createdAt: number;
  updatedAt: number;
  status: FeedbackStatus;
  note: string;
  ip: string;
}
/** 前后端共用风险顺序。身份争议没有演出日期，不能因此排在普通文字建议之后。 */
export const priorityLabels = [
  "取消或延期",
  "改场或改期",
  "阵容变动",
  "身份争议",
  "近场纠错",
] as const;
export function feedbackPriority(item: Feedback, near: boolean): number | null {
  const ref = item.correction;
  if (!ref || !["pending", "reviewing"].includes(item.status)) return null;
  if (near && ref.kind === "event") {
    if (
      ref.field === "status" &&
      ["cancelled", "postponed"].includes(item.details)
    )
      return 0;
    if (["venue", "address", "city", "province", "date"].includes(ref.field))
      return 1;
    if (ref.field === "performers") return 2;
  }
  if (ref.manual && ref.field !== "performers") return 3;
  return near ? 4 : null;
}
export interface Region {
  country: string;
  province: string;
  city: string;
}
export interface Visit extends Region {
  id: string;
  createdAt: number;
  ip: string;
  path: string;
  referrer: string;
  browser: string;
  device: string;
}
export interface DailyStat {
  day: string;
  pv: number;
  uv: number;
  ips: number;
}
export interface RegionStat {
  country: string;
  province: string;
  pv: number;
}
export interface Dashboard {
  days: DailyStat[];
  regions: RegionStat[];
  totalPv: number;
  dailyUv: number;
  pending: number;
  firstDay: string | null;
  generatedAt: number;
}
export interface ConsoleSettings {
  acceptFeedback: boolean;
  feedbackNotice: string;
  analyticsEnabled: boolean;
}
export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}
export interface Audit {
  id: string;
  createdAt: number;
  action: string;
  target: string;
  actor: string;
}
export interface SystemInfo {
  version: string;
  uptimeSeconds: number;
  encryption: string;
  retentionDays: number;
  geoReady: boolean;
  databaseBytes: number;
  siteAvailable: boolean;
  lastCleanup: number;
  username: string;
}
export interface AdminSession {
  username: string;
  csrf: string;
  absoluteRemainingMs: number;
}
export interface ApiResult<T> {
  code: number;
  data: T;
  message: string;
}
