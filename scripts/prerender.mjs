import { createHash } from "node:crypto";
import { recoverySource } from "./groupDetailBuild.mjs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mapDetailWriter } from "./mapDetailBuild.mjs";
import {
  archiveCounts,
  buildGroupCatalog,
  isGroupArchive,
  readDisplayMap,
} from "./groupCatalog.mjs";
import { readEventAssets } from "./eventAssets.mjs";
import { validateMedia } from "./validateMedia.mjs";
import { readJson, writePublicFile } from "./mediaFiles.mjs";
import {
  readVerification,
  verificationSection,
} from "./prerenderVerification.mjs";

import { escapeHtml, timeHtml } from "./prerenderFormat.mjs";
export { escapeHtml } from "./prerenderFormat.mjs";

// 浏览器可能在切换前取得 HTML、切换后才取得旧版样式。低优先级基础样式保持正文与键盘入口可读。
// 标记固定且不插入运营数据。入口页持有同一段静态副本，样式契约测试逐一核对。
export const readingFallback = `<style data-reading>@layer reading{:root{color-scheme:dark;--canvas:#0b0c0e;--surface-1:#101114;--surface-2:#17181c;--surface-3:#1d1f24;--text:#ece8e7;--text-soft:#c4bdbc;--muted:#938c8f;--dim:#9a9295;--accent:#e24343;--accent-hot:#ff6464;--accent-soft:#e2434324;--line-soft:#ffffff0e;--line:#ffffff17;--line-strong:#ffffff29;--focus:#ff9292;--radius-xs:4px;--radius-sm:8px;--radius-md:12px;--radius-pill:999px;--font-mono:monospace;--font-display:sans-serif;--font-body:sans-serif}*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;color:var(--text);background:var(--canvas);font-family:var(--font-body)}button,input,a{font:inherit}button,a{color:inherit}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}.skip-link{position:fixed;z-index:100;top:8px;left:8px;background:var(--surface-3);transform:translateY(-150%)}.skip-link:focus{transform:none}:focus-visible{outline:2px solid var(--focus);outline-offset:3px}}</style>`;

function external(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      !/[\s\\]/.test(url)
      ? url
      : null;
  } catch {
    return null;
  }
}
function anchor(label, href) {
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}
function sourceLink(label, url) {
  return external(url)
    ? `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${escapeHtml(label)}</a>`
    : escapeHtml(label);
}
function facts(entries) {
  return `<dl>${entries.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${value && typeof value === "object" && "dateTime" in value ? timeHtml(value.dateTime) : escapeHtml(value || "尚未收录")}</dd>`).join("")}</dl>`;
}
function sources(items) {
  return `<section><h2>资料来源</h2><details><summary>查看 ${items.length} 条来源与观察时间</summary><ul>${items.map((source) => `<li>${sourceLink(source.label, source.url)}<p>${source.observedAt ? `观察于 ${timeHtml(source.observedAt)}` : "观察日期尚未收录"}${source.publisher ? ` · ${escapeHtml(source.publisher)}` : ""}</p>${source.note ? `<p>${escapeHtml(source.note)}</p>` : ""}</li>`).join("")}</ul></details></section>`;
}
function media(image, manifest) {
  if (!image) return "";
  const entry = manifest.images[image.src];
  // 远程图片不自动请求：避免新增跟踪请求及脆弱的跨站依赖。
  if (!entry)
    return image.src.startsWith("assets/")
      ? (() => {
          throw new Error(`图片缺少变体：${image.src}`);
        })()
      : "";
  const variant =
    entry.variants.find((item) => item.width >= 640) ?? entry.variants.at(-1);
  return `<figure><img src="../${escapeHtml(variant.src)}" srcset="${entry.variants.map((item) => `../${escapeHtml(item.src)} ${item.width}w`).join(", ")}" sizes="(max-width: 760px) calc(100vw - 48px), 480px" width="${entry.width}" height="${entry.height}" alt="${escapeHtml(image.alt)}" decoding="async" fetchpriority="high"><figcaption>${escapeHtml(image.label || "已收录活动海报")}${image.sourceUrl ? ` · ${sourceLink("图片来源", image.sourceUrl)}` : ""} · ${anchor("查看原图", `../${image.src}`)}</figcaption></figure>`;
}
const statusLabels = {
  scheduled: "计划举行，出发前请核对官宣",
  unconfirmed: "安排尚未核实",
  postponed: "已延期，请核对新日期",
  cancelled: "已取消",
};

function documentHtml({
  title,
  description,
  relative,
  body,
  image,
  manifest,
  baseUrl,
}) {
  const canonical = new URL(relative, baseUrl).href;
  const entry = image && manifest.images[image.src];
  const shareImage = entry?.variants.at(-1);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}"><link rel="canonical" href="${escapeHtml(canonical)}"><meta property="og:type" content="article"><meta property="og:locale" content="zh_CN"><meta property="og:site_name" content="地下偶像资料档案"><meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:url" content="${escapeHtml(canonical)}"><meta name="twitter:card" content="${shareImage ? "summary_large_image" : "summary"}">${shareImage ? `<meta property="og:image" content="${escapeHtml(new URL(shareImage.src, baseUrl).href)}"><meta property="og:image:width" content="${shareImage.width}"><meta property="og:image:height" content="${shareImage.height}"><meta property="og:image:alt" content="${escapeHtml(image.alt)}">` : ""}<link rel="icon" href="data:,">${readingFallback}<link rel="stylesheet" href="../styles/site.css?v=base3"><link rel="stylesheet" href="../assets/prerender.css"></head><body class="prerender-page"><a class="skip-link" href="#main">跳至正文</a><div class="prerender-shell"><nav class="site-nav" aria-label="主导航"><a href="../discover.html">发现</a><a href="../events.html">演出</a><a href="../groups.html">团体</a><a href="../favorites.html">我的</a><details class="site-more"><summary>更多</summary><div class="site-more-panel"><a href="../city.html">城市</a><a href="../geography.html">全国地图</a><a href="../index.html">风格图</a><a href="../guide.html">观演指南</a><a href="../subscriptions.html">日历订阅</a><a href="../updates.html">更新动态</a><a href="../contribute.html">投稿纠错</a><a href="../about.html">关于本站</a></div></details></nav><main id="main">${body}</main><footer><p>独立公益资料整理 · 非官方档案</p>${anchor("投稿纠错", "../contribute.html")} · ${anchor("关于资料口径", "../about.html")} · ${anchor("更新动态", "../updates.html")}<p><a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">粤ICP备2026186202号-2</a></p></footer></div><script src="../assets/metrics.js" defer></script></body></html>\n`;
}

