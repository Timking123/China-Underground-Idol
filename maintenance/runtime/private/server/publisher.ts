import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  rename,
  link,
  unlink,
} from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { assertMaintenanceEnabled } from "./maintenanceControl.ts";
import { publicationGit } from "./gitPublicationCommand.ts";
import {
  checkDiscoveryPublication,
  publicationCapacityCode,
} from "./publicationCapacity.ts";
import {
  ARTIFACT_MANIFEST,
  isGeneratedPublicPath,
  parsePublicArtifacts,
} from "./publicArtifacts.ts";

const BASE = "/srv/china-underground-idol";
const CONFIG = "/etc/nginx/sites-available/chikaidol.cn.conf";
const INPUTS = new Set([
  "data/events.v1.json",
  "data/follower-observations.v2.json",
]);
const FEED_DERIVED = [
  "data/event-verifications.v1.json",
  "data/feed-state.v1.json",
  "data/updates.v1.json",
];
// 与物化器保持逐项一致：这些后台文件不属于独立 site，不能从 stage 回写。
export const CONSOLE_ONLY_FILES = new Set([
  "src/admin/page.ts",
  "src/admin/charts.ts",
  "src/admin/editorial.ts",
  "src/admin/editorial-contracts.ts",
  "scripts/localConsole.mjs",
  "tests/localEditorial.test.mjs",
  "tests/localEditorialEvidence.test.mjs",
  "tests/localEditorialFixtures.mjs",
  "tests/localEditorialLock.test.mjs",
  "tests/localEditorialCrashChild.mjs",
  "scripts/buildConsole.mjs",
  "scripts/checkConsole.mjs",
  "scripts/testConsole.mjs",
  "scripts/packageConsole.mjs",
]);
export const GENERATED_FILES = new Set([
  "assets/groups-data.js",
  "assets/site.js",
  "assets/events.js",
  "assets/contribute.js",
  "assets/groups.js",
  "assets/group.js",
  "assets/discover.js",
  "assets/geography.js",
  "assets/metrics.js",
  "assets/favorites.js",
  "assets/city.js",
  "assets/subscriptions.js",
  "assets/updates.js",
  "assets/public-artifacts.v1.json",
]);
export const PUBLIC_FILES = new Set([
  "index.html",
  "discover.html",
  "geography.html",
  "groups.html",
  "group.html",
  "events.html",
  "guide.html",
  "contribute.html",
  "about.html",
  "favorites.html",
  "city.html",
  "subscriptions.html",
  "updates.html",
  "app.css",
  "app.js",
  "data.js",
  "data/events.v1.json",
  "styles/site.css",
  "styles/events.css",
  "styles/content.css",
  "styles/groups.css",
  "styles/discover.css",
  "styles/geography.css",
  "styles/preferences.css",
  "styles/city.css",
  "styles/subscriptions.css",
  "styles/updates.css",
  ...GENERATED_FILES,
]);
const PUBLIC_IMAGE =
  /^assets\/(?:avatars|posters|group-visuals|profile-covers|weibo-api-avatar-candidates|weibo-avatars|weibo-cached-visuals)\/g\d{3}[a-zA-Z0-9.-]*\.(?:png|jpe?g|webp|svg)$/u;
const EVENT_IMAGE =
  /^assets\/event-posters\/[a-z0-9][a-z0-9_-]{0,95}\.(?:png|jpe?g|webp)$/u;
const ORIGINALS = "assets/media-originals.v1.json";
const raster = (name: string) =>
  !name.endsWith(".svg") && (PUBLIC_IMAGE.test(name) || EVENT_IMAGE.test(name));
const sha256 = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const encode = (value: unknown) =>
  Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const exec = promisify(execFile);
