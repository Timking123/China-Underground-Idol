import { build } from "esbuild";
import { compactGeographyPlugin } from "./compactGeography.mjs";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { readEventAssets } from "./eventAssets.mjs";
import { readAtlas } from "./mapAtlas.mjs";
import { projectMap, projectMapMedia } from "./mapProjection.mjs";
import { writeGroupCatalog, readDisplayMap } from "./groupCatalog.mjs";
import { entryPoints as candidates, publicFiles } from "./siteManifest.mjs";
import { writePublicArtifactManifest } from "./publicArtifacts.mjs";
import { runSiteBuild } from "./siteBuildProof.mjs";
import { directoryOptions } from "./directoryBuild.mjs";
import { groupDetailOptions } from "./groupDetailBuild.mjs";

export async function buildSite(
  root = fileURLToPath(new URL("../", import.meta.url)),
  { partial = false } = {},
) {
  const missing = [
    ...Object.values(candidates),
    ...publicFiles.filter((file) => !file.startsWith("assets/")),
    "data/follower-observations.v1.json",
    "data/follower-observations.v2.json",
  ].filter((file) => !existsSync(path.join(root, file)));
  const missingScopedFollowers = missing.includes(
    "data/follower-observations.v2.json",
  );
  if (missing.length && (!partial || missingScopedFollowers)) {
    throw new Error(
      `站点模块尚未齐全：${missing.join("、")}。${missingScopedFollowers ? "粉丝 v2 观察层不可通过 --partial 跳过。" : "仅开发中可显式使用 --partial；发布验证不能跳过模块。"}`,
    );
  }
  return runSiteBuild(root, partial, () => generateSite(root, partial));
}

async function generateSite(root, partial) {
  const entryPoints = Object.fromEntries(
    Object.entries(candidates).filter(([, file]) =>
      existsSync(path.join(root, file)),
    ),
  );
  const { dataset, localPosters } = await readEventAssets(root);
  const catalog = await writeGroupCatalog(root);
  const preferences = {
    group: catalog.groups.map((g) => g.id),
    event: dataset.events.map((e) => e.id),
    city: [
      ...new Set(
        [
          ...catalog.groups.map((g) => g.activity.city),
          ...dataset.events.map((e) => e.city),
        ].filter(Boolean),
      ),
    ],
  };
  // 生成器不访问网络、不推进业务修订；缺失生成器不能生成半套发布包。
  const { generatePrerender } = await import("./prerender.mjs");
  const { validateMedia, sha256 } = await import("./validateMedia.mjs");
  const { generateFeeds } = await import("./generateSubscriptions.mjs");
  const media = await validateMedia(root);
  // 复用已经通过来源与内容校验的小尺寸头像。图中所有节点共用一次下载。
  const atlas = await readAtlas(root, media.manifest);
  const archive = await readDisplayMap(root, "archive");
  const compactImages = Object.create(null);
  const avatarPaths = Object.create(null);
  for (const [source, image] of Object.entries(media.manifest.images)) {
    compactImages[source] = [
      image.width,
      image.height,
      image.sha256.slice(0, 20),
      ...image.variants.map((variant) => variant.width),
    ];
    if (
      !/^assets\/(?:avatars|weibo-avatars|weibo-api-avatar-candidates)\//u.test(
        source,
      )
    )
      continue;
    const variant = image.variants[0];
    if (!variant || variant.width > 96) continue;
    const bytes = await readFile(path.join(root, variant.src));
    if (bytes.length !== variant.bytes || sha256(bytes) !== variant.sha256)
      throw new Error("头像变体在构建中发生变化");
    avatarPaths[source] = variant.src;
  }
  const pages = await generatePrerender(root, {
    outputRoot: root,
    archive,
    includeEventCalendar: true,
  });
  const feeds = await generateFeeds(root, { outputRoot: root });
  const options = {
    absWorkingDir: root,
    entryPoints,
    outdir: "assets",
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    charset: "utf8",
    legalComments: "none",
    sourcemap: false,
    minify: true,
    define: {
      __PUBLISHED_PREFERENCES__: "true",
      __CITY_VERIFIED_VENUES__: JSON.stringify(pages.venueEvidence),
      __EVENT_CHANGE_SUMMARIES__: JSON.stringify(pages.summaries ?? {}),
      __MAP_REVISIONS__: JSON.stringify(archive.changes),
      __DIRECTORY_ONLY__: JSON.stringify(
        catalog.groups
          .filter((g) => !archive.groups.some((item) => item.id === g.id))
          .map((g) => g.id),
      ),
      __PREFERENCE_INDEX__: JSON.stringify(preferences),
      __IMAGE_INDEX__: JSON.stringify(compactImages),
      __AVATAR_PATHS__: JSON.stringify(avatarPaths),
      __MAP_MEDIA__: JSON.stringify(
        projectMapMedia(media.manifest.images, avatarPaths, atlas),
      ),
      __MAP_ATLAS__: JSON.stringify(atlas),
      __MAP_PREVIEW__: JSON.stringify(
        JSON.stringify(projectMap(archive, media.manifest)),
      ),
      __PUBLIC_METRICS_PAGES__: JSON.stringify(
        pages.files
          .filter((name) => name.endsWith(".html"))
          .map((name) => `/${name}`),
      ),
    },
    // 发布产物使用上方已核验的紧凑索引，避免打包器保留同一份原始 JSON。
    plugins: [
      ...(pages.eventCalendar ? [pages.eventCalendar] : []),
      compactGeographyPlugin(),
      {
        name: "compact-image-index",
        setup(builder) {
          builder.onLoad(
            { filter: /[\\/]src[\\/]media[\\/]variants\.json$/ },
            () => ({ loader: "json", contents: "{}" }),
          );
        },
      },
    ],
    logLevel: "info",
  };
  // 预渲染和订阅已核对完整四源。需要精简图片索引的入口单独构建。
  if (!partial && pages.eventCalendar && entryPoints.group) {
    const detail = groupDetailOptions(
      options,
      catalog,
      dataset,
      pages.eventCalendar,
    );
    const full = { ...entryPoints };
    delete full.group;
    const guides = await directoryOptions(options, catalog);
    for (const guide of guides) {
      for (const name of Object.keys(guide.entryPoints)) delete full[name];
    }
    await build({ ...options, entryPoints: full });
    for (const item of [detail, ...guides]) await build(item);
  } else await build(options);
  await writePublicArtifactManifest(root, [
    ...media.files,
    ...(atlas ? [atlas.file] : []),
    ...pages.files,
    ...feeds.files,
  ]);
  return localPosters;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const partial = process.argv.includes("--partial");
  await buildSite(undefined, { partial });
  // 维护服务先核本轮实际输出，避免编辑测试的临时包遮住真超限原因。
  // 正式发布仍会执行完整测试、源文件复验和打包，预检不写候选目录。
  if (
    !partial &&
    process.env.IDOL_MEDIA_VAULT === "1" &&
    process.env.npm_lifecycle_event === "build"
  ) {
    const { planSite } = await import("./packageSite.mjs");
    const { projectMediaVault } = await import("./rehearseMedia.mjs");
    const { checkVaultSize } = await import("./siteBudget.mjs");
    const plan = await planSite();
    const { vault } = projectMediaVault(plan);
    checkVaultSize(vault.totalBytes);
    console.log(
      `维护容量预检通过，完整清单 ${plan.records.length} 项，紧凑包含清单 ${vault.totalBytes} 字节。`,
    );
  }
}
