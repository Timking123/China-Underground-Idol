import { eventChange, changeText } from "../events/summary";
import {
  beijingLabel,
  preferredEventSource,
  eventHasEnded,
  eventNotePreview,
  eventStartNotice,
} from "../events/facts";
import type { CatalogGroup } from "../catalog/model";
import type { EventRecord } from "../events/model";
import {
  eventFieldLabel,
  type EventVerificationRecord,
} from "../events/verification";
import { element, imageBlock, link } from "../groups/dom";
import { eventStatusText } from "../groups/model";
import { eventUrl, eventWindowNotice, groupUrl } from "../discover/model";
import { followButton } from "../preferences/browser";
import { checkedEventRecord } from "./eventPresentation";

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

/** 演出、城市、关注和清单共用同一时段提示。核验标记跟随本次结束时间，取消或延期仍用原状态。 */
export function eventTiming(
  event: EventRecord,
  now: Date,
  record?: EventVerificationRecord,
) {
  const ended = eventHasEnded(event, now);
  if (ended)
    return {
      ended,
      notice: "",
      status: event.status === "scheduled" ? "原计划举行" : undefined,
    };
  const notice = event.endsAt
    ? eventWindowNotice(event, now, eventFieldLabel(event, record, "endsAt"))
    : eventStartNotice(event, now);
  const status =
    notice && event.status === "scheduled"
      ? event.endsAt
        ? "原定时段内"
        : "入场待核"
      : undefined;
  return { ended, notice, status };
}

export function eventRow(
  event: EventRecord,
  today?: string,
  checkedEvents?: readonly EventRecord[],
  now = new Date(),
): HTMLElement {
  const item = element("li", "", "city-event-row");
  const date = element("time", event.date);
  date.dateTime = event.date;
  const copy = element("div");
  const title = element("h3");
  title.append(link(event.title, eventUrl(event)));
  const record = checkedEventRecord(event, checkedEvents);
  const {
    ended: past,
    notice,
    status = eventStatusText(event),
  } = eventTiming(event, now, record);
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
  copy.append(title);
  if (notice) copy.append(element("strong", notice));
  copy.append(
    element(
      "p",
      `${status} · 开门 ${eventFieldLabel(event, record, "opensAt")} · 开演 ${eventFieldLabel(event, record, "startsAt")}`,
    ),
    element(
      "p",
      `${event.city ?? "城市待核实"} · 场地 ${eventFieldLabel(event, record, "venue")}`,
    ),
  );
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
  if (record?.verifiedAt) {
    const dateText = beijingLabel(Date.parse(record.verifiedAt), "date");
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
  now = new Date(),
  followed?: (event: EventRecord) => boolean,
): void {
  if (!events.length) {
    root.append(element("p", empty, "city-note"));
    return;
  }
  const list = element("ul", "", "city-list");
  events.forEach((event) => {
    const row = eventRow(event, today, checkedEvents, now);
    if (followed?.(event))
      row
        .querySelector("time")
        ?.append(" ", element("span", "关注团体出演", "radar-badge"));
    list.append(row);
  });
  root.append(list);
}
