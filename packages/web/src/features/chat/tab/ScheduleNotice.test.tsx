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
