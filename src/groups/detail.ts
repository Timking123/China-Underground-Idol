import { getTripStore, mountTripButtons } from "../favorites/trip";
import { eventChange, changeText } from "../events/summary";
import { keepReadingPlace } from "../site/reading";
import { eventStartNotice, preferredEventSource } from "../events/facts";
import {
  admissionTitle,
  agendaSections,
  agendaVersions,
  appendAgendaNotice,
  eventWindowNotice,
  admissionHint,
  watchAgenda,
} from "../discover/model";
import {
  groupMapTarget,
  isGroupArchive,
  normalizeRegionName,
  parseCatalogGroupLink,
  requestedGroupId,
  type CatalogGroup,
} from "../catalog/model";
import { readCatalog } from "../catalog/runtime";
import {
  checkedVerificationIndex,
  presentedEventField,
} from "../city/eventPresentation";
import {
  matchesGroup,
  readGroupWithRetry,
  readOfflineCatalog,
  type GroupReadIssue,
  type GroupRecovery,
  type RecoveryRecord,
} from "../media/pageData";
import recoveryInput from "../../.build/group-recovery.json";
import {
  bindFollowButtons,
  followButton,
  publishedGroupIds,
} from "../preferences/browser";
import { validateEventDataset, type EventRecord } from "../events/model";
import eventData from "../../data/events.v1.json";
import { element, imageBlock, link, required, showFailure } from "./dom";
import {
  describeRegion,
  describeStyle,
  displayDate,
  eventStatusText,
  relatedEvents,
  todayInChina,
} from "./model";

function addFact(
  list: HTMLElement,
  label: string,
  text: string,
  note?: string,
): void {
  list.append(element("dt", label));
  const value = element("dd", text);
  if (note) value.append(element("small", note));
  list.append(value);
}

// 发布团档的三项文字来自同版完整核验层。开发模式仍走原有的逐字段校验。
declare const __GROUP_EVENT_FIELDS__: string;
type GroupField = "venue" | "startsAt" | "endsAt";
const groupFields: Record<
  string,
  Record<GroupField, string>
> = typeof __GROUP_EVENT_FIELDS__ === "string"
  ? JSON.parse(__GROUP_EVENT_FIELDS__)
  : {};

function groupField(
  event: EventRecord,
  field: GroupField,
  verified: readonly EventRecord[],
) {
  return typeof __GROUP_EVENT_FIELDS__ === "string"
    ? (groupFields[event.id]?.[field] ?? "尚未核实")
    : presentedEventField(event, field, verified);
}

function eventsList(
  events: readonly EventRecord[],
  groupId: string,
  past: boolean,
  verified: readonly EventRecord[],
  now: Date,
): HTMLElement {
  const list = element("ul", "", "groups-event-list");
  for (const event of events) {
    const item = element("li");
    item.dataset.eventId = event.id;
    const notice = eventStartNotice(event, now);
    const windowNote = eventWindowNotice(
      event,
      now,
      groupField(event, "endsAt", verified),
    );
    const date = element("time", event.date.slice(5).replace("-", "."));
    date.dateTime = event.date;
    date.append(element("span", event.date.slice(0, 4)));
    const body = element("div");
    const title = link(
      event.title,
      `events.html?group=${encodeURIComponent(groupId)}&period=${past ? "past" : "upcoming"}#${encodeURIComponent(event.id)}`,
    );
    title.id = "group-event-" + event.id;
    body.append(title);
    let status = eventStatusText(event);
    if (past) status += " · 原定时段已过，不代表已举办";
    else if (notice || windowNote) status = admissionHint(event, windowNote);
    body.append(element("p", status));
    body.append(
      element(
        "p",
        `${event.city || "城市待核实"} · 场地 ${groupField(event, "venue", verified)}`,
      ),
    );
    body.append(
      element("p", `开演 ${groupField(event, "startsAt", verified)}（UTC+8）`),
    );
    const change = eventChange(event.id);
    if (change) body.append(element("p", changeText(change)));
    const archive = link("静态场次", `events/${event.id}.html`);
    archive.id = "group-archive-" + event.id;
    body.append(archive);
    const source = preferredEventSource(event);
    if (source) {
      const proof = link("查看演出出处", source.url, true);
      proof.id = "group-source-" + event.id;
      body.append(proof);
    }
    if (
      !past &&
      event.status !== "cancelled" &&
      event.status !== "postponed" &&
      !notice &&
      !windowNote
    ) {
      const trip = element("button", "准备去", "trip-button");
      trip.type = "button";
      trip.id = "group-trip-" + event.id;
      trip.dataset.tripId = event.id;
      body.append(trip);
    }
    item.append(date, body);
    list.append(item);
  }
  mountTripButtons(list, verified);
  return list;
}

