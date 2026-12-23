import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { publicFiles } from "../scripts/siteManifest.mjs";
import { readPublicArtifactManifest } from "../scripts/publicArtifacts.mjs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = (name) => readFile(new URL(name, root), "utf8");
test("全部公开页、静态档案和后台登录前后均有独立备案链接", async () => {
  const { files } = await readPublicArtifactManifest(fileURLToPath(root));
  const pages = [...publicFiles, ...files.map((entry) => entry.path)].filter(
    (name) => name.endsWith(".html"),
  );
  assert.ok(
    pages.includes("events/index.html") && pages.includes("groups/index.html"),
  );
  const admin = "maintenance/console/public/index.html";
  if (existsSync(new URL(admin, root))) pages.push(admin);
  for (const page of pages) {
    const source = await read(page);
    const footers = source.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/gu) ?? [];
    assert.equal(footers.length, page === admin ? 2 : 1, page);
    for (const footer of footers) {
      const links = [
        ...footer.matchAll(/<a\b([^>]+)>\s*粤ICP备2026186202号-2\s*<\/a\s*>/gu),
      ];
      assert.equal(links.length, 1, page);
      assert.match(
        links[0][1],
        /href="https:\/\/beian\.miit\.gov\.cn\/"/u,
        page,
      );
      assert.match(links[0][1], /rel="noopener noreferrer"/u, page);
    }
    if (page.includes("/") && page !== admin)
      assert.ok(
        source.includes(
          'rel="canonical" href="https://chikaidol.cn/' + page + '"',
        ),
        page,
      );
  }
});
test("城市与团体订阅里的演出都能按同一编号打开历史或未来日程", async () => {
  const { feeds } = JSON.parse(await read("feeds/v1/manifest.json"));
  const { events } = JSON.parse(await read("data/events.v1.json"));
  const ledger = JSON.parse(await read("data/feed-state.v1.json"));
  const snapshots = new Map(
    ledger.records.map(({ uid, snapshot }) => [uid, snapshot]),
  );
  const ids = new Set(events.map((event) => event.id));
  for (const feed of feeds) {
    const cal = (await read(feed.path)).replace(/\r?\n[ \t]/gu, "");
    const entries = cal.split("BEGIN:VEVENT").slice(1);
    assert.equal(entries.length, feed.eventCount, feed.path);
    for (const entry of entries) {
      const uid = entry.match(/^UID:(.+)$/mu)[1];
      const snapshot = snapshots.get(uid);
      assert.ok(snapshot, uid);
      if (snapshot.withdrawn) {
        assert.ok(!ids.has(snapshot.event.id));
        assert.doesNotMatch(entry, /^URL:/mu);
        continue;
      }
      const url = new URL(entry.match(/^URL:(.+)$/mu)[1]);
      assert.equal(url.origin, "https://chikaidol.cn");
      assert.equal(url.pathname, "/events.html");
      assert.equal(url.searchParams.get("period"), "all");
      const id = decodeURIComponent(url.hash.slice(1));
      assert.ok(ids.has(id), id);
      assert.equal(snapshot.event.id, id);
      assert.equal(uid, id + "@idol-events.local");
    }
  }
});
