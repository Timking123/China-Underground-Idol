import path from "node:path";
import { sha256 } from "./validateMedia.mjs";

// 新浪媒体主页会随账号更名和换代一起变化。恢复入口只指向帖子、团体条目和具体视频。
function isAccountPage(url) {
  const { hostname, pathname } = new URL(url);
  if (/(^|\.)weibo\.(com|cn)$/iu.test(hostname))
    return !/^\/(?:2\/)?detail\/\d+$/u.test(pathname);
  return (
    (/(^|\.)sina\.cn$/iu.test(hostname) &&
      /^\/media(?:\/|$)/u.test(pathname)) ||
    hostname === "space.bilibili.com"
  );
}

function isReferencePost(url) {
  return (
    /^https:\/\/(?:weibo\.com|m\.weibo\.cn)\/(?:2\/)?detail\/\d+$/u.test(url) ||
    /^https:\/\/www\.sina\.cn\/news\/detail\/\d+\.html$/u.test(url)
  );
}

function isReferencePage(url) {
  return (
    /^https:\/\/idol\.schoid\.cn\/idols\/[^/?#]+\/?$/u.test(url) ||
    /^https:\/\/www\.huayinjie\.com\/groups\/[a-z0-9]+\/?$/u.test(url) ||
    /^https:\/\/www\.bilibili\.com\/video\/BV[a-z0-9]+\/?$/iu.test(url)
  );
}

export function recoverySource(group) {
  const sources = group.sources.filter(
    ({ url }) => url !== group.officialUrl && !isAccountPage(url),
  );
  const original = sources.find(
    ({ label, url }) =>
      label === "近况复核" ||
      label === "收录依据" ||
      url === group.wikiUrl ||
      label === "原始清单资料来源",
  );
  if (original || group.handle === "原账号用途已变") return original;
  const records = sources.filter(
    ({ label }) => label === "相关公开记录" || label === "资料补证",
  );
  return (
    records.find(({ url }) => isReferencePost(url)) ??
    records.find(({ url }) => isReferencePage(url))
  );
}

// 只带单团核验指纹和断网仍能展示的字段。账号可能易主，回退只给复核帖或历史资料。
export function groupRecoveryIndex(catalog) {
  return {
    archiveDate: catalog.archiveDate,
    groups: Object.fromEntries(
      catalog.groups.map((group) => {
        const evidence = recoverySource(group);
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

// 构建端与团页用同一函数还原。按公开目录建立团号索引，稀疏编号、重新排序也不会串团。
function restoreRecovery(ids, { archiveDate, columns, hashes, wiki }) {
  // 保留整列长度检查，不必为此在首屏展开所有团的指纹。
  const padding = hashes.endsWith("==") ? 2 : hashes.endsWith("=") ? 1 : 0;
  if ((hashes.length / 4) * 3 - padding !== ids.length * 32)
    throw new Error("团档指纹长度不符");
  const positions = new Map();
  ids.forEach((id, i) => positions.set(id, i));
  const cache = new Map();
  function recoveryFor(id) {
    const i = positions.get(id);
    if (i === undefined) return;
    if (cache.has(id)) return cache.get(id);
    const field = ({ values, indices }) => values[indices[i]];
    const name = columns.name[i],
      label = field(columns.label);
    const row = {
      name,
      status: field(columns.status),
      activity: {
        province: field(columns.province),
        city: field(columns.city),
      },
      source:
        label === null
          ? null
          : {
              label,
              url: columns.url[i] ?? wiki + encodeURIComponent(name),
              observedAt: field(columns.observedAt),
            },
    };
    // 每三字节对应四个 Base64 字符。只解开覆盖该团 32 字节的完整编码块。
    const start = i * 32;
    const offset = start % 3;
    const encoded = hashes.slice(
      Math.floor(start / 3) * 4,
      Math.ceil((start + 32) / 3) * 4,
    );
    const bytes = globalThis.atob(encoded).slice(offset, offset + 32);
    if (bytes.length !== 32) throw new Error("团档指纹长度不符");
    row.sha256 = Array.from(bytes, (c) =>
      c.charCodeAt(0).toString(16).padStart(2, "0"),
    ).join("");
    cache.set(id, row);
    return row;
  }
  // 保留原来的可枚举目录接口。正常打开单团时无需为整份目录创建数百个属性描述符。
  let directory;
  return {
    archiveDate,
    recoveryFor,
    imageIndexFor: (id) => positions.get(id),
    get groups() {
      if (directory) return directory;
      directory = Object.create(null);
      for (const id of ids) {
        Object.defineProperty(directory, id, {
          enumerable: true,
          configurable: true,
          get() {
            const value = recoveryFor(id);
            Object.defineProperty(directory, id, {
              value,
              writable: true,
              enumerable: true,
              configurable: true,
            });
            return value;
          },
        });
      }
      return Object.setPrototypeOf(directory, Object.prototype);
    },
  };
}

// 同类字段放在一起供 gzip 压缩。仅在链接逐字等于已验证原文时复用团名；
// 旧名称、大小写、别名、不同转义和复核原帖全部保留，不推测缺失的来源。
function recoveryModule(catalog, ids) {
  const recovery = groupRecoveryIndex(catalog);
  const rows = ids.map((id) => recovery.groups[id]);
  const wiki = "https://chinaidols.fandom.com/zh/wiki/";
  // 城市、状态、来源标签和观察时间只需少量不同的标量。按列去重，读取时新建本团对象。
  function dictionary(column) {
    const values = [...new Set(column)];
    const lookup = new Map(values.map((value, index) => [value, index]));
    return { values, indices: column.map((value) => lookup.get(value)) };
  }
  const columns = {
    name: rows.map((row) => row.name),
    status: dictionary(rows.map((row) => row.status)),
    province: dictionary(rows.map((row) => row.activity.province)),
    city: dictionary(rows.map((row) => row.activity.city)),
    label: dictionary(rows.map((row) => row.source?.label ?? null)),
    url: rows.map(({ source, name }) =>
      source &&
      name.isWellFormed() &&
      source.url === wiki + encodeURIComponent(name)
        ? null
        : (source?.url ?? null),
    ),
    observedAt: dictionary(rows.map((row) => row.source?.observedAt ?? null)),
  };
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
  return `const data = ${data};
    export const names = data.columns.name;
    export default (${restoreRecovery.toString()})(__PREFERENCE_INDEX__.group,data);`;
}

// 同版团档已包含全部团名。只替换与目录逐字相同的署名，别名、未绑定和不同键序均保留原记录。
function eventModule(dataset, slots) {
  for (const event of dataset.events) {
    event.performers = event.performers.map(
      (performer) => slots.get(JSON.stringify(performer)) ?? performer,
    );
  }
  return `import { names } from "../../.build/group-recovery.json";
    const data = ${JSON.stringify(dataset)};
    for (const event of data.events) {
      event.performers = event.performers.map(p => typeof p === "number"
        ? { groupId: __PREFERENCE_INDEX__.group[p], name: names[p] } : p);
    }
    export default data;`;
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
  // 图片与回退指纹共用完整目录顺序，不从文件名猜团号。保留全部尺寸与同名图的内容标识。
  const sourceImages = JSON.parse(options.define.__IMAGE_INDEX__);
  const images = catalog.groups.map((group) => {
    const source = (group.visual ?? group.avatar)?.src;
    if (!source) return null;
    if (
      !Object.hasOwn(sourceImages, source) ||
      !Array.isArray(sourceImages[source])
    )
      throw new Error("团档资料图缺少已核验的变体");
    return sourceImages[source];
  });
  const define = {
    ...options.define,
    __IMAGE_INDEX__: JSON.stringify(images),
    __EVENT_CHANGE_SUMMARIES__: JSON.stringify(
      select(JSON.parse(options.define.__EVENT_CHANGE_SUMMARIES__), eventIds),
    ),
  };
  const recovery = recoveryModule(catalog, preferences.group);
  const slots = new Map(
    catalog.groups.map(({ id, name }, i) => [
      JSON.stringify({ groupId: id, name }),
      i,
    ]),
  );
  const original = JSON.stringify(dataset);
  const expected = Object.entries(define);
  const plugin = {
    name: "group-detail",
    setup(builder) {
      // 沿用同版四源插件的完整读取、路径和版本核对，只投影它校验后交回的 JSON。
      const groupBuilder = {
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
              return { loader: "js", contents: eventModule(data, slots) };
            }
            data.records = data.records.filter((record) =>
              eventIds.has(record.eventId),
            );
            return { ...result, contents: JSON.stringify(data) };
          });
        },
      };
      calendar.setup(groupBuilder, eventIds);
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
