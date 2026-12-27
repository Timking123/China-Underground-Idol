import { normalizeRegionName } from "../catalog/model";
import { eventHasEnded } from "../events/facts";
import type { EventRecord } from "../events/model";
import {
  buildVenueNavigationUrl,
  eventFieldLabel,
  type EventVerificationRecord,
} from "../events/verification";
import { element, link } from "../groups/dom";
import type { TripReview } from "./tripPlan";

type Records = ReadonlyMap<string, EventVerificationRecord>;

// 不从快照导出时间地点。尚未确认的变化、需要复核的旧安排都不代替当前主档。
function upcoming(row: TripReview, now: Date) {
  const event = row.event;
  if (
    !event ||
    row.outdated ||
    row.historical ||
    row.scheduleWarning ||
    row.changes.length ||
    event.status !== "scheduled" ||
    eventHasEnded(event, now) ||
    (event.startsAt &&
      Date.parse(event.date + "T" + event.startsAt + ":00+08:00") <=
        now.getTime())
  )
    return;
  return event;
}

export function tripCard(
  rows: readonly TripReview[],
  records: Records,
  now: Date,
) {
  const items: string[] = [];
  for (const row of rows) {
    const event = upcoming(row, now);
    if (!event) continue;
    const record = records.get(event.id);
    const field = (
      name: "date" | "status" | "startsAt" | "endsAt" | "venue" | "address",
    ) => eventFieldLabel(event, record, name);
    items.push(
      [
        field("date") + " · " + event.title,
        "开演 " + field("startsAt") + " · 结束 " + field("endsAt"),
        (event.city || "城市待核") + " · " + field("venue"),
        "地址 " + field("address"),
        field("status") === event.status ? "" : "举行状态待核",
        row.conflicts.length ? "同日另有场次，请核对时间与路程" : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  const omitted = rows.length - items.length;
  const title = "准备去 · 北京时间 · 出发前请核对官宣";
  const note = omitted
    ? "另有 " + omitted + " 场已过时段、待核或安排有变，未列入。"
    : "";
  return {
    title,
    items,
    note,
    text: [title, ...items, note].filter(Boolean).join("\n\n"),
  };
}

export function verifiedVenue(event: EventRecord, records: Records) {
  const record = records.get(event.id);
  if (
    !record?.verifiedAt ||
    record.outcome === "unverified" ||
    !event.startsAt ||
    !event.city?.trim() ||
    !event.venue?.trim() ||
    !event.address?.trim() ||
    !(["date", "status", "startsAt"] as const).every(
      (key) => record.fields[key] === "verified",
    )
  )
    return;
  const url = buildVenueNavigationUrl(event, record);
  if (!url) return;
  return {
    name: event.venue,
    address: event.address,
    city: event.city,
    record,
    url,
  };
}

/** 仅连接同日相邻两场。前场结束与后场开演均已核实，才有可比较的换场间隔。 */
export function transferBetween(
  first: TripReview,
  second: TripReview,
  records: Records,
  now: Date,
) {
  const a = upcoming(first, now),
    b = upcoming(second, now);
  if (
    !a ||
    !b ||
    a.id === b.id ||
    a.date !== b.date ||
    !a.startsAt ||
    !a.endsAt ||
    !b.startsAt ||
    a.startsAt >= a.endsAt ||
    (b.endsAt && b.startsAt >= b.endsAt) ||
    a.endsAt >= b.startsAt
  )
    return;
  const start = verifiedVenue(a, records),
    end = verifiedVenue(b, records);
  if (
    !start ||
    !end ||
    start.record.fields.endsAt !== "verified" ||
    normalizeRegionName(start.city) !== normalizeRegionName(end.city) ||
    (a.province &&
      b.province &&
      normalizeRegionName(a.province) !== normalizeRegionName(b.province))
  )
    return;
  const comparison = compareAddresses(a, b);
  if (!comparison || comparison.sameName || comparison.sameAddress) return;
  const params = new URLSearchParams({
    origin: start.city + " " + start.address + " " + start.name,
    destination: end.city + " " + end.address + " " + end.name,
    region: start.city,
    mode: "transit",
    output: "html",
    src: "chikaidol.cn",
  });
  return {
    caption: a.endsAt + " 结束 → " + b.startsAt + " 开演 · " + end.name,
    fromId: a.id,
    places: `从${start.name}到${end.city} ${end.name}（${end.address}）`,
    route: "https://api.map.baidu.com/direction?" + params,
    destination: end.url,
  };
}

/** 两端已按主档核准为同城。选场和行程共用省市前缀、数字分隔及疑似同址规则。 */
export function compareAddresses(a: EventRecord, b: EventRecord) {
  if (!a.city || !a.venue || !b.venue || !a.address || !b.address) return;
  const key = (s: string) =>
    s.normalize("NFKC").replace(/\s/g, "").toLowerCase();
  // 两端共用已知且一致的行政区，仅用于比较。地址中的明示省市有矛盾时不指路。
  const city = key(normalizeRegionName(a.city));
  const province = key(normalizeRegionName(a.province || b.province || ""));
  const addressForms = (address: string) => {
    // 省市之间的标点不区分地点。数字之间保留分隔，避免把 1-2 号当成 12 号。
    let value = key(address).replace(
      /[^\p{L}\p{N}]+/gu,
      (separator, index, raw) =>
        /\d/.test(raw[index - 1]) && /\d/.test(raw[index + separator.length])
          ? "-"
          : "",
    );
    const forms = new Set([value]);
    let roadTail = "";
    let ambiguous = false;
    const strip = (prefix: string, abbreviated = false) => {
      ambiguous ||= abbreviated;
      const rest = value.slice(prefix.length);
      // 「合肥东路」可能是完整路名，也可能是「合肥」加「东路」。仅一端可采用后一种解释。
      if (
        abbreviated &&
        /^[东西南北中]?(?:大街|大道|公路|胡同|路|街|巷|弄|道)/u.test(rest)
      ) {
        roadTail = rest;
        return;
      }
      value = rest;
      forms.add(value);
    };
    const explicit = value.match(
      /^[\p{Script=Han}]{2,8}?(?:省|自治区|特别行政区)/u,
    )?.[0];
    if (explicit) {
      if (key(normalizeRegionName(explicit)) !== province) return;
      strip(explicit);
    } else if (province && value.startsWith(province)) {
      if (province !== city) strip(province, true);
      // 直辖市可能在省、市两个字段各出现一次，单次出现则留给市级处理。
      else if (value.startsWith(city + "市" + city + "市")) strip(city + "市");
      else if (value.startsWith(city + city)) strip(city);
    }
    if (value.startsWith(city + "市")) {
      // 「合肥市府路」也可能是「合肥」加「市府路」，只用于排除疑似同址。
      forms.add(value.slice(city.length));
      strip(city + "市");
    } else if (/^[^省市区县路街道镇乡村巷号\d]{2,8}市/u.test(value)) return;
    else if (value.startsWith(city)) strip(city, true);
    const region = normalizeRegionName(value);
    if (
      region === city ||
      region === province ||
      !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(value) ||
      /^(?:[0-9一二三四五六七八九十百零〇两-]+(?:号|号楼|栋|层|室)?|待定|未知|不详|尚未核实|尚未公布|tbd)$/u.test(
        value,
      )
    )
      return;
    return { forms, roadTail, value, ambiguous };
  };
  const from = addressForms(a.address),
    to = addressForms(b.address);
  if (!from || !to) return;
  // 只靠两段截短的路名相同，不能把「合肥路一号」和「安徽路一号」当成同址。
  const sameAddress =
    [...from.forms].some((form) => to.forms.has(form)) ||
    from.forms.has(to.roadTail) ||
    to.forms.has(from.roadTail);
  return {
    sameName: key(a.venue) === key(b.venue),
    sameAddress,
    ambiguous: from.ambiguous || to.ambiguous,
    from: from.value,
    to: to.value,
  };
}

export function transferLinks(
  transfer: NonNullable<ReturnType<typeof transferBetween>>,
  current: () => boolean,
) {
  const box = element("div", "", "trip-transfer");
  const hint = element(
    "p",
    "点击后将地点交给地图查找。请核对两端地址，未计路程和入场时间。",
  );
  hint.id = "trip-transfer-note-" + transfer.fromId;
  box.append(element("strong", "同日换场 · " + transfer.caption), hint);
  for (const [name, url] of [
    ["百度地图查换场路线 ↗", transfer.route],
    ["高德地图核对下一站 ↗", transfer.destination],
  ]) {
    const target = link(name, url, true);
    target.setAttribute(
      "aria-label",
      `${name} · ${transfer.places}（在新窗口打开）`,
    );
    target.setAttribute("aria-describedby", hint.id);
    const check = (event: Event) => {
      if (!current()) event.preventDefault();
    };
    target.addEventListener("click", check);
    target.addEventListener("auxclick", check);
    box.append(target);
  }
  return box;
}

/** 打印目标从空白文档开始，只写入待分享的文字。即使页面样式缺失，也不打印整页。 */
function printCard(card: ReturnType<typeof tripCard>) {
  const frame = document.createElement("iframe");
  frame.title = "准备去行程卡";
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;border:0";
  let timer: number | undefined;
  const dispose = () => {
    window.clearTimeout(timer);
    frame.remove();
  };
  try {
    document.body.append(frame);
    const target = frame.contentWindow;
    const doc = frame.contentDocument;
    if (
      !target ||
      target === window ||
      !doc?.body ||
      doc === document ||
      doc.URL !== "about:blank" ||
      target.document !== doc
    ) {
      dispose();
      return false;
    }
    doc.title = frame.title;
    doc.documentElement.lang = "zh-CN";
    doc.body.style.cssText =
      "color:#111;background:#fff;font:12pt/1.6 sans-serif;overflow-wrap:anywhere";
    const title = doc.createElement("h1");
    title.textContent = card.title;
    title.style.cssText = "font-size:15pt;break-after:avoid";
    doc.body.append(title);
    for (const item of card.items) {
      const line = doc.createElement("p");
      line.textContent = item;
      line.style.cssText =
        "white-space:pre-line;border-top:1px solid #777;padding-top:10pt;break-inside:avoid";
      doc.body.append(line);
    }
    if (card.note) {
      const note = doc.createElement("small");
      note.textContent = card.note;
      doc.body.append(note);
    }
    // 部分浏览器不发送 afterprint。保留异步打印所需的文档，稍后回收。
    timer = window.setTimeout(dispose, 60000);
    target.addEventListener("afterprint", dispose, { once: true });
    target.print();
    return true;
  } catch {
    dispose();
    return false;
  }
}

/** 分享、复制、打印都由用户明确触发。只读文本是拒绝剪贴板权限时的离线退路。 */
export function tripOutput(
  card: ReturnType<typeof tripCard>,
  current: () => boolean,
  expanded = false,
) {
  const box = element("div", "", "trip-output");
  const paper = element("section", "", "trip-paper");
  paper.append(element("h2", card.title));
  for (const item of card.items) paper.append(element("p", item));
  if (card.note) paper.append(element("small", card.note));
  box.append(paper);
  if (!card.items.length) {
    box.append(
      element(
        "p",
        "暂无可分享或打印的临近、未来场次。请先核对变化。",
        "trip-note",
      ),
    );
    return box;
  }
  const preview = element("div", "", "trip-share-preview");
  preview.hidden = !expanded;
  const text = element("textarea");
  text.id = "trip-output-text";
  text.readOnly = true;
  text.rows = 7;
  text.value = card.text;
  text.setAttribute("aria-label", "准备去行程纯文本");
  const message = element("p", "", "trip-note");
  message.setAttribute("role", "status");
  const button = (id: string, label: string, action: () => void) => {
    const b = element("button", label);
    b.id = "trip-output-" + id;
    b.type = "button";
    b.addEventListener("click", () => {
      if (current()) action();
    });
    return b;
  };
  const toggle = button("preview", "分享行程", () => {
    preview.hidden = !preview.hidden;
    toggle.setAttribute("aria-expanded", String(!preview.hidden));
    if (!preview.hidden) {
      text.focus();
      text.setSelectionRange(0, 0);
      text.scrollTop = 0;
    }
  });
  toggle.setAttribute("aria-expanded", String(expanded));
  const fallback = (reason = "") => {
    message.textContent = reason + "请长按或使用系统复制快捷键复制已选文字。";
    text.focus();
    text.select();
  };
  preview.append(
    element("p", "只包含下方文字。确认后再复制或分享。", "trip-note"),
    text,
    button("copy", "复制文字", async () => {
      try {
        await navigator.clipboard.writeText(card.text);
        message.textContent = "已复制行程。";
      } catch {
        fallback();
      }
    }),
  );
  if (typeof navigator !== "undefined" && typeof navigator.share === "function")
    preview.append(
      button("share", "系统分享", async () => {
        try {
          await navigator.share({ text: card.text });
        } catch (error) {
          if ((error as Error)?.name === "AbortError")
            message.textContent = "已取消分享。";
          else fallback();
        }
      }),
    );
  preview.append(message);
  box.append(
    toggle,
    button("print", "打印行程卡", () => {
      if (!printCard(card)) {
        preview.hidden = false;
        toggle.setAttribute("aria-expanded", "true");
        fallback("无法单独打印行程卡。");
      }
    }),
    element(
      "span",
      "可输出 " +
        card.items.length +
        " 场" +
        (card.note ? " · " + card.note : ""),
      "trip-note",
    ),
    preview,
  );
  return box;
}
