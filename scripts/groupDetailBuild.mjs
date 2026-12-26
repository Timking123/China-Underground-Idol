import path from "node:path";
import { sha256 } from "./validateMedia.mjs";

// 只带单团核验指纹和断网仍能展示的字段。账号可能易主，回退只给复核帖或历史资料。
export function groupRecoveryIndex(catalog) {
  return {
    archiveDate: catalog.archiveDate,
    groups: Object.fromEntries(
      catalog.groups.map((group) => {
        const evidence = group.sources.find(
          ({ label, url }) =>
            url !== group.officialUrl &&
            (label === "近况复核" ||
              label === "收录依据" ||
              url === group.wikiUrl ||
              label === "原始清单资料来源") &&
            (!/(^|\.)weibo\.(com|cn)$/iu.test(new URL(url).hostname) ||
              /^\/(?:2\/)?detail\/\d+$/u.test(new URL(url).pathname)),
        );
        return [
          group.id,
          {
            name: group.name,
            status: group.status,
            activity: group.activity,
            source: evidence
              ? {
                  label: evidence.label,
                  url: evidence.url,
                  observedAt: evidence.observedAt,
                }
              : null,
            sha256: sha256(JSON.stringify(group)),
          },
        ];
      }),
    ),
  };
}

// 构建端和团页共用同一还原函数。完整的 32 字节按目录顺序恢复成原十六进制指纹。
function restoreRecovery(ids, { archiveDate, columns, hashes, wiki }) {
  const hex = Array.from(globalThis.atob(hashes), (c) =>
    c.charCodeAt(0).toString(16).padStart(2, "0"),
  ).join("");
  if (hex.length !== ids.length * 64) throw new Error("团档指纹长度不符");
  const groups = Object.fromEntries(
    ids.map((id, i) => {
      const row = Object.fromEntries(
        columns.map(([key, values]) => [key, values[i]]),
      );
      if (row.source?.url === null)
        row.source = {
          ...row.source,
          url: wiki + encodeURIComponent(row.name),
        };
      row.sha256 = hex.slice(i * 64, (i + 1) * 64);
      return [id, row];
    }),
  );
  return { archiveDate, groups };
}

// 同类字段放在一起供 gzip 压缩。仅在链接逐字等于已验证原文时复用团名；
// 旧名称、大小写、别名、不同转义和复核原帖全部保留，不推测缺失的来源。
function recoveryModule(catalog, ids) {
  const recovery = groupRecoveryIndex(catalog);
  const rows = ids.map((id) => recovery.groups[id]);
  const wiki = "https://chinaidols.fandom.com/zh/wiki/";
  const columns = Object.keys(rows[0] ?? {})
    .filter((key) => key !== "sha256")
    .map((key) => [
      key,
      rows.map((row) => {
        if (
          key === "source" &&
          row.source &&
          row.name.isWellFormed() &&
          row.source.url === wiki + encodeURIComponent(row.name)
        )
          return { ...row.source, url: null };
        return row[key];
      }),
    ]);
  const hashes = Buffer.from(
    rows.map((row) => row.sha256).join(""),
    "hex",
  ).toString("base64");
  const data = JSON.stringify({
    archiveDate: recovery.archiveDate,
    columns,
    hashes,
    wiki,
  });
  if (
    JSON.stringify(restoreRecovery(ids, JSON.parse(data))) !==
    JSON.stringify(recovery)
  )
    throw new Error("团档回退资料无法无损还原");
  return `export default (${restoreRecovery.toString()})(__PREFERENCE_INDEX__.group,${data});`;
}

function select(index, keys) {
  return Object.fromEntries(
    Object.entries(index).filter(([key]) => keys.has(key)),
  );
}

// 仅消费完整目录。空城市、没有绑定 ID 的同名出演者均不能改变关联规则。
export function groupDetailOptions(options, catalog, dataset, calendar) {
  if (
    !calendar ||
    !options.plugins.includes(calendar) ||
    !options.entryPoints.group
  )
    throw new Error("团档投影缺少已核验的日历或详情入口");
  const groupIds = catalog.groups.map((group) => group.id);
  const ids = new Set(groupIds);
  const preferences = JSON.parse(options.define.__PREFERENCE_INDEX__);
  if (
    ids.size !== groupIds.length ||
    JSON.stringify(groupIds) !== JSON.stringify(preferences.group)
  )
    throw new Error("团档回退资料与关注目录不一致");
  const eventIds = new Set(
    dataset.events
      .filter((event) => event.performers.some((p) => ids.has(p.groupId)))
      .map((event) => event.id),
  );
  const sources = new Set(
    catalog.groups
      .map((group) => (group.visual ?? group.avatar)?.src)
      .filter(Boolean),
  );
  const images = select(JSON.parse(options.define.__IMAGE_INDEX__), sources);
  if (Object.keys(images).length !== sources.size)
    throw new Error("团档资料图缺少已核验的变体");
  const define = {
    ...options.define,
    __IMAGE_INDEX__: JSON.stringify(images),
    __EVENT_CHANGE_SUMMARIES__: JSON.stringify(
      select(JSON.parse(options.define.__EVENT_CHANGE_SUMMARIES__), eventIds),
    ),
  };
  const recovery = recoveryModule(catalog, preferences.group);
  const original = JSON.stringify(dataset);
  const expected = Object.entries(define);
  const plugin = {
    name: "group-detail",
    setup(builder) {
      // 沿用同版四源插件的完整读取、路径和版本核对，只投影它校验后交回的 JSON。
      calendar.setup({
        ...builder,
        onLoad(filter, load) {
          builder.onLoad(filter, async (args) => {
            const result = await load(args);
            const name = path.basename(args.path);
            if (
              name !== "events.v1.json" &&
              name !== "event-verifications.v1.json"
            )
              return result;
            const data = JSON.parse(result.contents);
            if (name === "events.v1.json") {
              if (JSON.stringify(data) !== original)
                throw new Error("团档演出与完整主档不一致");
              data.events = data.events.filter((event) =>
                eventIds.has(event.id),
              );
            } else {
              data.records = data.records.filter((record) =>
                eventIds.has(record.eventId),
              );
            }
            return { ...result, contents: JSON.stringify(data) };
          });
        },
      });
      builder.onStart(() => {
        const current = builder.initialOptions.define;
        if (!current || expected.some(([key, value]) => current[key] !== value))
          throw new Error("团档构建索引在打包前被替换");
      });
      // 直接使用同一份已验证的完整目录，不重新打开磁盘上的临时回退索引。
      builder.onResolve(
        { filter: /^\.\.\/\.\.\/\.build\/group-recovery\.json$/ },
        () => ({ path: "recovery", namespace: "group-detail" }),
      );
      builder.onLoad({ filter: /.*/, namespace: "group-detail" }, () => ({
        loader: "js",
        contents: recovery,
      }));
    },
  };
  return {
    ...options,
    entryPoints: { group: options.entryPoints.group },
    define,
    plugins: options.plugins.map((item) => (item === calendar ? plugin : item)),
  };
}
