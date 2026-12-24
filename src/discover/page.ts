import {
  normalizeRegionName,
  type CatalogGroup,
  type CatalogImage,
} from "../catalog/model";
import { readCatalog } from "../catalog/runtime";
import { validateEventDataset, type EventRecord } from "../events/model";
import eventInput from "../../data/events.v1.json";
import { responsiveImage } from "../media/images";
import { presentedEventField } from "../city/eventPresentation";
import {
  bindFollowButtons,
  followButton,
  getPreferences,
} from "../preferences/browser";
import {
  cityUrl,
  discoveryCities,
  discoveryEvents,
  discoveryGroups,
  eventUrl,
  groupUrl,
} from "./model";

const STATUS_LABELS: Record<EventRecord["status"], string> = {
  scheduled: "计划举行",
  postponed: "已延期，请核实新日期",
  cancelled: "已取消",
  unconfirmed: "安排待确认",
};

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(
  text: string,
  href: string,
  className = "discover-link",
): HTMLAnchorElement {
  const node = element("a", className, text);
  node.href = href;
  return node;
}

function sourceLink(text: string, href: string): HTMLAnchorElement {
  const node = link(text, href, "discover-source-link");
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  return node;
}

function imageView(
  image: CatalogImage | null,
  name: string,
  lead: boolean,
): HTMLElement {
  const frame = element("div", lead ? "discover-visual" : "discover-avatar");
  const fallback = element(
    "span",
    "discover-image-fallback",
    lead ? "暂无可用资料图" : name.slice(0, 1),
  );
  frame.append(fallback);
  if (!image) return frame;
  const img = element("img", "");
  img.alt = image.alt;
  img.width = lead ? 720 : 64;
  img.height = lead ? 480 : 64;
  img.loading = lead ? "eager" : "lazy";
  img.decoding = "async";
  fallback.hidden = true;
  img.addEventListener("error", () => {
    img.hidden = true;
    fallback.hidden = false;
    fallback.textContent = lead ? "资料图暂时无法显示" : name.slice(0, 1);
  });
  const media = responsiveImage(image.src, {
    kind: lead ? "detail" : "avatar",
  });
  img.src = media.src;
  if (media.srcset) img.srcset = media.srcset;
  if (media.sizes) img.sizes = media.sizes;
  frame.append(img);
  return frame;
}

function groupRegion(group: CatalogGroup): string {
  return group.activity.city
    ? `主要活动地 · ${normalizeRegionName(group.activity.city)}`
    : "主要活动城市尚待核实";
}

function leadGroup(group: CatalogGroup): HTMLElement {
  const article = element("article", "discover-lead");
  const image = group.visual ?? group.avatar;
  const figure = element("figure", "discover-figure");
  figure.append(imageView(image, group.name, true));
  if (image) {
    const caption = element(
      "figcaption",
      "discover-image-caption",
      `${image.label} · 资料图不代表当前完整阵容。`,
    );
    if (image.sourceUrl)
      caption.append(" ", sourceLink("图像来源", image.sourceUrl));
    figure.append(caption);
  }
  const text = element("div", "discover-lead-copy");
  const heading = element("h3", "discover-group-name");
  heading.append(link(group.name, groupUrl(group.id), "discover-title-link"));
  text.append(heading, element("p", "discover-region", groupRegion(group)));
  const style =
    group.styleState === "uncertain"
      ? "风格资料尚待核实"
      : `编辑分类 · ${group.styleLabel}`;
  text.append(element("p", "discover-style", style));
  const actions = element("div", "discover-actions");
  actions.append(
    followButton("group", group.id, group.name),
    link("了解这支团", groupUrl(group.id)),
    link(
      "查看相关演出",
      `events.html?${new URLSearchParams({ group: group.id, period: "upcoming" })}`,
    ),
  );
  text.append(actions);
  article.append(figure, text);
  return article;
}

function compactGroup(group: CatalogGroup): HTMLElement {
  const item = element("li", "discover-group-item");
  const anchor = link("", groupUrl(group.id), "discover-group-link");
  const copy = element("span", "discover-group-copy");
  copy.append(
    element("span", "discover-group-small-name", group.name),
    element("span", "discover-region", groupRegion(group)),
  );
  anchor.append(imageView(group.avatar, group.name, false), copy);
  item.append(anchor, followButton("group", group.id, group.name));
  return item;
}