// 一次打开团档只核验一份演出主档，慢网预览、完整内容与跨日重绘复用同一结果。
type CheckedEvents = ReturnType<typeof validateEventDataset>;
function activitySection(
  groupId: string,
  validation: CheckedEvents,
  single: boolean,
): HTMLElement {
  const section = element("section", "", "groups-detail-section");
  section.setAttribute("aria-label", single ? "团体相关活动" : "账号关联活动");
  section.id = "group-events";
  section.tabIndex = -1;
  section.append(element("h2", "从档案走向现场"));
  if (!validation.valid) {
    const error = element(
      "p",
      single ? "相关活动资料暂时无法读取，这不表示该团体没有活动。" : "账号关联活动资料暂时无法读取，请稍后再试。",
    );
    error.setAttribute("role", "status");
    section.append(error);
  } else {
    // 先按出演 ID 统计本团收录数，再隐藏待核场次。较新的清单版本不能证明安排已改。
    const { events, updatedAt } = validation.data;
    const now = new Date();
    const { stale, incoming } = agendaVersions(
      getTripStore(),
      events,
      { groupId },
      now,
      undefined,
      Date.parse(updatedAt),
    );
    const related = relatedEvents(events, groupId, todayInChina(now), now);
    const total = related.upcoming.length + related.past.length;
    const visible = (event: EventRecord) => !stale.has(event.id);
    const upcoming = related.upcoming.filter(visible);
    const past = related.past.filter(visible);
    const hidden = total - upcoming.length - past.length;
    appendAgendaNotice(
      section,
      total,
      hidden,
      incoming,
      "本团",
      "group-events-refresh",
    );
    section.append(
      element(
        "p",
        `活动资料编辑于 ${displayDate(updatedAt)} · 仅覆盖已收录资料，出发前请核对官宣。`,
      ),
    );
    const { dates, pending, warnings } = agendaSections(upcoming, now);
    if (upcoming.length || (!hidden && !incoming))
      section.append(element("h3", "近期活动"));
    if (dates.length)
      section.append(
        eventsList(dates.slice(0, 5), groupId, false, events, now),
      );
    else if (!upcoming.length && !hidden && !incoming)
      section.append(element("p", single ? "尚未收录这支团体的近期活动。" : "尚未收录与此账号关联的近期活动。"));
    if (pending.length) {
      const review = element("details", "", "site-evidence-details");
      review.id = "group-pending";
      review.open = !dates.length;
      const summary = element("summary", admissionTitle(pending.length));
      summary.id = "group-pending-title";
      review.append(
        summary,
        element("p", eventStartNotice(pending[0], now)),
        eventsList(pending, groupId, false, events, now),
      );
      section.append(review);
    }
    if (warnings.length)
      section.append(
        element("h3", "已取消或延期 · 原安排失效"),
        eventsList(warnings, groupId, false, events, now),
      );
    if (past.length) {
      const history = element("details");
      history.id = "group-history";
      history.append(element("summary", `历史活动资料 · ${past.length} 条`));
      history.append(eventsList(past.slice(0, 3), groupId, true, events, now));
      section.append(history);
    }
  }
  const actions = element("div", "", "groups-detail-actions");
  actions.append(
    link(
      "查看全部相关日程",
      `events.html?group=${encodeURIComponent(groupId)}&period=all`,
    ),
  );
  const subscription =
    "subscriptions.html?" + new URLSearchParams({ type: "group", id: groupId });
  actions.append(
    link("订阅本团日程", subscription),
    link("第一次观演指南", "guide.html"),
  );
  const footerSubscription = document.querySelector<HTMLAnchorElement>(
    'footer a[href^="subscriptions.html"]',
  );
  if (footerSubscription) footerSubscription.href = subscription;
  section.append(actions);
  return section;
}

