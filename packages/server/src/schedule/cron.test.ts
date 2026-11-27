// cron / 一次性时间 / 相对时长的解析与计算：只测纯函数，时刻一律用字面量。
import { describe, expect, test } from "vitest";
import {
  countRuns,
  cronProblem,
  isTimezone,
  MAX_AFTER_MS,
  MIN_INTERVAL_MS,
  minIntervalProblem,
  nextRun,
  nextRuns,
  parseAfter,
  parseAt,
  serverTimezone,
} from "./cron.js";

const SHANGHAI = { cron: "0 9 * * *", timezone: "Asia/Shanghai" };
const NEW_YORK = { cron: "0 9 * * *", timezone: "America/New_York" };

describe("cronProblem", () => {
  test("标准五字段通过（含步进、区间、L、星期名）", () => {
    for (const expr of [
      "0 9 * * *",
      "*/5 * * * *",
      "1-5 * * * *",
      "0 9 L * *",
      "0 9 * * MON-FRI",
      "0,30 8,20 * * 1",
    ]) {
      expect(cronProblem(expr, "Asia/Shanghai")).toBeNull();
    }
  });

  test("六字段、别名、空串都被拒", () => {
    expect(cronProblem("0 0 9 * * *", "UTC")).toBe(
      "cron needs 5 fields (minute hour day month weekday), got 6",
    );
    expect(cronProblem("0 9 * * * 2026", "UTC")).toBe(
      "cron needs 5 fields (minute hour day month weekday), got 6",
    );
    expect(cronProblem("@daily", "UTC")).toBe(
      "cron needs 5 fields (minute hour day month weekday), got 1",
    );
    expect(cronProblem("", "UTC")).toBe(
      "cron needs 5 fields (minute hour day month weekday), got 0",
    );
  });

  test("非法时区被拒，问题里点名那个时区", () => {
    expect(cronProblem("0 9 * * *", "Not/AZone")).toBe(
      "timezone 'Not/AZone' is not a valid IANA timezone (e.g. Asia/Shanghai, America/New_York)",
    );
  });

  test("字段数对但语法错：问题里带表达式与原因", () => {
    const problem = cronProblem("61 * * * *", "UTC");
    expect(problem).toContain("'61 * * * *' is not valid");
    expect(problem).toContain("minute");
  });
});

describe("isTimezone / serverTimezone", () => {
  test("IANA 名合法，乱写的名字不合法", () => {
    expect(isTimezone("Asia/Shanghai")).toBe(true);
    expect(isTimezone("UTC")).toBe(true);
    expect(isTimezone("Not/AZone")).toBe(false);
    expect(isTimezone("")).toBe(false);
  });

  test("serverTimezone 给一个合法的 IANA 名", () => {
    expect(isTimezone(serverTimezone())).toBe(true);
  });
});

describe("nextRuns", () => {
  test("Asia/Shanghai 的 09:00 是 01:00 UTC", () => {
    expect(nextRuns(SHANGHAI, new Date("2026-03-01T00:00:00Z"), 3)).toEqual([
      new Date("2026-03-01T01:00:00Z"),
      new Date("2026-03-02T01:00:00Z"),
      new Date("2026-03-03T01:00:00Z"),
    ]);
  });

  test("严格晚于 after：正好落在触发时刻就从下一次算起", () => {
    expect(nextRuns(SHANGHAI, new Date("2026-03-01T01:00:00Z"), 1)).toEqual([
      new Date("2026-03-02T01:00:00Z"),
    ]);
    expect(nextRuns(SHANGHAI, new Date("2026-03-01T00:59:59Z"), 1)).toEqual([
      new Date("2026-03-01T01:00:00Z"),
    ]);
  });

  test("America/New_York 跨夏令时：前后的 UTC 时刻不同", () => {
    // 3 月 8 日 02:00 本地进入夏令时，09:00 从 UTC-5 变成 UTC-4。
    expect(nextRuns(NEW_YORK, new Date("2026-03-07T00:00:00Z"), 3)).toEqual([
      new Date("2026-03-07T14:00:00Z"),
      new Date("2026-03-08T13:00:00Z"),
      new Date("2026-03-09T13:00:00Z"),
    ]);
  });

  test("表达式或时区不合法抛 Error", () => {
    expect(() =>
      nextRuns({ cron: "0 0 9 * * *", timezone: "UTC" }, new Date(), 1),
    ).toThrow(/5 fields/);
    expect(() =>
      nextRuns({ cron: "0 9 * * *", timezone: "Not/AZone" }, new Date(), 1),
    ).toThrow(/Not\/AZone/);
  });
});