function requireState(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}
function safeName(name: string): string {
  requireState(
    /^[A-Za-z0-9_./-]+$/u.test(name) &&
      name.split("/").every((part) => part && part !== "." && part !== ".."),
    "publication_path_escape",
  );
  requireState(!path.isAbsolute(name), "publication_absolute_entry");
  return name;
}
async function exists(target: string) {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
async function ordinaryParents(target: string) {
  requireState(path.isAbsolute(target), "publication_absolute_path_required");
  let current = path.parse(target).root;
  for (const part of target
    .slice(current.length)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, part);
    const state = await lstat(current);
    requireState(
      state.isDirectory() && !state.isSymbolicLink(),
      "publication_directory_link",
    );
  }
}
async function bytes(target: string, limit = 20_000_000) {
  await ordinaryParents(path.dirname(target));
  const before = await lstat(target);
  requireState(
    before.isFile() &&
      !before.isSymbolicLink() &&
      before.nlink === 1 &&
      before.size <= limit,
    "publication_file_type_or_size",
  );
  const handle = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const state = await handle.stat();
    requireState(
      state.isFile() && state.nlink === 1 && state.size <= limit,
      "publication_opened_file_type",
    );
    const value = await handle.readFile();
    requireState(value.length <= limit, "publication_file_too_large");
    return value;
  } finally {
    await handle.close();
  }
}
async function exclusiveJson(target: string, value: unknown) {
  await ordinaryParents(path.dirname(target));
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}-${randomUUID()}`,
  );
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(encode(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, target);
  } finally {
    await unlink(temporary);
  }
}
async function replaceOwned(target: string, next: Buffer, previous: Buffer) {
  requireState(
    (await bytes(target)).equals(previous),
    "publication_input_preimage_changed",
  );
  const temporary = path.join(
    path.dirname(target),
    `.publication-${randomUUID()}`,
  );
  const handle = await open(
    temporary,
    "wx",
    (await lstat(target)).mode & 0o777,
  );
  try {
    await handle.writeFile(next);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    requireState(
      (await bytes(target)).equals(previous),
      "publication_input_preimage_changed",
    );
    await rename(temporary, target);
  } finally {
    if (await exists(temporary)) await unlink(temporary);
  }
}
interface Update {
  name: string;
  previous: Buffer;
  next: Buffer;
}

/** 业务只签活动文件。先失效不再匹配的旧核验，再由站点自己的订阅构造器计算和复核两份派生源。 */
export async function deriveEventUpdates(
  repoRoot: string,
  publishRoot: string,
  event: Update,
  recordedAt: string,
): Promise<Update[]> {
  const { invalidateEventVerifications, validateEventVerificationDataset } =
    await import("../../site/src/events/verification.ts");
  const helpers = new URL(
    "../../site/scripts/generateSubscriptions.mjs",
    import.meta.url,
  );
  const { prepareFeedRevision, verifyFeedCandidate } = await import(
    helpers.href
  );
  const [verification, ...ledgers] = FEED_DERIVED;
  const previous = await bytes(path.join(repoRoot, verification));
  const prior = JSON.parse(event.previous.toString("utf8"));
  const current = JSON.parse(event.next.toString("utf8"));
  const old = validateEventVerificationDataset(
    JSON.parse(previous.toString("utf8")),
    prior.events,
  );
  requireState(old.valid, "publication_old_verification_invalid");
  const next = invalidateEventVerifications(
    old.data,
    prior.events,
    current.events,
  );
  const updates: Update[] = [];
  if (next.records.length !== old.data.records.length) {
    const value = encode(next);
    updates.push({ name: verification, previous, next: value });
    await replaceOwned(path.join(repoRoot, verification), value, previous);
  }
  const outputRoot = await mkdtemp(path.join(publishRoot, "feed-candidate-"));
  await prepareFeedRevision({
    rootDir: repoRoot,
    outputRoot,
    recordedAt,
    reason: "依据公开来源同步演出记录，活动确认程度以对应资料为准。",
    bootstrap: false,
  });
  const { receipt } = await verifyFeedCandidate({
    rootDir: repoRoot,
    candidateRoot: outputRoot,
  });
  requireState(
    receipt.recordedAt === recordedAt &&
      receipt.inputHashes[event.name] === sha256(event.next) &&
      receipt.inputHashes[verification] ===
        sha256(await bytes(path.join(repoRoot, verification))),
    "publication_feed_input_changed",
  );
  for (const name of ledgers) {
    const before = await bytes(path.join(repoRoot, name)),
      value = await bytes(path.join(outputRoot, name));
    requireState(
      receipt.baseHashes[name] === sha256(before) &&
        receipt.outputHashes[name] === sha256(value),
      "publication_feed_output_changed",
    );
    if (!before.equals(value))
      updates.push({ name, previous: before, next: value });
  }
  for (const update of updates.filter((item) => item.name !== verification))
    await replaceOwned(
      path.join(repoRoot, update.name),
      update.next,
      update.previous,
    );
  return updates;
}

type Originals = Record<string, { sha256: string; bytes: number }>;
export interface CandidateManifest {
  manifestSha256: string;
  publicFileCount: number;
  files: Record<string, string>;
  originals?: Originals;
}

// 预览只能从同一维护源读取清单指定的普通位图，不能将整个仓库开放给浏览器。
function parseOriginals(raw: Buffer): Originals {
  requireState(raw.length <= 2_000_000, "publication_vault_manifest_size");
  const data = JSON.parse(raw.toString("utf8"));
  const schemaVersion = "idol-media-originals-v1";
  requireState(
    data?.schemaVersion === schemaVersion &&
      Array.isArray(data.files) &&
      data.files.length > 0 &&
      data.files.length <= 10000,
    "publication_vault_schema",
  );
  const files = [];
  const names = new Set<string>();
  const sizes = new Map<string, number>();
  const originals: Originals = {};
  let previous = "";
  for (const item of data.files) {
    const name = item?.path;
    requireState(
      typeof name === "string" &&
        raster(name) &&
        name > previous &&
        !names.has(name.toLowerCase()) &&
        path.basename(name).length <= 255,
      "publication_vault_path",
    );
    const { sha256, bytes } = item;
    requireState(
      typeof sha256 === "string" &&
        /^[a-f0-9]{64}$/u.test(sha256) &&
        Number.isSafeInteger(bytes) &&
        bytes > 0 &&
        bytes <= 20_000_000 &&
        (!sizes.has(sha256) || sizes.get(sha256) === bytes),
      "publication_vault_digest",
    );
    previous = name;
    sizes.set(sha256, bytes);
    names.add(name.toLowerCase());
    originals[name] = { sha256, bytes };
    files.push({ path: name, sha256, bytes });
  }
  requireState(
    Buffer.from(JSON.stringify({ schemaVersion, files }) + "\n").equals(raw),
    "publication_vault_encoding",
  );
  return originals;
}

export async function inspectPublicationCandidate(
  source: string,
): Promise<CandidateManifest> {
  const raw = await bytes(path.join(source, "manifest.sha256"), 2_000_000);
  const files: Record<string, string> = {};
  for (const line of raw.toString("utf8").trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9_./-]+)$/u.exec(line);
    requireState(match, "publication_manifest_line");
    const name = safeName(match[2]);
    const original = name.endsWith(".gz") ? name.slice(0, -3) : name;
    requireState(
      (PUBLIC_FILES.has(original) ||
        original === ORIGINALS ||
        PUBLIC_IMAGE.test(original) ||
        EVENT_IMAGE.test(original) ||
        isGeneratedPublicPath(original)) &&
        (!name.endsWith(".gz") ||
          /\.(?:html|css|js|json|ics|svg)$/u.test(original)),
      "publication_nonpublic_file",
    );
    requireState(!Object.hasOwn(files, name), "publication_duplicate_file");
    files[name] = match[1];
  }
  requireState(
    Object.keys(files).length <= 10000,
    "publication_capacity_entries",
  );
  requireState(
    [...PUBLIC_FILES].every((name) => Object.hasOwn(files, name)),
    "publication_missing_entry",
  );
  const compact = path.basename(source) === "site-vault";
  requireState(
    compact === Object.hasOwn(files, ORIGINALS) &&
      compact === Object.hasOwn(files, ORIGINALS + ".gz") &&
      (!compact ||
        (path.basename(path.dirname(source)) === ".build" &&
          !Object.keys(files).some(raster))),
    "publication_vault_mixed_or_incomplete",
  );
  const actual: string[] = [];
  const visit = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      requireState(!entry.isSymbolicLink(), "publication_candidate_link");
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else {
        requireState(entry.isFile(), "publication_candidate_special_file");
        actual.push(path.relative(source, target).split(path.sep).join("/"));
      }
    }
  };
  await ordinaryParents(source);
  await visit(source);
  requireState(
    actual.length === Object.keys(files).length + 1 &&
      actual.every(
        (name) => name === "manifest.sha256" || Object.hasOwn(files, name),
      ),
    "publication_candidate_file_set",
  );
  let total = 0;
  let originals;
  let mediaIndex;
  for (const [name, expected] of Object.entries(files)) {
    const value = await bytes(path.join(source, name));
    total += value.length;
    requireState(total <= 512_000_000, "publication_capacity_bytes");
    requireState(sha256(value) === expected, "publication_candidate_hash");
    if (name === ORIGINALS) originals = parseOriginals(value);
    if (compact && name === "assets/media-optimized/manifest.v1.json")
      mediaIndex = value;
    if (name.endsWith(".gz")) {
      const original = name.slice(0, -3);
      requireState(
        Object.hasOwn(files, original),
        "publication_compressed_original",
      );
      requireState(
        sha256(gunzipSync(value, { maxOutputLength: 20_000_000 })) ===
          files[original],
        "publication_compressed_mismatch",
      );
    }
  }
  requireState(
    !compact || total + raw.length < 60_000_000,
    "publication_capacity_vault",
  );
  if (originals && mediaIndex) {
    const data = JSON.parse(mediaIndex.toString("utf8"));
    requireState(
      data?.schemaVersion === "idol-media-v1" &&
        data.images &&
        typeof data.images === "object" &&
        !Array.isArray(data.images),
      "publication_vault_media_index",
    );
    for (const name of Object.keys(data.images)) {
      if (raster(name))
        requireState(
          originals[name] &&
            originals[name].sha256 === data.images[name]?.sha256 &&
            originals[name].bytes === data.images[name]?.bytes,
          "publication_vault_media_version",
        );
    }
  }
  const artifacts = parsePublicArtifacts(
    await bytes(path.join(source, ARTIFACT_MANIFEST)),
  );
  const registered = new Set(artifacts.map((item) => item.path));
  for (const item of artifacts) {
    requireState(files[item.path] === item.sha256, "publication_artifact_hash");
    requireState(
      (await lstat(path.join(source, item.path))).size === item.bytes,
      "publication_artifact_size",
    );
  }
  for (const name of Object.keys(files)) {
    const original = name.endsWith(".gz") ? name.slice(0, -3) : name;
    requireState(
      !isGeneratedPublicPath(original) || registered.has(original),
      "publication_unregistered_artifact",
    );
  }
  return {
    manifestSha256: sha256(raw),
    publicFileCount: Object.keys(files).length,
    files,
    ...(originals ? { originals } : {}),
  };
}

/** 真浏览器只访问本地候选；三个主流程和空结果反例均须完成。 */
export async function validatePublicationCandidate(
  source: string,
): Promise<void> {
  const manifest = await inspectPublicationCandidate(source);
  const failures: string[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const name =
        decodeURIComponent(
          new URL(request.url ?? "/", "http://127.0.0.1").pathname,
        ).slice(1) || "index.html";
      if (name === "favicon.ico") {
        response.writeHead(204);
        response.end();
        return;
      }
      // 发布验收只验证静态候选。接收埋点但不解析、不保存、不转发任何载荷。
      if (request.method === "POST" && name === "api/v1/pageviews") {
        request.resume();
        response.writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        });
        response.end(
          '{"code":0,"data":{"recorded":false},"message":"静态候选预览不记录访问"}',
        );
        return;
      }
      const fromVault =
        manifest.originals && Object.hasOwn(manifest.originals, name)
          ? manifest.originals[name]
          : undefined;
      if (!fromVault && !Object.hasOwn(manifest.files, name)) {
        response.writeHead(404);
        response.end();
        return;
      }
      const contents = await bytes(
        path.join(
          fromVault ? path.resolve(source, "../..") : source,
          safeName(name),
        ),
      );
      requireState(
        (!fromVault || contents.length === fromVault.bytes) &&
          sha256(contents) ===
            (fromVault ? fromVault.sha256 : manifest.files[name]),
        "publication_browser_source_drift",
      );
      const types: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".json": "application/json; charset=utf-8",
        ".ics": "text/calendar; charset=utf-8",
      };
      response.writeHead(200, {
        "Content-Type": types[path.extname(name)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(contents);
    })().catch(() => {
      failures.push("local_response_failed");
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  requireState(
    address && typeof address !== "string",
    "publication_local_server_address",
  );
  const origin = `http://127.0.0.1:${address.port}`;
  let browser:
    | Awaited<ReturnType<(typeof import("playwright"))["chromium"]["launch"]>>
    | undefined;
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 1280, height: 900 },
    });
    await context.route("**/*", async (route) => {
      if (new URL(route.request().url()).origin !== origin) {
        failures.push("nonlocal_browser_request");
        await route.abort();
      } else await route.continue();
    });
    const page = await context.newPage();
    page.on("pageerror", () => failures.push("page_error"));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push("console_error");
    });
    page.on("response", (response) => {
      if (response.status() >= 400) failures.push(`http_${response.status()}`);
    });
    page.on("requestfailed", (request) => {
      const name = new URL(request.url()).pathname.slice(1);
      const label =
        name === "api/v1/pageviews"
          ? "metrics"
          : Object.hasOwn(manifest.files, name) ||
              Object.hasOwn(manifest.originals ?? {}, name)
            ? name
            : "unknown";
      failures.push(
        `request_failed:${label}:${request.failure()?.errorText ?? "unknown"}`,
      );
    });
    const visit = async (name: string) => {
      const result = await page.goto(`${origin}/${name}`, {
        waitUntil: "networkidle",
        timeout: 30_000,
      });
      requireState(result?.ok(), "publication_browser_navigation");
    };
    await visit("index.html");
    await page.locator("#idol-map").waitFor({ state: "visible" });
    await page
      .locator("#idol-map [role='button']")
      .first()
      .waitFor({ state: "visible" });
    const group = await page.evaluate(
      () =>
        (
          window as unknown as {
            IDOL_MAP_DATA?: { groups?: { name: string }[] };
          }
        ).IDOL_MAP_DATA?.groups?.[0]?.name,
    );
    requireState(group, "publication_map_empty");
    await page.locator("#idol-search").fill(group);
    await page.locator("#search-results .search-result").first().click();
    requireState(
      (await page.locator("#detail-name").innerText()).includes(group),
      "publication_map_detail",
    );
    await visit("events.html");
    await page
      .locator("#events-query")
      .fill("publication-no-matching-event-9f3c1");
    await page.locator("#events-query").press("Enter");
    await page.locator("#events-empty").waitFor({ state: "visible" });
    await page.locator("#events-query").fill("");
    await page.locator("#events-query").press("Enter");
    await page.locator("#events-month-view").click();
    await page.locator("#events-calendar").waitFor({ state: "visible" });
    await visit("groups.html");
    const firstName = await page
      .locator("#groups-results h3 a")
      .first()
      .innerText();
    requireState(firstName.length > 0, "publication_groups_empty");
    await page.locator("#groups-query").fill(firstName);
    await page.locator("#groups-query").press("Enter");
    requireState(
      (await page.locator("#groups-results").innerText()).includes(firstName),
      "publication_groups_search",
    );
    requireState(
      failures.length === 0,
      `publication_browser_failure:${failures.join(",")}`,
    );
  } finally {
    await browser?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  requireState(
    (await inspectPublicationCandidate(source)).manifestSha256 ===
      manifest.manifestSha256,
    "publication_candidate_changed_after_browser",
  );
}

