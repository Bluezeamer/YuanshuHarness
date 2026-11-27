import { describe, expect, it } from "vitest";
import { fmtDateTime, relTime, toLocalInput } from "./time";

describe("fmtDateTime", () => {
  it("本地时区，补零到分钟", () => {
    expect(fmtDateTime(new Date(2026, 0, 5, 3, 7, 59))).toBe(
      "2026-01-05 03:07",
    );
    expect(fmtDateTime(new Date(2026, 10, 12, 18, 30).toISOString())).toBe(
      "2026-11-12 18:30",
    );
  });

  it("缺失或解析失败是空串", () => {
    for (const v of [undefined, null, "", "不是日期"])
      expect(fmtDateTime(v)).toBe("");
  });
});

describe("relTime", () => {
  const now = Date.parse("2026-03-01T12:00:00Z");
  it("按量级取秒、分钟、小时、天", () => {
    expect(relTime("2026-03-01T11:59:40Z", now)).toBe("刚刚");
    expect(relTime("2026-03-01T11:55:00Z", now)).toBe("5 分钟前");
    expect(relTime("2026-03-01T09:00:00Z", now)).toBe("3 小时前");
    expect(relTime("2026-02-26T12:00:00Z", now)).toBe("3 天前");
  });

  it("没有时间是破折号，解析失败原样返回", () => {
    expect(relTime(null, now)).toBe("—");
    expect(relTime("不是日期", now)).toBe("不是日期");
  });
});

describe("toLocalInput", () => {
  it("本地时间，到分钟，补零", () => {
    expect(toLocalInput(new Date(2026, 0, 5, 3, 7, 59).toISOString())).toBe(
      "2026-01-05T03:07",
    );
  });
});