describe("nextRun", () => {
  const at = "2026-03-01T12:00:00Z";

  test("at 晚于 after 才返回，否则 null", () => {
    expect(nextRun({ at }, new Date("2026-03-01T11:59:59Z"))).toEqual(
      new Date(at),
    );
    expect(nextRun({ at }, new Date(at))).toBeNull();
    expect(nextRun({ at }, new Date("2026-03-01T12:00:01Z"))).toBeNull();
  });

  test("cron 取 nextRuns 的第一个", () => {
    expect(nextRun(SHANGHAI, new Date("2026-03-01T00:00:00Z"))).toEqual(
      new Date("2026-03-01T01:00:00Z"),
    );
  });
});

describe("countRuns", () => {
  const from = new Date("2026-03-01T00:00:00Z");
  const oneHourly = { cron: "0 * * * *", timezone: "UTC" };

  test("开区间 from、闭区间 to", () => {
    // 恰好落在 from 上的那次不算，恰好落在 to 上的那次算。
    expect(countRuns(oneHourly, from, new Date("2026-03-01T03:00:00Z"))).toBe(
      3,
    );
    expect(countRuns(oneHourly, from, new Date("2026-03-01T02:59:59Z"))).toBe(
      2,
    );
  });

  test("区间里没有触发时为 0；to 不晚于 from 也是 0", () => {
    expect(countRuns(SHANGHAI, from, new Date("2026-03-01T00:30:00Z"))).toBe(0);
    expect(countRuns(oneHourly, from, from)).toBe(0);
  });

  test("数到 limit 就停（缺省 1000）", () => {
    const minutely = { cron: "* * * * *", timezone: "UTC" };
    const to = new Date("2026-03-02T00:00:00Z");
    expect(countRuns(minutely, from, to, 10)).toBe(10);
    expect(countRuns(minutely, from, new Date("2026-03-01T00:03:00Z"))).toBe(3);
  });
});

describe("minIntervalProblem", () => {
  const from = new Date("2026-03-01T00:00:00Z");

  test("相邻间隔小于 5 分钟的 cron 有问题，并点名最小间隔", () => {
    const problem = minIntervalProblem(
      { cron: "*/3 * * * *", timezone: "Asia/Shanghai" },
      from,
    );
    expect(problem).toContain("minimum interval is 5 minutes");
    expect(problem).toContain("2026-03-01T00:06:00.000Z");
    expect(problem).toContain("2026-03-01T00:03:00.000Z");
    expect(
      minIntervalProblem({ cron: "0,2 9 * * *", timezone: "UTC" }, from),
    ).toContain("minimum interval is 5 minutes");
  });

  test("间隔够 5 分钟的没有问题", () => {
    expect(
      minIntervalProblem({ cron: "*/5 * * * *", timezone: "UTC" }, from),
    ).toBeNull();
    expect(
      minIntervalProblem({ cron: "0 9 * * *", timezone: "UTC" }, from),
    ).toBeNull();
  });

  test("minMs 可以放宽", () => {
    const schedule = { cron: "*/3 * * * *", timezone: "UTC" };
    expect(minIntervalProblem(schedule, from, 3 * 60_000)).toBeNull();
  });

  test("缺省的最小间隔是 5 分钟", () => {
    expect(MIN_INTERVAL_MS).toBe(5 * 60_000);
  });
});

describe("parseAfter", () => {
  test("m / h / d 换算成毫秒", () => {
    expect(parseAfter("90m")).toBe(90 * 60_000);
    expect(parseAfter("2h")).toBe(2 * 60 * 60_000);
    expect(parseAfter("3d")).toBe(3 * 24 * 60 * 60_000);
    expect(parseAfter("365d")).toBe(MAX_AFTER_MS);
  });

  test("0 点几、小数、秒、空串、超长都被拒", () => {
    for (const text of ["0m", "1.5h", "5s", "", "h", "1h30m", "-1d"]) {
      expect(() => parseAfter(text)).toThrow(/positive integer/);
    }
    expect(() => parseAfter("366d")).toThrow(/longer than 365 days/);
  });
});

describe("parseAt", () => {
  test("带 Z 或带偏移都接受", () => {
    expect(parseAt("2026-03-01T12:00:00Z")).toEqual(
      new Date("2026-03-01T12:00:00Z"),
    );
    expect(parseAt("2026-03-01T20:00:00+08:00")).toEqual(
      new Date("2026-03-01T12:00:00Z"),
    );
  });

  test("没带偏移就拒绝，不猜时区", () => {
    expect(() => parseAt("2026-03-01T12:00:00")).toThrow(
      "at needs a timezone offset (Z or +08:00)",
    );
    expect(() => parseAt("2026-03-01")).toThrow(/timezone offset/);
  });

  test("乱码被拒", () => {
    expect(() => parseAt("not a time Z")).toThrow(/not a valid ISO 8601/);
    expect(() => parseAt("2026-13-45T99:00:00Z")).toThrow(
      /not a valid ISO 8601/,
    );
  });
});
