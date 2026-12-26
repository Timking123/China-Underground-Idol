import type { EventRecord } from "../events/model";
import { normalizeRegionName } from "../catalog/model.ts";
import type { FeedScope } from "../subscriptions/model";
import { eventHasEnded } from "../events/facts.ts";
import {
  eventVerificationSnapshot,
  type EventVerificationSnapshot,
} from "../events/verification.ts";
import type { PreferenceStorage, PreferenceSnapshot } from "./model";

export const TRIPS_KEY = "idol.trips.v1";
export const MAX_TRIP_BYTES = 1024 * 1024;
const LIMIT = 500;
type LegacyTrip = EventVerificationSnapshot &
  Pick<EventRecord, "id" | "performers">;
export type Trip = LegacyTrip & {
  dataTime: number | null;
  notes: string | null;
};
type Mode = PreferenceSnapshot["storage"];
type Result = { ok: boolean; message: string };
type RestoreCatalog = ReadonlyMap<string, EventRecord> | ReadonlySet<string>;

// 已校验的行程只有阵容是嵌套数据。保留旧版空字段和字段顺序，避免共享可变引用。
function copyTrip(trip: Trip): Trip {
  return {
    ...trip,
    performers: trip.performers.map((performer) => ({ ...performer })),
  };
}

export function snapshot(
  event: EventRecord,
  dataTime: number | null = null,
): Trip {
  return {
    id: event.id,
    dataTime,
    notes: event.notes,
    ...eventVerificationSnapshot(event),
    performers: event.performers.map(({ groupId, name }) => ({
      groupId,
      name,
    })),
  };
}

export function canAddTrip(event: EventRecord, now = new Date()): boolean {
  return (
    event.status !== "cancelled" &&
    event.status !== "postponed" &&
    !eventHasEnded(event, now)
  );
}

/** 以主档编辑时间判定资料先后，不使用用户点击时刻。相同代际的矛盾信息也不能反向覆盖。 */
export function outdatedTrip(
  saved: Trip,
  event: EventRecord,
  dataTime: number | null,
): boolean {
  if (saved.dataTime === null) {
    // 旧清单不能证明复办公告晚于取消或延期，不把缺失的时间当成最早版本。
    return (
      (saved.status === "cancelled" && event.status !== "cancelled") ||
      (saved.status === "postponed" &&
        (event.status === "scheduled" || event.status === "unconfirmed"))
    );
  }
  if (dataTime === null || dataTime < saved.dataTime) return true;
  if (dataTime > saved.dataTime) return false;
  const current = snapshot(event, dataTime);
  return (Object.keys(current) as (keyof Trip)[]).some((key) =>
    key === "performers"
      ? current.performers.length !== saved.performers.length ||
        current.performers.some(
          (p, i) =>
            p.groupId !== saved.performers[i].groupId ||
            p.name !== saved.performers[i].name,
        )
      : current[key] !== saved[key],
  );
}

function exact(
  value: unknown,
  fields: string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((key) => Object.hasOwn(value, key))
  );
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    [...value].length <= max &&
    // eslint-disable-next-line no-control-regex -- 拒绝控制字符、标记及方向覆盖字符。
    !/[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value)
  );
}