export interface SignedUpdate {
  runId: string;
  path: string;
  beforeSha256: string;
  afterSha256: string;
}
export interface PublicationOptions {
  signed?: SignedUpdate;
  resume?: {
    preparationSha256: string;
    originalHead: string;
    recordedAt: string;
    discoveryNpmSha256?: string;
  };
  expectedHead?: string;
  inspectOnly?: boolean;
  stageRoot: string;
  repoRoot: string;
  stateRoot: string;
  runId: string;
}
export interface PublicationBaseline {
  previous: string;
  previousManifestSha256: string;
  configSha256: string;
}
export interface PublicationDependencies {
  deriveFeeds?: typeof deriveEventUpdates;
  mediaVault?: boolean;
  assertEnabled?: () => void;
  base: string;
  command: (file: string, args: string[], cwd: string) => Promise<string>;
  browser: (source: string) => Promise<void>;
  baseline: () => Promise<PublicationBaseline>;
  now: () => Date;
}
async function command(file: string, args: string[], cwd: string) {
  const execute = async (timeout: number) => {
    const result = await exec(file, args, {
      cwd,
      encoding: "utf8",
      timeout,
      maxBuffer: 10_000_000,
    });
    return result.stdout;
  };
  if (file === "git")
    return publicationGit(args, execute, assertMaintenanceEnabled);
  try {
    return await execute(600_000);
  } catch (error) {
    if (file === "npm") {
      const code = publicationCapacityCode(error);
      if (code) throw new Error(code, { cause: error });
    }
    throw new Error(
      file === "/usr/bin/python3"
        ? "publication_vault_verify_failed"
        : "publication_command_failed_npm",
      { cause: error },
    );
  }
}
async function baseline(): Promise<PublicationBaseline> {
  await ordinaryParents(BASE);
  const previous = await readlink(path.join(BASE, "current"));
  requireState(
    /^releases\/[a-z0-9][a-z0-9-]{1,90}$/u.test(previous),
    "publication_previous_link",
  );
  return {
    previous,
    previousManifestSha256: sha256(
      await bytes(path.join(BASE, previous, "manifest.sha256"), 2_000_000),
    ),
    configSha256: sha256(await bytes(CONFIG, 2_000_000)),
  };
}
export function createPublicationPreparer(deps: PublicationDependencies) {
  return async function prepare(
    options: PublicationOptions,
  ): Promise<{ changed: boolean; requestPath?: string; baseSha?: string }> {
    (deps.assertEnabled ?? assertMaintenanceEnabled)();
    const { stageRoot, repoRoot, stateRoot, runId } = options;
    requireState(
      /^[a-z0-9][a-z0-9-]{0,90}$/u.test(runId),
      "publication_run_id",
    );
    requireState(
      path.resolve(repoRoot) === path.join(deps.base, "maintenance/repo") &&
        path.resolve(stateRoot) === path.join(deps.base, "maintenance/state"),
      "publication_fixed_paths",
    );
    for (const root of [stageRoot, repoRoot, stateRoot])
      await ordinaryParents(root);
    const publishRoot = path.join(stateRoot, "publish");
    await mkdir(publishRoot, { recursive: true, mode: 0o700 });
    await ordinaryParents(publishRoot);
    const pending = path.join(publishRoot, "pending.json");
    const preparing = path.join(publishRoot, "preparing.json");
    const assertPreparation = async () => {
      if (!options.resume) {
        requireState(
          !(await exists(preparing)),
          "publication_preparing_requires_review",
        );
        return;
      }
      requireState(
        !options.inspectOnly &&
          options.signed &&
          options.expectedHead &&
          !(await exists(
            path.join(publishRoot, "verified", runId + ".json"),
          )) &&
          sha256(await bytes(preparing)) === options.resume.preparationSha256,
        options.resume.discoveryNpmSha256 === undefined
          ? "publication_capacity_ticket_mismatch"
          : "discovery_npm_retry_mismatch",
      );
    };
    await assertPreparation();
    requireState(!(await exists(pending)), "publication_pending_exists");
    const lockPath = path.join(publishRoot, ".prepare.lock");
    const lock = await open(lockPath, "wx", 0o600);
    await lock.writeFile(encode({ runId }));
    await lock.sync();
    try {
      await assertPreparation();
      requireState(!(await exists(pending)), "publication_pending_exists");
      const git = (args: string[]) =>
        deps.command(
          "git",
          ["-c", "core.hooksPath=/dev/null", ...args],
          repoRoot,
        );
      const gitValue = async (args: string[]) => (await git(args)).trim();
      requireState(
        (await gitValue(["branch", "--show-current"])) === "main",
        "publication_main_required",
      );
      requireState(
        (await gitValue(["status", "--porcelain=v1", "-uall"])) === "",
        "publication_repo_dirty",
      );
      const baseSha = await gitValue(["rev-parse", "HEAD"]);
      requireState(/^[a-f0-9]{40}$/u.test(baseSha), "publication_base_sha");
      const tracked = (await git(["ls-files", "-z"]))
        .split("\0")
        .filter(Boolean);
      const registered = new Set(
        tracked.includes(ARTIFACT_MANIFEST)
          ? parsePublicArtifacts(
              await bytes(path.join(repoRoot, ARTIFACT_MANIFEST)),
            ).map((row) => row.path)
          : [],
      );
      const updates: Update[] = [];
      const feedBase: Record<string, string> = {};
      for (const name of tracked) {
        if (
          name.startsWith("maintenance/") ||
          GENERATED_FILES.has(name) ||
          registered.has(name) ||
          CONSOLE_ONLY_FILES.has(name)
        )
          continue;
        // 维护源允许中文公开数据名；Git 返回绝不作为命令字符串拼接。
        requireState(
          !path.isAbsolute(name) &&
            !name.split("/").includes("..") &&
            !name.includes("\\"),
          "publication_tracked_path",
        );
        const previous = await bytes(path.join(repoRoot, name));
        const next = await bytes(path.join(stageRoot, "site", name));
        if (FEED_DERIVED.includes(name)) feedBase[name] = sha256(previous);
        if (previous.equals(next)) continue;
        requireState(
          INPUTS.has(name),
          "publication_unexpected_maintenance_change",
        );
        updates.push({ name, next, previous });
      }
      requireState(
        [...INPUTS].every((name) => tracked.includes(name)),
        "publication_inputs_not_tracked",
      );
      requireState(
        !options.expectedHead || options.expectedHead === baseSha,
        "publication_head_changed",
      );
      if (options.inspectOnly) {
        requireState(!updates.length, "publication_unreceipted_change");
        // 本地跟踪分支可能滞后。每次收费前只读查询远端主分支，发布前仍重新抓取核验。
        requireState(
          (await gitValue(["ls-remote", "origin", "refs/heads/main"])) ===
            `${baseSha}\trefs/heads/main`,
          "publication_remote_changed",
        );
        return { changed: false, baseSha };
      }
      const signed = options.signed;
      const discovery = /^server-discovery-bootstrap-\d{4}-\d{2}-\d{2}$/u.test(
        runId,
      );
      const npmRetry = options.resume?.discoveryNpmSha256 !== undefined;
      const retryRoot = path.join(publishRoot, "discovery-npm", runId);
      if (npmRetry) {
        requireState(
          discovery && !(await exists(retryRoot)),
          "discovery_npm_retry_used",
        );
      }
      const checkDiscovery = () =>
        checkDiscoveryPublication(options, deps.now());
      if (discovery) await checkDiscovery();
      if (
        npmRetry &&
        options.resume &&
        options.resume.originalHead !== baseSha
      ) {
        // 只接受人工核准的单父修复提交。原提交后不得夹带其他业务或新的公开数据。
        const parent = options.resume.originalHead;
        const code = "discovery_npm_retry_revision";
        requireState(
          (await gitValue(["rev-parse", "HEAD^@"])) === parent,
          code,
        );
        const raw = (
          await git([
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--raw",
            "--no-abbrev",
            "-z",
            parent,
            "HEAD",
            "--",
          ])
        ).split("\0");
        requireState(
          raw.pop() === "" && raw.length > 0 && raw.length % 2 === 0,
          code,
        );
        for (let i = 0; i < raw.length; i += 2) {
          const name = raw[i + 1];
          requireState(
            /^:(?:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M|000000 100644 0{40} [a-f0-9]{40} A)$/u.test(
              raw[i],
            ) &&
              (/^maintenance\/runtime\/private\/(?:server\/[a-zA-Z0-9_-]+\.ts|tests\/server[a-zA-Z0-9_.-]+\.mjs)$/u.test(
                name,
              ) ||
                [
                  "maintenance/README.md",
                  "maintenance/localEditorial.mjs",
                  "tests/catalog.test.mjs",
                  "tests/followerObservations.test.mjs",
                ].includes(name)),
            code,
          );
        }
      }
      if (!updates.length) {
        requireState(!signed, "publication_signed_change_missing");
        return { changed: false };
      }
      const allowed =
        discovery || /^shows-\d{4}-\d{2}-\d{2}$/u.test(runId)
          ? "data/events.v1.json"
          : /^weekly-\d{4}-\d{2}-\d{2}$/u.test(runId)
            ? "data/follower-observations.v2.json"
            : null;
      requireState(
        signed &&
          signed.runId === runId &&
          signed.path === allowed &&
          updates.length === 1 &&
          updates[0].name === allowed &&
          sha256(updates[0].previous) === signed.beforeSha256 &&
          sha256(updates[0].next) === signed.afterSha256,
        "publication_unsigned_change",
      );
      const frozenBaseline = await deps.baseline();
      const shows = allowed === "data/events.v1.json";
      const recordedAt = options.resume?.recordedAt ?? deps.now().toISOString();
      if (shows)
        requireState(
          FEED_DERIVED.every((name) => feedBase[name]),
          "publication_feed_not_tracked",
        );
      // 在 fetch、维护源替换和提交推送前保存意图；失败后即使源相同也必须人工核对。
      const preparation = {
        schemaVersion: "idol-publication-preparing-v1",
        runId,
        baseSha: options.resume?.originalHead ?? baseSha,
        repoRoot,
        recordedAt,
        ...(shows ? { feedBase } : {}),
        inputs: updates.map((update) => ({
          path: update.name,
          beforeSha256: sha256(update.previous),
          afterSha256: sha256(update.next),
        })),
      };
      if (!options.resume) await exclusiveJson(preparing, preparation);
      requireState(
        (await bytes(preparing)).equals(encode(preparation)),
        "publication_preparing_drift",
      );
      await git(["fetch", "origin", "main"]);
      requireState(
        (await gitValue(["rev-parse", "refs/remotes/origin/main"])) === baseSha,
        "publication_origin_drift",
      );
      requireState(
        (await gitValue(["rev-parse", "HEAD"])) === baseSha &&
          (await gitValue(["status", "--porcelain=v1", "-uall"])) === "",
        "publication_repo_preimage_changed",
      );
      (deps.assertEnabled ?? assertMaintenanceEnabled)();
      // 通过主分支、原签收和全部前像检查后只准进入一次。即使 npm 再失败也不自动重试。
      const retryRecord = {
        schemaVersion: "idol-discovery-npm-retry-v1",
        runId,
        expectedHead: baseSha,
        ...options.resume,
      };
      if (npmRetry) {
        await checkDiscovery();
        await mkdir(path.dirname(retryRoot), { recursive: true, mode: 0o700 });
        await ordinaryParents(path.dirname(retryRoot));
        await mkdir(retryRoot, { mode: 0o700 });
        await exclusiveJson(
          path.join(retryRoot, "preparing.json"),
          preparation,
        );
        await exclusiveJson(path.join(retryRoot, "request.json"), retryRecord);
      }
      const verifyRetry = async () => {
        if (!npmRetry) return;
        requireState(
          (await bytes(preparing)).equals(encode(preparation)) &&
            (await bytes(path.join(retryRoot, "preparing.json"))).equals(
              encode(preparation),
            ) &&
            (await bytes(path.join(retryRoot, "request.json"))).equals(
              encode(retryRecord),
            ),
          "discovery_npm_retry_drift",
        );
      };
      await verifyRetry();
      for (const update of updates)
        await replaceOwned(
          path.join(repoRoot, update.name),
          update.next,
          update.previous,
        );
      if (shows) {
        const extra = await (deps.deriveFeeds ?? deriveEventUpdates)(
          repoRoot,
          publishRoot,
          updates[0],
          recordedAt,
        );
        for (const item of extra)
          requireState(
            FEED_DERIVED.includes(item.name) &&
              sha256(item.previous) === feedBase[item.name] &&
              !updates.some((row) => row.name === item.name),
            "publication_derived_change_invalid",
          );
        updates.push(...extra);
      }
      const compact = deps.mediaVault === true;
      await deps.command(
        "npm",
        ["run", "package:site", ...(compact ? ["--", "--media-vault"] : [])],
        repoRoot,
      );
      const changed = (await git(["diff", "--name-only", "-z"]))
        .split("\0")
        .filter(Boolean);
      const untracked = (
        await git(["ls-files", "--others", "--exclude-standard", "-z"])
      )
        .split("\0")
        .filter(Boolean);
      const allChanges = [...new Set([...changed, ...untracked])];
      requireState(
        updates.every((item) => allChanges.includes(item.name)) &&
          allChanges.every(
            (name) =>
              updates.some((item) => item.name === name) ||
              GENERATED_FILES.has(name) ||
              isGeneratedPublicPath(name),
          ),
        "publication_unexpected_build_change",
      );
      requireState(
        (await gitValue(["diff", "--cached", "--name-only"])) === "",
        "publication_unexpected_staged_change",
      );
      for (const update of updates)
        requireState(
          (await bytes(path.join(repoRoot, update.name))).equals(update.next),
          "publication_build_input_changed",
        );
      const frozenChanges = new Map<string, string>();
      for (const name of allChanges)
        frozenChanges.set(name, sha256(await bytes(path.join(repoRoot, name))));
      const verifyFrozenChanges = async () => {
        for (const [name, expected] of frozenChanges)
          requireState(
            sha256(await bytes(path.join(repoRoot, name))) === expected,
            "publication_changed_file_drift",
          );
      };
      const source = path.join(
        repoRoot,
        ".build",
        compact ? "site-vault" : "site",
      );
      const candidate = await inspectPublicationCandidate(source);
      for (const [name, digest] of frozenChanges)
        if (isGeneratedPublicPath(name))
          requireState(
            candidate.files[name] === digest,
            "publication_generated_file_unregistered",
          );
      // 推送之前只读全验已审定版本。缺图、改图或未入仓时停止，不让业务账户写仓。
      if (compact)
        await deps.command(
          "/usr/bin/python3",
          [
            "-I",
            "/usr/local/libexec/sync_media_vault.py",
            "verify",
            "--manifest",
            path.join(source, ORIGINALS),
            "--manifest-sha256",
            candidate.files[ORIGINALS],
            "--vault",
            path.join(deps.base, "media-vault"),
          ],
          repoRoot,
        );
      await deps.browser(source);
      requireState(
        (await inspectPublicationCandidate(source)).manifestSha256 ===
          candidate.manifestSha256,
        "publication_browser_manifest_drift",
      );
      requireState(
        JSON.stringify(await deps.baseline()) ===
          JSON.stringify(frozenBaseline),
        "publication_online_preimage_drift",
      );
      requireState(
        (await gitValue(["rev-parse", "HEAD"])) === baseSha,
        "publication_head_changed",
      );
      await verifyFrozenChanges();
      for (const item of updates) {
        const expected = FEED_DERIVED.includes(item.name)
          ? item.previous
          : item.next;
        requireState(
          (await bytes(path.join(stageRoot, "site", item.name))).equals(
            expected,
          ),
          "publication_stage_input_changed",
        );
      }
      if (npmRetry) {
        await verifyRetry();
        await checkDiscovery();
      }
      await git(["add", "--", ...allChanges]);
      const staged = (await git(["diff", "--cached", "--name-only", "-z"]))
        .split("\0")
        .filter(Boolean)
        .sort();
      requireState(
        JSON.stringify(staged) === JSON.stringify([...allChanges].sort()),
        "publication_staged_set_changed",
      );
      await git(["commit", "-m", `更新活动与粉丝资料：${runId}`]);
      const newSha = await gitValue(["rev-parse", "HEAD"]);
      requireState(
        /^[a-f0-9]{40}$/u.test(newSha) && newSha !== baseSha,
        "publication_new_sha",
      );
      requireState(
        (await gitValue(["status", "--porcelain=v1", "-uall"])) === "",
        "publication_post_commit_dirty",
      );
      await verifyFrozenChanges();
      requireState(
        (await inspectPublicationCandidate(source)).manifestSha256 ===
          candidate.manifestSha256,
        "publication_post_commit_manifest_drift",
      );
      (deps.assertEnabled ?? assertMaintenanceEnabled)();
      // 构建、浏览器校验可能跨日；推送前仍须是原签收和同日归档。
      if (discovery) await checkDiscovery();
      await verifyRetry();
      await git(["push", "origin", "HEAD:main"]);
      requireState(
        (await gitValue(["ls-remote", "origin", "refs/heads/main"])).split(
          /\s+/u,
        )[0] === newSha,
        "publication_push_unverified",
      );
      requireState(
        (await gitValue(["rev-parse", "HEAD"])) === newSha &&
          (await gitValue(["status", "--porcelain=v1", "-uall"])) === "",
        "publication_post_push_drift",
      );
      if (npmRetry) {
        await verifyRetry();
        await checkDiscovery();
      }
      const date = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(deps.now());
      const release = `auto-${date}-${newSha.slice(0, 12)}`;
      const verified = {
        schemaVersion: "idol-publication-verified-v1",
        runId,
        baseSha,
        newSha,
        source,
        repoRoot,
        manifestSha256: candidate.manifestSha256,
        gitPushVerified: true,
        browserVerified: true,
      };
      const verificationRoot = path.join(publishRoot, "verified");
      await mkdir(verificationRoot, { recursive: true, mode: 0o700 });
      await exclusiveJson(
        path.join(verificationRoot, `${runId}.json`),
        verified,
      );
      requireState(
        JSON.stringify(await deps.baseline()) ===
          JSON.stringify(frozenBaseline),
        "publication_online_preimage_drift",
      );
      const request = {
        schemaVersion: "idol-publish-request-v1",
        runId,
        release,
        source,
        repoRoot,
        baseSha,
        newSha,
        manifestSha256: candidate.manifestSha256,
        publicFileCount: candidate.publicFileCount,
        ...frozenBaseline,
        verificationSha256: sha256(encode(verified)),
      };
      // root 只能消费完全签收的候选。上一轮的动态生成页以仓库清单为准，派生维护源必须同步。
      for (const item of updates.filter((item) =>
        FEED_DERIVED.includes(item.name),
      ))
        await replaceOwned(
          path.join(stageRoot, "site", item.name),
          item.next,
          item.previous,
        );
      await exclusiveJson(pending, request);
      requireState(
        (await bytes(pending)).equals(encode(request)),
        "publication_pending_drift",
      );
      requireState(
        (await bytes(preparing)).equals(encode(preparation)),
        "publication_preparing_drift",
      );
      await verifyRetry();
      await unlink(preparing);
      return { changed: true, requestPath: pending };
    } finally {
      await lock.close();
      requireState(
        (await bytes(lockPath, 10_000)).equals(encode({ runId })),
        "publication_prepare_lock_changed",
      );
      await unlink(lockPath);
    }
  };
}
export const preparePublication = createPublicationPreparer({
  mediaVault: process.env.IDOL_MEDIA_VAULT === "1",
  base: BASE,
  command,
  browser: validatePublicationCandidate,
  baseline,
  now: () => new Date(),
});
