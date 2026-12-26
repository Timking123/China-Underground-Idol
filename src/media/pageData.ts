import { readCatalog, loadScriptCatalog } from "../catalog/runtime";
import {
  validateCatalog,
  type CatalogGroup,
  type GroupCatalog,
  type CatalogSource,
} from "../catalog/model";
import { validateEventDataset, type EventDataset } from "../events/model";

export interface GroupPageData {
  schemaVersion: "idol-group-page-v1";
  catalog: GroupCatalog;
  events: EventDataset;
}
type Fetcher = (
  input: string,
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** HTTP 页面按需加载；file 模式由调用方保留旧普通脚本路径降级。 */
async function load(path: string, fetcher: Fetcher): Promise<unknown> {
  const response = await fetcher(path);
  if (!response.ok) throw new Error("资料暂时无法读取，请稍后重试。");
  return response.json();
}

export async function loadCatalogPage(
  fetcher: Fetcher = (url) => window.fetch(url),
): Promise<GroupCatalog> {
  const result = validateCatalog(
    await load("assets/page-data/catalog.json", fetcher),
  );
  if (!result.valid) throw new Error("团体列表资料校验失败。");
  return result.data;
}

export async function loadGroupPage(
  groupId: string,
  fetcher: Fetcher = (url) => window.fetch(url),
): Promise<GroupPageData> {
  if (!/^g\d{3,8}$/.test(groupId) || groupId.trim() !== groupId)
    throw new Error("团体编号无效。");
  const input = await load(`assets/page-data/groups/${groupId}.json`, fetcher);
  if (
    !input ||
    typeof input !== "object" ||
    !("schemaVersion" in input) ||
    input.schemaVersion !== "idol-group-page-v1" ||
    !("catalog" in input) ||
    !("events" in input)
  )
    throw new Error("团体档案格式无效。");
  const catalog = validateCatalog(input.catalog);
  // 发布时已用全档案校验关联；单页只携带实际出现的参演者 ID。
  const associatedIds = new Set<string>();
  if (
    input.events &&
    typeof input.events === "object" &&
    "events" in input.events &&
    Array.isArray(input.events.events)
  ) {
    for (const event of input.events.events) {
      if (
        !event ||
        typeof event !== "object" ||
        !Array.isArray(event.performers)
      )
        continue;
      for (const performer of event.performers)
        if (
          performer &&
          typeof performer.groupId === "string" &&
          /^g\d{3,8}$/.test(performer.groupId)
        )
          associatedIds.add(performer.groupId);
    }
  }
  const events = validateEventDataset(input.events, associatedIds);
  if (
    !catalog.valid ||
    !events.valid ||
    catalog.data.groups.length !== 1 ||
    catalog.data.groups[0]?.id !== groupId ||
    events.data.events.some(
      (event) =>
        !event.performers.some((performer) => performer.groupId === groupId),
    )
  )
    throw new Error("团体档案关联校验失败。");
  return {
    schemaVersion: "idol-group-page-v1",
    catalog: catalog.data,
    events: events.data,
  };
}

export type GroupReadIssue =
  "timeout" | "missing" | "network" | "invalid" | "mismatch" | "unsupported";
export type RecoveryRecord = Pick<
  CatalogGroup,
  "name" | "status" | "activity"
> & {
  sha256: string;
  source: Omit<CatalogSource, "note"> | null;
};
export interface GroupRecovery {
  archiveDate: string;
  groups: Record<string, RecoveryRecord>;
  // 仅正式团页含索引方法。普通开发脚本仍可直接读取原始 JSON。
  recoveryFor?: (id: string) => RecoveryRecord | undefined;
  imageIndexFor?: (id: string) => number | undefined;
}
export interface GroupEdition {
  archiveDate: string;
  sha256: string;
  events: EventDataset;
}
type PageFetcher = (url: string, init: RequestInit) => ReturnType<Fetcher>;

// 比较同批目录的单团内容和完整活动子集。历史基线日期相同也可能已换号或改场。
async function sameEdition(page: GroupPageData, expected: GroupEdition) {
  const group = page.catalog.groups[0];
  if (
    page.catalog.archiveDate !== expected.archiveDate ||
    JSON.stringify(page.events) !==
      JSON.stringify({
        ...expected.events,
        events: expected.events.events.filter((event) =>
          event.performers.some((performer) => performer.groupId === group.id),
        ),
      })
  )
    return false;
  return matchesGroup(group, expected.sha256);
}

export async function matchesGroup(group: CatalogGroup, sha256: string) {
  if (!globalThis.crypto?.subtle) return false;
  const bytes = new TextEncoder().encode(JSON.stringify(group));
  const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return (
    Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("") === sha256
  );
}

export async function readGroupWithRetry(
  id: string,
  expected: GroupEdition | (() => GroupEdition | null),
  fetcher: PageFetcher = (url, init) => window.fetch(url, init),
  timeoutMs = 3000,
): Promise<
  | { valid: true; data: GroupCatalog; errors: [] }
  | { valid: false; issues: GroupReadIssue[] }
> {
  if (typeof globalThis.crypto?.subtle?.digest !== "function")
    return { valid: false, issues: ["unsupported"] };
  const issues: GroupReadIssue[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const control = new AbortController();
    let issue: GroupReadIssue = "network";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 限时覆盖响应正文；即使底层请求未响应取消，也不能卡住恢复界面。
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          control.abort();
          reject(new Error("单团资料读取超时"));
        }, timeoutMs);
      });
      const pending = Promise.race([
        loadGroupPage(id, async (url) => {
          const response = await fetcher(url, {
            credentials: "omit",
            signal: control.signal,
            cache: attempt ? "reload" : "default",
          });
          if (control.signal.aborted) throw new Error("已取消单团请求");
          if ("status" in response && response.status === 404)
            issue = "missing";
          if (response.ok) issue = "invalid";
          return response;
        }),
        timeout,
      ]);
      // 已确认团号后先发出无凭据请求，再同步校验内联演出。主档无效时取消，不重试、不消费响应。
      if (typeof expected === "function") {
        let edition;
        try {
          edition = expected();
        } catch {
          // 本地校验异常也应停止，不能把它误报为网络波动并重复请求。
          edition = null;
        }
        if (!edition) {
          control.abort();
          void pending.catch(() => {});
          return { valid: false, issues: ["invalid"] };
        }
        expected = edition;
      }
      const page = await pending;
      issue = "mismatch";
      if (await sameEdition(page, expected))
        return { valid: true, errors: [], data: page.catalog };
    } catch {
      if (control.signal.aborted) issue = "timeout";
    } finally {
      clearTimeout(timer);
    }
    issues.push(issue);
  }
  return { valid: false, issues };
}

// 仅 file: 保留旧的普通脚本入口。HTTP 失败不再触发全目录下载。
export async function readOfflineCatalog(): Promise<
  ReturnType<typeof readCatalog>
> {
  if (
    window.IDOL_GROUPS_DATA !== undefined ||
    window.location.protocol !== "file:"
  )
    return readCatalog();
  const source = document
    .querySelector<HTMLTemplateElement>("#offline-group-catalog")
    ?.content.querySelector("script");
  return source?.getAttribute("src") === "assets/groups-data.js"
    ? loadScriptCatalog()
    : readCatalog();
}