const fields = [
  "id",
  "title",
  "city",
  "province",
  "date",
  "status",
  "venue",
  "address",
  "opensAt",
  "startsAt",
  "endsAt",
  "performers",
];
function validLegacyFields(row: unknown, keys = fields): row is LegacyTrip {
  if (
    !exact(row, keys) ||
    !text(row.id, 100) ||
    !/^e-[a-z0-9-]+$/u.test(row.id) ||
    !text(row.title, 160) ||
    typeof row.status !== "string" ||
    !["scheduled", "postponed", "cancelled", "unconfirmed"].includes(
      row.status,
    ) ||
    typeof row.date !== "string" ||
    !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(row.date) ||
    !Number.isFinite(Date.parse(row.date)) ||
    new Date(row.date).toISOString().slice(0, 10) !== row.date ||
    (row.venue !== null && !text(row.venue, 240)) ||
    (row.address !== null && !text(row.address, 500))
  )
    return false;
  for (const region of [row.province, row.city]) {
    if (
      region !== null &&
      (!text(region, 40) || !/^[\p{Script=Han}·]+$/u.test(region))
    )
      return false;
  }
  const { opensAt, startsAt, endsAt, performers } = row;
  for (const time of [opensAt, startsAt, endsAt]) {
    if (
      time !== null &&
      (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time))
    )
      return false;
  }
  if (
    typeof startsAt === "string" &&
    ((typeof opensAt === "string" && opensAt > startsAt) ||
      (typeof endsAt === "string" && endsAt <= startsAt))
  )
    return false;
  return (
    Array.isArray(performers) &&
    performers.length <= 200 &&
    performers.every(
      (p) =>
        exact(p, ["groupId", "name"]) &&
        text(p.name, 160) &&
        (p.groupId === null ||
          (typeof p.groupId === "string" && /^g\d{3,8}$/u.test(p.groupId))),
    )
  );
}

function validTrip(row: unknown): row is Trip {
  if (!validLegacyFields(row, [...fields, "dataTime", "notes"])) return false;
  const { dataTime, notes } = row as Trip;
  if (
    dataTime !== null &&
    (!Number.isSafeInteger(dataTime) ||
      !Number.isFinite(new Date(dataTime).getTime()))
  )
    return false;
  if (notes === null) return dataTime === null;
  // 公开说明允许换行，展示仍只用 textContent。
  return (
    typeof notes === "string" &&
    [...notes].length <= 4000 &&
    !/[<>\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(
      notes.replace(/[\t\r\n]/gu, ""),
    )
  );
}

function fits(raw: string): boolean {
  return (
    raw.length <= MAX_TRIP_BYTES &&
    new TextEncoder().encode(raw).length <= MAX_TRIP_BYTES
  );
}

/** 只接收站内快照。来源、链接和当前状态总是另读已校验主档。 */
export function parseTrips(raw: string): Trip[] | null {
  if (!fits(raw)) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !exact(value, ["version", "trips"]) ||
      (value.version !== 1 && value.version !== 2) ||
      !Array.isArray(value.trips) ||
      value.trips.length > LIMIT
    )
      return null;
    // 只在内存展开旧快照。没有记录的版本和公开说明不能由本页资料代填。
    const trips: Trip[] = [];
    for (const row of value.trips) {
      if (value.version === 1 && validLegacyFields(row))
        trips.push({ ...row, dataTime: null, notes: null });
      else if (value.version === 2 && validTrip(row)) trips.push(row);
      else return null;
    }
    return new Set(trips.map((item) => item.id)).size === trips.length
      ? trips
      : null;
  } catch {
    return null;
  }
}

function encode(trips: Trip[]): string {
  // 纯旧版清单保留紧凑格式，避免补写空字段使临近容量上限的旧备份无法再导入。
  if (
    trips.length &&
    trips.every((trip) => trip.dataTime === null && trip.notes === null)
  ) {
    const legacy = trips.map((row) =>
      Object.fromEntries(
        fields.map((field) => [field, row[field as keyof LegacyTrip]]),
      ),
    );
    return JSON.stringify({ version: 1, trips: legacy });
  }
  return JSON.stringify({ version: 2, trips });
}
const fail = (message: string): Result => ({ ok: false, message });

type TripChange = Pick<
  StorageEvent,
  "key" | "storageArea" | "oldValue" | "newValue"
>;

function newerThanPage(
  saved: Trip,
  pageTime: number | null,
): saved is Trip & { dataTime: number } {
  return (
    saved.dataTime !== null && (pageTime === null || saved.dataTime > pageTime)
  );
}

