// 定时触发的时间计算：cron（五字段加时区）、一次性时间点、相对时长。纯函数，不读系统时钟、不开定时器。
// 语法与夏令时的跳变交给 croner；这里只加项目约定：标准五字段、最短间隔、时长上限。
import { Cron } from "croner";
import type { TaskSchedule } from "./types.js";

/** 唤起模型的任务（session / wake）相邻两次触发的最短间隔。 */
export const MIN_INTERVAL_MS = 5 * 60_000;

/** after 的最长跨度：365 天。 */
export const MAX_AFTER_MS = 365 * 24 * 60 * 60_000;

const UNIT_MS = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 } as const;

const AFTER_FORMAT =
  "after must be a positive integer followed by m, h or d (e.g. 90m, 2h, 3d)";

/** Server 所在时区（IANA 名）。 */
export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function isTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 五字段 cron 加时区的校验；返回问题（英文一句话），没问题返回 null。 */
export function cronProblem(expr: string, timezone: string): string | null {
  const trimmed = expr.trim();
  const fields = trimmed === "" ? [] : trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return `cron needs 5 fields (minute hour day month weekday), got ${fields.length}`;
  }
  if (!isTimezone(timezone)) {
    return `timezone '${timezone}' is not a valid IANA timezone (e.g. Asia/Shanghai, America/New_York)`;
  }
  try {
    // paused：不挂定时器，只借它校验语法。
    new Cron(expr, { timezone, paused: true, mode: "5-part" });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return `cron '${expr}' is not valid: ${reason}`;
  }
  return null;
}

// 表达式或时区不合法就抛错（错的就是 cronProblem 那句话），其余交 croner。
const cronOf = (schedule: { cron: string; timezone: string }): Cron => {
  const problem = cronProblem(schedule.cron, schedule.timezone);
  if (problem) throw new Error(problem);
  return new Cron(schedule.cron, {
    timezone: schedule.timezone,
    paused: true,
    mode: "5-part",
  });
};

/** 严格晚于 after 的 count 次触发。 */
export function nextRuns(
  schedule: { cron: string; timezone: string },
  after: Date,
  count: number,
): Date[] {
  return cronOf(schedule).nextRuns(count, after);
}

/** 下一次触发：cron 取第一个；at 晚于 after 才有。 */
export function nextRun(schedule: TaskSchedule, after: Date): Date | null {
  if ("cron" in schedule) return nextRuns(schedule, after, 1)[0] ?? null;
  const at = new Date(schedule.at);
  return at.getTime() > after.getTime() ? at : null;
}

/** (from, to] 内 cron 的触发次数，数到 limit 就停（停机期间错过了几次）。 */
export function countRuns(
  schedule: { cron: string; timezone: string },
  from: Date,
  to: Date,
  limit = 1000,
): number {
  const toMs = to.getTime();
  let n = 0;
  for (const run of cronOf(schedule).enumerate(from)) {
    if (run.getTime() > toMs) break;
    n += 1;
    if (n >= limit) break;
  }
  return n;
}

/** 前 50 次触发里相邻间隔小于 minMs 就返回问题（点名最小间隔与哪两次）。 */
export function minIntervalProblem(
  schedule: { cron: string; timezone: string },
  from: Date,
  minMs = MIN_INTERVAL_MS,
): string | null {
  const runs = nextRuns(schedule, from, 50);
  for (let i = 1; i < runs.length; i += 1) {
    const prev = runs[i - 1];
    const next = runs[i];
    if (!prev || !next) break;
    const gapMs = next.getTime() - prev.getTime();
    if (gapMs < minMs) {
      return `cron fires too often: ${next.toISOString()} is ${gapMs / 60_000} minutes after ${prev.toISOString()}, the minimum interval is ${minMs / 60_000} minutes`;
    }
  }
  return null;
}

/** "90m" / "2h" / "3d"：正整数加 m / h / d，结果毫秒；不合法或超过 365 天抛错。 */
export function parseAfter(text: string): number {
  const m = /^(\d+)([mhd])$/.exec(text.trim());
  if (!m) throw new Error(AFTER_FORMAT);
  const n = Number(m[1]);
  if (n === 0) throw new Error(AFTER_FORMAT);
  const ms = n * UNIT_MS[m[2] as keyof typeof UNIT_MS];
  if (ms > MAX_AFTER_MS) {
    throw new Error(`after is longer than 365 days: ${text}`);
  }
  return ms;
}

/** ISO 8601 时间点，必须带 Z 或 ±hh:mm 偏移（没偏移就拒绝，不猜时区）。 */
export function parseAt(text: string): Date {
  const trimmed = text.trim();
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    throw new Error("at needs a timezone offset (Z or +08:00)");
  }
  const at = new Date(trimmed);
  if (Number.isNaN(at.getTime())) {
    throw new Error(`at is not a valid ISO 8601 time: ${text}`);
  }
  return at;
}
