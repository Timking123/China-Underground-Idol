import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  validateEventDataset,
  type EventDataset,
  type EventRecord,
} from "../../src/events/model.ts";
import {
  editorialFields,
  canClearLocationNotes,
  locationNotesReview,
  ordinaryEventTarget,
  linkedLocationFields,
  type EditorialBaseline,
  type EditorialCandidate,
  type EditorialDetail,
  type EditorialDiff,
  type EditorialEvidence,
  type EditorialField,
  type EditorialInput,
  type EditorialPatch,
  type EditorialReceipt,
  type EditorialRevision,
} from "../../src/admin/editorial-contracts.ts";
import type { Feedback } from "../../src/admin/contracts.ts";
import {
  executable,
  manualReview,
  publicSource,
  reviewedCurrent,
  sensitiveContact,
} from "../../src/content/correction.ts";
import {
  fieldReview,
  linkedLocationReview,
  normalizeEvidenceUrl,
} from "./corrections.ts";
import { ConsoleStore } from "./store.ts";
import { HttpError, object, textField } from "./validation.ts";

export const editorialSha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");
export const encodeEditorialCandidate = (value: EditorialCandidate): string =>
  JSON.stringify(value, null, 2) + "\n";
const BUCKET = "editorial";
function strict(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  const data = object(value);
  if (Object.keys(data).some((key) => !fields.includes(key)))
    throw new HttpError(400, "修订包含未允许字段");
  return data;
}
function digest(value: unknown): string {
  const hash = textField(value, 64, true);
  if (!/^[a-f0-9]{64}$/u.test(hash))
    throw new HttpError(400, "基线或候选哈希不正确");
  return hash;
}
/** 已交付候选按原文回读和核对摘要，兼容曾经写入的时区和一至三位小数。 */
function observationTime(value: unknown, now: number): string {
  const text = textField(value, 32, true);
  const day = text.slice(0, 10);
  const instant = Date.parse(text);
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/u.test(
      text,
    ) ||
    /[+-]14:(?!00$)/u.test(text) ||
    day.startsWith("0000-") ||
    !Number.isFinite(instant) ||
    new Date(day + "T00:00:00Z").toISOString().slice(0, 10) !== day ||
    instant > now
  )
    throw new HttpError(400, "归档观察时间须为真实且非未来的含时区时间");
  return text;
}
function timestamp(value: unknown, now: number): string {
  const text = textField(value, 32, true);
  if (
    text.startsWith("0000-") ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(text) ||
    !Number.isFinite(Date.parse(text)) ||
    new Date(text).toISOString().replace(".000Z", "Z") !==
      text.replace(".000Z", "Z") ||
    Date.parse(text) > now
  )
    throw new HttpError(400, "证据或审核时间须为真实且非未来的 UTC 时间");
  return text;
}
function safeUrl(value: unknown): string {
  const text = textField(value, 800, true);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new HttpError(400, "证据链接不正确");
  }
  const host = url.hostname.toLowerCase();
  if (
    !publicSource(text) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    isIP(host) ||
    host.startsWith("[") ||
    !host.includes(".") ||
    /(?:^|\.)(?:localhost|local|internal)$/u.test(host) ||
    /(?:token|password|secret|authorization|cookie)/iu.test(url.search)
  )
    throw new HttpError(400, "证据须为不含凭据的公开网页链接");
  return text;
}
function publicText(value: unknown, maximum: number, required = true): string {
  const text = textField(value, maximum, required);
  if (sensitiveContact(text) || executable(text))
    throw new HttpError(
      400,
      "公开修订不能包含私人联系方式、证件号码或可执行内容",
    );
  if (
    /\b(?:authorization|set-cookie|cookie|access_token|refresh_token|client_secret|password)\s*["']?\s*[:=]|\bbearer\s+[a-z0-9._~-]{12,}/iu.test(
      text,
    )
  )
    throw new HttpError(400, "公开修订不能包含凭据");
  return text;
}
function baselineData(bytes: Uint8Array): EventDataset {
  if (bytes.length > 4 * 1024 * 1024)
    throw new HttpError(503, "活动基线超过读取上限");
  let input: unknown;
  try {
    input = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new HttpError(503, "活动基线无法解析");
  }
  // 本模块不能变更阵容；这里只保留公开基线已有的 ID，维护侧仍校验权威团体主档。
  const events = (input as { events?: unknown })?.events;
  const groupIds = new Set<string>();
  if (Array.isArray(events))
    for (const event of events) {
      if (event && typeof event === "object" && Array.isArray(event.performers))
        for (const performer of event.performers) {
          if (
            performer &&
            typeof performer === "object" &&
            typeof performer.groupId === "string"
          )
            groupIds.add(performer.groupId);
        }
    }
  const validated = validateEventDataset(input, groupIds);
  if (!validated.valid) throw new HttpError(503, "活动基线未通过资料校验");
  return validated.data;
}
export function editorialBaseline(bytes: Uint8Array): EditorialBaseline {
  const data = baselineData(bytes);
  return {
    baselineSha256: editorialSha256(bytes),
    updatedAt: data.updatedAt,
    fields: editorialFields,
    events: data.events.map(
      (event) =>
        ({
          id: event.id,
          ...Object.fromEntries(
            editorialFields.map((field) => [field, event[field]]),
          ),
        }) as EditorialBaseline["events"][number],
    ),
  };
}
/** 只允许同场原字段与直接关联的地点字段。所有写入项仍需证据，不能用附带字段绕过人工复核。 */
function checkFieldLink(
  store: ConsoleStore,
  input: EditorialInput,
  bytes?: Uint8Array,
): { basis?: string; linkedReview?: EditorialDetail["linkedReview"] } {
  const feedback = store.get<Feedback>("feedback", input.feedbackId);
  if (!feedback) throw new HttpError(404, "关联投稿不存在");
  const ref = feedback.correction;
  if (bytes && editorialSha256(bytes) !== input.baselineSha256)
    throw new HttpError(409, "公开基线已变化，请重新载入并核对修订");
  const data = bytes
    ? { ...baselineData(bytes), groups: [], archiveDate: "" }
    : undefined;
  // 字段投稿已锁定场次。换成其他编号始终是关联冲突，只有原场次缺失才返回 404。
  if (ref && (ref.kind !== "event" || ref.id !== input.target.id))
    throw new HttpError(409, "修订目标与原字段投稿不符");
  const event = data?.events.find((item) => item.id === input.target.id);
  if (data && !event) throw new HttpError(404, "当前公开基线不存在该活动");
  if (event) checkLocationNotes(input, event);
  if (
    !ref &&
    ordinaryEventTarget(feedback, data?.events ?? []) !== input.target.id
  )
    throw new HttpError(
      409,
      "须关联未退回且可对应本场的活动补充、资料投稿、资料纠错或过时资料",
    );
  // 普通反馈和字段投稿走同一人工复核门，不能借更换投稿编号或把高风险内容放进摘录绕开。
  const facts = [
    feedback.details,
    ref?.reason,
    ...(ref?.otherReasons ?? []),
    ...Object.values(input.patch),
    ...input.evidence.flatMap((row) => [row.label, row.publisher, row.excerpt]),
  ];
  if (
    facts.some((value) =>
      manualReview(
        ref ?? { ...input.target, field: "title" },
        value ?? "",
        input.rationale,
      ),
    )
  )
    throw new HttpError(409, "涉及身份或归属争议，须转交第二人进行人工复核");
  if (
    ref &&
    (ref.manual ||
      Object.keys(input.patch).some(
        (key) =>
          key !== ref.field &&
          !(
            key === "notes" &&
            (input.patch.notes === "" || input.patch.notes === event?.notes) &&
            canClearLocationNotes(ref.field, event?.notes)
          ) &&
          !linkedLocationFields(ref.field).includes(key as EditorialField),
      ) ||
      !Object.hasOwn(input.patch, ref.field) ||
      !["reviewing", "resolved"].includes(feedback.status))
  )
    throw new HttpError(409, "此投稿须人工复核或修订目标与原字段不符");
  let origin: string | undefined;
  if (ref) {
    if (!data) throw new HttpError(409, "请先核对当前公开基线");
    const review = fieldReview(store, feedback, data, feedback.updatedAt);
    if (!reviewedCurrent(ref, review))
      throw new HttpError(409, "请先在投稿收件箱核对当前版本及原文");
    origin = editorialSha256(
      canonical([review.token, feedback.status, ref.checked]),
    );
  }
  const linkedReview = linkedLocationReview(store, input, ref?.field, data);
  // 没有联动异议时沿用原摘要，兼容已审核修订及未带字段的旧投稿。
  return {
    basis: linkedReview
      ? editorialSha256(canonical([origin ?? null, linkedReview.token]))
      : origin,
    linkedReview,
  };
}
function verifyFieldBasis(
  store: ConsoleStore,
  revision: EditorialRevision,
  bytes?: Uint8Array,
) {
  const { basis, linkedReview } = checkFieldLink(store, revision, bytes);
  if (linkedReview?.conflicts.some((row) => row.manual))
    throw new HttpError(409, "关联字段有高风险异议，请先在收件箱转交人工复核");
  if (basis !== revision.fieldBasis)
    throw new HttpError(409, "关联投稿核对依据已变化，请重新审核修订");
}
function parseInput(
  value: unknown,
  now: number,
  bytes: Uint8Array | null,
  // 新写入与旧版共用 UTC 整秒或三位毫秒格式，管理页提交前已换算归档时刻。
  readObservation = timestamp,
): EditorialInput {
  const data = strict(value, [
    "feedbackId",
    "baselineSha256",
    "target",
    "patch",
    "evidence",
    "rationale",
  ]);
  const target = strict(data.target, ["kind", "id"]);
  const id = textField(target.id, 160, true);
  if (target.kind !== "event" || !/^e-[a-z0-9-]+$/u.test(id))
    throw new HttpError(400, "请选择有效的稳定活动编号");
  const feedbackId = textField(data.feedbackId, 24, true);
  if (!/^[a-f0-9]{24}$/u.test(feedbackId))
    throw new HttpError(400, "投稿编号不正确");
  const patchValue = strict(data.patch, editorialFields);
  if (!Object.keys(patchValue).length)
    throw new HttpError(400, "至少修订一个字段");
  const patch: EditorialPatch = {};
  for (const field of editorialFields) {
    if (!Object.hasOwn(patchValue, field)) continue;
    const raw = patchValue[field];
    // 历史说明允许 4000 个 Unicode 字符及首尾空白。仅逐字确认原件时保留，改写仍走原上限。
    if (
      field === "notes" &&
      typeof raw === "string" &&
      bytes &&
      (raw.length > 2000 || raw !== raw.trim()) &&
      baselineData(bytes).events.some(
        (event) =>
          event.id === id &&
          event.notes === raw &&
          locationNotesReview(event, patch),
      )
    ) {
      publicText(raw, 8000, false);
      patch.notes = raw;
    } else patch[field] = raw === null ? null : publicText(raw, 2000, false);
  }
  if (
    !Array.isArray(data.evidence) ||
    !data.evidence.length ||
    data.evidence.length > 12
  )
    throw new HttpError(400, "请提供 1 至 12 条可核对证据");
  const evidence: EditorialEvidence[] = data.evidence.map((item) => {
    const source = strict(item, [
      "captureId",
      "url",
      "label",
      "publisher",
      "kind",
      "observedAt",
      "excerpt",
      "supports",
    ]);
    const captureId = textField(source.captureId, 180);
    if (
      (captureId && !/^[a-zA-Z0-9_-]+$/u.test(captureId)) ||
      !["official", "organizer", "venue", "ticketing"].includes(
        String(source.kind),
      )
    )
      throw new HttpError(400, "证据档案编号或来源类型不正确");
    if (
      !Array.isArray(source.supports) ||
      !source.supports.length ||
      source.supports.some(
        (field) =>
          !editorialFields.includes(field as EditorialField) ||
          !Object.hasOwn(patch, String(field)),
      ) ||
      new Set(source.supports).size !== source.supports.length
    )
      throw new HttpError(400, "证据支持字段须与本次修订对应");
    return {
      captureId,
      url: safeUrl(source.url),
      label: publicText(source.label, 160),
      publisher: publicText(source.publisher, 160),
      kind: source.kind as EditorialEvidence["kind"],
      observedAt: readObservation(source.observedAt, now),
      excerpt: publicText(source.excerpt, 3000),
      supports: source.supports as EditorialField[],
    };
  });
  for (const field of Object.keys(patch))
    if (
      !evidence.some((item) => item.supports.includes(field as EditorialField))
    )
      throw new HttpError(400, `字段 ${field} 缺少证据`);
  const captureIds = evidence.map((item) => item.captureId).filter(Boolean);
  if (new Set(captureIds).size !== captureIds.length)
    throw new HttpError(400, "证据档案编号重复");
  for (const item of evidence) {
    if (
      evidence.some(
        (other) =>
          normalizeEvidenceUrl(other.url) === normalizeEvidenceUrl(item.url) &&
          (item.publisher !== other.publisher ||
            item.kind !== other.kind ||
            item.label !== other.label),
      )
    )
      throw new HttpError(400, "同一原文的来源归属不一致，请逐条核对归档");
  }
  const rationale = publicText(data.rationale, 2000);
  if (rationale.length < 11)
    throw new HttpError(400, "请至少用 11 个字符说明修订依据");
  return {
    feedbackId,
    baselineSha256: digest(data.baselineSha256),
    target: { kind: "event", id },
    patch,
    evidence,
    rationale,
  };
}
/** 保留也要明确写回原说明，并把支持字段随基线、证据和修订版本一起交付。 */
function checkLocationNotes(input: EditorialInput, old: EventRecord) {
  if (
    locationNotesReview(old, input.patch) &&
    (!Object.hasOwn(input.patch, "notes") ||
      !input.evidence.some((row) => row.supports.includes("notes")))
  )
    throw new HttpError(
      409,
      "地点已变，请核对原说明后明确清空或确认保留，并选择公开说明的依据",
    );
}