/** 行程、图谱和订阅共用的只读版本核对。跨代证据只在本页内使用。 */
function createVersionGuard(
  storage: PreferenceStorage | undefined,
  dataTime: number | null,
  ids: Set<string>,
  onNewer: (saved: Trip & { dataTime: number }) => void,
  changed?: () => void,
) {
  const legacy = new Set<string>();
  function block(saved: Trip) {
    // 只有无代际的延期可以明确核对升级。取消和有版本的冲突不能被旧文件降级或解锁。
    if (saved.dataTime === null && saved.status === "postponed") {
      if (!ids.has(saved.id)) legacy.add(saved.id);
    } else if (legacy.delete(saved.id)) changed?.();
    if (!ids.has(saved.id)) {
      ids.add(saved.id);
      changed?.();
    }
  }

  function remember(
    entries: readonly Trip[],
    events: readonly EventRecord[],
    pageTime: number | null,
    live = false,
  ) {
    if (!entries.length) return;
    const index = new Map(events.map((event) => [event.id, event]));
    for (const saved of entries) {
      // 通知可乱序，盘面也可能领先。先交给各自的导出保护，再查旧页是否有同一场。
      if (newerThanPage(saved, pageTime)) onNewer(saved);
      const original = index.get(saved.id);
      if (!original) continue;
      if (outdatedTrip(saved, original, pageTime)) block(saved);
      else if (
        live &&
        saved.dataTime !== null &&
        saved.dataTime === pageTime &&
        legacy.delete(saved.id)
      ) {
        ids.delete(saved.id);
        changed?.();
      }
    }
  }

  function observe(
    change: TripChange,
    events: readonly EventRecord[],
  ): boolean {
    if (!storage || change.storageArea !== storage) return false;
    if (change.key === null)
      return change.newValue === null && change.oldValue === null;
    if (change.key !== TRIPS_KEY) return false;
    // 休眠期间可能先确认、再移除，唤醒时磁盘已空。逐份校验通知两端，
    // v1 只保留取消、延期与本页矛盾的证据。通知不能回填清单或解除保护。
    for (const raw of [change.newValue, change.oldValue]) {
      if (typeof raw !== "string") continue;
      const rows = parseTrips(raw);
      if (rows) remember(rows, events, dataTime);
    }
    return true;
  }

  function conflicts(
    events: readonly EventRecord[],
    pageTime: number | null = dataTime,
    local?: { trips: readonly Trip[]; lastRead: string | null; mode: Mode },
  ): Set<string> {
    if (local)
      remember(local.trips, events, pageTime, local.mode !== "persistent");
    // 导出时通知可能仍在排队，额外核对盘面；只读，不触发递归重绘。
    if (storage && (!local || local.mode === "persistent")) {
      try {
        const raw = storage.getItem(TRIPS_KEY);
        if (raw !== null && raw !== local?.lastRead)
          remember(parseTrips(raw) ?? [], events, pageTime, true);
        else if (local && raw === local.lastRead && legacy.size)
          remember(local.trips, events, pageTime, true);
      } catch {
        // 无法读取时保留已经核实的风险。
      }
    }
    return new Set(
      ids.size
        ? events.filter((event) => ids.has(event.id)).map((event) => event.id)
        : [],
    );
  }
  return {
    observe,
    conflicts,
    block,
    legacyOnly: (id: string) => legacy.has(id),
  };
}

/** 手动日历按当前筛选核对同一场的最新资料，不能把历史归属当成当前安排。 */
export function createTripGuard(
  storage: PreferenceStorage | undefined,
  dataTime: number | null,
  ids = new Set<string>(),
  changed?: () => void,
) {
  const newer = new Map<string, Trip>();
  const guard = createVersionGuard(storage, dataTime, ids, remember, changed);
  function remember(saved: Trip & { dataTime: number }) {
    if (saved.dataTime <= (newer.get(saved.id)?.dataTime ?? -Infinity)) return;
    // 先看新版归属时原场次可能不在本次筛选中。两份证据同时保留，切回原范围仍须复核。
    newer.set(saved.id, copyTrip(saved));
    changed?.();
    guard.block(saved);
  }
  return {
    ...guard,
    block(saved: Trip) {
      if (newerThanPage(saved, dataTime)) remember(saved);
      else guard.block(saved);
    },
    newerSnapshots: () => Array.from(newer.values(), copyTrip),
  };
}