function correction(kind, id, field, label) {
  return anchor(
    label,
    "../contribute.html?" + new URLSearchParams({ kind, id, field }),
  );
}
function eventSummary(event, verification) {
  const evidence = verification?.record?.(event.id);
  const changes = evidence?.changes || [];
  const source = verification?.preferredSource?.(event) ?? event.sources[0];
  const last = changes.length
    ? changes.reduce((a, b) =>
        Date.parse(b.observedAt) > Date.parse(a.observedAt) ? b : a,
      )
    : null;
  const display = (value) =>
    escapeHtml(
      (last?.field === "status" && Object.hasOwn(statusLabels, value)
        ? statusLabels[value]
        : value) || "尚未收录",
    );
  const summary = verification?.changes?.get(event.id);
  const update =
    summary && !summary.withdrawn
      ? `<aside><p class="prerender-kicker">变更 · 第 ${summary.sequence} 版 · ${timeHtml(summary.recordedAt)}</p><ul>${summary.messages.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul></aside>`
      : last
        ? `<p class="prerender-kicker">${escapeHtml(verification.fieldLabels[last.field])}变更 · ${display(last.previous)} → ${display(last.current)} · ${sourceLink("查看依据", last.sourceUrl)}</p>`
        : "";
  const headline = evidence?.verifiedAt
    ? "原文核验 · " +
      escapeHtml(verification.labels[evidence.outcome]) +
      " · " +
      timeHtml(evidence.verifiedAt)
    : "尚待核实";
  return (
    update +
    "<p>" +
    headline +
    (source
      ? " · " +
        sourceLink(
          (["official", "organizer"].includes(source.kind)
            ? "查看官宣"
            : "查看来源") + " ↗",
          source.url,
        )
      : "") +
    "</p>"
  );
}

/** 列表保留同源简介及依据入口，完整证据与大图留在单团档案。 */
export function catalogPageData(catalog) {
  return {
    ...catalog,
    groups: catalog.groups.map((group) => ({
      ...group,
      sources: group.profileInfo ? listSources(group) : [],
      styleNote: "",
      visual: null,
    })),
  };
}

function listSources(group) {
  const reference = recoverySource(group);
  return reference ? [reference] : [];
}

function staticMapLink(group) {
  return anchor(
    isGroupArchive(group) ? "在风格图中定位" : "在风格图机构区定位",
    `../index.html?group=${encodeURIComponent(group.id)}`,
  );
}

