import type { EventRecord } from "../events/model";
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

/** 行程、图谱和订阅共用的只读版本核对。仅保留本页已知冲突的场次 ID。 */
export function createTripGuard(
  storage: PreferenceStorage | undefined,
  dataTime: number | null,
  ids = new Set<string>(),
) {
  function remember(
    entries: readonly Trip[],
    events: readonly EventRecord[],
    pageTime: number | null,
  ) {
    if (!entries.length) return;
    const index = new Map(events.map((event) => [event.id, event]));
    for (const saved of entries) {
      const original = index.get(saved.id);
      if (original && outdatedTrip(saved, original, pageTime))
        ids.add(saved.id);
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
    // 只据有版本的历史副本判断先后，不能用旧通知回填清单或阻断更新的主档。
    for (const raw of [change.newValue, change.oldValue]) {
      if (typeof raw !== "string") continue;
      const rows = parseTrips(raw);
      if (rows)
        remember(
          rows.filter((row) => row.dataTime !== null),
          events,
          dataTime,
        );
    }
    return true;
  }

  function conflicts(
    events: readonly EventRecord[],
    pageTime: number | null = dataTime,
    local?: { trips: readonly Trip[]; lastRead: string | null; mode: Mode },
  ): Set<string> {
    if (local) remember(local.trips, events, pageTime);
    // 导出时通知可能仍在排队，额外核对盘面；只读，不触发递归重绘。
    if (storage && (!local || local.mode === "persistent")) {
      try {
        const raw = storage.getItem(TRIPS_KEY);
        if (raw !== null && raw !== local?.lastRead)
          remember(parseTrips(raw) ?? [], events, pageTime);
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
  return { observe, conflicts };
}

/** 与关注独立保存。每次变更先读最新副本，添加、移除与确认均按明确意图执行。 */
export function createTrips(
  storage?: PreferenceStorage,
  dataTime: number | null = null,
) {
  let trips: Trip[] = [];
  let mode: Mode = storage ? "persistent" : "memory";
  let lastRead: string | null = null;
  const conflicts = new Set<string>();
  const guard = createTripGuard(storage, dataTime, conflicts);
  const listeners = new Set<() => void>();
  const notify = () => [...listeners].forEach((listener) => listener());
  function reload() {
    if (!storage || mode !== "persistent") return;
    try {
      const raw = storage.getItem(TRIPS_KEY);
      const parsed = raw === null ? [] : parseTrips(raw);
      if (parsed) {
        trips = parsed;
        lastRead = raw;
      } else mode = "protected";
    } catch {
      mode = "memory";
    }
  }
  reload();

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
    trips = next;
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

  return {
    dataTime,
    restoreCandidates,
    isStale: (id: string) => conflicts.has(id),
    read: () => ({ trips: structuredClone(trips), mode }),
    mode: () => mode,
    conflicts(
      events: readonly EventRecord[],
      pageTime: number | null = dataTime,
    ): Set<string> {
      return guard.conflicts(events, pageTime, { trips, lastRead, mode });
    },
    receive(change: TripChange, events: readonly EventRecord[]) {
      if (!guard.observe(change, events)) return;
      reload();
      notify();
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
      // 点击移除可能早于跨标签通知，先保留最新副本里的版本证据。
      const saved = trips.find((item) => item.id === id);
      if (
        saved &&
        (event?.id === id
          ? outdatedTrip(saved, event, dataTime)
          : saved.dataTime !== null &&
            (dataTime === null || saved.dataTime > dataTime))
      )
        conflicts.add(id);
      return save(
        trips.filter((item) => item.id !== id),
        "已取消准备去标记。",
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
      if (conflicts.has(event.id) || outdatedTrip(current, event, dataTime)) {
        conflicts.add(event.id);
        notify();
        return fail("本页资料较旧或版本冲突，已保留上次确认。请刷新页面。");
      }
      if (eventHasEnded(event, now)) return fail("历史场次仅供查看或移除。");
      return save(
        trips.map((item) => (item.id === event.id ? entry : item)),
        "已确认本场变化。",
      );
    },
    backup: () => encode(trips),
    restore(
      raw: string,
      known: RestoreCatalog,
      selection: "all" | "known" = "all",
      preview?: ReadonlySet<string>,
    ): Result {
      const entries = parseTrips(raw);
      if (!entries || !entries.length)
        return fail("备份格式、版本或内容无效，清单未更改。");
      reload();
      const { eligible, blocked } = restoreCandidates(entries, known);
      if (
        preview &&
        (preview.size !== eligible.length ||
          eligible.some((entry) => !preview.has(entry.id)))
      ) {
        notify();
        return fail(
          "本机清单已变化，未恢复任何场次。请重新选择备份并核对预览。",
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
    refresh() {
      reload();
      notify();
    },
  };
}
export type TripStore = ReturnType<typeof createTrips>;