function sameVenueMove(input: EditorialInput, old: EventRecord) {
  return (
    Object.hasOwn(input.patch, "city") &&
    old.city !== input.patch.city &&
    old.venue !== null &&
    input.patch.venue === old.venue
  );
}

function applyInput(
  input: EditorialInput,
  bytes: Uint8Array,
): { event: EventRecord; diff: EditorialDiff[] } {
  if (input.baselineSha256 !== editorialSha256(bytes))
    throw new HttpError(409, "公开基线已变化，请重新载入并核对修订");
  const data = baselineData(bytes);
  const old = data.events.find((item) => item.id === input.target.id);
  if (!old) throw new HttpError(404, "当前公开基线不存在该活动");
  checkLocationNotes(input, old);
  const sameVenue = sameVenueMove(input, old);
  const cityChanged =
    Object.hasOwn(input.patch, "city") && old.city !== input.patch.city;
  const venueChanged =
    Object.hasOwn(input.patch, "venue") && old.venue !== input.patch.venue;
  const linked = linkedLocationFields(
    cityChanged ? "city" : venueChanged ? "venue" : undefined,
  );
  for (const field of linked) {
    if (old[field] !== null && !Object.hasOwn(input.patch, field))
      throw new HttpError(
        409,
        "地点已变，须逐项核对关联省份、场馆和地址。未公布的信息请明确清空并勾选依据",
      );
  }
  const event = { ...structuredClone(old), ...input.patch } as EventRecord;
  // 旧档案中有仅公布场馆名的活动。补时间、改状态和清空旧地点仍应可用；
  // 新增、替换具体地点，或撤掉城市后保留具体地点时，必须先核实城市。
  if (
    event.city === null &&
    ((cityChanged && (event.venue || event.address)) ||
      (venueChanged && event.venue) ||
      (old.address !== event.address && event.address))
  )
    throw new HttpError(400, "城市尚未公布时不能保留具体场馆或地址");
  const diff: EditorialDiff[] = [];
  for (const field of editorialFields)
    if (Object.hasOwn(input.patch, field)) {
      const after = input.patch[field]!;
      // 同名场馆跨城必须在一份新原文中明确对应城市和场馆，原地址仍需重填或清空。
      if (field === "venue" && sameVenue) {
        if (
          !input.evidence.some(
            (row) =>
              row.supports.includes("city") && row.supports.includes("venue"),
          )
        )
          throw new HttpError(
            400,
            "跨城同名场馆须有同时支持新城市和场馆的原文",
          );
        continue;
      }
      // 同省跨城必须明确核对省份并绑定证据，省份本身没有变化时不产生无效差异。
      if (
        field === "province" &&
        cityChanged &&
        after !== null &&
        after === old.province
      )
        continue;
      if (
        after === old[field] &&
        !(field === "notes" && locationNotesReview(old, input.patch))
      )
        throw new HttpError(400, `字段 ${field} 没有变化`);
      diff.push({ field, before: old[field], after });
    }
  const replaced = new Set<string>();
  for (const source of input.evidence) {
    const url = normalizeEvidenceUrl(source.url);
    // 所有观察都对照不变的原档。先合并后比较会使同 URL 的第二条证据漏检。
    if (
      old.sources.some(
        (existing) =>
          normalizeEvidenceUrl(existing.url) === url &&
          Date.parse(existing.observedAt) > Date.parse(source.observedAt),
      )
    )
      throw new HttpError(409, "同一原文已有较新的观察记录，请重新核对");
    replaced.add(url);
  }
  const first = old.sources[0];
  // 已取消或延期的场次补录资料时，保留决定出行的原公告。新状态或新日期仍按本轮依据排序。
  const keepNotice =
    (old.status === "cancelled" || old.status === "postponed") &&
    old.status === event.status &&
    old.date === event.date &&
    !first.primaryFor &&
    first.kind !== "aggregator" &&
    first.kind !== "wiki";
  event.sources = event.sources.filter(
    (source, index) =>
      (keepNotice && index === 0) ||
      !replaced.has(normalizeEvidenceUrl(source.url)),
  );
  // 只有单独补入地址时延续仍在首位的改场公告。历史标记、被替换的原文和已失效的安排不回升。
  const keepMove =
    Object.keys(input.patch).length === 1 &&
    !!input.patch.address &&
    !!first?.primaryFor &&
    !!old[first.primaryFor] &&
    old.status !== "cancelled" &&
    old.status !== "postponed" &&
    !replaced.has(normalizeEvidenceUrl(first.url));
  const observations = orderedObservations(input, sameVenue).filter(
    (row) =>
      !keepNotice ||
      row.url !== first.url ||
      row.kind !== first.kind ||
      row.publisher !== first.publisher ||
      row.label !== first.label ||
      Date.parse(row.observedAt) !== Date.parse(first.observedAt),
  );
  event.sources.splice(keepNotice || keepMove ? 1 : 0, 0, ...observations);
  const checked = validateEventDataset(
    {
      ...data,
      events: data.events.map((item) => (item.id === old.id ? event : item)),
    },
    data.events.flatMap((item) =>
      item.performers.flatMap((performer) =>
        performer.groupId ? [performer.groupId] : [],
      ),
    ),
  );
  if (!checked.valid)
    throw new HttpError(
      400,
      `修订不符合公开资料契约：${checked.errors[0]?.message ?? "无效字段"}`,
    );
  return { event, diff };
}
/** 同一原文同一毫秒的摘录合并支持字段。公开和交付比对共用顺序，同优先级同时刻保留首次出现顺序。 */
function orderedObservations(
  input: EditorialInput,
  sameVenue: boolean,
): EventRecord["sources"] {
  // 取消、延期或改期时，先核对决定是否出行的公告，不能被同时补录且观察更晚的地址挤到后面。
  const main =
    input.patch.status === "cancelled" || input.patch.status === "postponed"
      ? "status"
      : (["date", "city", "venue"] as const).find((field) =>
          Object.hasOwn(input.patch, field),
        );
  const observations = new Map<
    string,
    { source: EventRecord["sources"][number]; primary: boolean; time: number }
  >();
  for (const {
    url,
    label,
    publisher,
    kind,
    observedAt,
    supports,
  } of input.evidence) {
    const time = Date.parse(observedAt);
    const key = JSON.stringify([normalizeEvidenceUrl(url), time]);
    const prior = observations.get(key);
    const primary =
      !main ||
      (supports.includes(main) &&
        (main !== "city" || !sameVenue || supports.includes("venue")));
    // 对同一观察汇总支持字段，公开首条的实际原文，不带入归档编号或摘录。
    if (prior) prior.primary ||= primary;
    else
      observations.set(key, {
        source: { url, label, publisher, kind, observedAt },
        primary,
        time,
      });
  }
  return [...observations.values()]
    .sort((a, b) => Number(b.primary) - Number(a.primary) || b.time - a.time)
    .map(({ source }) => source);
}
/** 维护侧必须再使用真实 SourceCapture 与 prepareEventUpdate 完成证据和发布验证。 */
export function prepareEditorialCandidate(
  value: unknown,
  bytes: Uint8Array,
  now = Date.now(),
): {
  candidate: EditorialCandidate;
  candidateSha256: string;
  event: EventRecord;
  diff: EditorialDiff[];
} {
  const data = strict(value, [
    "schemaVersion",
    "candidateId",
    "revisionId",
    "revisionVersion",
    "reviewedBy",
    "reviewedAt",
    "feedbackId",
    "baselineSha256",
    "target",
    "patch",
    "evidence",
    "rationale",
  ]);
  if (
    data.schemaVersion !== "idol-editorial-candidate-v1" ||
    !Number.isSafeInteger(data.revisionVersion) ||
    Number(data.revisionVersion) < 1
  )
    throw new HttpError(400, "候选版本不正确");
  for (const field of ["candidateId", "revisionId"])
    if (!/^[a-f0-9-]{36}$/u.test(String(data[field])))
      throw new HttpError(400, "候选编号不正确");
  const input = parseInput(
    Object.fromEntries(
      [
        "feedbackId",
        "baselineSha256",
        "target",
        "patch",
        "evidence",
        "rationale",
      ].map((key) => [key, data[key]]),
    ),
    now,
    bytes,
    observationTime,
  );
  const candidate: EditorialCandidate = {
    ...input,
    schemaVersion: "idol-editorial-candidate-v1",
    candidateId: String(data.candidateId),
    revisionId: String(data.revisionId),
    revisionVersion: Number(data.revisionVersion),
    reviewedBy: textField(data.reviewedBy, 64, true),
    reviewedAt: timestamp(data.reviewedAt, now),
  };
  if (candidate.evidence.some((item) => !item.captureId))
    throw new HttpError(409, "来源尚未关联受信维护归档，请完成核验后交付");
  if (
    Date.parse(candidate.reviewedAt) <
      Date.parse(baselineData(bytes).updatedAt) ||
    candidate.evidence.some(
      (item) => Date.parse(item.observedAt) > Date.parse(candidate.reviewedAt),
    )
  )
    throw new HttpError(400, "审核时间早于基线或证据观察时间");
  return {
    candidate,
    candidateSha256: editorialSha256(encodeEditorialCandidate(candidate)),
    ...applyInput(input, bytes),
  };
}
export function getEditorialRevision(
  store: ConsoleStore,
  id: string,
): EditorialRevision {
  const revision = store.get<EditorialRevision>(BUCKET, id);
  if (!revision) throw new HttpError(404, "修订不存在");
  return revision;
}
export function editorialDetail(
  store: ConsoleStore,
  id: string,
  bytes: Uint8Array,
): EditorialDetail {
  const revision = getEditorialRevision(store, id);
  const baselineConflict = revision.baselineSha256 !== editorialSha256(bytes);
  const diff = store.get<EditorialDiff[]>("editorial-diff", id) ?? [];
  const correctionField = store.get<Feedback>("feedback", revision.feedbackId)
    ?.correction?.field;
  const detail: EditorialDetail = {
    revision,
    diff,
    baselineConflict,
    correctionField,
  };
  if (
    !baselineConflict &&
    ["draft", "rejected", "approved", "handed_off"].includes(revision.status)
  ) {
    try {
      const { basis, linkedReview } = checkFieldLink(store, revision, bytes);
      detail.linkedReview = linkedReview;
      if (linkedReview?.conflicts.some((row) => row.manual))
        detail.reviewIssue = "关联字段有高风险异议，请先在收件箱转交人工复核";
      else if (
        ["approved", "handed_off"].includes(revision.status) &&
        basis !== revision.fieldBasis
      )
        detail.reviewIssue = "关联投稿核对依据已变化，请重新审核修订";
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409) throw error;
      detail.reviewIssue = error.message;
    }
  }
  return detail;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}