export function renderGroup(group, catalog, dataset, manifest, baseUrl) {
  const info = group.profileInfo;
  const inclusion = group.sources.find((s) => s.label === "收录依据");
  const style =
    info?.styleBasis === "official"
      ? "团体自述 · " + group.styleLabel
      : info?.styleBasis === "editorial"
        ? "编辑分类 · " + group.styleLabel
        : group.styleLabel;
  const references = [
    info?.website && sourceLink("团体官网", info.website),
    info?.styleUrl && sourceLink("风格依据", info.styleUrl),
  ]
    .filter(Boolean)
    .join(" · ");
  const image = group.visual ?? group.avatar;
  const related = dataset.events.filter((event) =>
    event.performers.some((performer) => performer.groupId === group.id),
  );
  const single = isGroupArchive(group);
  const kind = single ? "团体档案" : group.status + "档案";
  const description = `${group.name}的${kind}：${group.activity.city || "活动城市尚未收录"}，${group.status}。${group.styleLabel || "风格尚未核实"}。收录公开来源与相关演出。`;
  const body = `<header><p class="prerender-kicker">${escapeHtml(kind)} · ${escapeHtml(group.id)}</p><h1>${escapeHtml(group.name)}</h1><p>${escapeHtml(group.handle)}</p><p>${anchor("返回档案列表", single ? "../groups.html" : "../groups.html?status=all")} · ${anchor("打开交互档案与关注", `../group.html?group=${group.id}`)} · ${staticMapLink(group)} · ${correction("group", group.id, "name", "补充档案资料")}</p></header><div class="prerender-lead">${media(image, manifest)}<section><h2>基本资料</h2>${facts(
    [
      ["档案状态", group.status],
      ...(!single
        ? [
            [
              "统计说明",
              "保留账号历史。所列地区和粉丝数属于账号记录，不计入单团统计。",
            ],
          ]
        : []),
      ...(info?.intro ? [["团体简介", info.intro]] : []),
      ...(info?.observedAt
        ? [["资料核对时间", { dateTime: info.observedAt }]]
        : []),
      [
        single ? "成立地区" : "历史成立地区",
        [group.founding.province, group.founding.city]
          .filter(Boolean)
          .join(" · "),
      ],
      [
        single ? "活动地区" : "账号关联地区",
        [group.activity.province, group.activity.city]
          .filter(Boolean)
          .join(" · "),
      ],
      [single ? "风格" : "历史风格资料", style],
      ["其他名称", group.aliases.join("、")],
      ["标签", group.tags.join("、")],
      inclusion
        ? ["本次收录依据核对时间", { dateTime: inclusion.observedAt }]
        : ["历史基线", { dateTime: catalog.archiveDate }],
    ],
  )}<p>${escapeHtml(group.styleNote)}</p>${references ? `<p>${references}</p>` : ""}${group.followers ? `<p>公开关注数：${escapeHtml(group.followers.display)} · 观察日期 ${timeHtml(group.followers.observedAt)}</p>` : ""}<p>${group.officialUrl ? sourceLink("公开官号", group.officialUrl) : "公开官号尚未收录"}${group.wikiUrl ? ` · ${sourceLink("百科资料", group.wikiUrl)}` : ""}</p></section></div><section><h2>已收录相关活动</h2><p>以下包含历史日期；日期已过不代表活动已举办。资料覆盖不完整，出发前核对官宣。</p>${related.length ? `<ul>${related.map((event) => `<li>${anchor(event.title, `../events/${event.id}.html`)}<p>${timeHtml(event.date)} · ${escapeHtml(event.city || "城市尚未核实")} · ${escapeHtml(statusLabels[event.status])}</p></li>`).join("")}</ul>` : "<p>尚未收录可关联的活动。</p>"}</section>${sources(group.sources)}`;
  return documentHtml({
    title: `${group.name} · ${kind}`,
    description,
    relative: `groups/${group.id}.html`,
    body,
    image,
    manifest,
    baseUrl,
  });
}