function sourcesSection(group: CatalogGroup): HTMLElement {
  const section = element("section", "", "groups-detail-section");
  section.setAttribute("aria-label", "资料依据与身份说明");
  section.append(element("h2", "资料依据与身份说明"));
  const notes = new Set<string>();
  // 身份范围、注销和企划注释显式展示，避免把编辑判定误写为官方声明。
  for (const source of group.sources) {
    if (!source.note || notes.has(source.note)) continue;
    notes.add(source.note);
    section.append(element("p", `${source.label}：${source.note}`));
  }
  if (group.sources.length) {
    const details = element("details");
    const list = element("ul", "", "groups-source-list");
    // 同一地址只建一个可点击入口，分别保留历次观察的用途、说明和时间。
    const byUrl = new Map<string, HTMLLIElement>();
    for (const source of group.sources) {
      let item = byUrl.get(source.url);
      if (!item) {
        item = element("li");
        item.append(link(source.label, source.url, true));
        byUrl.set(source.url, item);
        list.append(item);
      } else {
        item.append(element("strong", source.label));
      }
      if (source.note && group.profileInfo)
        item.append(element("p", source.note));
      item.append(
        element(
          "p",
          source.observedAt
            ? "观察于 " + displayDate(source.observedAt)
            : "观察日期未记录",
        ),
      );
    }
    details.append(
      element("summary", `查看 ${byUrl.size} 个来源与 ${group.sources.length} 条观察记录`),
    );
    details.append(list);
    section.append(details);
  } else {
    section.append(
      element("p", "当前轻量档案未附单独来源，可打开静态档案查看收录依据。"),
    );
  }
  if (!isGroupArchive(group))
    section.append(element("p", "本档案保留账号沿革，相关风格资料不代表旗下单团。"));
  section.append(
    element(
      "p",
      "团体自述和编辑分类分别标注。公开账号粉丝数不等于现场人气或演出质量。",
    ),
  );
  section.append(
    link(
      "补充资料或纠错",
      `contribute.html?group=${encodeURIComponent(group.id)}&page=group&kind=error`,
    ),
  );
  return section;
}