function eventCard(
  event: EventRecord,
  checkedEvents: readonly EventRecord[],
): HTMLElement {
  const article = element("article", "discover-event");
  const dateBlock = element("div", "discover-event-date");
  const date = element("time", "", event.date.slice(5).replace("-", "."));
  date.dateTime = event.date;
  dateBlock.append(
    date,
    element("span", "discover-event-year", event.date.slice(0, 4)),
    element(
      "span",
      "discover-event-time",
      `开演 ${presentedEventField(event, "startsAt", checkedEvents)}`,
    ),
  );
  const body = element("div", "discover-event-body");
  const heading = element("h3", "discover-event-title");
  heading.append(link(event.title, eventUrl(event), "discover-title-link"));
  body.append(
    element(
      "p",
      `discover-event-status discover-event-status-${event.status}`,
      STATUS_LABELS[event.status],
    ),
    heading,
  );
  body.append(
    element(
      "p",
      "discover-event-place",
      `${event.city ? normalizeRegionName(event.city) : "城市待核实"} / 场地 ${presentedEventField(event, "venue", checkedEvents)}`,
    ),
  );
  const performers = element("p", "discover-performers", "出演：");
  if (event.performers.length === 0) performers.append("阵容尚待核实");
  event.performers.forEach((performer, index) => {
    if (index > 0) performers.append("、");
    performers.append(
      performer.groupId
        ? link(
            performer.name,
            groupUrl(performer.groupId),
            "discover-performer-link",
          )
        : performer.name,
    );
  });
  body.append(
    performers,
    link("详情与官宣", eventUrl(event)),
    followButton("event", event.id, event.title),
  );
  article.append(dateBlock, body);
  return article;
}

function setStatus(id: string, text: string, error = false): void {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
  node.setAttribute("role", error ? "alert" : "status");
  node.classList.toggle("discover-error", error);
}

