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

function venue(event: EventRecord, records: Records) {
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
  const start = venue(a, records),
    end = venue(b, records);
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
  const key = (s: string) =>
    s.normalize("NFKC").replace(/\s/g, "").toLowerCase();
  // 同一地址可能只差开头的省、市。地点本身无法区分时不生成跨馆路线。
  const localAddress = (address: string, event: EventRecord) => {
    let value = key(address);
    for (const place of [event.province, event.city]) {
      if (!place) continue;
      const prefix = key(normalizeRegionName(place));
      if (prefix && value.startsWith(prefix))
        value = value.slice(prefix.length).replace(/^[省市]/, "");
    }
    return value;
  };
  const from = localAddress(start.address, a),
    to = localAddress(end.address, b);
  if (key(start.name) === key(end.name) || !from || !to || from === to) return;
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
    route: "https://api.map.baidu.com/direction?" + params,
    destination: end.url,
  };
}

export function transferLinks(
  transfer: NonNullable<ReturnType<typeof transferBetween>>,
  current: () => boolean,
) {
  const box = element("div", "", "trip-transfer");
  box.append(
    element("strong", "同日换场 · " + transfer.caption),
    element(
      "p",
      "点击后将地点交给地图查找。请核对两端地址，未计路程和入场时间。",
    ),
  );
  for (const [name, url] of [
    ["百度地图查换场路线 ↗", transfer.route],
    ["高德地图核对下一站 ↗", transfer.destination],
  ]) {
    const target = link(name, url, true);
    const check = (event: Event) => {
      if (!current()) event.preventDefault();
    };
    target.addEventListener("click", check);
    target.addEventListener("auxclick", check);
    box.append(target);
  }
  return box;
}

/** 分享、复制、打印都由用户明确触发。只读文本是拒绝剪贴板权限时的离线退路。 */
export function tripOutput(
  card: ReturnType<typeof tripCard>,
  current: () => boolean,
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
  preview.hidden = true;
  const text = element("textarea");
  text.readOnly = true;
  text.rows = 7;
  text.value = card.text;
  text.setAttribute("aria-label", "准备去行程纯文本");
  const message = element("p", "", "trip-note");
  message.setAttribute("role", "status");
  const button = (label: string, action: () => void) => {
    const b = element("button", label);
    b.type = "button";
    b.addEventListener("click", () => {
      if (current()) action();
    });
    return b;
  };
  const toggle = button("分享行程", () => {
    preview.hidden = !preview.hidden;
    toggle.setAttribute("aria-expanded", String(!preview.hidden));
    if (!preview.hidden) {
      text.focus();
      text.setSelectionRange(0, 0);
      text.scrollTop = 0;
    }
  });
  toggle.setAttribute("aria-expanded", "false");
  const fallback = () => {
    message.textContent = "请长按或使用系统复制快捷键复制已选文字。";
    text.focus();
    text.select();
  };
  preview.append(
    element("p", "只包含下方文字。确认后再复制或分享。", "trip-note"),
    text,
    button("复制文字", async () => {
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
      button("系统分享", async () => {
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
    button("打印行程卡", () => {
      try {
        window.print();
      } catch {
        preview.hidden = false;
        toggle.setAttribute("aria-expanded", "true");
        fallback();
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
