import {
  isSafeCatalogUrl,
  normalizeRegionName,
  type CatalogGroup,
} from "../catalog/model.ts";
import { cityVenues } from "../city/model.ts";
import type { EventRecord } from "../events/model.ts";
import type { FeedbackStatus } from "../admin/contracts.ts";

export const fieldLabels = {
  event: {
    title: "演出名称",
    date: "日期",
    status: "举行安排",
    province: "省份",
    city: "举办城市",
    venue: "场馆",
    address: "地址",
    opensAt: "入场时间",
    startsAt: "整场开演",
    endsAt: "结束时间",
    performers: "出演阵容",
    notes: "公开说明",
  },
  group: {
    name: "团体名称",
    aliases: "曾用名与别名",
    handle: "账号名称",
    officialUrl: "官方账号",
    status: "团体状态",
    activityCity: "主要活动城市",
    foundingCity: "建团城市",
    styleLabel: "风格",
  },
  city: {
    name: "城市名称",
    groups: "活动团体",
    events: "相关演出",
    venues: "已收录场馆",
  },
} as const;
export const eventStatuses = {
  scheduled: "计划举行",
  unconfirmed: "安排待确认",
  postponed: "延期",
  cancelled: "取消",
};
export interface FieldRef {
  kind: keyof typeof fieldLabels;
  id: string;
  field: string;
}
export interface CorrectionInput extends FieldRef {
  version: string;
  reason: string;
}
export interface FieldSnapshot extends FieldRef {
  title: string;
  before: string | null;
  affected: string;
  sources: { label: string; url: string; observedAt: string | null }[];
  // 仅用于排队。无开演时间时按中国当地日历日覆盖，不推算场次时间。
  window: [number, number] | null;
}
export interface Correction extends CorrectionInput, FieldSnapshot {
  manual: boolean;
  submissions: number;
  lastSubmittedAt: number;
  revision: number;
  evidenceRevision?: number;
  otherReasons?: string[];
  history?: {
    at: number;
    by: string;
    status: FeedbackStatus;
    note: string;
    checked?: Correction["checked"];
  }[];
  checked?: {
    basis?: string;
    version: string;
    at: number;
    by: string;
    observedAt: string;
    value: string | null;
    candidates: number;
  };
}
export interface FieldReview {
  current:
    | (Pick<FieldSnapshot, "affected" | "sources" | "title"> & {
        version: string;
        value: string | null;
      })
    | null;
  basis: string;
  urgent: boolean;
  same: number;
  conflicts: number;
  totalPeers: number;
  peers: {
    id: string;
    version: string;
    status: FeedbackStatus;
    active: boolean;
    reasons: string[];
    manual: boolean;
    source: string;
    details: string;
    submissions: number;
    same: boolean;
  }[];
  token: string;
}
export function reviewedCurrent(ref: Correction, review: FieldReview): boolean {
  return (
    !!ref.checked &&
    !!ref.checked.basis &&
    ref.checked.basis === review.basis &&
    ref.checked.version === review.current?.version &&
    ref.checked.candidates === review.same + review.conflicts + 1
  );
}
export function sourceTime(time: string | null): string {
  if (!time) return "观察时间待核";
  if (time.length === 10) return "观察于 " + time;
  const local = new Date(Date.parse(time) + 8 * 3600000).toISOString();
  return (
    "观察于 " + local.slice(0, 10) + " " + local.slice(11, 16) + "（北京时间）"
  );
}
export function fieldLabel({ kind, field }: FieldRef): string {
  return (fieldLabels[kind] as Record<string, string>)[field];
}
export function parseFieldRef(
  kind: unknown,
  id: unknown,
  field: unknown,
): FieldRef | null {
  if (
    typeof kind !== "string" ||
    !Object.hasOwn(fieldLabels, kind) ||
    typeof id !== "string" ||
    !id ||
    id.length > 100 ||
    typeof field !== "string"
  )
    return null;
  const category = kind as FieldRef["kind"];
  if (category === "group" && field === "city") field = "activityCity";
  if (typeof field !== "string" || !Object.hasOwn(fieldLabels[category], field))
    return null;
  if (category === "event" && !/^e-[a-z0-9-]+$/u.test(id)) return null;
  if (category === "group" && !/^g\d{3,8}$/u.test(id)) return null;
  if (
    category === "city" &&
    (id.length > 64 || !/^[\p{Script=Han}·]+$/u.test(id))
  )
    return null;
  return {
    kind: category,
    id: category === "city" ? normalizeRegionName(id) : id,
    field,
  };
}
/** 查询只决定要查找的字段。旧值、来源和版本都不能由链接写入表单。 */
export function correctionQuery(search: string): FieldRef | null {
  if (search.length > 2048) return null;
  const params = new URLSearchParams(search);
  for (const key of params.keys()) {
    if (
      ![
        "kind",
        "id",
        "field",
        "before",
        "old",
        "oldValue",
        "current",
        "value",
        "version",
      ].includes(key) ||
      params.getAll(key).length !== 1
    )
      return null;
  }
  const kind = params.get("kind");
  return parseFieldRef(
    kind,
    params.get("id"),
    params.get("field") ?? (kind === "city" ? "name" : null),
  );
}
export function displayValue(ref: FieldRef, value: string | null): string {
  if (!value) return "暂无记录";
  if (
    ref.kind === "event" &&
    ref.field === "status" &&
    Object.hasOwn(eventStatuses, value)
  )
    return eventStatuses[value as keyof typeof eventStatuses];
  return value;
}
export function fieldPage({ kind, id }: FieldRef): string {
  if (kind === "event") return "events.html#" + encodeURIComponent(id);
  return kind + ".html?" + new URLSearchParams({ [kind]: id });
}
function summary(values: string[]): string {
  if (!values.length) return "暂无记录";
  return (
    values.slice(0, 8).join("、") +
    (values.length > 8 ? " 等 " + values.length + " 项" : "")
  );
}
function matches(city: string | null, id: string) {
  return !!city && normalizeRegionName(city) === id;
}
/**
 * 演出静态索引随公开包原子切换。后台只读取精确标记的编号与证据摘要，
 * 不执行页面脚本，也不把旧版本缺失的核验资料猜成已核验。
 */