export function mountGroupPage(
  result = readCatalog(),
  checked?: CheckedEvents,
): void {
  const root = required("group-main");
  root.setAttribute("aria-busy", "false");
  if (!result.valid) {
    showFailure(
      root,
      "暂时无法读取团体档案",
      "资料文件缺失或未通过校验，请稍后重试；原有档案未因此被移除。",
      "h1",
    );
    return;
  }
  const parsed = parseCatalogGroupLink(
    window.location.search,
    result.data.groups,
  );
  if (parsed.state !== "valid") {
    showFailure(
      root,
      parsed.state === "none" ? "请选择要查看的团体" : "未找到对应的团体档案",
      "可以返回团体列表重新查找。未知、重复或过长的团体参数不会自动跳转到其他档案。",
      "h1",
    );
    document.title = "未选择有效团体 · 地下偶像资料档案";
    return;
  }
  const group = parsed.group;
  const single = isGroupArchive(group);
  document.title = `${group.name} · ${single ? "" : group.status + " · "}地下偶像资料档案`;
  root.replaceChildren();
  const header = element("header", "", "groups-detail-header");
  header.append(
    element("p", `CN-IDOL / ${group.id.toUpperCase()}`, "groups-kicker"),
  );
  header.append(element("h1", group.name));
  header.append(followButton("group", group.id, group.name));
  const shortcuts = quickLinks(group.id, group.status);
  header.append(shortcuts);
  if (single && group.activity.city)
    shortcuts.append(
      link(
        "查看城市现场",
        `city.html?${new URLSearchParams({ city: normalizeRegionName(group.activity.city) })}`,
      ),
    );
  header.append(
    element(
      "span",
      group.status,
      single && group.isActive ? "groups-tag" : "groups-tag groups-tag-history",
    ),
  );
  header.append(element("p", group.handle));
  if (!single)
    header.append(element("p", "这份档案保留账号历史。所列地区和粉丝数属于账号记录，不计入单团统计。"));
  const info = group.profileInfo;
  if (info?.intro) header.append(element("p",info.intro));
  if (info?.observedAt) header.append(element("p","资料核对 · "+displayDate(info.observedAt),"groups-help"));
  const update = group.sources.find((source) =>
    ["近况复核", "收录依据","资料补证"].includes(source.label),
  );
  if (update?.note && update.note !== info?.intro) header.append(element("p", update.note));
  else if (!group.isActive && !update && !info?.intro)
    header.append(element("p", "已保留历史记录，近况请查看下方来源。"));
  root.append(header);
  const hero = element("section", "", "groups-detail-hero");
  hero.setAttribute("aria-label", single ? "团体身份与公开资料" : "账号身份与公开资料");
  const visual = group.visual ?? group.avatar;
  if (visual) {
    const figure = element("figure");
    const caption = element(
      "figcaption",
      `${visual.label} · 不据此确认当前完整阵容`,
    );
    if (visual.sourceUrl)
      caption.append(link("图像来源", visual.sourceUrl, true));
    caption.append(link("查看原图", visual.src));
    figure.append(
      imageBlock(
        visual,
        group.name,
        true,
        true,
        recovery.imageIndexFor?.(group.id),
      ),
      caption,
    );
    hero.append(figure);
  } else {
    hero.classList.add("groups-no-visual");
    header.append(element("p", "尚未收录可用的资料图", "groups-help"));
  }
  const information = element("div");
  const facts = element("dl", "", "groups-facts");
  addFact(facts, single ? "主要活动城市" : "账号关联地区", describeRegion(group.activity));
  addFact(facts, single ? "建团城市" : "历史成立地区", describeRegion(group.founding));
  addFact(
    facts,
    single ? "风格资料" : "历史风格资料",
    describeStyle(group),
    info?.styleNote || group.styleNote || "宽口径编辑分类，不代表精确音乐测量或团体自述。",
  );
  if (info?.styleUrl) {
    const source = group.sources.find((s)=>s.url===info.styleUrl);
    const value = element("dd");
    value.append(link(info.styleBasis === "official" ? "团体自述原文" : "编辑参考资料",info.styleUrl,true));
    if (source?.observedAt) value.append(element("small","观察于 "+displayDate(source.observedAt)));
    facts.append(element("dt","风格依据"), value);
  }
  if (group.styleState === "uncertain" && group.styleLabel && group.styleLabel !== "风格暂未判定")
    addFact(
      facts,
      "待核实线索",
      group.styleLabel,
      "保留原编辑线索，不作为已确认风格。",
    );
  if (group.aliases.length)
    addFact(facts, "别名 / 历史名称", group.aliases.join("、"));
  if (group.tags.length)
    addFact(
      facts,
      "资料标签",
      group.tags.join(" · "),
      "依档案中的编辑资料展示。",
    );
  if (group.followers)
    addFact(
      facts,
      "公开账号粉丝",
      group.followers.display,
      `观察于 ${displayDate(group.followers.observedAt)}；公开显示可能为近似值。`,
    );
  information.append(facts);
  const actions = element("div", "", "groups-detail-actions");
  if (group.officialUrl)
    actions.append(link("查看公开官号", group.officialUrl, true));
  if (info?.website) actions.append(link("团体官网",info.website,true));
  if (group.wikiUrl) actions.append(link("Wiki 资料页", group.wikiUrl, true));
  actions.append(
    correctionLink(group.id, "activityCity", single ? "补充活动城市" : "补充关联地区"),
    correctionLink(group.id, "officialUrl", "核对官号"),
  );
  information.append(actions);
  information.append(
    element(
      "p",
      "资料并非实时；身份、运营状态与活动安排以相关来源为准。",
      "groups-detail-note",
    ),
  );
  hero.append(information);
  root.append(hero);
  const sections = element("div", "", "groups-detail-sections");
  sections.append(
    activitySection(
      group.id,
      checked ??
        validateEventDataset(
          eventData,
          publishedGroupIds() ?? result.data.groups.map((item) => item.id),
        ),
      single,
    ),
    sourcesSection(group),
  );
  root.append(sections);
  bindFollowButtons(root);
}

