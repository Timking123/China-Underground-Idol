import { normalizeRegionName, type GroupCatalog } from "../catalog/model.ts";
import {
  calendarSummaryLines,
  escapeIcsText,
  foldIcsLine,
  validateEventDataset,
  type EventRecord,
  type CalendarRevision,
} from "../events/model.ts";
import { preferredEventSource } from "../events/facts.ts";
import { eventUrl } from "../discover/model.ts";

export interface FeedVerification {
  outcome: "unverified" | "partial" | "verified";
  fields: Record<string, "unverified" | "unannounced" | "verified">;
}
export interface FeedSnapshot {
  event: EventRecord;
  verification: FeedVerification | null;
  withdrawn: boolean;
}
export interface FeedScope {
  type: "group" | "city";
  id: string;
  label: string;
}
export interface FeedRevision {
  uid: string;
  sequence: number;
  createdAt: string;
  modifiedAt: string;
  fingerprint: string;
  snapshot: FeedSnapshot;
  scopes: FeedScope[];
}
export interface FeedState {
  schemaVersion: "idol-feed-state-v1";
  initializedAt: string;
  records: FeedRevision[];
}
export interface FeedManifestEntry extends FeedScope {
  path: string;
  eventCount: number;
}
export interface FeedManifest {
  schemaVersion: "idol-feed-manifest-v1";
  feeds: FeedManifestEntry[];
}