type Scope = Pick<FeedScope, "type" | "id">;

/** 订阅会向历次归属发送更正。仅在本标签的已发布范围中记录受影响的 ID，
 * 不保留历史正文，不扩充可选订阅，也不将本机记录写入公开台账或 ICS。 */
export function createFeedTripGuard(
  storage: PreferenceStorage | undefined,
  dataTime: number | null,
  feeds: readonly Scope[],
) {
  const scopes = new Map(
    feeds.map(({ type, id }) => [
      type + ":" + id,
      { ids: new Set<string>(), overflow: false },
    ]),
  );
  function remember(key: string, id: string) {
    const entry = scopes.get(key);
    if (!entry || entry.overflow || entry.ids.has(id)) return;
    // 多次导入或切换清单可能累计超过单份上限。只降级该范围的计数，不能解锁下载。
    if (entry.ids.size >= LIMIT) entry.overflow = true;
    else entry.ids.add(id);
  }
  const guard = createVersionGuard(storage, dataTime, new Set(), (saved) => {
    if (saved.city)
      remember("city:" + normalizeRegionName(saved.city), saved.id);
    for (const { groupId } of saved.performers)
      if (groupId) remember("group:" + groupId, saved.id);
  });
  return {
    observe: guard.observe,
    conflicts(
      events: readonly EventRecord[],
      scope: Scope | undefined,
      originalIds: readonly string[],
    ) {
      const stale = guard.conflicts(events);
      const entry = scope && scopes.get(scope.type + ":" + scope.id);
      const ids = new Set(originalIds.filter((id) => stale.has(id)));
      if (entry) for (const id of entry.ids) ids.add(id);
      return { ids, overflow: entry?.overflow ?? false };
    },
  };
}