function correctionLink(
  id: string,
  field: "name" | "activityCity" | "officialUrl",
  label: string,
) {
  return link(
    label,
    `contribute.html?${new URLSearchParams({ kind: "group", id, field })}`,
  );
}

function quickLinks(id: string, status: string) {
  const map = groupMapTarget({ id, status });
  const links = element("div", "", "groups-detail-actions");
  const events = link("查看公开场次", "#group-events");
  events.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
      return;
    event.preventDefault();
    const section = required("group-events");
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: "start" });
  });
  links.append(
    events,
    link(map.label, map.href),
    link("静态档案", `groups/${id}.html`),
    correctionLink(id, "name", "更正名称"),
  );
  return links;
}

const recovery: GroupRecovery = recoveryInput;
const issueText: Record<GroupReadIssue, string> = {
  missing: "未找到完整档案",
  timeout: "读取完整档案超时",
  network: "网络暂时不可用",
  invalid: "完整档案未通过校验",
  mismatch: "档案与当前页面版本不一致",
  unsupported: "当前浏览器无法核验完整档案",
};

function showCore(
  id: string,
  core: RecoveryRecord,
  checked: CheckedEvents,
  issues: readonly GroupReadIssue[] = [],
) {
  const root = required("group-main");
  const [first, retry] = issues;
  document.title = `${core.name} · ${isGroupArchive(core) ? "" : core.status + " · "}地下偶像资料档案`;
  root.setAttribute("aria-busy", String(!first));
  const failure = retry
    ? retry === first
      ? `${issueText[first]}，重试后仍未恢复`
      : `首次读取时，${issueText[first]}。重试时，${issueText[retry]}`
    : first && issueText[first];
  const header = element("header", "", "groups-detail-header");
  const notice = element(
    "p",
    failure
      ? `${failure}。以下为本页保留的资料，出发前请核对原文。`
      : "正在读取完整档案，可先查看场次和出处。",
    "groups-notice",
  );
  notice.setAttribute("role", "status");
  if (first && first !== "unsupported") {
    const reload = element("button", "重新读取档案");
    reload.type = "button";
    reload.addEventListener("click", () => window.location.reload());
    notice.append(" ", reload);
  }
  header.append(
    element("p", `CN-IDOL / ${id.toUpperCase()}`, "groups-kicker"),
    element("h1", core.name),
    element(
      "p",
      `${core.status} · ${isGroupArchive(core) ? "主要活动地区" : "账号关联地区（不计入单团统计）"}：${describeRegion(core.activity)}`,
    ),
    notice,
    quickLinks(id, core.status),
  );
  const source = element("section", "", "groups-detail-section");
  source.append(element("h2", "资料依据"));
  if (core.source) {
    source.append(
      link(core.source.label, core.source.url, true),
      element("p", `观察于 ${displayDate(core.source.observedAt)}`),
    );
  }
  source.append(link("查阅静态档案与来源", `groups/${id}.html`));
  const sections = element("div", "", "groups-detail-sections");
  sections.append(activitySection(id, checked, isGroupArchive(core)), source);
  root.replaceChildren(header, sections);
}

