// 定时任务推送：哪次运行推什么、正文放什么（schedule.md §8）。
import { expect, test } from "vitest";
import type { Denial } from "../permission/scheduled.js";
import { scriptSpec, sessionSpec, wakeSpec } from "../schedule/testkit.js";
import type { RunStatus, TaskRecord } from "../schedule/types.js";
import { taskPushBody, taskPushKind } from "./task.js";

const task = (
  notify: TaskRecord["notify"],
  pausedReason: TaskRecord["pausedReason"] = null,
) => ({ notify, pausedReason });
const run = (status: RunStatus, denials: Denial[] = []) => ({
  status,
  denials,
});
const denial: Denial = {
  tool: "bash",
  summary: "x",
  reason: "r",
  appeal: "none",
};

test("none：什么都不推", () => {
  for (const s of ["succeeded", "failed", "timeout"] as const)
    expect(taskPushKind(task("none"), run(s))).toBeNull();
  expect(taskPushKind(task("none", "failures"), run("failed"))).toBeNull();
});

test("failure：失败与超时推；成功不推；有被拒动作的成功也推；自动暂停推暂停", () => {
  expect(taskPushKind(task("failure"), run("failed"))).toBe("task_failed");
  expect(taskPushKind(task("failure"), run("timeout"))).toBe("task_failed");
  expect(taskPushKind(task("failure"), run("succeeded"))).toBeNull();
  expect(taskPushKind(task("failure"), run("succeeded", [denial]))).toBe(
    "task_denied",
  );
  expect(taskPushKind(task("failure", "failures"), run("failed"))).toBe(
    "task_paused",
  );
  expect(taskPushKind(task("failure", "target-gone"), run("failed"))).toBe(
    "task_paused",
  );
});

test("done：以上全部，再加每次成功", () => {
  expect(taskPushKind(task("done"), run("succeeded"))).toBe("task_done");
  expect(taskPushKind(task("done"), run("succeeded", [denial]))).toBe(
    "task_denied",
  );
  expect(taskPushKind(task("done"), run("failed"))).toBe("task_failed");
});

test("用户自己暂停、一次性任务跑完都不算「被自动暂停」", () => {
  expect(taskPushKind(task("failure", "user"), run("failed"))).toBe(
    "task_failed",
  );
  expect(taskPushKind(task("done", "completed"), run("succeeded"))).toBe(
    "task_done",
  );
});

test("跳过、错过、被中断的运行不推", () => {
  for (const s of ["skipped", "missed", "interrupted", "running"] as const)
    expect(taskPushKind(task("done"), run(s))).toBeNull();
});

test("正文：会话任务取回复开头（≤100 字符）；脚本只写退出码；唤醒没有", () => {
  const r = (
    summary: string,
    exitCode: number | null = null,
    status: RunStatus = "succeeded",
  ) => ({ summary, exitCode, status });
  const session = { kind: "session", spec: sessionSpec() } as const;
  const script = { kind: "script", spec: scriptSpec() } as const;
  expect(taskPushBody(session, r("a".repeat(150)))).toBe("a".repeat(100));
  expect(taskPushBody(session, r("  干完了  "))).toBe("干完了");
  expect(taskPushBody(script, r("SECRET=abc output", 2, "failed"))).toBe(
    "exit code 2",
  );
  expect(taskPushBody(script, r("timed out", null, "timeout"))).toBe("");
  // 会话任务不受 max 影响
  expect(taskPushBody(session, r("a".repeat(150)), 1000)).toBe("a".repeat(100));
  expect(
    taskPushBody({ kind: "wake", spec: wakeSpec() }, r("Woke the session.")),
  ).toBe("");
});

test("正文：交付型的脚本任务用输出（≤max），没有交付或没成功仍是退出码", () => {
  const r = (
    summary: string,
    status: RunStatus = "succeeded",
    exitCode: number | null = 0,
  ) => ({ summary, exitCode, status });
  const deliver = scriptSpec({
    deliver: { sessionId: "s1", mode: "notice" },
  });
  const task = { kind: "script", spec: deliver } as const;
  expect(taskPushBody(task, r("  明天晴，12 度  "))).toBe("明天晴，12 度");
  expect(taskPushBody(task, r("x".repeat(1200)), 1000)).toHaveLength(1000);
  expect(taskPushBody(task, r("x".repeat(1200)))).toHaveLength(100);
  // 失败时交付不发生，正文照旧是退出码
  expect(taskPushBody(task, r("boom", "failed", 1))).toBe("exit code 1");
  // 成功但没有输出：没有交付，正文是退出码
  expect(taskPushBody(task, r(""))).toBe("exit code 0");
});