/** 旧版城市专页仅传 city，已有正式范围 ID 时以它为准。 */
export function requestedFeedId(params: URLSearchParams): string | null {
  const city = params.get("type") !== "group";
  const key = city && !params.has("id") ? "city" : "id";
  const ids = params.getAll(key);
  if (!ids.length) return null;
  if (
    ids.length !== 1 ||
    !ids[0] ||
    ids[0].length > 160 ||
    Array.from(ids[0]).some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    return "";
  return city ? normalizeRegionName(ids[0]) : ids[0];
}

export const VERIFICATION_FIELDS = [
  "date",
  "status",
  "venue",
  "address",
  "opensAt",
  "startsAt",
  "endsAt",
] as const;

export function safeSourceUrl(value: string): string | null {
  if (/[\s\\]|%0[ad]/iu.test(value)) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function validTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)
  )
    return false;
  const time = new Date(value);
  return (
    Number.isFinite(time.getTime()) &&
    time.toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

/** 规范对象键顺序，避免构建顺序改变被误报成编辑变更。 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function eventScopes(event: EventRecord): FeedScope[] {
  const groups = event.performers
    .filter((p) => p.groupId !== null)
    .map((p) => ({ type: "group" as const, id: p.groupId!, label: p.name }));
  const city = event.city ? normalizeRegionName(event.city) : "";
  return mergeScopes(
    groups,
    city ? [{ type: "city", id: city, label: city }] : [],
  );
}

export function mergeScopes(...lists: readonly FeedScope[][]): FeedScope[] {
  const map = new Map<string, FeedScope>();
  for (const scope of lists.flat()) map.set(`${scope.type}:${scope.id}`, scope);
  return [...map.values()].sort((a, b) =>
    `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`, "en"),
  );
}

export function feedPath(scope: FeedScope): string {
  if (scope.type === "group" && /^g\d{3,8}$/u.test(scope.id))
    return `feeds/v1/groups/${scope.id}.ics`;
  if (
    scope.type === "city" &&
    scope.id &&
    scope.id === normalizeRegionName(scope.id) &&
    scope.id.length <= 80 &&
    ![...scope.id].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  ) {
    const hex = [...new TextEncoder().encode(scope.id)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return `feeds/v1/cities/${hex}.ics`;
  }
  throw new Error("订阅范围不是合法团体或规范城市");
}

export function buildFeedManifest(
  catalog: GroupCatalog,
  state: FeedState,
): FeedManifest {
  const scopes = mergeScopes(
    catalog.groups.map((group) => ({
      type: "group",
      id: group.id,
      label: group.name,
    })),
    catalog.groups.flatMap((group) =>
      [group.activity.city, group.founding.city]
        .filter((city): city is string => Boolean(city))
        .map(normalizeRegionName)
        .filter(Boolean)
        .map((city) => ({ type: "city" as const, id: city, label: city })),
    ),
    state.records.flatMap((record) => record.scopes),
  );
  // 名称以当前主档为准；历史范围继续保留地址，防止改城或更名断订阅。
  const names = new Map(catalog.groups.map((group) => [group.id, group.name]));
  return {
    schemaVersion: "idol-feed-manifest-v1",
    feeds: scopes.map((scope) => ({
      ...scope,
      label:
        scope.type === "group"
          ? (names.get(scope.id) ?? scope.label)
          : scope.label,
      path: feedPath(scope),
      eventCount: recordsForScope(state, scope).length,
    })),
  };
}

export function recordsForScope(
  state: FeedState,
  scope: FeedScope,
): FeedRevision[] {
  return state.records.filter((record) =>
    record.scopes.some(
      (item) => item.type === scope.type && item.id === scope.id,
    ),
  );
}

/** 公开快照也必须过严格活动校验，不允许审计文件成为绕过输入校验的路径。 */
export function validateFeedState(input: unknown): FeedState {
  const state = input as FeedState;
  if (
    !state ||
    state.schemaVersion !== "idol-feed-state-v1" ||
    !validTimestamp(state.initializedAt) ||
    !Array.isArray(state.records) ||
    state.records.length > 20000
  )
    throw new Error("订阅状态版本或初始化时间无效");
  const ids = new Set<string>();
  for (const record of state.records) {
    const event = record?.snapshot?.event;
    if (
      !event ||
      ids.has(event.id) ||
      record.uid !== `${event.id}@idol-events.local` ||
      !Number.isSafeInteger(record.sequence) ||
      record.sequence < 0 ||
      !validTimestamp(record.createdAt) ||
      !validTimestamp(record.modifiedAt) ||
      Date.parse(record.modifiedAt) < Date.parse(record.createdAt) ||
      Date.parse(record.createdAt) < Date.parse(state.initializedAt) ||
      !/^[a-f0-9]{64}$/u.test(record.fingerprint) ||
      typeof record.snapshot.withdrawn !== "boolean" ||
      !Array.isArray(record.scopes)
    )
      throw new Error("订阅修订记录无效或重复");
    const result = validateEventDataset(
      {
        schemaVersion: "idol-events-v1",
        coverage: "partial",
        updatedAt: record.modifiedAt,
        events: [event],
      },
      event.performers
        .map((p) => p.groupId)
        .filter((id): id is string => id !== null),
    );
    if (!result.valid)
      throw new Error(
        `订阅快照无效：${result.errors.map((e) => e.path).join("、")}`,
      );
    for (const scope of record.scopes) {
      feedPath(scope);
      if (typeof scope.label !== "string" || !scope.label.trim())
        throw new Error("订阅标签无效");
    }
    const verification = record.snapshot.verification;
    if (
      verification !== null &&
      (!verification ||
        !["unverified", "partial", "verified"].includes(verification.outcome) ||
        !verification.fields ||
        Object.keys(verification.fields).length !==
          VERIFICATION_FIELDS.length ||
        VERIFICATION_FIELDS.some(
          (field) =>
            !["unverified", "unannounced", "verified"].includes(
              verification.fields[field],
            ),
        ))
    )
      throw new Error("订阅核验快照无效");
    ids.add(event.id);
  }
  return state;
}

export { escapeIcsText, foldIcsLine };

function stamp(value: string): string {
  return new Date(value)
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
}

/** 曾经归属的范围继续收到更正，但不计入该范围的出行建议。 */
export function currentInScope(
  record: FeedRevision,
  scope: FeedScope,
): boolean {
  return (
    !record.snapshot.withdrawn &&
    eventScopes(record.snapshot.event).some(
      (item) => item.type === scope.type && item.id === scope.id,
    )
  );
}

export function buildSubscriptionIcs(
  scope: FeedScope,
  state: FeedState,
  revisions?: ReadonlyMap<string, CalendarRevision>,
): string {
  validateFeedState(state);
  return renderSubscription(scope, state, revisions);
}

/** 同一发行批次只重验一次完整台账，避免每个空范围重复遍历所有场次。 */
export function buildFeedFiles(
  manifest: FeedManifest,
  state: FeedState,
  revisions: ReadonlyMap<string, CalendarRevision>,
) {
  validateFeedState(state);
  return manifest.feeds.map((feed) => {
    if (feed.path !== feedPath(feed)) throw new Error("订阅目录与范围不一致");
    return {
      path: feed.path,
      text: renderSubscription(feed, state, revisions),
    };
  });
}

// 核心安排通过不等于地址、入场与结束时间全部通过。只列实际写入日历的待核值，空值不补造。
function verificationNote(
  event: EventRecord,
  check: FeedVerification | null,
  placeholder: boolean,
): string {
  const labels = {
    date: "日期",
    status: "举行安排",
    venue: "场馆",
    address: "详细地址",
    opensAt: "入场时间",
    startsAt: "开演时间",
    endsAt: "结束时间",
  };
  const core = ["date", "status", "venue", "startsAt"] as const;
  const pending =
    check && check.outcome !== "unverified"
      ? VERIFICATION_FIELDS.filter(
          (key) =>
            event[key] !== null &&
            check.fields[key] !== "verified" &&
            !(placeholder && (key === "startsAt" || key === "endsAt")),
        )
      : [];
  const confirmed =
    check?.outcome === "verified" &&
    core.every(
      (key) => check.fields[key] === "verified" && event[key] !== null,
    );
  const summary = confirmed
    ? pending.length
      ? "核心安排已核验"
      : "已核实"
    : check?.outcome === "partial" || check?.outcome === "verified"
      ? "部分核实"
      : "尚未核实";
  const details = pending.length
    ? "；" + pending.map((key) => labels[key]).join("、") + "尚未核实"
    : "";
  return "字段核验：" + summary + details + "；不改变主档日程状态。";
}

function renderSubscription(
  scope: FeedScope,
  state: FeedState,
  revisions?: ReadonlyMap<string, CalendarRevision>,
): string {
  feedPath(scope);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//China Underground Idol//Subscriptions v1//ZH-CN",
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${escapeIcsText(`${scope.label} · 地偶演出`)}`,
  ];
  for (const record of recordsForScope(state, scope).sort((a, b) =>
    a.uid.localeCompare(b.uid, "en"),
  )) {
    const { event, withdrawn, verification } = record.snapshot;
    const revision = revisions?.get(event.id);
    if (
      revisions &&
      (revision
        ? revision.sequence !== record.sequence ||
          revision.modifiedAt !== record.modifiedAt ||
          revision.createdAt !== record.createdAt
        : record.sequence !== 0 || record.createdAt !== state.initializedAt)
    )
      throw new Error("订阅与演出修订不一致");
    const correction =
      withdrawn || currentInScope(record, scope)
        ? ""
        : scope.type === "city"
          ? "原城市已变更，请核对新地点"
          : "该团已不在当前关联阵容，请核对出演或档案更正";
    // 撤下只说明资料不可用。保留同一 UID 传递更正，旧日期仅占位，原时段和地点只入历史说明。
    const status = withdrawn
      ? "TENTATIVE"
      : event.status === "cancelled"
        ? "CANCELLED"
        : event.status === "scheduled"
          ? "CONFIRMED"
          : "TENTATIVE";
    const label = withdrawn
      ? "资料已撤下·非取消结论"
      : event.status === "cancelled"
        ? "已取消"
        : event.status === "postponed"
          ? "已延期·原日期占位"
          : event.status === "unconfirmed"
            ? "安排待确认"
            : "计划举行";
    const placeholder =
      withdrawn || event.startsAt === null || event.status === "postponed";
    const location = [event.city, event.venue, event.address]
      .filter(Boolean)
      .join(" · ");
    const primary =
      !withdrawn && record.sequence > 0
        ? preferredEventSource(event)
        : undefined;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${record.uid}`,
      `DTSTAMP:${stamp(record.modifiedAt)}`,
      `CREATED:${stamp(record.createdAt)}`,
      `LAST-MODIFIED:${stamp(record.modifiedAt)}`,
      `SEQUENCE:${record.sequence}`,
    );
    if (placeholder) {
      // 已订阅的单日占位保留原写法，不添加猜测时长，也不变动修订号。
      lines.push(`DTSTART;VALUE=DATE:${event.date.replace(/-/gu, "")}`);
    } else {
      lines.push(
        `DTSTART:${stamp(`${event.date}T${event.startsAt}:00+08:00`)}`,
      );
      if (event.endsAt !== null)
        lines.push(`DTEND:${stamp(`${event.date}T${event.endsAt}:00+08:00`)}`);
    }
    const description = [
      `状态：${label}。日期经过不等于实际举办。`,
      correction,
      ...calendarSummaryLines(revision),
      ...(primary ? ["优先核对原文：" + primary.url] : []),
      "中国当地时间 UTC+8；部分收录，出发前请核对官宣。",
      ...(withdrawn
        ? []
        : [verificationNote(event, verification, placeholder)]),
      ...(placeholder && !withdrawn
        ? [
            event.status === "postponed"
              ? "延期记录保留原收录日期以便追踪；新安排请核对来源，不代表在该日举行。"
              : "整场开演时刻未知；日历中的日期占位不表示全天演出。",
          ]
        : []),
      ...(withdrawn
        ? [
            "当前资料已撤下，来源缺席不等于取消。原日期仅占位，请勿按旧安排出发。",
            [
              "历史安排（仅供追溯）",
              event.date,
              event.opensAt && "原定入场 " + event.opensAt,
              event.startsAt && "原定开演 " + event.startsAt,
              event.endsAt && "原定结束 " + event.endsAt,
              location,
            ]
              .filter(Boolean)
              .join(" · "),
          ]
        : []),
      ...(event.opensAt && !withdrawn
        ? [
            `${event.status === "postponed" ? "原定入场" : "入场"}：${event.opensAt}`,
          ]
        : []),
      `${withdrawn ? "原收录阵容" : "收录阵容"}：${event.performers.map((p) => p.name).join("、") || "尚未收录"}`,
      ...(!withdrawn
        ? [
            `当前城市：${event.city ?? "尚未确认"}；订阅保留曾归属范围以传达更正。`,
          ]
        : []),
      withdrawn && event.notes ? "历史备注：" + event.notes : event.notes,
      ...event.sources.map(
        (source) =>
          `${source.label}（${source.publisher}；观察于 ${source.observedAt}）：${source.url}`,
      ),
      `资料修订：${record.modifiedAt}；序号 ${record.sequence}`,
    ]
      .filter(Boolean)
      .join("\n");
    lines.push(
      `SUMMARY:${escapeIcsText(`【${label}】${correction ? "【" + correction + "】" : ""}${event.title}${placeholder ? "（日期占位）" : ""}`)}`,
      `DESCRIPTION:${escapeIcsText(description)}`,
      ...(withdrawn || !location
        ? []
        : [
            `${event.status === "postponed" ? "COMMENT:原场地待重新确认 · " : "LOCATION:"}${escapeIcsText(location)}`,
          ]),
      `STATUS:${status}`,
      "TRANSP:TRANSPARENT",
      ...(withdrawn ? [] : [`URL:https://chikaidol.cn/${eventUrl(event)}`]),
      "END:VEVENT",
    );
  }
  return `${[...lines, "END:VCALENDAR"].map(foldIcsLine).join("\r\n")}\r\n`;
}
