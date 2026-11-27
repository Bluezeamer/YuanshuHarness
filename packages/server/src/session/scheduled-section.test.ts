// 「定时运行」段：说明没人批准、最终回复交给用户、不能改任务；时间上限与申诉按需写。
import { expect, test } from "vitest";
import { scheduledSection } from "./scheduled-section.js";

test("基本说明：没人批准、最终回复交给用户并写明被拒的动作、不能改任务", () => {
  const text = scheduledSection({ maxMinutes: null, canAppeal: false });
  for (const w of [
    "scheduled run",
    "approve",
    "final reply",
    "refused",
    "cannot create or change scheduled tasks",
  ])
    expect(text.toLowerCase()).toContain(w.toLowerCase());
  expect(text).not.toContain("minutes");
  expect(text).not.toContain("request_permission");
});

test("知道时间上限就写出来；有申诉工具才提它", () => {
  const text = scheduledSection({ maxMinutes: 30, canAppeal: true });
  expect(text).toContain("at most 30 minutes");
  expect(text).toContain("request_permission");
});