/** 只规范化查重副本，保留归档原文、请求幂等键和候选摘要。 */
function handoffEvidenceKey(input: EditorialInput, sameVenue: boolean): string {
  const evidence = input.evidence.map((row) => ({
    ...row,
    url: normalizeEvidenceUrl(row.url),
    observedAt: new Date(row.observedAt).toISOString(),
    supports: [...row.supports].sort(),
  }));
  // 证据逐条绑定归档和支持字段。仅当调序不改变实际公开出处顺序时，才视为同一次交付。
  const order = orderedObservations(input, sameVenue).map((row) => [
    normalizeEvidenceUrl(row.url),
    Date.parse(row.observedAt),
  ]);
  return canonical([evidence.map(canonical).sort(), order]);
}
/** 不同请求键可以形成独立草稿，但不能将相同修订交付两次。 */
function preventDuplicateHandoff(
  store: ConsoleStore,
  revision: EditorialRevision,
  bytes: Uint8Array,
) {
  // 只在跨城且明确填写场馆时读取基线。重复修订已要求同一基线、同一目标且字段完全相同。
  const sameVenue =
    Object.hasOwn(revision.patch, "city") &&
    !!revision.patch.venue &&
    baselineData(bytes).events.some(
      (row) => row.id === revision.target.id && sameVenueMove(revision, row),
    );
  const patch = canonical(revision.patch);
  const evidence = handoffEvidenceKey(revision, sameVenue);
  // 旧库没有修订状态索引。按主键分批读取密文，避免逐条二次查询和跨解密持有迭代器。
  const query = store.db.prepare(
    "SELECT id,payload FROM records WHERE bucket=? AND id>? AND id<>? ORDER BY id LIMIT ?",
  );
  const batchSize = 8;
  let after = "";
  for (;;) {
    const rows = query.all(BUCKET, after, revision.id, batchSize);
    for (const row of rows) {
      after = String(row.id);
      const other = store.vault.open<EditorialRevision>(
        `${BUCKET}/${after}`,
        row.payload as string,
      );
      if (
        ["handed_off", "withdrawal_requested", "applied"].includes(
          other.status,
        ) &&
        other.baselineSha256 === revision.baselineSha256 &&
        other.target.id === revision.target.id &&
        canonical(other.patch) === patch &&
        handoffEvidenceKey(other, sameVenue) === evidence
      )
        throw new HttpError(
          409,
          "同一场次、基线、修改和证据已有交付记录，请查看修订 " + other.id,
        );
    }
    if (rows.length < batchSize) return;
  }
}
/** 幂等记录与业务修改同事务；失败不消耗请求键，重放不重复审计。 */
export function mutateEditorial(
  store: ConsoleStore,
  action: "create" | "edit" | "review" | "handoff" | "withdraw",
  id: string | null,
  value: unknown,
  bytes: Uint8Array | null,
  actor: string,
  now: number,
  authorize: () => void,
): EditorialRevision {
  const data = object(value);
  const requestId = textField(data.requestId, 36, true);
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(
      requestId,
    )
  )
    throw new HttpError(400, "请求编号不正确");
  const requestHash = editorialSha256(canonical({ action, id, data }));
  const requestKey = store.vault.tag(
    "editorial-request",
    `${actor}/${requestId}`,
  );
  return store.transaction(() => {
    authorize();
    const previous = store.get<{ hash: string; result: EditorialRevision }>(
      "editorial-requests",
      requestKey,
    );
    if (previous) {
      if (previous.hash !== requestHash)
        throw new HttpError(409, "请求编号已用于不同内容");
      if (action === "handoff")
        verifyFieldBasis(store, previous.result, bytes ?? undefined);
      return previous.result;
    }
    let revision: EditorialRevision;
    let diff: EditorialDiff[] | undefined;
    if (action === "create" || action === "edit") {
      strict(data, ["requestId", "expectedVersion", "input"]);
      const input = parseInput(data.input, now, bytes);
      if (!bytes) throw new HttpError(503, "公开基线不可用");
      checkFieldLink(store, input, bytes);
      diff = applyInput(input, bytes).diff;
      if (action === "create") {
        if (data.expectedVersion !== 0)
          throw new HttpError(409, "新建修订版本须为零");
        revision = {
          ...input,
          id: randomUUID(),
          version: 1,
          status: "draft",
          createdAt: now,
          updatedAt: now,
          actor,
          reviewNote: "",
          reviewedBy: null,
          reviewedAt: null,
          candidate: null,
          candidateSha256: null,
          receipt: null,
          history: [],
        };
      } else {
        revision = getEditorialRevision(store, id!);
        if (data.expectedVersion !== revision.version)
          throw new HttpError(409, "修订已被更新，请刷新后重试");
        if (!["draft", "approved", "rejected"].includes(revision.status))
          throw new HttpError(409, "已交付或已结束的修订不能编辑，请新建修订");
        if (
          input.feedbackId !== revision.feedbackId ||
          input.target.id !== revision.target.id
        )
          throw new HttpError(409, "修订不能更换投稿或目标身份");
        revision = {
          ...revision,
          ...input,
          version: revision.version + 1,
          status: "draft",
          updatedAt: now,
          reviewedBy: null,
          reviewedAt: null,
          reviewNote: "",
          fieldBasis: undefined,
        };
      }
    } else {
      strict(data, [
        "requestId",
        "expectedVersion",
        ...(action === "review"
          ? ["decision", "note", "linkedToken"]
          : action === "withdraw"
            ? ["note"]
            : []),
      ]);
      revision = getEditorialRevision(store, id!);
      if (data.expectedVersion !== revision.version)
        throw new HttpError(409, "修订已被更新，请刷新后重试");
      if (action === "review") {
        if (
          !["draft", "rejected"].includes(revision.status) ||
          !["approve", "reject"].includes(String(data.decision))
        )
          throw new HttpError(409, "当前状态不能执行此审核");
        const note = textField(data.note, 2000, true);
        if (data.decision === "approve") {
          if (!bytes) throw new HttpError(503, "公开基线不可用");
          const { basis, linkedReview } = checkFieldLink(
            store,
            revision,
            bytes,
          );
          if (linkedReview?.conflicts.some((row) => row.manual))
            throw new HttpError(
              409,
              "关联字段有高风险异议，请先在收件箱转交人工复核",
            );
          if (linkedReview?.token !== data.linkedToken)
            throw new HttpError(
              409,
              "关联字段异议已变化，请刷新修订并逐项核对",
            );
          revision.fieldBasis = basis;
          parseInput(
            {
              feedbackId: revision.feedbackId,
              baselineSha256: revision.baselineSha256,
              target: revision.target,
              patch: revision.patch,
              evidence: revision.evidence,
              rationale: revision.rationale,
            },
            now,
            bytes,
          );
          applyInput(revision, bytes);
          if (revision.evidence.some((item) => !item.captureId))
            throw new HttpError(409, "来源尚未关联受信维护归档，修订仍待核验");
          if (
            Date.parse(baselineData(bytes).updatedAt) > now ||
            revision.evidence.some((item) => Date.parse(item.observedAt) > now)
          )
            throw new HttpError(409, "基线或证据时间晚于当前审核时间");
        }
        revision = {
          ...revision,
          status: data.decision === "approve" ? "approved" : "rejected",
          reviewNote: note,
          reviewedBy: actor,
          reviewedAt: new Date(now).toISOString(),
        };
      } else if (action === "handoff") {
        if (
          revision.status !== "approved" ||
          !revision.reviewedBy ||
          !revision.reviewedAt
        )
          throw new HttpError(409, "仅已审核修订可交付");
        if (!bytes) throw new HttpError(503, "公开基线不可用");
        verifyFieldBasis(store, revision, bytes);
        // 曾用过渡版本批准的稿件也不得新交付旧版无法回读的时间。已签发候选仍按原字节核验。
        for (const row of revision.evidence) timestamp(row.observedAt, now);
        preventDuplicateHandoff(store, revision, bytes);
        const candidate: EditorialCandidate = {
          schemaVersion: "idol-editorial-candidate-v1",
          candidateId: randomUUID(),
          revisionId: revision.id,
          revisionVersion: revision.version,
          feedbackId: revision.feedbackId,
          baselineSha256: revision.baselineSha256,
          target: revision.target,
          patch: revision.patch,
          evidence: revision.evidence,
          rationale: revision.rationale,
          reviewedBy: revision.reviewedBy,
          reviewedAt: revision.reviewedAt,
        };
        const prepared = prepareEditorialCandidate(candidate, bytes, now);
        revision = {
          ...revision,
          status: "handed_off",
          candidate: prepared.candidate,
          candidateSha256: prepared.candidateSha256,
        };
      } else {
        const note = textField(data.note, 2000, true);
        if (
          !["draft", "approved", "rejected", "handed_off"].includes(
            revision.status,
          )
        )
          throw new HttpError(409, "当前状态不能撤回；已应用资料须另建修订");
        revision = {
          ...revision,
          status:
            revision.status === "handed_off"
              ? "withdrawal_requested"
              : "withdrawn",
          reviewNote: note,
        };
      }
      revision = { ...revision, version: revision.version + 1, updatedAt: now };
    }
    revision.history.push({
      at: now,
      actor,
      action,
      note:
        action === "review" || action === "withdraw" ? revision.reviewNote : "",
    });
    // 常规历史最多100条；单次撤回额外保留一条，再由单次维护回执终结，最多102条。
    // 不能让编辑次数耗尽撤回名额，已交付候选仍必须能够停止消费。
    if (revision.history.length > (action === "withdraw" ? 101 : 100))
      throw new HttpError(409, "修订历史已满，请新建修订");
    store.put(BUCKET, revision.id, revision, now);
    if (diff) store.put("editorial-diff", revision.id, diff, now);
    store.audit(`资料修订:${action}`, revision.id, actor, now);
    store.put(
      "editorial-requests",
      requestKey,
      { hash: requestHash, result: revision },
      now,
    );
    return revision;
  });
}
/** 维护锁内、应用前调用；撤回请求立即令尚未消费的候选失效。 */
export function getEditorialHandoff(
  store: ConsoleStore,
  revisionId: string,
  bytes?: Uint8Array,
): { candidate: EditorialCandidate; candidateSha256: string } {
  const revision = getEditorialRevision(store, revisionId);
  if (
    revision.status !== "handed_off" ||
    !revision.candidate ||
    !revision.candidateSha256
  )
    throw new HttpError(409, "候选未交付、已撤回或已有结果");
  verifyFieldBasis(store, revision, bytes);
  return {
    candidate: revision.candidate,
    candidateSha256: revision.candidateSha256,
  };
}
/** 仅供可信维护进程本地调用；HTTP 不提供提交成功回执的入口。 */
export function recordEditorialReceipt(
  store: ConsoleStore,
  revisionId: string,
  value: unknown,
  actor: string,
  now = Date.now(),
): EditorialRevision {
  const data = strict(value, [
    "schemaVersion",
    "candidateId",
    "candidateSha256",
    "baselineSha256",
    "resultSha256",
    "status",
    "runId",
    "publicationId",
    "snapshotManifestSha256",
    "message",
    "completedAt",
  ]);
  if (
    data.schemaVersion !== "idol-editorial-receipt-v1" ||
    !["applied", "rejected", "withdrawn"].includes(String(data.status))
  )
    throw new HttpError(400, "维护回执格式不正确");
  const receipt: EditorialReceipt = {
    schemaVersion: "idol-editorial-receipt-v1",
    candidateId: textField(data.candidateId, 36, true),
    candidateSha256: digest(data.candidateSha256),
    baselineSha256: digest(data.baselineSha256),
    resultSha256: data.resultSha256 === null ? null : digest(data.resultSha256),
    status: data.status as EditorialReceipt["status"],
    runId: textField(data.runId, 160, true),
    publicationId:
      data.publicationId === null
        ? null
        : textField(data.publicationId, 160, true),
    snapshotManifestSha256:
      data.snapshotManifestSha256 === null
        ? null
        : digest(data.snapshotManifestSha256),
    message: textField(data.message, 2000, true),
    completedAt: timestamp(data.completedAt, now),
  };
  return store.transaction(() => {
    const revision = getEditorialRevision(store, revisionId);
    if (revision.receipt) {
      if (canonical(revision.receipt) !== canonical(receipt))
        throw new HttpError(409, "维护结果已冻结，不能覆盖");
      return revision;
    }
    // 完整快照提交可能先于撤回、回执入库却晚于撤回；不能让较晚的撤回时间掩盖真实完成。
    const earliestCompletion =
      receipt.status === "applied"
        ? revision.history.find((item) => item.action === "handoff")?.at
        : revision.updatedAt;
    if (
      !revision.candidate ||
      revision.candidate.candidateId !== receipt.candidateId ||
      revision.candidateSha256 !== receipt.candidateSha256 ||
      revision.baselineSha256 !== receipt.baselineSha256 ||
      earliestCompletion === undefined ||
      Date.parse(receipt.completedAt) < earliestCompletion
    )
      throw new HttpError(409, "回执与候选、基线或时间不一致");
    if (
      !["handed_off", "withdrawal_requested"].includes(revision.status) ||
      (receipt.status === "applied" &&
        (!receipt.publicationId ||
          !receipt.snapshotManifestSha256 ||
          !receipt.resultSha256 ||
          receipt.resultSha256 === receipt.baselineSha256))
    )
      throw new HttpError(409, "维护回执缺少实际应用与发布依据");
    if (
      receipt.status !== "applied" &&
      (receipt.publicationId !== null ||
        receipt.resultSha256 !== null ||
        receipt.snapshotManifestSha256 !== null)
    )
      throw new HttpError(400, "未应用回执不能携带发布结果");
    const next: EditorialRevision = {
      ...revision,
      version: revision.version + 1,
      updatedAt: now,
      status:
        receipt.status === "applied"
          ? "applied"
          : receipt.status === "withdrawn"
            ? "withdrawn"
            : "failed",
      receipt,
      history: [
        ...revision.history,
        {
          at: now,
          actor,
          action: `receipt:${receipt.status}`,
          note: receipt.message,
        },
      ],
    };
    store.put(BUCKET, revisionId, next, now);
    store.audit(`资料修订:receipt:${receipt.status}`, revisionId, actor, now);
    return next;
  });
}