export function venueEvidenceFromIndex(
  html: string,
): Record<string, string> | undefined {
  const matches = [
    ...html.matchAll(/<ul data-verified-venues="v1:([^"]*)">/gu),
  ];
  if (matches.length !== 1) return undefined;
  const payload = matches[0][1];
  const records: Record<string, string> = {};
  for (const entry of payload ? payload.split(",") : []) {
    const pair = /^(e-[a-z0-9][a-z0-9_-]{0,95})\.([a-f0-9]{64})$/u.exec(entry);
    if (!pair || Object.hasOwn(records, pair[1])) return undefined;
    records[pair[1]] = pair[2];
  }
  return records;
}

export interface FieldData {
  venueEvidence?: Record<string, string> | undefined;
  groups: readonly CatalogGroup[];
  events: readonly EventRecord[];
  archiveDate: string;
  updatedAt: string;
}
export function eventWindow(event: EventRecord): [number, number] {
  const time = (clock: string) =>
    Date.parse(event.date + "T" + clock + "+08:00");
  return [
    time(event.startsAt ?? "00:00") - 48 * 3600000,
    time(event.endsAt ?? "23:59") + 59999,
  ];
}
/** 浏览器和管理服务只接受各自校验通过的公开资料。版本覆盖来源与条目，避免等长替换漏检。 */
export function resolveField(
  ref: FieldRef,
  data: FieldData,
): {
  snapshot: FieldSnapshot;
  material: string;
  legacyMaterial: string;
} | null {
  const { kind, id, field } = ref;
  const { events, groups, archiveDate, updatedAt } = data;
  const result = (
    snapshot: Omit<FieldSnapshot, keyof FieldRef>,
    legacyRecord: unknown[],
  ) => {
    // 城市全量清单可能很长。限制收件箱中的预览，版本仍覆盖完整原档。
    if (snapshot.before && snapshot.before.length > 4000)
      snapshot.before =
        Array.from(snapshot.before).slice(0, 4000).join("") +
        "…（完整清单见原条目）";
    return {
      snapshot: { kind, id, field, ...snapshot },
      // 站点批次时间不属于条目内容。兼容仍打开旧页面的投稿，但只按目标资料归并。
      material: JSON.stringify([
        kind,
        id,
        field,
        legacyRecord.slice(kind === "city" ? 2 : 1),
      ]),
      legacyMaterial: JSON.stringify([kind, id, field, legacyRecord]),
    };
  };
  const sources = (items: FieldSnapshot["sources"]) =>
    items
      .slice(0, 3)
      .map(({ label, url, observedAt }) => ({ label, url, observedAt }));
  if (kind === "event") {
    const event = events.find((item) => item.id === id);
    if (!event) return null;
    const names = event.performers.map(
      (p) => p.name + (p.groupId ? " (" + p.groupId + ")" : "（未绑定）"),
    );
    const before =
      field === "performers"
        ? names.join("、") || null
        : event[field as Exclude<keyof typeof fieldLabels.event, "performers">];
    return result(
      {
        title: event.title,
        before,
        sources: sources(event.sources),
        affected: [
          event.date,
          event.city ?? "举办城市待核",
          "出演团体：" + summary(names),
          "演出日历与相关订阅",
        ].join(" · "),
        window: eventWindow(event),
      },
      [updatedAt, event],
    );
  }
  if (kind === "group") {
    const group = groups.find((item) => item.id === id);
    if (!group) return null;
    const fields = {
      name: group.name,
      aliases: group.aliases.join("、") || null,
      handle: group.handle,
      officialUrl: group.officialUrl,
      status: group.status,
      activityCity: group.activity.city,
      foundingCity: group.founding.city,
      styleLabel: group.styleLabel,
    };
    const related = events.filter((e) =>
      e.performers.some((p) => p.groupId === id),
    );
    return result(
      {
        title: group.name,
        before: fields[field as keyof typeof fields],
        sources: sources(group.sources),
        window: null,
        affected: [
          group.activity.city ?? "活动城市待核",
          "关联演出：" + summary(related.map((e) => e.title)),
          "团档与团体订阅",
        ].join(" · "),
      },
      [archiveDate, group],
    );
  }
  const local = groups.filter((g) => matches(g.activity.city, id));
  const shows = events.filter((e) => matches(e.city, id));
  if (!local.length && !shows.length) return null;
  if (field === "venues" && !data.venueEvidence) return null;
  const venues =
    field === "venues"
      ? cityVenues(shows.filter((event) => !!data.venueEvidence?.[event.id]))
      : [];
  const values = {
    name: id,
    groups: local.map((g) => g.name).join("、"),
    events: shows.map((e) => e.title).join("、"),
    venues: venues.map((v) => v.name + " · " + v.address).join("、"),
  };
  return result(
    {
      title: id + "现场",
      before: values[field as keyof typeof values] || null,
      window: null,
      affected: [
        id,
        local.length + " 支团体",
        shows.length + " 场演出",
        "城市页与城市订阅",
      ].join(" · "),
      sources: [],
    },
    [
      archiveDate,
      updatedAt,
      local.map((g) => [g.id, g.name, g.activity]),
      shows.map((e) => [e.id, e.title, e.city, e.venue, e.address, e.sources]),
      ...(field === "venues"
        ? [
            shows.map((e) => [
              e.id,
              e.date,
              e.status,
              data.venueEvidence?.[e.id] ?? null,
            ]),
            venues.map((v) => [v.event.id, v.name, v.address]),
          ]
        : []),
    ],
  );
}
export function manualReview(
  ref: FieldRef,
  suggestion: string,
  reason: string,
): boolean {
  return (
    (ref.kind === "group" &&
      ["name", "aliases", "handle", "officialUrl", "status"].includes(
        ref.field,
      )) ||
    (ref.kind === "event" && ref.field === "performers") ||
    /解散|合并|合併|认领|認領|冒用|争议|爭議|易主|转让|移交|身份|账号转移|体制结束|活動終了|活动终止|disband|merger|ownership/iu.test(
      (suggestion + " " + reason).normalize("NFKC").replace(/[\s\p{Cf}]/gu, ""),
    )
  );
}
export function executable(value: string): boolean {
  const normalized = value.normalize("NFKC").replace(/[\r\n\t\p{Cf}]/gu, "");
  return (
    /[<>]|(?:java|vb)script\s*:|data\s*:\s*(?:text|application|image)\/|(?:^|\s)on[a-z]+\s*=/iu.test(
      normalized,
    ) ||
    Array.from(value).some(
      (ch) => /\p{Cc}|\p{Cs}/u.test(ch) && !"\r\n\t".includes(ch),
    )
  );
}
/** 拦截明显的私人联系方式。账号主页仍可用，公开前还要逐项人工核查。 */
export function sensitiveContact(value: string): boolean {
  const text = value.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "");
  return (
    /(?:^|\D)(?:\+?86[-.]?)?1[3-9](?:[-.]?\d){9}(?!\d)/u.test(text) ||
    /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/iu.test(text) ||
    /(?:微信(?:号)?|微[信訊]|加微|weixin|wechat|vx|wx|qq(?:号)?|电话|手机|联系方式)[:=：-]?[a-z0-9_-]{5,}/iu.test(
      text,
    ) ||
    (/(?:^|\D)\d{17}[\dX](?!\d)/iu.test(text) && !/^https?:\/\//iu.test(text))
  );
}
export function publicSource(value: string): boolean {
  if (!isSafeCatalogUrl(value) || value.length > 800) return false;
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/u, "");
  const decoded = decodeURIComponent(value);
  // 票务详情的纯数字编号可能恰好符合手机号格式。例外仅限确定的主机和路径，
  // 查询串、片段、投稿正文及其他来源仍逐一检查，原文链接保持原样。
  const original = /^https?:\/\/([^/?#]+)(\/[^?#]*)/iu.exec(value);
  const eventPath =
    original &&
    /^(?:[a-z0-9-]+\.)*showstart\.com\.?(?::\d+)?$/iu.test(original[1]) &&
    /^(?:[a-z0-9-]+\.)*showstart\.com$/u.test(host) &&
    !url.port &&
    original[2] === url.pathname &&
    /^\/(?:[a-z]+\/)?event\/\d+\/?$/iu.test(url.pathname);
  const checked = eventPath
    ? decodeURIComponent(
        original[0].replace(/\d+\/?$/u, "") + value.slice(original[0].length),
      )
    : decoded;
  return (
    host.includes(".") &&
    host
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(part)) &&
    !/^\d+(\.\d+){3}$/u.test(host) &&
    !/(^|\.)(?:localhost|local|internal|lan|home|arpa)$/iu.test(host) &&
    !executable(decoded) &&
    !sensitiveContact(checked) &&
    !/(?:token|password|secret|authorization|cookie)/iu.test(
      decodeURIComponent(url.search + url.hash),
    )
  );
}
export function correctionError(
  ref: FieldRef,
  details: string,
  reason: string,
  source: string,
): string | null {
  if (!details.trim() || details.length > 1000 || reason.length > 400)
    return "请填写建议，限 1000 字，理由限 400 字。";
  if (executable(details) || executable(reason))
    return "请使用纯文字，不要输入标签或可执行内容。";
  if (sensitiveContact(details) || sensitiveContact(reason))
    return "请移除私人联系方式或证件号码后再提交。";
  if (!publicSource(source)) return "请提供不含登录信息的公开原文链接。";
  if (manualReview(ref, details, reason) && !reason.trim())
    return "请说明更改依据，方便人工复核。";
  const value = details.trim();
  if (ref.kind === "event") {
    if (ref.field === "status" && !Object.hasOwn(eventStatuses, value))
      return "请从列表选择演出安排。";
    if (
      ref.field === "date" &&
      (!/^\d{4}-\d\d-\d\d$/u.test(value) ||
        value.startsWith("0000") ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value)
    )
      return "请填写真实日期，如 2026-12-27。";
    if (
      ["opensAt", "startsAt", "endsAt"].includes(ref.field) &&
      !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value)
    )
      return "请填写 24 小时制时间，如 18:30。";
  }
  if (
    ref.kind === "group" &&
    ref.field === "officialUrl" &&
    !publicSource(value)
  )
    return "官方账号请填写可公开的网页链接。";
  return null;
}
