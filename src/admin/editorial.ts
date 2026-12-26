import { element, link } from "../groups/dom";
import { normalizeRegionName } from "../catalog/model";
import { fieldVersion } from "../content/field-version";
import type { EventDataset } from "../events/model";
import {
  buildVenueNavigationUrl,
  validateEventVerificationDataset,
} from "../events/verification";
import {
  executable,
  publicSource,
  sensitiveContact,
} from "../content/correction";
import type { Feedback, PageResult } from "./contracts";
import {
  editorialFields,
  canClearLocationNotes,
  locationNotesReview,
  ordinaryEventTarget,
  revisionForReload,
  linkedLocationFields,
  editorialFieldLabels,
  editorialStatusLabels,
  type EditorialBaseline,
  type EditorialDetail,
  type EditorialEvidence,
  type EditorialField,
  type EditorialInput,
  type EditorialPatch,
  type EditorialRevision,
} from "./editorial-contracts";

type Api = <T>(endpoint: string, method?: string, body?: unknown) => Promise<T>;
let fieldNumber = 0;
const sourceKinds = {
  official: "团体官宣",
  organizer: "主办方",
  venue: "场馆",
  ticketing: "票务平台",
};
const display = (value: string | null, name?: EditorialField): string => {
  if (name === "status" && value) {
    const labels: Record<string, string> = {
      scheduled: "计划举行",
      unconfirmed: "尚未核实",
      cancelled: "已取消",
      postponed: "已延期",
    };
    return labels[value] ?? value;
  }
  return value === null ? "尚未公布" : value || "（空）";
};
const time = (value: number | string): string =>
  new Date(value).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