/** 与关注独立保存。每次变更先读最新副本，添加、移除与确认均按明确意图执行。 */
export function createTrips(
  storage?: PreferenceStorage,
  dataTime: number | null = null,
) {
  if (!Number.isFinite(dataTime)) dataTime = null;
  let trips: Trip[] = [];
  let mode: Mode = storage ? "persistent" : "memory";
  let lastRead: string | null = null;
  const conflicts = new Set<string>();
  // 读盘和核对通知两端可能同时发现变化，合并到一次通知中，避免在只读核对时递归重绘。
  let pending = false;
  const guard = createTripGuard(storage, dataTime, conflicts, () => {
    pending = true;
  });
  const listeners = new Set<() => void>();
  const notify = () => {
    pending = false;
    [...listeners].forEach((listener) => listener());
  };
  function replaceLocal(next: Trip[]) {
    // 通知可能仍在排队。本机读取后即可能移除或重新加载，不能等到下一次页面筛选才留证。
    for (const saved of next)
      if (newerThanPage(saved, dataTime)) guard.block(saved);
    trips = next;
  }
  function reload() {
    if (!storage || mode !== "persistent") return;
    try {
      const raw = storage.getItem(TRIPS_KEY);
      if (raw === lastRead) return;
      const parsed = raw === null ? [] : parseTrips(raw);
      if (parsed) {
        replaceLocal(parsed);
        lastRead = raw;
      } else mode = "protected";
    } catch {
      mode = "memory";
    }
    pending = true;
  }
  reload();
  pending = false;

  function publishChanges() {
    reload();
    if (pending) notify();
  }

  // 聚焦、重新可见和导出都可能先于 storage 通知。暂存清单仍只使用本页副本。
  function sync() {
    if (mode === "persistent") publishChanges();
  }

  // 存储允许空清单，恢复入口只接受有场次的文件。下载判断和内容取自同一次同步。
  function backupForDownload() {
    sync();
    return trips.length ? encode(trips) : null;
  }

  function save(next: Trip[], message: string): Result {
    if (next.length > LIMIT) return fail("准备去最多保存 500 场，清单未更改。");
    const raw = encode(next);
    if (!fits(raw))
      return fail("清单超过 1 MB，未写入。请先导出备份并移除部分场次。");
    if (storage && mode === "persistent") {
      try {
        storage.setItem(TRIPS_KEY, raw);
        lastRead = raw;
      } catch {
        mode = "memory";
      }
    }
    replaceLocal(next);
    notify();
    return { ok: true, message };
  }

  // 预览与写入均比对主档。未确认导入的备份不写入标签页冲突集，避免取消预览后误锁。
  function restoreCandidates(entries: readonly Trip[], known?: RestoreCatalog) {
    const existing = new Set(trips.map((item) => item.id));
    const eligible: Trip[] = [];
    const blocked: Trip[] = [];
    for (const entry of entries) {
      if (existing.has(entry.id)) continue;
      const event = known && "get" in known ? known.get(entry.id) : undefined;
      // 旧调用方只有 ID 集合时仍可判断代际。未收录的场次保留在待核实区。
      const outdated = event
        ? outdatedTrip(entry, event, dataTime)
        : (!known || known.has(entry.id)) &&
          entry.dataTime !== null &&
          (dataTime === null || entry.dataTime > dataTime);
      if (conflicts.has(entry.id) || outdated) blocked.push(entry);
      else eligible.push(entry);
    }
    return { eligible, blocked };
  }

  function canUpgradeLegacy(saved: Trip, event: EventRecord, now: Date) {
    return (
      saved.id === event.id &&
      saved.dataTime === null &&
      saved.status === "postponed" &&
      dataTime !== null &&
      event.status === "scheduled" &&
      !eventHasEnded(event, now) &&
      (!conflicts.has(saved.id) || guard.legacyOnly(saved.id))
    );
  }
  function legacyCandidates(
    blocked: readonly Trip[],
    known: RestoreCatalog,
    now = new Date(),
  ) {
    if (!("get" in known)) return [];
    return blocked.filter((entry) => {
      const event = known.get(entry.id);
      return (
        event && entry.notes === null && canUpgradeLegacy(entry, event, now)
      );
    });
  }

  return {
    dataTime,
    restoreCandidates,
    canUpgradeLegacy,
    legacyCandidates,
    newerSnapshots() {
      guard.conflicts([], dataTime, { trips, lastRead, mode });
      return guard.newerSnapshots();
    },
    isStale: (id: string) => conflicts.has(id),
    read: () => ({ trips: trips.map(copyTrip), mode }),
    mode: () => mode,
    conflicts(
      events: readonly EventRecord[],
      pageTime: number | null = dataTime,
    ): Set<string> {
      return guard.conflicts(events, pageTime, { trips, lastRead, mode });
    },
    receive(change: TripChange, events: readonly EventRecord[]) {
      // 即使盘面没有变化，通知两端仍可能是改场后立即移除留下的唯一证据。
      if (guard.observe(change, events)) publishChanges();
    },
    has: (id: string) => trips.some((item) => item.id === id),
    add(event: EventRecord, now = new Date()): Result {
      reload();
      if (conflicts.has(event.id)) {
        notify();
        return fail("本场资料版本待核，请刷新后再试。");
      }
      if (trips.some((item) => item.id === event.id)) {
        notify();
        return { ok: true, message: "此场已在准备去清单中。" };
      }
      const entry = snapshot(event, dataTime);
      if (!validTrip(entry) || !canAddTrip(event, now))
        return fail("此场安排暂不可加入，请查看演出详情。");
      return save([...trips, entry], "已加入准备去。");
    },
    remove(id: string, event?: EventRecord): Result {
      reload();
      // 同代矛盾和无代际的取消、延期仍需与本页原场次比较。
      const saved = trips.find((item) => item.id === id);
      if (saved && event?.id === id && outdatedTrip(saved, event, dataTime))
        guard.block(saved);
      return save(
        trips.filter((item) => item.id !== id),
        conflicts.has(id)
          ? "已移除。请刷新后核对最新安排。"
          : "已取消准备去标记。",
      );
    },
    confirm(previous: Trip, event: EventRecord, now = new Date()): Result {
      reload();
      const current = trips.find((item) => item.id === event.id);
      const entry = snapshot(event, dataTime);
      if (
        !current ||
        JSON.stringify(current) !== JSON.stringify(previous) ||
        !validTrip(entry)
      ) {
        notify();
        return fail("清单或资料已变化，请重新查看。");
      }
      const outdated = outdatedTrip(current, event, dataTime);
      if (conflicts.has(event.id) || outdated) {
        if (outdated) guard.block(current);
        notify();
        return fail("本页资料较旧或版本冲突，已保留上次确认。请刷新页面。");
      }
      if (
        eventHasEnded(event, now) &&
        event.status !== "postponed" &&
        event.status !== "cancelled"
      )
        return fail("历史场次仅供查看或移除。");
      return save(
        trips.map((item) => (item.id === event.id ? entry : item)),
        "已确认本场变化。",
      );
    },
    upgradeLegacy(
      previous: Trip,
      event: EventRecord,
      now = new Date(),
    ): Result {
      reload();
      const current = trips.find((entry) => entry.id === event.id);
      const updated = snapshot(event, dataTime);
      if (
        !current ||
        JSON.stringify(current) !== JSON.stringify(previous) ||
        !canUpgradeLegacy(current, event, now) ||
        !validTrip(updated)
      ) {
        notify();
        return fail("清单或版本已变化，未更新旧记录。请重新核对。");
      }
      const result = save(
        trips.map((entry) => (entry.id === current.id ? updated : entry)),
        "已按核对后的安排更新本场旧记录。",
      );
      if (result.ok)
        guard.conflicts([event], dataTime, { trips, lastRead, mode });
      return result;
    },
    backupForDownload,
    backup: () => backupForDownload() ?? encode([]),
    restore(
      raw: string,
      known: RestoreCatalog,
      selection: "all" | "known" | "legacy" = "all",
      preview?: ReadonlySet<string>,
    ): Result {
      const entries = parseTrips(raw);
      if (!entries || !entries.length)
        return fail("备份格式、版本或内容无效，清单未更改。");
      reload();
      const { eligible, blocked } = restoreCandidates(entries, known);
      // 只按用户明确选择保留原延期快照，不能把导入本身当作同意重新定档。
      const candidates =
        selection === "legacy" ? legacyCandidates(blocked, known) : eligible;
      if (
        preview &&
        (preview.size !== candidates.length ||
          candidates.some((entry) => !preview.has(entry.id)))
      ) {
        notify();
        return fail(
          "本机清单已变化，未恢复任何场次。请重新选择备份并核对预览。",
        );
      }
      if (selection === "legacy") {
        if (!candidates.length) return fail("没有可保留的旧版延期记录。");
        return save(
          [...trips, ...candidates],
          "仅保留 " +
            candidates.length +
            " 场旧版延期记录，请在清单中逐场核对。其他记录请保留原备份。",
        );
      }
      const unknown = eligible.filter((item) => !known.has(item.id)).length;
      const added =
        selection === "known"
          ? eligible.filter((item) => known.has(item.id))
          : eligible;
      const skipped = blocked.length
        ? blocked.length + " 场因版本冲突未恢复，请保留原备份，刷新后核对。"
        : "";
      const notice = !unknown
        ? ""
        : selection === "known"
          ? "另有 " + unknown + " 场未收录，仅保留在原备份中，请保管原文件。"
          : "其中 " + unknown + " 场未收录，已单列待核实。";
      if (!added.length) {
        notify();
        if (blocked.length) return fail(skipped + notice);
        return {
          ok: true,
          message: notice || "这些场次已在清单中，保留本机记录。",
        };
      }
      return save(
        [...trips, ...added],
        "已恢复 " + added.length + " 场，原有记录未覆盖。" + notice + skipped,
      );
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sync,
    refresh() {
      reload();
      notify();
    },
  };
}
export type TripStore = ReturnType<typeof createTrips>;
