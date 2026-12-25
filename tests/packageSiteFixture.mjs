import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  entryPoints,
  publicFiles,
  imageFolders,
} from "../scripts/siteManifest.mjs";
import { buildSite } from "../scripts/build.mjs";
import { createFeedRevision } from "../scripts/generateSubscriptions.mjs";
import { MEDIA_MANIFEST, sha256 } from "../scripts/validateMedia.mjs";
import { emptyFollowerObservations } from "../src/catalog/followerObservations.ts";
import { emptyScopedFollowerObservations } from "../src/catalog/scopedFollowerObservations.ts";

// 完整调用发布构建器；一团、一场和一像素图均独立于正式目录。
export async function withTinySite(run) {
  const base = fileURLToPath(new URL("../.build/", import.meta.url));
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "package-case-"));
  const at = (name) => path.join(root, name);
  async function put(name, value) {
    await fs.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.writeFile(
      at(name),
      typeof value === "string" || Buffer.isBuffer(value)
        ? value
        : JSON.stringify(value),
    );
  }
  const read = (name) => fs.readFile(at(name), "utf8");
  async function build(label) {
    await put(
      entryPoints.events,
      `import data from "../../data/events.v1.json";
      document.querySelector("main").textContent = "${label} · " + data.events[0].title;
      document.body.dataset.summary = JSON.stringify(__EVENT_CHANGE_SUMMARIES__);`,
    );
    await buildSite(root);
  }
  try {
    for (const dir of imageFolders)
      await fs.mkdir(at("assets/" + dir), { recursive: true });
    for (const file of publicFiles)
      if (!file.startsWith("assets/")) await put(file, "");
    for (const file of Object.values(entryPoints))
      await put(file, "export {};");
    for (const name of [
      "scripts/prerenderVerification.mjs",
      "src/events/revisions.ts",
    ])
      await put(
        name,
        await fs.readFile(new URL("../" + name, import.meta.url)),
      );
    await put(
      "index.html",
      '<meta charset="utf-8"><meta name="viewport" content="width=device-width"><main></main><script src="assets/events.js"></script>',
    );
    const group = {
      id: "g001",
      name: "样团",
      handle: "@样团",
      status: "有活动记录",
      isActive: true,
    };
    const archive = {
      meta: { archiveCutoffDate: "2026-09-01", population: { total: 1 } },
      groups: [group],
    };
    await put("data.js", `window.IDOL_MAP_DATA=${JSON.stringify(archive)};`);
    await put("data/群体分布数据.json", { groups: [group] });
    await put("data/公开补充复核.json", {
      schemaVersion: "public-reviewed-supplement-v1",
    });
    await put(
      "data/follower-observations.v1.json",
      emptyFollowerObservations(),
    );
    await put(
      "data/follower-observations.v2.json",
      emptyScopedFollowerObservations(),
    );
    const common = { updatedAt: "2026-09-05T08:47:16Z", coverage: "partial" };
    const events = {
      schemaVersion: "idol-events-v1",
      ...common,
      events: [
        {
          id: "e-local-001",
          title: "合成场次",
          date: "2026-09-20",
          province: null,
          city: null,
          venue: "合成场地",
          address: null,
          opensAt: null,
          startsAt: null,
          endsAt: null,
          status: "scheduled",
          performers: [{ groupId: group.id, name: group.name }],
          sources: [
            {
              label: "合成官宣",
              url: "https://venue.org/announcement",
              publisher: "主办",
              observedAt: "2026-09-01T00:00:00Z",
              kind: "official",
            },
          ],
          notes: "",
          poster: null,
        },
      ],
    };
    const verification = {
      schemaVersion: "idol-event-verifications-v1",
      ...common,
      records: [],
    };
    const { state, history } = createFeedRevision({
      events,
      verification,
      recordedAt: "2026-09-06T00:00:00Z",
      reason: "合成基线",
    });
    await put("data/events.v1.json", events);
    await put("data/event-verifications.v1.json", verification);
    await put("data/feed-state.v1.json", state);
    await put("data/updates.v1.json", history);
    const pixel = Buffer.from(
      "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
      "base64",
    );
    const image = {
      width: 1,
      height: 1,
      bytes: pixel.length,
      sha256: sha256(pixel),
    };
    const src = "assets/avatars/g001.webp";
    const variant = `assets/media-optimized/${image.sha256.slice(0, 20)}-1.webp`;
    await put(src, pixel);
    await put(variant, pixel);
    await put(MEDIA_MANIFEST, {
      schemaVersion: "idol-media-v1",
      images: {
        [src]: {
          ...image,
          sources: [],
          variants: [{ ...image, src: variant }],
        },
      },
    });
    await build("甲版");
    return await run({ root, at, put, read, build });
  } finally {
    if (
      path.dirname(root) === path.resolve(base) &&
      path.basename(root).startsWith("package-case-")
    )
      await fs.rm(root, { recursive: true, force: true });
  }
}

// 仅注入当前测试进程的第二次目录改名故障，保留正常恢复链。
export async function failSwitch(run) {
  const original = fs.rename;
  fs.rename = async (from, to) => {
    if (path.basename(from) === "site.next") throw new Error("模拟切换失败");
    return original(from, to);
  };
  try {
    return await run();
  } finally {
    fs.rename = original;
  }
}
