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
  const reachable = new Set();
  for (const city of cities)
    for (const g of groupsForCity(groups, city)) reachable.add(g.id);
  const selected = Object.create(null);
  function image(asset) {
    if (!asset) return null;
    if (!Object.hasOwn(images, asset.src))
      throw new Error("发现页缺少对应图片的已校验变体");
    selected[asset.src] = images[asset.src];
    return asset;
  }
  const entries = groups.map((group) => [
    group.id,
    group.name,
    group.activity.city,
  ]);
  const discover = groups.map((group, i) => {
    const shown = reachable.has(group.id);
    return [
      ...entries[i],
      group.isActive,
      group.styleLabel,
      group.styleState,
      shown ? image(group.avatar) : null,
      shown ? image(group.visual) : null,
    ];
  });
  const scope = (name, rows, media) => {
    const define = {
      ...options.define,
      __INLINE_DIRECTORY__: "true",
      __DIRECTORY_ROWS__: JSON.stringify(rows),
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
  return [scope("events", entries, {}), scope("discover", discover, selected)];
}
