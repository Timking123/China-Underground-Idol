import { eventChange, changeText } from "../events/summary";
import {
  preferredEventSource,
  eventHasEnded,
  eventNotePreview,
  eventStartNotice,
} from "../events/facts";
import type { CatalogGroup } from "../catalog/model";
import type { EventRecord } from "../events/model";
import { element, imageBlock, link } from "../groups/dom";
import { eventStatusText } from "../groups/model";
import { eventUrl, groupUrl } from "../discover/model";
import { followButton } from "../preferences/browser";
import { checkedEventRecord, presentedEventField } from "./eventPresentation";

/** 城市、关注和行程共用。只接收当前主档的说明，不用上次保存的内容补空。 */
export function appendEventNotes(root: HTMLElement, event: EventRecord) {
  const text = event.notes.trim();
  if (!text) return;
  const inactive = event.status === "cancelled" || event.status === "postponed";
  const label = inactive ? "公开说明（原安排已失效）" : "公开说明";
  const line = element("p", "", "event-public-notes");
  line.style.whiteSpace = "pre-wrap";
  line.style.overflowWrap = "anywhere";
  const preview = eventNotePreview(text);
  if (!inactive && preview === null) {
    line.append(element("strong", label + " · "), text);
    root.append(line);
    return;
  }
  const more = element("details", "", "event-notes-detail");
  const summary = element(
    "summary",
    label + " · 查看全文" + (inactive ? "" : " · " + preview),
  );
  summary.style.minHeight = "44px";
  summary.style.cursor = "pointer";
  summary.style.overflowWrap = "anywhere";
  line.textContent = text;
  more.append(summary, line);
  root.append(more);
}

export function eventRow(
  event: EventRecord,
  today?: string,
  checkedEvents?: readonly EventRecord[],
): HTMLElement {
  const item = element("li", "", "city-event-row");
  const date = element("time", event.date);
  date.dateTime = event.date;
  const copy = element("div");
  const title = element("h3");
  title.append(link(event.title, eventUrl(event)));
  const now = new Date();
  const past =
    today &&
    (event.date < today || (event.date === today && eventHasEnded(event, now)));
  const notice = past ? "" : eventStartNotice(event, now);
  const status =
    (past || notice) && event.status === "scheduled"
      ? "原计划举行"
      : eventStatusText(event);
  if (past)
    copy.append(
      element(
        "span",
        event.date === today
          ? "原定时段已过 · 历史归档"
          : "日期已过 · 历史归档",
        "city-archive-label",
      ),
    );
  copy.append(
    title,
    element(
      "p",
      `${status} · 开门 ${presentedEventField(event, "opensAt", checkedEvents)} · 开演 ${presentedEventField(event, "startsAt", checkedEvents)}`,
    ),
    element(
      "p",
      `${event.city ?? "城市待核实"} · 场地 ${presentedEventField(event, "venue", checkedEvents)}`,
    ),
  );
  if (notice) copy.append(element("strong", notice));
  appendEventNotes(copy, event);
  const change = eventChange(event.id);
  if (change) copy.append(link(changeText(change), eventUrl(event)));
  const actions = element("div", "", "city-event-actions");
  if (!past) {
    const trip = element("button", "准备去", "trip-button");
    trip.type = "button";
    trip.dataset.tripId = event.id;
    actions.append(trip);
  }
  actions.append(followButton("event", event.id, event.title));
  const source = preferredEventSource(event);
  if (source)
    actions.append(
      link(
        ["official", "organizer"].includes(source.kind)
          ? "查看官宣 ↗"
          : "资料来源 ↗",
        source.url,
        true,
      ),
    );
  const record = checkedEventRecord(event, checkedEvents);
  if (record?.verifiedAt) {
    const dateText = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(Date.parse(record.verifiedAt));
    copy.append(
      element(
        "p",
        (record.outcome === "verified" ? "原文核验" : "原文部分核验") +
          " · " +
          dateText,
        "city-note",
      ),
    );
  }
  item.append(date, copy, actions);
  return item;
}

export function groupRow(group: CatalogGroup): HTMLElement {
  const item = element("li", "", "city-group-row");
  const copy = element("div");
  copy.append(
    link(group.name, groupUrl(group.id)),
    element("p", `${group.activity.city ?? "城市待核实"} · ${group.status}`),
  );
  item.append(
    imageBlock(group.avatar, group.name),
    copy,
    followButton("group", group.id, group.name),
  );
  return item;
}

export function section(title: string, id: string): HTMLElement {
  const node = element("section", "", "city-section");
  node.id = id;
  const heading = element("h2", title);
  node.append(heading);
  node.setAttribute("aria-labelledby", `${id}-title`);
  heading.id = `${id}-title`;
  return node;
}

export function appendEvents(
  root: HTMLElement,
  events: EventRecord[],
  empty: string,
  today?: string,
  checkedEvents?: readonly EventRecord[],
): void {
  if (!events.length) {
    root.append(element("p", empty, "city-note"));
    return;
  }
  const list = element("ul", "", "city-list");
  events.forEach((event) => list.append(eventRow(event, today, checkedEvents)));
  root.append(list);
}
