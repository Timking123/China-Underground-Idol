import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, safePath } from "./mediaFiles.mjs";
import { escapeHtml, timeHtml } from "./prerenderFormat.mjs";

/** 使用 A 的唯一验证模型；核验快照与主档失配时终止构建。 */
export async function readVerification(root, events) {
  const result = await build({
    stdin: {
      contents:
        'export * from "./verification.ts"; export { preferredEventSource } from "./facts.ts"; export { eventRevisionSummaries, projectPageCalendar } from "./revisions.ts";',
      resolveDir: fileURLToPath(new URL("../src/events/", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const model = await import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
  const input = await readJson(root, "data/event-verifications.v1.json");
  const validation = model.validateEventVerificationDataset(input, events);
  if (!validation.valid)
    throw new Error(`静态页核验层无效：${JSON.stringify(validation.errors)}`);
  const field = (event, key) =>
    model.eventFieldLabel(
      event,
      model.getEventVerification(validation.data, event.id),
      key,
    );
  return {
    summaries: (raw) => model.eventRevisionSummaries(raw),
    async calendarPlugin(dataset, updates) {
      const state = await readJson(root, "data/feed-state.v1.json");
      const { validateFeedLedger } =
        await import("./generateSubscriptions.mjs");
      validateFeedLedger(state, updates);
      const page = model.projectPageCalendar(dataset.events, updates, state);
      // 只在构建进程保留四源原件。生成摘要后即使同 ID、同时间的文件被替换也拒绝打包。
      const inputs = new Map([
        ["events.v1.json", JSON.stringify(dataset)],
        ["event-verifications.v1.json", JSON.stringify(input)],
        ["updates.v1.json", JSON.stringify(updates)],
        ["feed-state.v1.json", JSON.stringify(state)],
      ]);
      const packed = JSON.stringify(page);
      // 由同一份核验快照生成两个时间标签。图谱只在原定时段内展示已收录的结束时刻。
      const timeLabels = (events, key) => {
        const labels = Object.fromEntries(
          events.map((event) => [event.id, field(event, key)]),
        );
        return JSON.stringify(JSON.stringify(labels));
      };
      const startLabels = timeLabels(dataset.events, "startsAt");
      const endLabels = timeLabels(
        dataset.events.filter((event) => event.endsAt),
        "endsAt",
      );
      return {
        name: "verified-event-calendar",
        setup(builder) {
          // 每次构建单独绑定四源摘要，避免修改团档、发现和全站入口共用的基础配置。
          builder.initialOptions.define = {
            ...builder.initialOptions.define,
            __PUBLISHED_EVENT_CALENDAR__: "true",
            __EVENT_CALENDAR__: packed,
            __MAP_START_LABELS__: startLabels,
            __MAP_END_LABELS__: endLabels,
          };
          builder.onStart(() => {
            if (
              builder.initialOptions.define?.__PUBLISHED_EVENT_CALENDAR__ !==
                "true" ||
              builder.initialOptions.define.__EVENT_CALENDAR__ !== packed ||
              builder.initialOptions.define.__MAP_START_LABELS__ !==
                startLabels ||
              builder.initialOptions.define.__MAP_END_LABELS__ !== endLabels
            )
              throw new Error("演出日历摘要在打包前被替换");
          });
          builder.onLoad(
            {
              filter:
                /[\\/]data[\\/](events|event-verifications|updates|feed-state)\.v1\.json$/,
            },
            async (args) => {
              const name = path.basename(args.path);
              // 校验后直接交给打包器本次读取的原始字节，避免二次打开文件或改写其他入口的 JSON。
              const contents = await readFile(
                await safePath(root, "data/" + name),
                "utf8",
              );
              if (
                path.resolve(root, "data", name) !== args.path ||
                JSON.stringify(JSON.parse(contents)) !== inputs.get(name)
              )
                throw new Error("演出日历输入与校验版本不一致：" + name);
              return { loader: "json", contents };
            },
          );
        },
      };
    },
    preferredSource: model.preferredEventSource,
    record: (id) => model.getEventVerification(validation.data, id),
    field,
    navigation: (event) =>
      model.buildVenueNavigationUrl(
        event,
        model.getEventVerification(validation.data, event.id),
      ),
    labels: model.VERIFICATION_LABELS,
    roles: model.SOURCE_ROLE_LABELS,
    fieldLabels: model.VERIFICATION_FIELD_LABELS,
  };
}

export function verificationSection(event, verification) {
  const record = verification?.record(event.id);
  if (!record)
    return "<section><h2>资料核验</h2><p>尚未收录本活动的核验记录；原始资料不代表当前安排已确认。</p></section>";
  const e = escapeHtml;
  const navigation = verification.navigation(event);
  return `<section><h2>资料核验</h2><p>${e(verification.labels[record.outcome])} · 最近尝试 ${timeHtml(record.checkedAt)}</p><p>成功核验时间：${record.verifiedAt ? timeHtml(record.verifiedAt) : "尚无成功核验"}</p><p>${e(record.summary)}</p>${navigation ? `<p><a href="${e(navigation)}" rel="noopener noreferrer">打开已核验场馆导航</a></p>` : "<p>地址未满足可靠导航条件，请核对官宣。</p>"}<details><summary>查看 ${record.evidence.length} 条核验依据与字段变化</summary><ul>${record.evidence.map((item) => `<li><a href="${e(item.url)}" rel="noopener noreferrer">${e(item.publisher)} · ${e(verification.roles[item.role])}</a><p>${timeHtml(item.observedAt)} · ${e({ read: "已回读", unavailable: "无法读取", insufficient: "信息不足" }[item.result])}</p><p>${e(item.note)}</p></li>`).join("")}</ul>${record.changes.length ? `<h3>可追溯字段变化</h3><ul>${record.changes.map((item) => `<li>${e(verification.fieldLabels[item.field])}：${e(item.previous ?? "尚未收录")} → ${e(item.current ?? "尚未收录")}<p>${timeHtml(item.observedAt)} · ${e(item.reason)}</p><a href="${e(item.sourceUrl)}">变化来源</a></li>`).join("")}</ul>` : "<p>未记录可证明的字段变化。</p>"}</details></section>`;
}
