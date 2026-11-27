import { afterEach, beforeEach, expect, test } from "vitest";
import { hasUnseenProblem, markTasksSeen } from "./attention";
import { lastRunOf, run, scriptTask } from "./testkit";

const T = Date.parse("2026-03-01T12:00:00Z");
const ended = (ms: number) => new Date(T + ms).toISOString();
const task = (over: Parameters<typeof run>[1]) =>
  scriptTask("a", { lastRun: lastRunOf(run("r", over)) });

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

test("失败、超时或有被拒动作，且结束在「看过」之后才算", () => {
  const seen = T;
  expect(
    hasUnseenProblem([task({ status: "failed", endedAt: ended(1) })], seen),
  ).toBe(true);
  expect(
    hasUnseenProblem([task({ status: "timeout", endedAt: ended(1) })], seen),
  ).toBe(true);
  expect(
    hasUnseenProblem(
      [
        task({
          status: "succeeded",
          endedAt: ended(1),
          denials: [
            { tool: "bash", summary: "x", reason: "y", appeal: "none" },
          ],
        }),
      ],
      seen,
    ),
  ).toBe(true);
});

test("看过之后的旧失败、成功的运行、还没结束的运行、没有运行都不亮", () => {
  const seen = T;
  expect(
    hasUnseenProblem([task({ status: "failed", endedAt: ended(0) })], seen),
  ).toBe(false);
  expect(
    hasUnseenProblem([task({ status: "failed", endedAt: ended(-5000) })], seen),
  ).toBe(false);
  expect(
    hasUnseenProblem([task({ status: "succeeded", endedAt: ended(1) })], seen),
  ).toBe(false);
  expect(
    hasUnseenProblem([task({ status: "running", endedAt: null })], seen),
  ).toBe(false);
  expect(hasUnseenProblem([scriptTask("none")], seen)).toBe(false);
  expect(hasUnseenProblem([], seen)).toBe(false);
});

test("markTasksSeen 写进浏览器本地，之后的判断用它", () => {
  markTasksSeen(T + 10);
  expect(Object.values(localStorage)).toContain(String(T + 10));
});