/** 离线目录仍需逐团验证版本。缺少安全摘要能力时只显示当前脚本内的可靠资料。 */
async function offlineGroup(id: string, core: RecoveryRecord) {
  if (typeof globalThis.crypto?.subtle?.digest !== "function")
    return "unsupported";
  const result = await readOfflineCatalog().catch(() => null);
  if (!result?.valid) return "invalid";
  const group = result.data.groups.find((item) => item.id === id);
  if (!group) return "missing";
  if (result.data.archiveDate !== recovery.archiveDate) return "mismatch";
  try {
    return (await matchesGroup(group, core.sha256)) ? result : "mismatch";
  } catch {
    return "unsupported";
  }
}

// 来源只用于恢复列表筛选。网址无法解析时保留模板中的普通链接，继续读取团档。
function groupListReferrer(referrer: string) {
  try {
    const from = new URL(referrer);
    const list = new URL("groups.html", window.location.href);
    return from.origin === list.origin && from.pathname === list.pathname
      ? from
      : undefined;
  } catch {
    return undefined;
  }
}

async function openGroup() {
  const back = document.querySelector<HTMLAnchorElement>(
    '.groups-breadcrumb a[href="groups.html"]',
  );
  if (back && document.referrer) {
    const from = groupListReferrer(document.referrer);
    if (from) {
      back.href = `groups.html${from.search}`;
      back.addEventListener("click", (event) => {
        if (
          window.history.length > 1 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          event.button === 0
        ) {
          event.preventDefault();
          window.history.back();
        }
      });
    }
  }
  const id = requestedGroupId(window.location.search);
  const ids = publishedGroupIds() ?? Object.keys(recovery.groups);
  const core =
    id &&
    (recovery.recoveryFor
      ? recovery.recoveryFor(id)
      : ids.includes(id) &&
        Object.hasOwn(recovery.groups, id) &&
        recovery.groups[id]);
  if (!id || !core) {
    mountGroupPage({
      valid: true,
      errors: [],
      data: {
        schemaVersion: "idol-catalog-v1",
        archiveDate: recovery.archiveDate,
        groups: [],
      },
    });
    return;
  }
  const root = required("group-main");
  let checked: CheckedEvents | undefined;
  // 发布入口的整批演出已经过同版四源校验。首屏只需复核本团的完整子集，
  // 清单跨标签同步仍使用原始演出表，开发入口也仍逐条校验。
  const checkEvents = () => {
    if (checked) return checked;
    const source =
      typeof __GROUP_EVENT_FIELDS__ === "string"
        ? {
            ...eventData,
            events: eventData.events.filter((event) =>
              event.performers.some((p) => p.groupId === id),
            ),
          }
        : eventData;
    return (checked = validateEventDataset(source, ids));
  };
  const request =
    window.location.protocol === "file:"
      ? undefined
      : readGroupWithRetry(id, () => {
          const events = checkEvents();
          return events.valid
            ? {
                archiveDate: recovery.archiveDate,
                sha256: core.sha256,
                events: events.data,
              }
            : null;
        });
  const validated = checkEvents();
  let hasVisibleEvents = false;
  if (validated.valid) {
    const redrawEvents = () => {
      const section = document.getElementById("group-events");
      if (!section) return;
      const restore = keepReadingPlace(root, "group-events");
      const replacement = activitySection(id, validated, isGroupArchive(core));
      for (const selector of ["#group-history", "#group-pending"]) {
        const before = section.querySelector<HTMLDetailsElement>(selector);
        const after = replacement.querySelector<HTMLDetailsElement>(selector);
        if (before && after) after.open = before.open;
      }
      // 正在核对的场次转入次区或历史时，保持该场链接可见。
      const focus = document.activeElement;
      if (focus?.id && section.contains(focus)) {
        const detail = Array.from(replacement.querySelectorAll("a"))
          .find((link) => link.id === focus.id)
          ?.closest("details");
        if (detail) detail.open = true;
      }
      section.replaceWith(replacement);
      restore();
    };
    const related = validated.data.events.filter((event) =>
      event.performers.some((p) => p.groupId === id),
    );
    const trips = getTripStore();
    watchAgenda(trips, related, { groupId: id }, redrawEvents);
    if (typeof __GROUP_EVENT_FIELDS__ === "undefined")
      hasVisibleEvents = related.some((event) => !trips.isStale(event.id));
  }
  const saved = window.history.state?.groupPosition;
  const previous = saved?.id === id ? saved : undefined;
  let previewChoices: Set<string> | undefined;
  const savePosition = (activating?: HTMLDetailsElement) => {
    const section = document.getElementById("group-events");
    if (!section) return;
    if (previewChoices) {
      noteMovement();
      // 尚未恢复旧位置就离页，原记录仍有效。滚动通知也可能晚于 pagehide。
      if (
        previous &&
        !previewChoices.size &&
        !moved &&
        !section.contains(document.activeElement)
      )
        return;
    }
    // 预览的默认开合并非用户选择。暂缺的栏目也只沿用同一团档已有的明确记录。
    const expanded = (selector: string, prior: unknown) => {
      const panel = root.querySelector<HTMLDetailsElement>(selector);
      if (!panel || (previewChoices && !previewChoices.has(panel.id)))
        return typeof prior === "boolean" ? prior : undefined;
      // 原生 summary 在 click 派发结束后才切换，立即刷新可能早于 toggle 和 pagehide。
      return panel === activating ? !panel.open : panel.open;
    };
    const groupPosition = {
      id,
      scroll: window.scrollY,
      past: expanded("#group-history", previous?.past),
      pending: expanded("#group-pending", previous?.pending),
      evidence: expanded(
        '[aria-label="资料依据与身份说明"] details',
        previous?.evidence,
      ),
    };
    try {
      window.history.replaceState(
        { ...window.history.state, groupPosition },
        "",
      );
    } catch {
      // 历史记录被禁用时保留静态与普通链接。
    }
  };
  root.addEventListener(
    "click",
    (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest("a[href]")) return savePosition();
      // 鼠标和键盘激活都会送出 click。toggle 可能晚于响应，程序设置 open 也会触发它。
      if (!event.isTrusted || event.defaultPrevented) return;
      const detail = event.target.closest("summary")?.closest("details");
      if (detail?.id === "group-history" || detail?.id === "group-pending") {
        previewChoices?.add(detail.id);
        savePosition(detail);
      }
    },
    true,
  );
  window.addEventListener("pagehide", () => savePosition());
  // 只在预览实际呈现后记录阅读动作。滚动后回到顶部也优先于上一次浏览的位置。
  let previewStart: number | undefined;
  let moved = false;
  const noteMovement = () => {
    if (previewStart !== undefined && window.scrollY !== previewStart)
      moved = true;
  };
  const preview = window.setTimeout(() => {
    showCore(id, core, validated);
    previewChoices = new Set();
    previewStart = window.scrollY;
    window.addEventListener("scroll", noteMovement, { passive: true });
  }, 350);
  const finish = (render: () => void) => {
    // 用户可能已在慢速预览中打开历史场次。换成完整档案后仍留在原阅读位置。
    const restore = keepReadingPlace(root, "group-events", false);
    const oldSection = document.getElementById("group-events");
    const oldTop = oldSection?.getBoundingClientRect().top;
    const opened =
      oldSection?.querySelector<HTMLDetailsElement>("#group-history")?.open;
    const pending =
      oldSection?.querySelector<HTMLDetailsElement>("#group-pending")?.open;
    // 最后一次滚动事件可能尚未派发。替换 DOM 之前先取坐标，避免短暂收缩造成误判。
    noteMovement();
    const currentY = oldSection || previous?.scroll === 0 ? window.scrollY : 0;
    const focus = oldSection?.contains(document.activeElement)
      ? document.activeElement
      : null;
    const focusPanel = focus?.closest("details")?.id;
    // “查看公开场次”聚焦的是整个活动区。容器仍在屏内不代表读者在看某个控件。
    const box =
      focus !== oldSection ? focus?.getBoundingClientRect() : undefined;
    const visibleFocus = box && box.bottom > 0 && box.top < window.innerHeight;
    // Tab 也会引起滚动。焦点仍可见时按栏保留选择，滚离焦点后则保留正在阅读的布局。
    const keepPreview = (panel: string) =>
      previewChoices?.has(panel) ||
      focusPanel === panel ||
      (moved && !visibleFocus);
    render();
    const section = required("group-events");
    const past = section.querySelector<HTMLDetailsElement>("#group-history");
    const review = section.querySelector<HTMLDetailsElement>("#group-pending");
    const evidence = root.querySelector<HTMLDetailsElement>(
      '[aria-label="资料依据与身份说明"] details',
    );
    if (past)
      past.open = keepPreview("group-history")
        ? opened === true
        : previous?.past === true;
    if (review) {
      const expanded = keepPreview("group-pending")
        ? pending
        : previous?.pending;
      if (typeof expanded === "boolean") review.open = expanded;
    }
    if (evidence) evidence.open = previous?.evidence === true;
    restore();
    // 完整档案或上方待核栏会推移历史链接。只对齐原本可见的控件，不把读者拉回屏外焦点。
    const active = document.activeElement;
    if (
      visibleFocus &&
      active &&
      active !== section &&
      section.contains(active)
    ) {
      const next = active.getBoundingClientRect();
      if (moved || next.top < 0 || next.bottom > window.innerHeight) {
        const top = Math.max(
          0,
          Math.min(box.top, window.innerHeight - next.height),
        );
        window.scrollBy({ top: next.top - top, behavior: "instant" });
        return;
      }
    }
    if (oldTop !== undefined && oldTop < 130 && currentY > 0)
      window.scrollBy({
        top: section.getBoundingClientRect().top - oldTop,
        behavior: "instant",
      });
    else if (moved || focus || previewChoices?.size) {
      if (window.scrollY !== currentY)
        window.scrollTo({ top: currentY, behavior: "instant" });
    } else if (Number.isFinite(previous?.scroll)) {
      // 无预览、无锚点且已经在页顶时，重复滚到零会强制新档案立即布局。
      if (
        oldSection ||
        window.location.hash ||
        currentY !== 0 ||
        previous.scroll !== 0
      )
        window.scrollTo({ top: previous.scroll, behavior: "instant" });
    } else if (window.location.hash === "#group-events")
      section.scrollIntoView();
  };
  try {
    if (!request) {
      const result = await offlineGroup(id, core);
      if (typeof result === "string")
        finish(() => showCore(id, core, validated, [result]));
      else finish(() => mountGroupPage(result, validated));
      return;
    }
    const events = validated;
    if (!events.valid) {
      finish(() => showCore(id, core, validated, ["invalid"]));
      return;
    }
    // 开发入口在等待单团响应时核验本页资料，预览和正文复用。发布入口已取得同版标签。
    if (typeof __GROUP_EVENT_FIELDS__ === "undefined" && hasVisibleEvents)
      checkedVerificationIndex(events.data.events);
    const result = await request;
    if (result.valid) finish(() => mountGroupPage(result, validated));
    else finish(() => showCore(id, core, validated, result.issues));
  } finally {
    previewChoices = undefined;
    window.clearTimeout(preview);
    window.removeEventListener("scroll", noteMovement);
  }
}

if (typeof document !== "undefined" && document.getElementById("group-main"))
  void openGroup();
