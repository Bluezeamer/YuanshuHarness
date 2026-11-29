import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { ScheduleNotice } from "../../../api";
import { ScheduleNoticeCard } from "./ScheduleNotice";

afterEach(cleanup);

const schedule: ScheduleNotice = {
  taskId: "t1",
  taskName: "每日构建",
  dueAt: "2026-11-21T01:00:00.000Z",
  prompt: "检查昨晚的构建\n再看一下日志",
};

test("一行回执：任务名、徽标，提示词只取第一行", () => {
  render(
    <ScheduleNoticeCard schedule={schedule} ts="2026-11-21T01:00:05.000Z" />,
  );
  const card = document.querySelector(".ch-sys") as HTMLElement;
  expect(card.dataset.kind).toBe("schedule");
  expect(card.textContent).toContain("「每日构建」到点，唤醒了本会话");
  expect(card.textContent).toContain("定时任务");
  expect(card.querySelector(".ch-sys-note")?.textContent).toBe(
    "检查昨晚的构建",
  );
});

test("脚本结果交付：一行说明加输出正文，不是唤醒的说法", () => {
  render(
    <ScheduleNoticeCard
      schedule={{
        taskId: "t2",
        taskName: "每日天气",
        dueAt: "2026-11-28T00:00:00.000Z",
        prompt: "",
        delivery: {
          output: "晴 18°C\n明天多云",
          truncated: false,
          logPath: null,
          wake: false,
        },
      }}
      ts="2026-11-28T00:00:03.000Z"
    />,
  );
  const card = document.querySelector(".ch-sys") as HTMLElement;
  expect(card.textContent).toContain("「每日天气」的运行结果");
  expect(card.textContent).not.toContain("唤醒");
  expect(card.querySelector(".ch-sys-body")?.textContent).toBe(
    "晴 18°C\n明天多云",
  );
  expect(card.querySelector(".ch-sys-note")).toBeNull();
});

test("脚本结果交付：超过 8 行只显示前 8 行并说明；唤醒模式在说明里点出", () => {
  const output = Array.from({ length: 12 }, (_, i) => `行${i + 1}`).join("\n");
  render(
    <ScheduleNoticeCard
      schedule={{
        taskId: "t3",
        taskName: "日志摘要",
        dueAt: "2026-11-28T00:00:00.000Z",
        prompt: "",
        delivery: { output, truncated: false, logPath: null, wake: true },
      }}
      ts="2026-11-28T00:00:03.000Z"
    />,
  );
  const card = document.querySelector(".ch-sys") as HTMLElement;
  expect(card.textContent).toContain("唤醒了本会话");
  expect(
    card.querySelector(".ch-sys-body")?.textContent?.split("\n"),
  ).toHaveLength(8);
  expect(card.querySelector(".ch-sys-note")?.textContent).toContain(
    "只显示前 8 行，共 12 行",
  );
});

test("脚本结果交付：输出被截断时说明只保留了末尾", () => {
  render(
    <ScheduleNoticeCard
      schedule={{
        taskId: "t4",
        taskName: "大输出",
        dueAt: "2026-11-28T00:00:00.000Z",
        prompt: "",
        delivery: {
          output: "尾部一行",
          truncated: true,
          logPath: "/x.log",
          wake: false,
        },
      }}
      ts="2026-11-28T00:00:03.000Z"
    />,
  );
  expect(document.querySelector(".ch-sys-note")?.textContent).toContain(
    "只保留了末尾一段",
  );
});
