// 触发的人话：常见写法给短描述，其余原样；未来几次触发。
import { expect, test } from "vitest";
import {
  describeCron,
  describeSchedule,
  upcoming,
  upcomingText,
} from "./describe.js";

test("常见 cron 写成人话", () => {
  expect(describeCron("* * * * *")).toBe("每分钟");
  expect(describeCron("*/15 * * * *")).toBe("每 15 分钟");
  expect(describeCron("5 * * * *")).toBe("每小时 05 分");
  expect(describeCron("0 8 * * *")).toBe("每天 08:00");
  expect(describeCron("30 9 * * 1")).toBe("每周一 09:30");
  expect(describeCron("30 9 * * 1,3,5")).toBe("每周一、三、五 09:30");
  expect(describeCron("0 18 * * 1-5")).toBe("工作日 18:00");
  expect(describeCron("0 9 * * 0")).toBe("每周日 09:00");
  expect(describeCron("0 9 * * 7")).toBe("每周日 09:00");
  expect(describeCron("0 7 15 * *")).toBe("每月 15 日 07:00");
});

test("认不出的写法原样写出表达式，不瞎翻译", () => {
  expect(describeCron("0 9 1 6 *")).toBe("cron 0 9 1 6 *");
  expect(describeCron("0 9-17 * * *")).toBe("cron 0 9-17 * * *");
  expect(describeCron("0 9 * * mon")).toBe("cron 0 9 * * mon");
});

test("cron 带时区；一次性的写成 Server 所在时区的时间点", () => {
  expect(
    describeSchedule({ cron: "0 8 * * *", timezone: "Asia/Shanghai" }),
  ).toBe("每天 08:00（Asia/Shanghai）");
  expect(describeSchedule({ at: "2030-01-02T03:04:00.000Z" })).toMatch(
    /^一次 2030-01-0\d \d{2}:\d{2}（.+）$/,
  );
});

test("未来几次触发：cron 往后数，一次性的只有还没到的那一次", () => {
  const after = new Date("2026-03-01T00:00:30.000Z");
  expect(upcoming({ cron: "0 * * * *", timezone: "UTC" }, after)).toEqual([
    "2026-03-01T01:00:00.000Z",
    "2026-03-01T02:00:00.000Z",
    "2026-03-01T03:00:00.000Z",
  ]);
  expect(upcoming({ at: "2026-03-02T00:00:00.000Z" }, after)).toEqual([
    "2026-03-02T00:00:00.000Z",
  ]);
  expect(upcoming({ at: "2026-02-01T00:00:00.000Z" }, after)).toEqual([]);
});

test("未来几次触发写成时间文字，cron 按它自己的时区", () => {
  const after = new Date("2026-02-28T23:00:00.000Z");
  expect(
    upcomingText({ cron: "0 8 * * *", timezone: "Asia/Shanghai" }, after, 2),
  ).toEqual(["2026-03-01 08:00", "2026-03-02 08:00"]);
});