export function renderEvent(event, dataset, manifest, baseUrl, verification) {
  const description = `${event.title}，${event.date}，${event.city || "城市尚未核实"}，${event.venue || "场地尚未核实"}。${statusLabels[event.status]}。`;
  // 静态页不写本机清单。跳至准确场次后由交互页按当前时刻和版本决定能否加入。
  const time = event.startsAt ?? event.endsAt;
  const cutoff = time
    ? Date.parse(event.date + "T" + time + ":00+08:00")
    : Date.parse(event.date + "T00:00:00+08:00") + 86400000;
  const action =
    event.status === "scheduled" && cutoff > Date.parse(dataset.updatedAt)
      ? "查看本场，核对能否加入「准备去」"
      : "返回演出列表";
  const body = `<header><p class="prerender-kicker">演出档案 · ${escapeHtml(event.date)}</p><h1>${escapeHtml(event.title)}</h1><p>${escapeHtml(statusLabels[event.status])}</p>${eventSummary(event, verification)}<p>${anchor(action, `../events.html?period=all#${event.id}`)} · ${correction("event", event.id, "startsAt", "更正时间")} · ${correction("event", event.id, "venue", "更正场馆")}</p></header><div class="prerender-lead">${media(event.poster, manifest)}<section><h2>演出安排</h2>${facts(
    [
      [
        "日期",
        verification?.field(event, "date") ?? `${event.date}（尚未核实）`,
      ],
      [
        "地区",
        [event.province, event.city].filter(Boolean).join(" · ") || "尚未核实",
      ],
      [
        "场地",
        verification?.field(event, "venue") ?? event.venue ?? "尚未核实",
      ],
      [
        "地址",
        verification?.field(event, "address") ?? event.address ?? "尚未核实",
      ],
      [
        "入场",
        verification?.field(event, "opensAt") ?? event.opensAt ?? "尚未核实",
      ],
      [
        "开演",
        verification?.field(event, "startsAt") ?? event.startsAt ?? "尚未核实",
      ],
      [
        "结束",
        verification?.field(event, "endsAt") ?? event.endsAt ?? "尚未核实",
      ],
      ["资料更新", { dateTime: dataset.updatedAt }],
    ],
  )}<p>以上均为北京时间。日期已过不代表活动已举办。单团上台和特典时间请核对本场原文。</p></section></div><section><h2>已收录出演者</h2><ul>${event.performers.map((performer) => `<li>${performer.groupId ? anchor(performer.name, `../groups/${performer.groupId}.html`) : escapeHtml(performer.name)}</li>`).join("")}</ul><p>${event.performers.length ? "仅展示资料中可核对的部分阵容。" : "尚未收录可核对的出演阵容。"} ${correction("event", event.id, "performers", "补充阵容")}</p></section><section><h2>活动说明</h2><p class="prerender-notes">${escapeHtml(event.notes || "尚未收录补充说明。")}</p></section>${sources(event.sources)}`;
  return documentHtml({
    title: `${event.title} · ${event.date}演出档案`,
    description,
    relative: `events/${event.id}.html`,
    body:
      body +
      verificationSection(event, verification) +
      `<section><h2>出发之前</h2><p>请向本场主办确认分厅、入场资格、摄影和无障碍入口。${anchor("排队与拍摄", "../guide.html#etiquette")} · ${anchor("特典与交流", "../guide.html#connection")} · ${anchor("未成年人观演", "../guide.html#help")}</p></section>`,
    image: event.poster,
    manifest,
    baseUrl,
  });
}

/** 既有外链保持可读，撤下后不再提供原场时间、旧地址、地图或购票入口。 */
export function withdrawnPage(id, summary, manifest, baseUrl) {
  if (
    !/^e-[a-z0-9][a-z0-9_-]{0,95}$/u.test(id) ||
    !summary.withdrawn ||
    !Number.isSafeInteger(summary.sequence)
  )
    throw Error("撤下记录无效");
  return documentHtml({
    title: "该场资料已撤下 · 地下偶像资料档案",
    description:
      "此页保留原场次链接。资料撤下不代表主办取消演出，请核对最新公告。",
    relative: `events/${id}.html`,
    body: `<header><p class="prerender-kicker">演出档案 · 第 ${summary.sequence} 版</p><h1>本场资料已撤下</h1><p>记录于 ${timeHtml(summary.recordedAt)}。撤下资料不代表整场演出已经取消，请以主办方最新公告为准。</p><p>${anchor("查看更新记录", "../updates.html")} · ${anchor("查看已收录演出", "../events.html")}</p></header>`,
    image: null,
    manifest,
    baseUrl,
  });
}
/** 仅写 outputRoot 内的精确文件；旧 HTML 与脚本均不修改。 */
export async function generatePrerender(
  root,
  {
    outputRoot = root,
    baseUrl = "https://chikaidol.cn/",
    archive,
    includeEventCalendar = false,
  } = {},
) {
  if (!external(baseUrl) || new URL(baseUrl).search || new URL(baseUrl).hash)
    throw new Error("规范站点地址必须为无查询与锚点的 HTTP(S) 地址");
  baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const [catalog, { dataset }, { manifest }] = await Promise.all([
    buildGroupCatalog(root),
    readEventAssets(root),
    validateMedia(root),
  ]);
  const mapArchive = archive ?? (await readDisplayMap(root, "archive"));
  const mapDetail = await mapDetailWriter(mapArchive);
  const verification = await readVerification(root, dataset.events);
  const updates = await readJson(root, "data/updates.v1.json");
  const changes = verification.summaries(updates);
  const eventCalendar = includeEventCalendar
    ? await verification.calendarPlugin(dataset, updates)
    : undefined;
  verification.changes = changes;
  const active = new Set(dataset.events.map((e) => e.id));
  for (const [id, summary] of changes) {
    if (active.has(id) === summary.withdrawn)
      throw Error("修订与场次状态不一致 " + id);
  }
  await mkdir(outputRoot, { recursive: true });
  const files = [];
  const write = async (relative, value) => {
    await writePublicFile(outputRoot, relative, value);
    files.push(relative);
  };
  for (const group of catalog.groups) {
    await write(
      `groups/${group.id}.html`,
      renderGroup(group, catalog, dataset, manifest, baseUrl),
    );
    await write(
      `assets/page-data/groups/${group.id}.json`,
      JSON.stringify({
        schemaVersion: "idol-group-page-v1",
        mapDetail: mapDetail(group.id),
        catalog: { ...catalog, groups: [group] },
        events: {
          ...dataset,
          events: dataset.events.filter((event) =>
            event.performers.some(
              (performer) => performer.groupId === group.id,
            ),
          ),
        },
      }),
    );
  }
  for (const event of dataset.events)
    await write(
      `events/${event.id}.html`,
      renderEvent(event, dataset, manifest, baseUrl, verification),
    );
  for (const [id, summary] of changes) {
    if (summary.withdrawn)
      await write(
        `events/${id}.html`,
        withdrawnPage(id, summary, manifest, baseUrl),
      );
  }
  // 导航资格来自同一份已校验主档。只把有效记录与证据版本投影到已有的公开索引。
  const venueEvidence = Object.fromEntries(
    dataset.events
      .filter((event) => verification.navigation(event))
      .map((event) => [
        event.id,
        createHash("sha256")
          .update(JSON.stringify(verification.record(event.id)))
          .digest("hex"),
      ]),
  );
  const venueIndex = Object.entries(venueEvidence)
    .map(([id, hash]) => id + "." + hash)
    .join(",");
  const counts = archiveCounts(catalog.groups);
  for (const [kind, label, entries] of [
    [
      "groups",
      "团体与账号静态索引",
      catalog.groups.map((group) => [
        group.id,
        isGroupArchive(group) ? group.name : group.name + " · " + group.status,
        staticMapLink(group),
      ]),
    ],
    [
      "events",
      "演出静态索引",
      dataset.events.map((event) => [
        event.id,
        `${event.date} · ${event.title}`,
      ]),
    ],
  ]) {
    await write(
      `${kind}/index.html`,
      documentHtml({
        title: `${label} · 地下偶像资料档案`,
        description: `全部已收录${kind === "groups" ? "团体与账号" : "演出"}的独立档案链接；资料覆盖不完整。`,
        relative: `${kind}/index.html`,
        body: `<header><p class="prerender-kicker">资料目录</p><h1>${label}</h1><p>共 ${entries.length} 条已收录档案，${kind === "groups" ? `其中 ${counts.groups} 份团体档案（${counts.active} 份标记存续），${counts.accounts} 份账号档案。` : ""}收录不代表实时核验或完整覆盖。</p></header><ul${kind === "events" ? ' data-verified-venues="v1:' + escapeHtml(venueIndex) + '"' : ""}>${entries.map(([id, name, locate]) => `<li>${anchor(name, `${id}.html`)}${locate ? " · " + locate : ""}</li>`).join("")}</ul>`,
        image: null,
        manifest,
        baseUrl,
      }),
    );
  }
  await write(
    "assets/page-data/catalog.json",
    JSON.stringify(catalogPageData(catalog)),
  );
  await write(
    "assets/prerender.css",
    await readFile(
      new URL("../src/media/prerender.css", import.meta.url),
      "utf8",
    ),
  );
  return {
    files: files.sort(),
    venueEvidence,
    eventCalendar,
    summaries: Object.fromEntries(
      [...changes].filter(([, entry]) => !entry.withdrawn),
    ),
    counts: { groups: catalog.groups.length, events: dataset.events.length },
  };
}
if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
)
  console.log(
    await generatePrerender(path.resolve(process.argv[2] ?? "."), {
      outputRoot: path.resolve(
        process.argv[3] ?? "reports/city-upgrade-c/generated",
      ),
    }),
  );