/** 保留旧版已经支持的 UTC 写法。其余合法归档时刻只在提交副本换算，不改动输入框或归档。 */
function utcObservation(value: string): string | undefined {
  const day = value.slice(0, 10);
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/u.test(
      value,
    ) ||
    /[+-]14:(?!00$)/u.test(value) ||
    day.startsWith("0000-") ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(day + "T00:00:00Z").toISOString().slice(0, 10) !== day
  )
    return undefined;
  if (/:\d{2}(?:\.\d{3})?Z$/u.test(value)) return value;
  const utc = new Date(value).toISOString();
  return utc.length === 24 && !utc.startsWith("0000-") ? utc : undefined;
}
const requestByteLimit = 24000;
type SessionEvent = EditorialBaseline["events"][number];
/** 同日同城的同名场次也必须能直接区分，缺少时间或场馆时仍保留稳定编号。 */
function sessionLabel(event: SessionEvent): string {
  return [
    event.date,
    event.startsAt ? "开演 " + event.startsAt : "开演待公布",
    ...(event.opensAt ? ["入场 " + event.opensAt] : []),
    event.city ?? "城市待公布",
    event.venue ?? "场馆待公布",
    event.title,
    "ID " + event.id,
  ].join(" · ");
}
function field(
  label: string,
  control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
): HTMLLabelElement {
  const node = element("label", "", "editorial-field");
  const text = element("span", label);
  text.id = `editorial-field-${++fieldNumber}`;
  control.setAttribute("aria-labelledby", text.id);
  node.append(text, control);
  return node;
}
function input(value = "", maxLength = 2000): HTMLInputElement {
  const node = element("input");
  node.value = value;
  node.maxLength = maxLength;
  return node;
}
function button(label: string, action: () => void): HTMLButtonElement {
  const node = element("button", label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
function statusNode(): HTMLParagraphElement {
  const node = element("p", "", "form-status");
  node.setAttribute("role", "status");
  return node;
}
const fileLimit = 8 * 1024 * 1024;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const secret = (text: string) =>
  /\b(?:authorization|set-cookie|cookie|access_token|refresh_token|client_secret|password)\s*["']?\s*[:=]|\bbearer\s+[a-z0-9._~-]{12,}|\b(?:wb_|at_|rt_)[a-zA-Z0-9_-]{20,}/iu.test(
    text,
  );
const safeText = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  !!value.trim() &&
  value.length <= max &&
  !secret(value) &&
  !sensitiveContact(value) &&
  !executable(value);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** 只检验本地归档的格式、正文和身份绑定。来源登记与审核仍由原维护链独立判断。 */
export async function readCapture(raw: string, now = Date.now()) {
  if (
    raw.length > fileLimit ||
    new TextEncoder().encode(raw).byteLength > fileLimit
  )
    throw new Error("归档超过 8 MiB。");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("请使用完整的归档 JSON。");
  }
  if (
    !object(data) ||
    data.schemaVersion !== "idol-source-capture-v1" ||
    !object(data.source)
  )
    throw new Error("请选择 idol-source-capture-v1 归档。");
  const { registryId, captureId, bodyText, source, evidenceSha256 } = data;
  const {
    kind,
    sourceUrl,
    label,
    publisher,
    observedAt,
    completeness,
    bodySha256,
  } = source;
  if (
    kind !== "official" &&
    kind !== "organizer" &&
    kind !== "venue" &&
    kind !== "ticketing"
  )
    throw new Error("请用团体、主办、场馆或票务原文，汇总和百科不能作证。");
  if (
    typeof sourceUrl !== "string" ||
    !publicSource(sourceUrl) ||
    !sourceUrl.startsWith("https://") ||
    /[?#]/u.test(sourceUrl) ||
    new URL(sourceUrl).port ||
    !safeText(label, 160) ||
    !safeText(publisher, 160) ||
    label !== label.trim() ||
    publisher !== publisher.trim() ||
    /[\r\n]/u.test(label + publisher) ||
    typeof observedAt !== "string" ||
    !utcObservation(observedAt) ||
    !Number.isFinite(now) ||
    Date.parse(observedAt) > now ||
    data.fetchedAt !== observedAt
  )
    throw new Error("请核对公开链接、发布者和归档时刻。");
  if (
    typeof registryId !== "string" ||
    !/^[a-z][a-z0-9-]{2,79}$/u.test(registryId) ||
    !digest(captureId) ||
    !digest(bodySha256) ||
    !digest(evidenceSha256) ||
    !digest(data.articleSha256) ||
    (data.method !== "public-browser" && data.method !== "public-http") ||
    (completeness !== "complete" && completeness !== "partial") ||
    !Array.isArray(data.links) ||
    !data.links.every(
      (link) =>
        object(link) &&
        typeof link.text === "string" &&
        typeof link.href === "string",
    ) ||
    typeof bodyText !== "string" ||
    !bodyText.trim() ||
    new TextEncoder().encode(bodyText).byteLength > fileLimit / 2 ||
    secret(JSON.stringify(data))
  )
    throw new Error("归档内容无效或含凭据，请核对原文件。");
  // 对齐维护端 encode(identity) 的字段顺序、缩进及末尾换行，绝不归一化原文再验。
  const identity = {
    registryId,
    sourceUrl,
    observedAt,
    bodySha256,
    evidenceSha256,
    completeness,
  };
  if (
    source.sourceId !==
      registryId + "-" + (await fieldVersion(sourceUrl)).slice(0, 16) ||
    captureId !==
      (await fieldVersion(JSON.stringify(identity, null, 2) + "\n")) ||
    bodySha256 !== (await fieldVersion(bodyText))
  )
    throw new Error("归档编号或正文摘要不符，请重新取原文件。");
  const metadata: Omit<EditorialEvidence, "excerpt" | "supports"> = {
    captureId,
    url: sourceUrl,
    label,
    publisher,
    kind,
    observedAt,
  };
  return { metadata, bodyText, completeness };
}

type VenueHint = {
  city: string;
  province: string | null;
  venue: string;
  address: string;
};
/** 两份本地文件与当前后台基线交叉验证。沿用静态索引构造前的逐场核验规则。 */
export async function verifiedVenues(
  master: string,
  checks: string,
  baseline: string,
): Promise<VenueHint[]> {
  if ((await fieldVersion(master)) !== baseline)
    throw new Error("主档与编辑基线版本不符。");
  // 基线只来自后台已校验的完整主档，先比原字节摘要再解析。
  const { events } = JSON.parse(master) as EventDataset;
  const result = validateEventVerificationDataset(JSON.parse(checks), events);
  if (!result.valid) throw new Error("核验文件与主档不符。");
  const records = new Map(
    result.data.records.map((record) => [record.eventId, record]),
  );
  const hints = new Map<string, VenueHint>();
  for (const event of events) {
    const { city, province, venue, address } = event;
    if (
      city &&
      venue &&
      address &&
      buildVenueNavigationUrl(event, records.get(event.id))
    ) {
      hints.set(JSON.stringify([city, province, venue, address]), {
        city,
        province,
        venue,
        address,
      });
    }
  }
  return [...hints.values()];
}

function compactLocation(text: string | null) {
  return (text ?? "")
    .normalize("NFKC")
    .replace(/[\s\p{Cf}]/gu, "")
    .toLowerCase();
}
const partialNotice = "部分归档，仅能辅助核对。改场须另有完整一手原文支持。";

interface AddressReview {
  notice: string;
  confirmation?: string;
  approval?: string;
}
const retainedAddress: AddressReview = {
  notice: "改场后仍是旧地址，请改填新址或明确勾选未知。",
};
const incompleteAddress: AddressReview = {
  notice: "地址缺少具体地点，请核对门牌或明确勾选未知。",
};
const equivalentAddress: AddressReview = {
  notice: "省市前缀或分隔符不同，可能仍是旧地址。请核对新场馆与实际地址。",
  confirmation: "已核对本场原文，确认新场馆仍在这个地址",
  approval: "已复核同址的新场馆与地址。",
};
const regionalAddress: AddressReview = {
  notice: "不同城市可能有同名道路，请核对新城市、场馆和门牌。",
  confirmation: "已按本场原文核对新城市、场馆和门牌",
  approval: "已复核新城市、场馆和门牌。",
};

// 仅去除紧接地域前缀的分隔符，保留路名、门牌、楼层内部的连字符等信息。
const separator = /^[,、;:|/\\·•.‐‑‒–—―-]+/u;
const regionName = (value: string | null) =>
  normalizeRegionName(compactLocation(value));
function addressProvince(value: string | null, city: string, address: string) {
  const province = regionName(value);
  // 缺省份时，只有地址明确写出省级后缀、紧接已知城市，才把这一段当作省级前缀。
  if (!province && city) {
    const region = /^(\p{Script=Han}{2,8}?(?:省|自治区|特别行政区))/u.exec(
      address,
    );
    if (
      region &&
      address.slice(region[0].length).replace(separator, "").startsWith(city)
    )
      return normalizeRegionName(region[1]);
  }
  return province;
}
function localAddresses(
  address: string,
  provinces: string[],
  cities: string[],
) {
  if (!/[\p{L}\p{N}]/u.test(address)) return;
  const forms = new Set([address]);
  const roadTails = new Set<string>();
  const districtTails = new Set<string>();
  // 每级最多去掉一个前缀，跨城时也识别只替换了省或市的旧地址。
  for (const prefixes of [provinces, cities]) {
    for (const value of [...forms]) {
      for (const prefix of prefixes) {
        if (!prefix || !value.startsWith(prefix)) continue;
        const tail = value.slice(prefix.length);
        // 沿用行程换场的路名判定。仅一端可把「合肥东路」理解成「合肥」加「东路」。
        if (
          /^[东西南北中]?(?:大街|大道|公路|胡同|路|街|巷|弄|道)/u.test(tail)
        ) {
          roadTails.add(tail);
          continue;
        }
        const rest = tail
          .replace(/^(?:(?:壮族|回族|维吾尔)?自治区|特别行政区|省|市)/u, "")
          .replace(separator, "");
        if (!/[\p{L}\p{N}]/u.test(rest)) return;
        forms.add(rest);
      }
    }
  }
  // 保留区县名。跨城复核可容许一端省略区县，不能同时删掉两个不同的区县名。
  for (const value of [...forms]) {
    const district = /^\p{Script=Han}{1,10}?[区县旗]/u.exec(value)?.[0];
    if (!district || /[省路街道巷弄]|.市|[小园校社]区$/u.test(district))
      continue;
    const rest = value.slice(district.length).replace(separator, "");
    if (!/[\p{L}\p{N}]/u.test(rest)) continue;
    forms.add(district + rest);
    districtTails.add(rest);
  }
  return { forms, roadTails, districtTails };
}
function addressReview(
  event: SessionEvent,
  patch: EditorialPatch,
): AddressReview | undefined {
  const next = { ...event, ...patch };
  if (!next.address || (event.city === next.city && event.venue === next.venue))
    return;
  const oldAddress = compactLocation(event.address);
  const newAddress = compactLocation(next.address);
  if (oldAddress && oldAddress === newAddress) return retainedAddress;
  const beforeCity = regionName(event.city),
    afterCity = regionName(next.city);
  const beforeProvince = addressProvince(
      event.province,
      beforeCity,
      oldAddress,
    ),
    afterProvince = addressProvince(next.province, afterCity, newAddress);
  const sameCity =
    beforeCity &&
    beforeCity === afterCity &&
    (!beforeProvince || !afterProvince || beforeProvince === afterProvince);
  // 新地址可能残留旧省市。只有已知同城才允许提示同址。
  const after = localAddresses(
    newAddress,
    [
      afterProvince,
      beforeProvince || addressProvince(null, beforeCity, newAddress),
    ],
    [afterCity, beforeCity],
  );
  if (!after) return incompleteAddress;
  const before = localAddresses(
    oldAddress,
    [beforeProvince || (sameCity ? afterProvince : "")],
    [beforeCity],
  );
  if (!before) return;
  const matches = (item: string, other: typeof after) =>
    other.forms.has(item) ||
    other.roadTails.has(item) ||
    (!sameCity && other.districtTails.has(item));
  if (
    [...after.forms].some((item) => matches(item, before)) ||
    [...before.forms].some((item) => matches(item, after))
  )
    return sameCity ? equivalentAddress : regionalAddress;
}
export function detectStaleVenueInNotes(
  event: SessionEvent,
  patch: EditorialPatch,
): string {
  const next = { ...event, ...patch };
  const moved = event.city !== next.city || event.venue !== next.venue;
  const notes = compactLocation(next.notes);
  const warnings: string[] = [];
  const review = addressReview(event, patch);
  if (review) warnings.push(review.notice);
  if (
    (moved || event.address !== next.address) &&
    (["venue", "address", "city"] as const).some((key) => {
      const old = compactLocation(event[key]);
      return old && notes.includes(old) && old !== compactLocation(next[key]);
    })
  )
    warnings.push("公开说明仍含原地点，请核对原文中的场馆、地址和路线。");
  return warnings.join("");
}

type CaptureFill = Omit<EditorialEvidence, "supports">;
/** 文本框把 CRLF 显示为一个字符，维护复核要求摘录在归档正文中逐字存在。 */
export function captureExcerpt(text: string, start: number, end: number) {
  if (start >= end || end - start > 3000) return "";
  const offset = (n: number) => {
    if (!text.includes("\r\n")) return n;
    let i = 0;
    for (let shown = 0; shown < n && i < text.length; shown++) {
      i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
    }
    return i;
  };
  return text.slice(offset(start), offset(end)).trim();
}
export function sameCaptureFields(
  current: EditorialEvidence,
  fill: CaptureFill,
  allowBlank: boolean,
) {
  // 保存副本用 UTC，归档身份仍绑定原始时区。两侧先验真实日期和偏移，避免原生解析自动进位。
  const archived = utcObservation(fill.observedAt);
  if (!archived) return false;
  return (Object.keys(fill) as (keyof CaptureFill)[]).every((key) => {
    if (allowBlank && current[key] === "") return true;
    if (key !== "observedAt") return current[key] === fill[key];
    const existing = utcObservation(current.observedAt);
    return !!existing && Date.parse(existing) === Date.parse(archived);
  });
}

function capturePicker(
  apply: (fill: CaptureFill, partial: boolean) => boolean,
) {
  const panel = element("details", "", "editorial-helper");
  const paste = element("textarea");
  paste.autocomplete = "off";
  paste.spellcheck = false;
  const file = input();
  file.type = "file";
  file.accept = ".json";
  const preview = element("div");
  const status = statusNode();
  let generation = 0;
  const reset = () => {
    generation++;
    file.value = "";
    preview.replaceChildren();
    status.textContent = "";
  };
  paste.addEventListener("input", reset);
  const inspect = async (picked?: File) => {
    reset();
    const id = generation;
    status.textContent = "正在本机检查…";
    try {
      if (picked && picked.size > fileLimit)
        throw new Error("归档超过 8 MiB。");
      const { bodyText, metadata, completeness } = await readCapture(
        picked ? await picked.text() : paste.value,
      );
      if (id !== generation) return;
      if (!panel.isConnected) {
        status.textContent = "已切换场次，请重新检查归档。";
        return;
      }
      paste.value = "";
      const body = element("textarea");
      // Chromium 原生只读框不能用 Shift + 方向键选段。保留光标操作，拦截改写并核对原文。
      body.setAttribute("aria-readonly", "true");
      body.autocomplete = "off";
      body.spellcheck = false;
      body.rows = 7;
      body.value = bodyText;
      const original = body.value;
      body.addEventListener("beforeinput", (event) => event.preventDefault());
      body.addEventListener("input", () => {
        body.value = original;
      });
      preview.append(
        element(
          "p",
          [
            sourceKinds[metadata.kind],
            metadata.publisher,
            metadata.label,
            metadata.observedAt,
            metadata.url,
          ].join(" · "),
        ),
        field("选中要摘录的连续原文（最多 3000 字）", body),
        button("用选区填入本条证据", () => {
          if (id !== generation || body.value !== original) return;
          const excerpt = captureExcerpt(
            bodyText,
            body.selectionStart,
            body.selectionEnd,
          );
          if (!safeText(excerpt, 3000)) {
            status.textContent =
              "请选中 1 至 3000 字原文，避开联系方式、凭据或标签。";
            return;
          }
          if (!apply({ ...metadata, excerpt }, completeness === "partial")) {
            status.textContent =
              "本条已有不同内容，请核对后手动清空或另加证据。";
            return;
          }
          reset();
          panel.open = false;
        }),
      );
      status.textContent =
        (completeness === "partial" ? partialNotice : "") +
        "请核对来源与场次，归档仍须维护端验证。";
      if (
        panel.open &&
        (panel.contains(document.activeElement) ||
          document.activeElement === document.body)
      )
        body.focus();
      body.setSelectionRange(0, 0);
    } catch (error) {
      if (id === generation)
        status.textContent =
          error instanceof Error && error.constructor === Error
            ? error.message
            : "无法读取，请粘贴归档或手填。";
    }
  };
  file.addEventListener("change", () => {
    const picked = file.files?.[0];
    if (!picked) return;
    if (paste.value.trim()) {
      reset();
      status.textContent = "已有粘贴内容，请检查或清空后再选文件。";
      return;
    }
    void inspect(picked);
  });
  panel.append(
    element("summary", "从原文归档摘录"),
    element(
      "p",
      "仅在本页读取，不访问链接。保存时只随修订提交证据字段。",
      "muted",
    ),
    field("粘贴归档 JSON", paste),
    button("检查粘贴内容", () => void inspect()),
    field("或选取归档文件（最多 8 MiB）", file),
    preview,
    status,
    button("清空临时内容", () => {
      reset();
      paste.value = "";
      paste.focus();
    }),
  );
  return panel;
}

function venuePicker(baseline: string, update: (hints: VenueHint[]) => void) {
  const panel = element("details", "", "editorial-helper");
  const files = input();
  files.type = "file";
  files.multiple = true;
  files.accept = ".json";
  const status = statusNode();
  let revision = 0;
  files.addEventListener("change", async () => {
    const id = ++revision;
    const pair = [...(files.files ?? [])];
    files.value = "";
    update([]);
    const master = pair.find((f) => f.name === "events.v1.json");
    const checks = pair.find((f) => f.name === "event-verifications.v1.json");
    if (
      pair.length !== 2 ||
      !master ||
      !checks ||
      pair.some((f) => f.size > fileLimit)
    ) {
      status.textContent = "请同时选择指定的两份文件，每份不超过 8 MiB。";
      return;
    }
    status.textContent = "正在核对场馆…";
    try {
      const hints = await verifiedVenues(
        await master.text(),
        await checks.text(),
        baseline,
      );
      if (id !== revision) return;
      if (!panel.isConnected) {
        status.textContent = "已切换场次，请重新选择文件。";
        return;
      }
      update(hints);
      status.textContent =
        "已载入 " +
        hints.length +
        " 条历史地点。仅在当前城市提示场馆名，请按本场原文核对地址。";
    } catch {
      if (id === revision)
        status.textContent =
          "文件无法核对，请检查主档版本和核验记录。仍可手填。";
    }
  });
  panel.append(
    element("summary", "载入已核场馆提示（可选）"),
    element(
      "p",
      "从同版公开资料的 data 目录同时选择 events.v1.json 和 event-verifications.v1.json。文件只在本页读取。",
      "muted",
    ),
    field("选择主档和核验文件", files),
    status,
    button("清除场馆提示", () => {
      revision++;
      update([]);
      status.textContent = "已清除提示，修订内容未改动。";
    }),
  );
  return panel;
}

function diffTable(
  rows: {
    field: EditorialField;
    before: string | null;
    after: string | null;
  }[],
  beforeLabel = "当前公开资料",
): HTMLElement {
  const root = element("div", "", "editorial-diff");
  for (const row of rows) {
    const item = element("section", "", "editorial-diff-row");
    item.append(element("h4", editorialFieldLabels[row.field]));
    const before = element("div", "", "editorial-before");
    const after = element("div", "", "editorial-after");
    before.append(
      element("small", beforeLabel),
      element("p", display(row.before, row.field)),
    );
    after.append(
      element(
        "small",
        row.field === "notes" && row.before === row.after
          ? "原样保留"
          : "本次修订",
      ),
      element("p", display(row.after, row.field)),
    );
    item.append(before, after);
    root.append(item);
  }
  return root;
}

export async function renderEditorial(
  api: Api,
  feedback?: Feedback | null,
): Promise<HTMLElement> {
  const root = element("section", "", "panel editorial-workspace");
  // 仅在本次页面挂载内记住部分归档的编号，原文和完整性标记都不追加到修订合同。
  const partialIds = new Set<string>();
  const weekly = element("details", "", "editorial-helper");
  weekly.append(
    element("summary", "六城试用周报 · 离线填写"),
    element(
      "p",
      "在源码目录运行下列命令查看格式。按周记录已核实的新增事实和实际消耗，不填个人资料。",
    ),
    element("code", "node scripts/pilotWeeklySummary.mjs --help"),
    element(
      "p",
      "把生成的 JSON 载入《公益站试用与四周记录》的“保存与恢复”。确认为零时填 0，未知和未来周留空。",
    ),
  );
  root.append(
    element("h2", "活动资料修订"),
    element(
      "p",
      "关联读者投稿，核对来源和差异，再交给维护流程。团体资料继续在投稿与反馈中核实处理。",
      "muted",
    ),
  );
  const [initial, page] = await Promise.all([
    api<EditorialBaseline>("editorial/baseline"),
    api<PageResult<EditorialRevision>>("editorial?page=1"),
  ]);
  let baseline = initial;
  let visiblePage = page;
  function targetLabel(id: string, current = baseline) {
    const event = current.events.find((item) => item.id === id);
    return event ? sessionLabel(event) : "未找到该场次 · ID " + id;
  }
  const actions = element("div", "", "toolbar");
  const workspace = element("div", "", "editorial-detail");
  const list = element("div", "", "editorial-list");
  const listStatus = statusNode();
  const pager = element("div", "", "pagination");
  let listGeneration = 0;
  let detailGeneration = 0;
  let pending = false;
  let activePage = 1;
  function guarded(action: () => void): void {
    if (pending) {
      listStatus.textContent = "正在保存，请稍候。";
      return;
    }
    action();
  }
  function drawList(result: PageResult<EditorialRevision>): void {
    visiblePage = result;
    activePage = result.page;
    list.hidden = false;
    list.replaceChildren();
    if (!result.total)
      list.append(
        element(
          "p",
          "尚无结构化修订。从投稿详情选择“整理活动修订”，或使用投稿编号新建。",
          "empty-state",
        ),
      );
    for (const revision of result.items) {
      const eventTitle =
        revision.baselineSha256 === baseline.baselineSha256
          ? targetLabel(revision.target.id)
          : "资料版本不同，请打开核对 · ID " + revision.target.id;
      const row = button(
        `${editorialStatusLabels[revision.status]} · ${eventTitle} · ${time(revision.updatedAt)}`,
        () =>
          guarded(() => {
            void open(revision.id);
          }),
      );
      row.className = "editorial-list-item";
      list.append(row);
    }
    pager.replaceChildren();
    if (result.total > result.pageSize) {
      const previous = button("上一页", () =>
        guarded(() => {
          void refreshList(result.page - 1);
        }),
      );
      const next = button("下一页", () =>
        guarded(() => {
          void refreshList(result.page + 1);
        }),
      );
      previous.disabled = result.page <= 1;
      next.disabled = result.page * result.pageSize >= result.total;
      pager.append(
        previous,
        element("span", `第 ${result.page} 页 · 共 ${result.total} 条`),
        next,
      );
    }
  }
  function syncBaseline(
    current: EditorialBaseline,
    revision?: EditorialRevision,
  ) {
    if (baseline === current) return;
    baseline = current;
    drawList({
      ...visiblePage,
      items: visiblePage.items.map((item) =>
        revision?.id === item.id ? revision : item,
      ),
    });
  }
  async function refreshList(
    pageNumber = activePage,
    reloadBaseline = false,
  ): Promise<void> {
    const generation = ++listGeneration;
    const previous = baseline;
    try {
      const [result, current] = await Promise.all([
        api<PageResult<EditorialRevision>>(`editorial?page=${pageNumber}`),
        reloadBaseline
          ? api<EditorialBaseline>("editorial/baseline")
          : undefined,
      ]);
      if (generation !== listGeneration) return;
      if (current && baseline === previous) baseline = current;
      drawList(result);
    } catch (error) {
      listStatus.textContent =
        error instanceof Error ? error.message : "无法载入修订";
    }
  }
  async function readDetail(id: string) {
    const detail = await api<EditorialDetail>(`editorial/${id}`);
    const { revision } = detail;
    if (revision.id !== id) throw new Error("修订编号不一致，请刷新后重新核对");
    // 旧窗口可能仍持有另一版同编号场次。重读期间再次换版或活动消失时，保留冲突并禁止通过。
    const matches = (current: EditorialBaseline) =>
      current.baselineSha256 === revision.baselineSha256 &&
      current.events.some((event) => event.id === revision.target.id);
    if (!detail.baselineConflict && matches(baseline))
      return { detail, current: baseline };
    const current = await api<EditorialBaseline>("editorial/baseline");
    return {
      current,
      detail: {
        ...detail,
        baselineConflict: detail.baselineConflict || !matches(current),
      },
    };
  }
  async function open(id: string): Promise<void> {
    const generation = ++detailGeneration;
    workspace.replaceChildren(element("p", "正在读取修订与基线…"));
    try {
      const { detail, current } = await readDetail(id);
      if (generation === detailGeneration) drawDetail(detail, current);
    } catch (error) {
      if (generation === detailGeneration)
        workspace.replaceChildren(
          element("p", error instanceof Error ? error.message : "读取失败"),
        );
    }
  }
  function drawDetail(
    detail: EditorialDetail,
    current: EditorialBaseline,
    retainedNote = "",
  ): void {
    const { revision } = detail;
    syncBaseline(current, revision);
    workspace.replaceChildren();
    const title = element(
      "h3",
      `${editorialStatusLabels[revision.status]} · 第 ${revision.version} 版`,
    );
    title.tabIndex = -1;
    workspace.append(
      title,
      element(
        "p",
        (detail.baselineConflict ? "当前主档 · " : "") +
          targetLabel(revision.target.id, current),
        "muted",
      ),
    );
    if (
      detail.baselineConflict &&
      [
        "draft",
        "approved",
        "rejected",
        "handed_off",
        "withdrawal_requested",
      ].includes(revision.status)
    )
      workspace.append(
        element(
          "p",
          ["handed_off", "withdrawal_requested"].includes(revision.status)
            ? "当前公开基线已变化。本候选不能覆盖变化后的资料，请等待维护结果或申请撤回。"
            : "当前公开基线已变化。以下为保存时的差异；交付前须重新载入基线、核对并审核。",
          "editorial-warning",
        ),
      );
    workspace.append(
      element("h4", "公开内容预览"),
      diffTable(detail.diff, "保存时的公开资料"),
      element("h4", "公开修订依据"),
      element("p", revision.rationale),
    );
    const original =
      !detail.baselineConflict &&
      current.events.find((item) => item.id === revision.target.id);
    const review = original
      ? addressReview(original, revision.patch)
      : undefined;
    if (review)
      workspace.append(element("p", review.notice, "editorial-warning"));
    for (const evidence of revision.evidence) {
      const section = element("section", "", "editorial-evidence");
      section.append(
        link(evidence.label, evidence.url, true),
        element("p", evidence.url),
        element(
          "p",
          `${sourceKinds[evidence.kind]} · ${evidence.publisher} · 归档观察时间 ${evidence.observedAt}`,
          "muted",
        ),
        element("p", "以下摘录与归档编号仅供编辑核实"),
        element("blockquote", evidence.excerpt),
        element(
          "p",
          `支持：${evidence.supports.map((name) => editorialFieldLabels[name]).join("、")}`,
        ),
      );
      section.append(
        element(
          "p",
          evidence.captureId
            ? "待比对维护归档 " +
                evidence.captureId +
                "，编号不能证明归档完整，交付后仍须逐项核对原文。"
            : "待核验：来源尚未进入受信维护归档，暂不具备交付条件。",
          "muted",
        ),
      );
      if (partialIds.has(evidence.captureId))
        section.append(element("p", partialNotice, "editorial-warning"));
      workspace.append(section);
    }
    if (detail.linkedReview) {
      workspace.append(element("h4", "相关字段的待核异议"));
      const event = current.events.find(
        (item) => item.id === revision.target.id,
      );
      for (const row of detail.linkedReview.conflicts) {
        const section = element("section", "", "editorial-evidence");
        section.append(
          element("strong", editorialFieldLabels[row.field]),
          element(
            "p",
            Object.hasOwn(revision.patch, row.field)
              ? "拟采用 " +
                  display(revision.patch[row.field] ?? null, row.field)
              : "本次未修改，当前为 " +
                  display(event?.[row.field] ?? null, row.field),
          ),
          element("p", "另有建议 " + display(row.details, row.field)),
          element("p", "投稿编号 " + row.id, "muted"),
        );
        for (const reason of row.reasons) section.append(element("p", reason));
        if (publicSource(row.source))
          section.append(link("查看异议原文", row.source, true));
        workspace.append(section);
      }
    }
    if (detail.reviewIssue)
      workspace.append(
        element(
          "p",
          detail.reviewIssue +
            (revision.status === "handed_off"
              ? "。请申请撤回，核对后另建修订。"
              : "。"),
          "editorial-warning",
        ),
      );
    const details = element("details");
    details.append(element("summary", "追踪编号与操作记录"));
    details.append(
      element(
        "p",
        `投稿：${revision.feedbackId} · 活动：${revision.target.id}`,
      ),
      element("p", `修订：${revision.id}`),
      element("p", `基线：${revision.baselineSha256}`),
    );
    if (revision.candidateSha256)
      details.append(element("p", `候选：${revision.candidateSha256}`));
    const history = element("ol");
    const labels: Record<string, string> = {
      create: "新建修订",
      edit: "编辑并重新待审",
      review: "审核",
      handoff: "交付候选",
      withdraw: "申请撤回",
      "receipt:applied": "维护应用完成",
      "receipt:rejected": "维护未应用",
      "receipt:withdrawn": "维护确认撤回",
    };
    for (const item of revision.history)
      history.append(
        element(
          "li",
          `${time(item.at)} · ${item.actor} · ${labels[item.action] ?? item.action}${item.note ? `：${item.note}` : ""}`,
        ),
      );
    details.append(history);
    workspace.append(details);
    if (revision.receipt) {
      const receipt = revision.receipt;
      const box = element("section", "", "editorial-receipt");
      box.append(
        element("h4", "维护结果"),
        element("p", receipt.message),
        element(
          "p",
          `运行：${receipt.runId} · 完成于 ${time(receipt.completedAt)}`,
        ),
      );
      if (receipt.publicationId)
        box.append(
          element("p", `发行：${receipt.publicationId}`),
          element("p", `完整快照：${receipt.snapshotManifestSha256}`),
        );
      if (receipt.status === "applied")
        box.append(
          element(
            "p",
            "该结果由维护流程回执确认。本地快照不表示服务器已上线。已应用内容需要另建修订。",
            "muted",
          ),
        );
      workspace.append(box);
    }
    const note = element("textarea");
    note.value = retainedNote;
    note.maxLength = 2000;
    note.placeholder = "核对结果、未采纳原因或撤回原因（内部保存）";
    const feedbackStatus = statusNode();
    const buttons = element("div", "", "toolbar");
    let requestKey = "";
    let requestPayload = "";
    async function mutate(
      action: string,
      body: Record<string, unknown>,
    ): Promise<void> {
      if (pending) return;
      const payload = JSON.stringify({ action, body });
      if (payload !== requestPayload) {
        requestKey = crypto.randomUUID();
        requestPayload = payload;
      }
      pending = true;
      const disabled = new Map(
        [...buttons.querySelectorAll("button")].map((control) => [
          control,
          control.disabled,
        ]),
      );
      for (const control of buttons.querySelectorAll("button"))
        control.disabled = true;
      note.disabled = true;
      feedbackStatus.textContent = "正在保存…";
      try {
        await api<EditorialRevision>(
          `editorial/${revision.id}/${action}`,
          "POST",
          { ...body, expectedVersion: revision.version, requestId: requestKey },
        );
        if (root.isConnected) {
          await open(revision.id);
          await refreshList();
        }
      } catch (error) {
        feedbackStatus.textContent = `${error instanceof Error ? error.message : "保存失败"}；输入仍保留。`;
      } finally {
        pending = false;
        note.disabled = false;
        for (const [control, wasDisabled] of disabled)
          control.disabled = wasDisabled;
      }
    }
    if (["draft", "approved", "rejected"].includes(revision.status)) {
      buttons.append(
        button("编辑修订 / 重载基线", () =>
          guarded(() => {
            const generation = ++detailGeneration;
            void api<EditorialBaseline>("editorial/baseline")
              .then((fresh) => {
                if (generation === detailGeneration)
                  drawEditor(
                    fresh,
                    revisionForReload(detail, fresh),
                    undefined,
                    detail.correctionField,
                  );
              })
              .catch((error: unknown) => {
                feedbackStatus.textContent =
                  error instanceof Error ? error.message : "基线读取失败";
              });
          }),
        ),
      );
    }
    if (["draft", "rejected"].includes(revision.status)) {
      const privacy = input();
      privacy.type = "checkbox";
      const confirmation = field(
        (review?.approval ?? "") +
          "已核对公开字段、修订依据和来源，确认无私人联系方式或证件信息",
        privacy,
      );
      confirmation.classList.add("review-confirm");
      workspace.append(confirmation);
      const linked = input();
      linked.type = "checkbox";
      if (detail.linkedReview) {
        const confirmLinked = field(
          "已逐项核对关联字段异议和原文，确认本次修订依据",
          linked,
        );
        confirmLinked.classList.add("review-confirm");
        workspace.append(confirmLinked);
      }
      const approve = button("核验通过", () => {
        void mutate("review", {
          decision: "approve",
          note: note.value,
          linkedToken: detail.linkedReview?.token,
        });
      });
      approve.disabled = true;
      const updateApproval = () => {
        approve.disabled =
          !privacy.checked ||
          (!!detail.linkedReview && !linked.checked) ||
          !!detail.reviewIssue ||
          detail.baselineConflict ||
          revision.evidence.some((item) => !item.captureId);
      };
      privacy.addEventListener("change", updateApproval);
      linked.addEventListener("change", updateApproval);
      buttons.append(
        approve,
        button("不予采纳", () => {
          void mutate("review", { decision: "reject", note: note.value });
        }),
      );
    }
    if (revision.status === "approved") {
      const handoff = button("交付维护候选", () => {
        void mutate("handoff", {});
      });
      handoff.disabled = detail.baselineConflict || !!detail.reviewIssue;
      handoff.className = "primary";
      buttons.append(handoff);
    }
    if (
      revision.status === "handed_off" &&
      revision.candidate &&
      !detail.reviewIssue &&
      !detail.baselineConflict
    ) {
      workspace.append(
        element(
          "p",
          "候选等待维护流程读取、核验和生成完整快照。此步骤不会修改公开站点。",
          "editorial-warning",
        ),
      );
      // 详情可能已打开很久。下载前重读同一审核依据，不能从旧页面直接导出失效候选。
      let downloading = false;
      const download = button("下载受限候选", () => {
        if (downloading || pending) return;
        downloading = true;
        void readDetail(revision.id)
          .then(({ detail: fresh, current }) => {
            if (!download.isConnected || pending) return;
            if (
              fresh.baselineConflict ||
              fresh.reviewIssue ||
              fresh.revision.status !== "handed_off" ||
              !fresh.revision.candidate ||
              fresh.revision.candidateSha256 !== revision.candidateSha256
            ) {
              drawDetail(fresh, current, note.value);
              return;
            }
            const url = URL.createObjectURL(
              new Blob(
                [JSON.stringify(fresh.revision.candidate, null, 2) + "\n"],
                {
                  type: "application/json",
                },
              ),
            );
            const anchor = element("a");
            anchor.href = url;
            anchor.download = `editorial-${revision.id}.json`;
            anchor.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          })
          .catch((error: unknown) => {
            feedbackStatus.textContent =
              error instanceof Error ? error.message : "候选暂时无法核对";
          })
          .finally(() => {
            downloading = false;
          });
      });
      buttons.append(download);
    }
    if (
      ["draft", "approved", "rejected", "handed_off"].includes(revision.status)
    )
      buttons.append(
        button(
          revision.status === "handed_off" ? "申请撤回候选" : "撤回修订",
          () => {
            void mutate("withdraw", { note: note.value });
          },
        ),
      );
    if (revision.status === "withdrawal_requested")
      workspace.append(
        element(
          "p",
          "已请求撤回，等待维护确认。若已进入应用提交阶段，以实际维护回执为准。",
          "editorial-warning",
        ),
      );
    if (buttons.childElementCount)
      workspace.append(field("内部处理说明", note), buttons, feedbackStatus);
    title.focus();
  }
  function drawEditor(
    current: EditorialBaseline,
    revision?: EditorialRevision,
    origin?: Feedback,
    correctionField = origin?.correction?.field,
    selectedId?: string,
    drafts = new Map<string, () => void>(),
  ): void {
    ++detailGeneration;
    syncBaseline(current);
    if (list.querySelector(".empty-state")) list.hidden = true;
    workspace.replaceChildren();
    const title = element(
      "h3",
      revision
        ? "编辑活动修订"
        : origin
          ? "从投稿整理活动修订"
          : "新建活动修订",
    );
    title.tabIndex = -1;
    const form = element("form", "", "editor-form");
    const feedbackId = input(revision?.feedbackId ?? origin?.id ?? "", 24);
    feedbackId.required = true;
    const proposed = origin?.correction;
    feedbackId.readOnly = Boolean(revision || proposed);
    const eventSelect = element("select");
    eventSelect.required = true;
    const placeholder = element("option", "请选择需修订的活动");
    placeholder.value = "";
    eventSelect.append(placeholder);
    for (const event of current.events) {
      const option = element("option", sessionLabel(event));
      option.value = event.id;
      eventSelect.append(option);
    }
    let boundId =
      revision?.target.id ??
      selectedId ??
      origin?.correction?.id ??
      (origin ? ordinaryEventTarget(origin, current.events) : undefined) ??
      "";
    eventSelect.value = boundId;
    const locked = Boolean(revision || proposed);
    eventSelect.disabled = locked;
    const selected = element("p", "", "muted");
    const switching = element("div", "", "editorial-warning");
    switching.hidden = true;
    let edited = !!origin;
    const markEdited = (event: Event) => {
      if (event.target !== eventSelect) edited = true;
    };
    form.addEventListener("input", markEdited);
    form.addEventListener("change", markEdited);
    const patchHost = element("div", "", "editorial-patch-fields");
    const preview = element("div");
    const venueList = element("datalist");
    venueList.id = "editorial-venues-" + ++fieldNumber;
    const venueNote = element("p", "", "muted");
    const locationWarning = statusNode();
    locationWarning.classList.add("editorial-warning");
    const confirmedAddress = input();
    confirmedAddress.type = "checkbox";
    const addressCheck = field("", confirmedAddress);
    addressCheck.classList.add("review-confirm");
    addressCheck.hidden = true;
    let reviewedLocation = "";
    let hints: VenueHint[] = [];
    let hintRegion = "";
    const names = new Map<string, Set<string>>();
    const venues = venuePicker(current.baselineSha256, (rows) => {
      hints = rows;
      hintRegion = "";
      updateLocation(
        current.events.find((item) => item.id === boundId),
        patch(),
      );
    });
    venues.hidden =
      !!correctionField && !["city", "venue"].includes(correctionField);
    const retainNotes = input();
    retainNotes.type = "checkbox";
    const notesCheck = field(
      "已核对原说明中的楼层、分厅和路线等信息，确认改场后仍适用。请在对应证据中勾选“公开说明”",
      retainNotes,
    );
    notesCheck.hidden = true;
    const controls = new Map<
      EditorialField,
      {
        enabled: HTMLInputElement;
        value: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        unknown: HTMLInputElement;
      }
    >();
    function patch(): EditorialPatch {
      const result: EditorialPatch = {};
      for (const [name, control] of controls)
        if (control.enabled.checked)
          result[name] = control.unknown.checked
            ? null
            : control.value.value.trim();
      return result;
    }
    function updateLocation(
      event: SessionEvent | undefined,
      changes: EditorialPatch,
    ): AddressReview | undefined {
      const next = { ...event, ...changes };
      const city = normalizeRegionName(next.city ?? "");
      const province = normalizeRegionName(next.province ?? "");
      // 输入场馆名时不重建原生候选列表。同名异址只提示，不代填地址或绑定证据。
      const region = JSON.stringify([province, city]);
      if (region !== hintRegion) {
        hintRegion = region;
        names.clear();
        if (city)
          for (const hint of hints) {
            if (
              normalizeRegionName(hint.city) !== city ||
              (province &&
                hint.province &&
                normalizeRegionName(hint.province) !== province)
            )
              continue;
            const addresses = names.get(hint.venue) ?? new Set<string>();
            addresses.add(hint.address);
            names.set(hint.venue, addresses);
          }
        venueList.replaceChildren(
          ...[...names].map(([name, addresses]) => {
            const option = element("option");
            option.value = name;
            option.label =
              addresses.size > 1 ? "同名多址，请核对原文" : [...addresses][0];
            return option;
          }),
        );
      }
      const matches = names.get(next.venue ?? "");
      venueNote.hidden =
        !hints.length || !controls.get("venue")?.enabled.checked;
      venueNote.textContent = matches
        ? (matches.size > 1
            ? "同名多址，请核对本场原文。"
            : "历史地址，仅供核对。") + [...matches].join("、")
        : names.size
          ? "可选 " + names.size + " 个同城历史场馆，也可手填。"
          : "当前城市无匹配提示，请手填。";
      locationWarning.textContent = event
        ? detectStaleVenueInNotes(event, changes)
        : "";
      locationWarning.hidden = !locationWarning.textContent;
      const review = event && addressReview(event, changes);
      const key =
        event && review?.confirmation
          ? JSON.stringify([
              event.id,
              next.province,
              next.city,
              next.venue,
              next.address,
            ])
          : "";
      if (key !== reviewedLocation) {
        confirmedAddress.checked = false;
        addressCheck.querySelector("span")!.textContent =
          review?.confirmation ?? "";
      }
      reviewedLocation = key;
      addressCheck.hidden = !key;
      confirmedAddress.required = !!key;
      return review;
    }
    function updatePreview(): void {
      const event = current.events.find((item) => item.id === boundId);
      const changes = patch();
      updateLocation(event, changes);
      notesCheck.hidden =
        !event ||
        !locationNotesReview(event, changes) ||
        (Object.hasOwn(changes, "notes") && changes.notes !== event.notes);
      retainNotes.required = !notesCheck.hidden;
      retainNotes.checked = false;
      preview.replaceChildren(element("h4", "差异预览"));
      if (event)
        preview.append(
          diffTable(
            editorialFields
              .filter((name) => Object.hasOwn(changes, name))
              .map((name) => ({
                field: name,
                before: event[name],
                after: changes[name]!,
              })),
          ),
        );
    }
    function drawFields(): void {
      controls.clear();
      patchHost.replaceChildren();
      const event = current.events.find((item) => item.id === boundId);
      selected.textContent = event ? sessionLabel(event) : "";
      if (!event) {
        preview.replaceChildren();
        return;
      }
      for (const name of editorialFields) {
        const clearNotes =
          name === "notes" &&
          canClearLocationNotes(correctionField, event.notes);
        const linked =
          clearNotes || linkedLocationFields(correctionField).includes(name);
        const needsCheck = !clearNotes && linked && event[name] !== null;
        const group = element("fieldset", "", "editorial-patch-field");
        const enabled = input();
        enabled.type = "checkbox";
        enabled.checked = Boolean(
          (revision && Object.hasOwn(revision.patch, name)) ||
          correctionField === name ||
          needsCheck,
        );
        if (correctionField) enabled.disabled = !linked || needsCheck;
        const toggle = field(
          clearNotes
            ? "清空旧场馆说明（须勾选公开说明的证据）"
            : `修订${editorialFieldLabels[name]}`,
          enabled,
        );
        toggle.classList.add("editorial-toggle");
        const raw =
          revision && Object.hasOwn(revision.patch, name)
            ? revision.patch[name]!
            : proposed?.field === name &&
                origin &&
                !sensitiveContact(origin.details) &&
                !executable(origin.details)
              ? origin.details
              : linked
                ? null
                : event[name];
        let value: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        if (name === "status") {
          value = element("select");
          for (const [key, label] of [
            ["scheduled", "计划举行"],
            ["unconfirmed", "尚未核实"],
            ["cancelled", "已取消"],
            ["postponed", "已延期"],
          ]) {
            const option = element("option", label);
            option.value = key;
            value.append(option);
          }
        } else if (name === "notes") {
          value = element("textarea");
          value.maxLength = 2000;
          value.readOnly = clearNotes;
        } else {
          value = input();
          if (name === "venue") value.setAttribute("list", venueList.id);
          if (name === "date") value.type = "date";
          if (["opensAt", "startsAt", "endsAt"].includes(name))
            value.type = "time";
        }
        value.value = raw ?? "";
        const unknown = input();
        unknown.type = "checkbox";
        unknown.checked = raw === null;
        const nullable = !["title", "date", "status", "notes"].includes(name);
        if (!nullable) unknown.checked = false;
        const unknownLabel = field("尚未公布 / 未知", unknown);
        unknownLabel.classList.add("editorial-toggle");
        unknownLabel.hidden = !nullable;
        const valueField = field(editorialFieldLabels[name], value);
        const currentValue = element(
          "small",
          `当前：${display(event[name], name)}`,
        );
        const update = (): void => {
          value.disabled = !enabled.checked || unknown.checked;
          unknown.disabled = !enabled.checked;
          valueField.hidden = !enabled.checked;
          unknownLabel.hidden = !enabled.checked || !nullable;
          currentValue.hidden = enabled.checked;
          updatePreview();
        };
        controls.set(name, { enabled, value, unknown });
        enabled.addEventListener("change", update);
        unknown.addEventListener("change", update);
        value.addEventListener("input", updatePreview);
        group.append(toggle, currentValue, valueField, unknownLabel);
        if (name === "venue") group.append(venueNote);
        patchHost.append(group);
        update();
      }
      updatePreview();
    }
    drawFields();
    const evidenceHost = element("div", "", "editorial-evidence-fields");
    const evidenceReaders: (() => EditorialEvidence)[] = [];
    const imported = new Map<() => EditorialEvidence, CaptureFill>();
    function addEvidence(initial?: EditorialEvidence): void {
      if (evidenceReaders.length >= 12) return;
      const section = element("fieldset", "", "editorial-evidence");
      section.append(
        element("legend", `公开证据 ${evidenceReaders.length + 1}`),
      );
      const url = input(
        initial?.url ??
          (origin && evidenceReaders.length === 0 && publicSource(origin.source)
            ? origin.source
            : ""),
        800,
      );
      url.type = "url";
      url.required = true;
      const label = input(initial?.label ?? "", 160);
      label.required = true;
      const publisher = input(initial?.publisher ?? "", 160);
      publisher.required = true;
      const kind = element("select");
      kind.required = true;
      for (const [value, text] of [
        ["", "核对原文后选择来源类型"],
        ...Object.entries(sourceKinds),
      ]) {
        const option = element("option", text);
        option.value = value;
        kind.append(option);
      }
      kind.value = initial?.kind ?? "";
      // 收件箱里的人工核对时间与原文归档的抓取时间属于两次不同的操作。
      const observed = input(initial?.observedAt ?? "", 32);
      observed.placeholder = "如 2026-09-19T09:00:00+08:00";
      observed.required = true;
      const excerpt = element("textarea");
      let rawExcerpt = initial?.excerpt ?? "";
      excerpt.value = rawExcerpt;
      excerpt.maxLength = 3000;
      excerpt.required = true;
      const supports = element("div", "", "editorial-supports");
      const supported = new Map<EditorialField, HTMLInputElement>();
      for (const name of editorialFields) {
        const choice = input();
        choice.type = "checkbox";
        choice.checked =
          initial?.supports.includes(name) ?? proposed?.field === name;
        supported.set(name, choice);
        const item = field(editorialFieldLabels[name], choice);
        item.classList.add("editorial-toggle");
        supports.append(item);
      }
      const capture = input(initial?.captureId ?? "", 180);
      capture.placeholder = "维护归档后填写；未归档可先保存待核验";
      const archive = element("details");
      archive.append(
        element("summary", "维护归档关联（尚未归档可留空）"),
        field("维护证据编号", capture),
        element(
          "p",
          "来源网页和摘录是核对入口。只有维护侧已有受信原文归档，才能通过审核交付；填写编号本身不等于验证通过。",
          "muted",
        ),
      );
      section.append(
        field("来源标题", label),
        field("公开来源链接", url),
        field("发布者", publisher),
        field("来源类型", kind),
        field("归档观察时间（含时区）", observed),
        element(
          "small",
          "照录归档的 capturedAt，提交时自动换算为 UTC。请勿填入收件箱核对时间。",
        ),
        field("支持修订的原文摘录", excerpt),
        element("p", "这段证据支持哪些修订字段："),
        supports,
        archive,
      );
      const reader = (): EditorialEvidence => ({
        captureId: capture.value.trim(),
        url: url.value.trim(),
        label: label.value.trim(),
        publisher: publisher.value.trim(),
        kind: kind.value as EditorialEvidence["kind"],
        observedAt: observed.value.trim(),
        excerpt:
          excerpt.value === rawExcerpt.replace(/\r\n?/gu, "\n")
            ? rawExcerpt
            : excerpt.value.trim(),
        supports: [...supported]
          .filter(([, choice]) => choice.checked)
          .map(([name]) => name),
      });
      evidenceReaders.push(reader);
      const partialWarning = element("p", partialNotice, "editorial-warning");
      partialWarning.setAttribute("role", "status");
      partialWarning.hidden = !partialIds.has(capture.value);
      capture.addEventListener("input", () => {
        partialWarning.hidden =
          !partialIds.has(capture.value.trim()) &&
          !partialIds.has(imported.get(reader)?.captureId ?? "");
      });
      const picker = capturePicker((fill, partial) => {
        if (!sameCaptureFields(reader(), fill, true)) return false;
        capture.value = fill.captureId;
        url.value = fill.url;
        label.value = fill.label;
        publisher.value = fill.publisher;
        kind.value = fill.kind;
        observed.value = fill.observedAt;
        rawExcerpt = fill.excerpt;
        excerpt.value = rawExcerpt;
        imported.set(reader, fill);
        if (partial) partialIds.add(fill.captureId);
        partialWarning.hidden = !partial;
        edited = true;
        excerpt.focus();
        return true;
      });
      section.insertBefore(picker, section.children[1]);
      picker.after(partialWarning);
      section.append(
        button("移除此证据", () => {
          const index = evidenceReaders.indexOf(reader);
          if (index >= 0) evidenceReaders.splice(index, 1);
          imported.delete(reader);
          section.remove();
        }),
      );
      evidenceHost.append(section);
    }
    if (revision) revision.evidence.forEach(addEvidence);
    else addEvidence();
    const rationale = element("textarea");
    rationale.maxLength = 2000;
    rationale.minLength = 11;
    rationale.required = true;
    rationale.value = revision?.rationale ?? "";
    rationale.placeholder = "说明核对过程、为何修改这些字段（至少 11 个字符）";
    const save = element("button", "保存修订并待审核", "primary");
    save.type = "submit";
    const result = statusNode();
    let requestKey = crypto.randomUUID();
    let lastBody = "";
    form.append(
      field("关联投稿编号", feedbackId),
      field("目标活动", eventSelect),
      selected,
      switching,
      element(
        "p",
        "只勾选需修改的字段。未知值明确标注，不依据来源缺席推断取消。",
        "muted",
      ),
      element(
        "p",
        "改场须清空旧地址或填入已核实的新地址，并核对旧场馆说明。跨城还须重核省份和场馆，同名场馆须有同一份原文同时支持新城市和场馆。",
        "muted",
      ),
      venues,
      venueList,
      patchHost,
      locationWarning,
      addressCheck,
      preview,
      notesCheck,
      element("h4", "证据与核对依据"),
      element(
        "p",
        "投稿链接仅供查找。请独立核实发布者与原文，移除私人联系方式、证件信息和登录参数。",
        "muted",
      ),
      evidenceHost,
      button("添加另一条证据", () => addEvidence()),
      field("公开修订依据", rationale),
      element(
        "small",
        "整份修订含全部证据，按 UTF-8 编码最多 " + requestByteLimit + " 字节。",
      ),
      save,
      result,
    );
    eventSelect.addEventListener("change", () => {
      const next = eventSelect.value;
      eventSelect.value = boundId;
      if (locked || pending || !switching.hidden || !next || next === boundId)
        return;
      // 首次选定前没有其他场次。其后每份草稿保留整张原表单，连未填完的证据也不会跨场复用。
      if (!boundId || (!edited && !drafts.has(next))) {
        eventSelect.value = boundId = next;
        drawFields();
        return;
      }
      const resume = drafts.get(next);
      const cancel = () => {
        switching.hidden = true;
        switching.replaceChildren();
        eventSelect.disabled = false;
        save.disabled = false;
        eventSelect.focus();
      };
      const change = () => {
        cancel();
        if (edited)
          drafts.set(boundId, () => {
            ++detailGeneration;
            workspace.replaceChildren(title, form);
            title.focus();
          });
        if (resume) {
          drafts.delete(next);
          resume();
        } else
          drawEditor(current, undefined, undefined, undefined, next, drafts);
      };
      if (!edited) {
        change();
        return;
      }
      switching.hidden = false;
      eventSelect.disabled = true;
      save.disabled = true;
      const stay = button("继续编辑原场次", cancel);
      switching.replaceChildren(
        element("p", "将切换到 " + targetLabel(next, current)),
        element(
          "p",
          "原场次输入仅暂存于本次编辑中，切回即可继续。保存或离开编辑页后暂存内容会清除。",
        ),
        stay,
        button(resume ? "暂存并恢复目标场次" : "暂存并切换到空白表单", change),
      );
      stay.focus();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (
        pending ||
        !switching.hidden ||
        (!notesCheck.hidden && !retainNotes.checked) ||
        !boundId ||
        boundId !== eventSelect.value
      )
        return;
      const data: EditorialInput = {
        feedbackId: feedbackId.value.trim(),
        target: { kind: "event", id: boundId },
        baselineSha256: current.baselineSha256,
        patch: patch(),
        evidence: evidenceReaders.map((read) => read()),
        rationale: rationale.value.trim(),
      };
      const originalEvent = current.events.find((item) => item.id === boundId);
      // 提交前用实际字段重新核对，避免旧勾选沿用到另一地址。
      const review = updateLocation(originalEvent, data.patch);
      if (review && !review.confirmation) {
        result.textContent = "请修订地址或勾选未知，并提供相应证据。";
        return;
      }
      if (review?.confirmation && !confirmedAddress.checked) {
        result.textContent = review.notice;
        confirmedAddress.focus();
        return;
      }
      if (!notesCheck.hidden && retainNotes.checked) {
        const original = current.events.find((item) => item.id === boundId);
        if (!original?.notes || !locationNotesReview(original, data.patch))
          return;
        if (!data.evidence.some((row) => row.supports.includes("notes"))) {
          result.textContent =
            "保留旧说明前，请在能核实楼层、分厅和路线等信息的证据中勾选“公开说明”。";
          return;
        }
        data.patch.notes = original.notes;
      }
      for (const [index, row] of data.evidence.entries()) {
        const fill = imported.get(evidenceReaders[index]);
        if (fill && row.captureId && !sameCaptureFields(row, fill, false)) {
          result.textContent =
            "第 " +
            (index + 1) +
            " 份证据与导入的归档不符，请重新摘录，或清空维护证据编号后手动整理。";
          return;
        }
        const observedAt = utcObservation(row.observedAt);
        if (!observedAt) {
          result.textContent =
            "第 " +
            (index + 1) +
            " 份证据的归档观察时间无效，请核对日期、时区和毫秒位数。输入仍保留。";
          return;
        }
        row.observedAt = observedAt;
      }
      const body = JSON.stringify(data);
      if (body !== lastBody) {
        requestKey = crypto.randomUUID();
        lastBody = body;
      }
      const request = {
        requestId: requestKey,
        expectedVersion: revision?.version ?? 0,
        input: data,
      };
      // 与管理 API 序列化同一个完整请求，计入编号、版本、转义字符及多字节正文。
      const bytes = new TextEncoder().encode(
        JSON.stringify(request),
      ).byteLength;
      if (bytes > requestByteLimit) {
        result.textContent =
          "本次提交共 " +
          bytes +
          " 字节，超过 UTF-8 上限 " +
          requestByteLimit +
          " 字节。请精简摘录或说明后重试，输入仍保留。";
        return;
      }
      pending = true;
      form.inert = true;
      form.setAttribute("aria-busy", "true");
      result.textContent = "正在校验并加密保存…";
      void api<EditorialRevision>(
        revision ? `editorial/${revision.id}` : "editorial",
        revision ? "PATCH" : "POST",
        request,
      )
        .then(async (saved) => {
          if (root.isConnected) {
            await open(saved.id);
            await refreshList(1);
          }
        })
        .catch((error: unknown) => {
          result.textContent = `${error instanceof Error ? error.message : "保存失败"}；输入仍保留。`;
        })
        .finally(() => {
          pending = false;
          form.inert = false;
          form.setAttribute("aria-busy", "false");
        });
    });
    workspace.append(title, form);
    title.focus();
  }
  actions.append(
    button("新建活动修订", () =>
      guarded(() => {
        const generation = ++detailGeneration;
        void api<EditorialBaseline>("editorial/baseline")
          .then((fresh) => {
            if (generation === detailGeneration) drawEditor(fresh);
          })
          .catch((error: unknown) => {
            listStatus.textContent =
              error instanceof Error ? error.message : "基线读取失败";
          });
      }),
    ),
    button("刷新维护结果", () =>
      guarded(() => {
        ++detailGeneration;
        workspace.replaceChildren();
        void refreshList(activePage, true);
      }),
    ),
  );
  drawList(page);
  root.append(actions, weekly, listStatus, list, pager, workspace);
  if (feedback) {
    if (!feedback.correction && !ordinaryEventTarget(feedback, baseline.events))
      workspace.append(
        element(
          "p",
          "无法把此反馈对应到唯一活动。请使用未退回的活动补充、资料投稿、资料纠错或过时资料，并核对活动编号、页面链接或名称。",
          "editorial-warning",
        ),
      );
    else drawEditor(baseline, undefined, feedback);
  }
  return root;
}
