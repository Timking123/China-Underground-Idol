import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// 直接运行发现页的选择器，覆盖全国及每个实际活动地。不可根据某日的当前推荐写死团号。
async function selectors() {
  const result = await build({
    stdin: {
      contents:
        'export { groupsForCity } from "./discover/model.ts";export { normalizeRegionName } from "./catalog/model.ts";',
      resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

/** 使用同一次通过校验的目录、偏好和媒体清单。其他页面和编辑台仍读完整档案。 */
export async function directoryOptions(options, catalog) {
  const { groups } = catalog;
  const preferences = JSON.parse(options.define.__PREFERENCE_INDEX__);
  const images = JSON.parse(options.define.__IMAGE_INDEX__);
  if (
    options.define.__PUBLISHED_PREFERENCES__ !== "true" ||
    preferences.group.length !== groups.length ||
    groups.some((g, i) => g.id !== preferences.group[i]) ||
    new Set(preferences.group).size !== groups.length
  ) {
    throw new Error("速查索引与关注目录不一致");
  }
  const { groupsForCity, normalizeRegionName } = await selectors();
  const cities = new Set([null]);
  for (const g of groups)
    if (g.activity.city) cities.add(normalizeRegionName(g.activity.city));
  // 同一团可能在全国列表作次卡，又在某个城市作主卡，两个位置的需求要取并集。
  const leads = new Set();
  const compact = new Set();
  for (const city of cities) {
    const [first, ...others] = groupsForCity(groups, city);
    if (first) leads.add(first.id);
    for (const g of others) compact.add(g.id);
  }
  const selected = Object.create(null);
  function image(asset, used) {
    if (!asset) return null;
    if (!Object.hasOwn(images, asset.src))
      throw new Error("发现页缺少对应图片的已校验变体");
    // 原可见团体的两种图片仍逐一核对，只下发实际展示的变体。
    if (!used) return null;
    selected[asset.src] = images[asset.src];
    return asset;
  }
  const entries = groups.map((group) => [
    group.id,
    group.name,
    group.activity.city,
  ]);
  const discover = groups.map((group, i) => {
    // 保留所有档案 ID 供演出和关注关联，单团身份与存续标记分别传递。
    const base = [...entries[i], [group.isActive, group.status]];
    const lead = leads.has(group.id);
    const small = compact.has(group.id);
    if (!lead && !small) return base;
    const avatar = image(group.avatar, small || !group.visual);
    const visual = image(group.visual, lead);
    return lead
      ? [
          ...base,
          group.styleLabel,
          group.profileInfo?.styleBasis === "official"
            ? "official"
            : group.styleState,
          avatar,
          visual,
        ]
      : [...base, avatar];
  });
  // 历史团也可能已被关注。「我的」按同版完整团号保留团体行所需的展示字段。
  const favorites = groups.map(({ status, avatar }, i) => [
    ...entries[i],
    status,
    avatar ? [avatar.src, avatar.alt] : null,
  ]);
  // 目录、城市与「我的」只有小头像，不需要团体形象照或演出海报的变体表。
  const avatars = Object.create(null);
  for (const { avatar } of groups) {
    if (!avatar) continue;
    if (!Object.hasOwn(images, avatar.src))
      throw new Error("团体头像缺少对应图片的已校验变体");
    avatars[avatar.src] = images[avatar.src];
  }
  const scope = (name, rows, media) => {
    const define = {
      ...options.define,
      ...(rows
        ? {
            __INLINE_DIRECTORY__: "true",
            __DIRECTORY_ROWS__: JSON.stringify(rows),
          }
        : {}),
      __IMAGE_INDEX__: JSON.stringify(media),
    };
    const expected = Object.entries(define);
    const guard = {
      name: "check-" + name + "-directory",
      setup(builder) {
        builder.onStart(() => {
          const actual = builder.initialOptions.define;
          if (!actual || expected.some(([key, value]) => actual[key] !== value))
            throw new Error("打包时速查索引已被替换");
        });
      },
    };
    return {
      ...options,
      entryPoints: { [name]: options.entryPoints[name] },
      define,
      plugins: [...options.plugins, guard],
    };
  };
  return [
    scope("events", entries, {}),
    scope("discover", discover, selected),
    scope("groups", null, avatars),
    scope("favorites", favorites, avatars),
    scope("city", null, avatars),
  ];
}