export function renderDiscovery(
  catalog: ReturnType<typeof readCatalog>,
  rawEvents: unknown,
  now: Date,
): void {
  const feature = document.getElementById("discover-feature");
  const groupsList = document.getElementById("discover-group-list");
  const agenda = document.getElementById("discover-agenda");
  const cityList = document.getElementById("discover-city-list");
  if (!feature || !groupsList || !agenda || !cityList) return;
  for (const node of [feature, groupsList, agenda, cityList])
    node.replaceChildren();
  const update = document.getElementById("discover-events-updated");
  if (update) update.textContent = "";
  if (!catalog.valid) {
    setStatus(
      "discover-group-status",
      "团体资料暂时无法读取，请稍后重试，或通过投稿纠错告知我们。",
      true,
    );
    setStatus(
      "discover-event-status",
      "演出关联资料暂时无法读取，可打开活动日历继续查阅。",
      true,
    );
    setStatus(
      "discover-city-status",
      "城市入口暂时无法读取，可前往团体列表查找。",
      true,
    );
    return;
  }
  const activeCity = getPreferences().read().activeCity;
  const chosen = discoveryGroups(
    activeCity
      ? catalog.data.groups.filter(
          (group) =>
            group.activity.city &&
            normalizeRegionName(group.activity.city) === activeCity,
        )
      : catalog.data.groups,
  );
  setStatus(
    "discover-group-status",
    chosen.length
      ? `${activeCity ? activeCity + " · " : ""}按档案顺序展示部分存续团体。`
      : "尚未收录可展示的存续团体，可在完整档案查看历史资料。",
  );
  if (chosen[0]) feature.append(leadGroup(chosen[0]));
  for (const group of chosen.slice(1)) groupsList.append(compactGroup(group));

  const checkedEvents = validateEventDataset(
    rawEvents,
    catalog.data.groups.map((group) => group.id),
  );
  const events = checkedEvents.valid ? checkedEvents.data.events : [];
  if (!checkedEvents.valid) {
    setStatus(
      "discover-event-status",
      "活动资料暂时无法读取，不能据此判断近期是否有演出。请稍后重试或补充官宣。",
      true,
    );
  } else {
    const upcoming = discoveryEvents(
      activeCity
        ? events.filter(
            (event) =>
              event.city && normalizeRegionName(event.city) === activeCity,
          )
        : events,
      now,
    );
    setStatus(
      "discover-event-status",
      upcoming.length
        ? "仅展示已收录资料；出发前请核对官宣。"
        : "尚未收录近期活动，可查看历史日程，或补充可靠官宣。",
    );
    for (const event of upcoming) agenda.append(eventCard(event, events));
    if (update) {
      update.textContent = `活动资料编辑于 ${new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(checkedEvents.data.updatedAt))}，不代表已核对此后的变更。`;
    }
  }

  const cities = discoveryCities(
    catalog.data.groups,
    events,
    now,
    normalizeRegionName,
  );
  const selectedCity = cities.find((city) => city.name === activeCity);
  const historical =
    activeCity &&
    !selectedCity &&
    catalog.data.groups.some(
      (group) =>
        !group.isActive &&
        group.activity.city &&
        normalizeRegionName(group.activity.city) === activeCity,
    );
  for (const period of ["all", "past"]) {
    const link = document.getElementById("discover-" + period + "-dates");
    if (link instanceof HTMLAnchorElement) {
      const params = new URLSearchParams({ period });
      if (activeCity && (selectedCity || historical))
        params.set("city", activeCity);
      link.href = "events.html?" + params;
    }
  }
  const select = document.getElementById(
    "discover-active-city",
  ) as HTMLSelectElement | null;
  if (select) {
    select.replaceChildren();
    const all = element("option", "", "全国 · 不限定城市");
    all.value = "";
    select.append(all);
    for (const city of cities) {
      const option = element("option", "", city.name);
      option.value = city.name;
      select.append(option);
    }
    if (activeCity && !selectedCity) {
      const missing = element(
        "option",
        "",
        `${activeCity}（${historical ? "历史档案" : "资料暂不可用"}）`,
      );
      missing.value = activeCity;
      select.append(missing);
    }
    select.value = activeCity ?? "";
  }
  const context = document.getElementById("discover-city-context");
  if (context)
    context.textContent = activeCity
      ? `正在查看 ${activeCity} · 仅记住你主动选择的城市`
      : "正在查看全国 · 可主动选择常看城市";
  if (context && activeCity && !chosen.length && (selectedCity || historical))
    context.append(
      " ",
      link(
        "查看城市档案",
        selectedCity
          ? cityUrl(selectedCity)
          : `city.html?${new URLSearchParams({ city: activeCity })}`,
      ),
    );
  setStatus(
    "discover-city-status",
    cities.length
      ? "按存续团体数与已收录演出数之和排列，演出含历史记录。"
      : "尚无可核实的城市入口，请在完整档案浏览或补充资料。",
  );
  for (const city of cities) {
    const item = element("li", "discover-city-item");
    const anchor = link("", cityUrl(city), "discover-city-link");
    anchor.append(
      element("span", "discover-city-name", city.name),
      element(
        "span",
        "discover-city-kind",
        city.groupCount > 0
          ? "查团体"
          : city.upcomingCount > 0
            ? "看近期演出"
            : "看历史活动",
      ),
    );
    anchor.addEventListener("click", () => {
      getPreferences().setActiveCity(city.name);
    });
    item.append(anchor);
    cityList.append(item);
  }
}

if (typeof document !== "undefined") {
  let unbind = () => {};
  const render = () => {
    unbind();
    renderDiscovery(readCatalog(), eventInput, new Date());
    unbind = bindFollowButtons();
  };
  render();
  let activeCity = getPreferences().read().activeCity;
  getPreferences().subscribe((state) => {
    if (state.activeCity !== activeCity) {
      activeCity = state.activeCity;
      render();
    }
  });
  document
    .getElementById("discover-city-preference")
    ?.addEventListener("submit", (event) => {
      event.preventDefault();
      const select = document.getElementById(
        "discover-active-city",
      ) as HTMLSelectElement;
      getPreferences().setActiveCity(select.value || null);
    });
}
