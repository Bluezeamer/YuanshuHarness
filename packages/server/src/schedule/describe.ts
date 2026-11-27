// 触发的人话与未来几次触发时间：批准卡片、任务视图（REST）共用。纯函数。
import { nextRuns, serverTimezone } from "./cron.js";
import type { TaskSchedule } from "./types.js";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const pad = (n: number) => String(n).padStart(2, "0");
const isNum = (f: string) => /^\d+$/.test(f);

// 星期字段：数字、逗号列表、a-b 范围；认不出返回 null（7 与 0 都是周日）
function weekdays(field: string): string | null {
  if (field === "1-5") return "工作日";
  const days: number[] = [];
  for (const part of field.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range) {
      for (let d = Number(range[1]); d <= Number(range[2]); d += 1)
        days.push(d % 7);
    } else if (/^\d$/.test(part)) days.push(Number(part) % 7);
    else return null;
  }
  return days.length ? `每周${days.map((d) => WEEKDAYS[d]).join("、")}` : null;
}

/** 五字段 cron 的人话；常见写法给短描述，其余原样写出表达式。 */
export function describeCron(expr: string): string {
  const [m = "", h = "", dom = "", mon = "", dow = ""] = expr
    .trim()
    .split(/\s+/);
  const at =
    isNum(h) && isNum(m) ? `${pad(Number(h))}:${pad(Number(m))}` : null;
  if (mon === "*" && dom === "*" && dow === "*") {
    if (m === "*" && h === "*") return "每分钟";
    const step = /^\*\/(\d+)$/.exec(m);
    if (step && h === "*") return `每 ${step[1]} 分钟`;
    if (isNum(m) && h === "*") return `每小时 ${pad(Number(m))} 分`;
    if (at) return `每天 ${at}`;
  }
  if (at && mon === "*" && dom === "*") {
    const days = weekdays(dow);
    if (days) return `${days} ${at}`;
  }
  if (at && mon === "*" && dow === "*" && isNum(dom))
    return `每月 ${Number(dom)} 日 ${at}`;
  return `cron ${expr.trim()}`;
}

const clock = (iso: string, timezone: string): string =>
  new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone,
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(iso));

/** 触发的人话：cron 带时区，一次性的写成 Server 所在时区的时间点。 */
export function describeSchedule(schedule: TaskSchedule): string {
  if ("cron" in schedule)
    return `${describeCron(schedule.cron)}（${schedule.timezone}）`;
  const tz = serverTimezone();
  return `一次 ${clock(schedule.at, tz)}（${tz}）`;
}

/** after 之后的前 count 次触发（ISO）：cron 往后数，一次性的只有那一次（要晚于 after）。 */
export function upcoming(
  schedule: TaskSchedule,
  after: Date,
  count = 3,
): string[] {
  if ("cron" in schedule)
    return nextRuns(schedule, after, count).map((d) => d.toISOString());
  return Date.parse(schedule.at) > after.getTime()
    ? [new Date(schedule.at).toISOString()]
    : [];
}

/** upcoming 写成「2026-11-22 08:00」：cron 取它自己的时区，一次性的取 Server 所在时区。 */
export function upcomingText(
  schedule: TaskSchedule,
  after: Date,
  count = 3,
): string[] {
  const tz = "cron" in schedule ? schedule.timezone : serverTimezone();
  return upcoming(schedule, after, count).map((iso) => clock(iso, tz));
}
