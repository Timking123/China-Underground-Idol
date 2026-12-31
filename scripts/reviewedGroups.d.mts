/** 供物化后的维护程序使用，输入在运行时逐项校验。 */
export function parseReview(value: string): unknown;
export function readCurrentReview(root: string): Promise<unknown>;
export function eventGroupIds(
  displayText: string,
  review: unknown,
  expected?: readonly string[],
): string[];
export function reviewedDirectory(
  groups: Record<string, unknown>[],
  review: unknown,
  mode: "current" | "archive",
  now: Date,
): { groups: Record<string, unknown>[] };
