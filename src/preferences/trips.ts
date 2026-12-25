import type { EventRecord } from "../events/model";
import {
  eventVerificationSnapshot,
  type EventVerificationSnapshot,
} from "../events/verification.ts";
import type { PreferenceStorage, PreferenceSnapshot } from "./model";

export const TRIPS_KEY = "idol.trips.v1";
export const MAX_TRIP_BYTES = 1024 * 1024;
const LIMIT = 500;
export type Trip = EventVerificationSnapshot &
  Pick<EventRecord, "id" | "performers">;
type Mode = PreferenceSnapshot["storage"];
type Result = { ok: boolean; message: string };

export function snapshot(event: EventRecord): Trip {
  return {
    id: event.id,
    ...eventVerificationSnapshot(event),
    performers: event.performers.map(({ groupId, name }) => ({
      groupId,
      name,
    })),
  };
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
function validTrip(row: unknown): row is Trip {
  if (
    !exact(row, fields) ||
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
      value.version !== 1 ||
      !Array.isArray(value.trips) ||
      value.trips.length > LIMIT ||
      !value.trips.every(validTrip)
    )
      return null;
    const trips: Trip[] = value.trips;
    return new Set(trips.map((item) => item.id)).size === trips.length
      ? trips
      : null;
  } catch {
    return null;
  }
}

const encode = (trips: Trip[]) => JSON.stringify({ version: 1, trips });
const fail = (message: string): Result => ({ ok: false, message });

/** 与关注独立保存。每次变更先读最新副本，添加、移除与确认均按明确意图执行。 */
export function createTrips(storage?: PreferenceStorage) {
  let trips: Trip[] = [];
  let mode: Mode = storage ? "persistent" : "memory";
  const listeners = new Set<() => void>();
  const notify = () => [...listeners].forEach((listener) => listener());
  function reload() {
    if (!storage || mode !== "persistent") return;
    try {
      const raw = storage.getItem(TRIPS_KEY);
      const parsed = raw === null ? [] : parseTrips(raw);
      if (parsed) trips = parsed;
      else mode = "protected";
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
      } catch {
        mode = "memory";
      }
    }
    trips = next;
    notify();
    return { ok: true, message };
  }

  return {
    read: () => ({ trips: structuredClone(trips), mode }),
    mode: () => mode,
    has: (id: string) => trips.some((item) => item.id === id),
    add(event: EventRecord): Result {
      reload();
      if (trips.some((item) => item.id === event.id)) {
        notify();
        return { ok: true, message: "此场已在准备去清单中。" };
      }
      const entry = snapshot(event);
      if (
        !validTrip(entry) ||
        event.status === "cancelled" ||
        event.status === "postponed"
      )
        return fail("此场安排暂不可加入，请查看演出详情。");
      return save([...trips, entry], "已加入准备去。");
    },
    remove(id: string): Result {
      reload();
      return save(
        trips.filter((item) => item.id !== id),
        "已取消准备去标记。",
      );
    },
    confirm(previous: Trip, event: EventRecord): Result {
      reload();
      const current = trips.find((item) => item.id === event.id);
      const entry = snapshot(event);
      if (
        !current ||
        JSON.stringify(current) !== JSON.stringify(previous) ||
        !validTrip(entry)
      ) {
        notify();
        return fail("清单或资料已变化，请重新查看。");
      }
      return save(
        trips.map((item) => (item.id === event.id ? entry : item)),
        "已确认本场变化。",
      );
    },
    backup: () => encode(trips),
    restore(raw: string, known: ReadonlySet<string>): Result {
      const entries = parseTrips(raw);
      if (!entries || !entries.length)
        return fail("备份格式、版本或内容无效，清单未更改。");
      if (entries.some((entry) => !known.has(entry.id)))
        return fail("备份含当前无法核实的场次，整份未导入。请保留原文件。");
      reload();
      const existing = new Set(trips.map((item) => item.id));
      const added = entries.filter((item) => !existing.has(item.id));
      if (!added.length) {
        notify();
        return { ok: true, message: "这些场次已在清单中，保留本机记录。" };
      }
      return save(
        [...trips, ...added],
        "已恢复 " + added.length + " 场，原有记录未覆盖。",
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
