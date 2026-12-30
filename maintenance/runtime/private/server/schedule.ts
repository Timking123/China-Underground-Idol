import { requireState } from "../src/sourceRegistry.ts";

// 2027 年元旦恰是周五。原有周五槽到此自然闭合，不改变历史计划的字节和截止时间。
export const MONTHLY_FROM = "2027-01-01";
const OFFSET = 8 * 3_600_000;
export function shanghaiDay(now: Date): string {
  requireState(Number.isFinite(now.getTime()), "invalid_schedule_clock");
  return new Date(now.getTime() + OFFSET).toISOString().slice(0, 10);
}

export function showWeek(now: Date): string {
  const local = new Date(shanghaiDay(now) + "T00:00:00Z");
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 2) % 7));
  return local.toISOString().slice(0, 10);
}

export function profileMonth(now: Date) {
  const date = shanghaiDay(now).slice(0, 7) + "-01";
  const next = new Date(date + "T00:00:00Z");
  next.setUTCMonth(next.getUTCMonth() + 1);
  return {
    date,
    due:
      date >= MONTHLY_FROM &&
      now.getTime() >= Date.parse(date + "T02:00:00+08:00"),
    closesAt: new Date(next.getTime() - OFFSET).toISOString(),
  };
}
