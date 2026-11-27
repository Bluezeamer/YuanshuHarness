import { expect, test } from "vitest";
import type { JobRow } from "../store/jobs.js";
import {
  detachedText,
  interruptedNotice,
  longestSleep,
  reminderText,
  TEAM_MEMBER,
} from "./messages.js";

const row = (name: string, label: string): JobRow => ({
  id: "abc12345",
  sessionId: "s",
  kind: "subagent",
  name,
  label,
  input: "",
  ref: "child",
  state: "running",
  exitCode: null,
  remindMs: 600_000,
  told: false,
  startedAt: new Date(0).toISOString(),
  endedAt: null,
});

test("团队成员的提醒与中断通知指向 team_* 与 post，不再推荐被拒的 job_stop", () => {
  const member = row(TEAM_MEMBER, "alpha");
  const remind = reminderText(member, "", 1000, 1000);
  expect(remind).toContain('team_stop { "member": "alpha" }');
  expect(remind).toContain('post { "to": "alpha"');
  expect(remind).not.toContain("job_stop");
  const notice = interruptedNotice(member);
  expect(notice).toContain('post { "to": "alpha"');
  expect(notice).not.toContain("start it again");

  const plain = reminderText(row("spawn_subagent", "task"), "", 1000, 1000);
  expect(plain).toContain("job_stop to stop it");
  expect(interruptedNotice(row("spawn_subagent", "task"))).toContain(
    "start it again",
  );
});

test("前台命令靠 sleep 干等 30 秒以上：转后台的消息补一句指引；短的与别的命令不补", () => {
  const detached = (command: string) =>
    detachedText({ ...row("bash", "x"), input: command }, "", 30_000);
  for (const command of [
    "sleep 120",
    "echo start; sleep 5m && echo done",
    "(sleep 1h)",
    "sleep 30",
    "make; sleep 0.5; sleep 45s",
  ])
    expect(detached(command), command).toContain("waits with sleep");
  for (const command of [
    "sleep 5",
    "sleep 29 && ls",
    "asleep 100",
    "echo sleepy 100",
    "make -j8",
  ])
    expect(detached(command), command).not.toContain("waits with sleep");
});

test("longestSleep：折成秒取最长的一次", () => {
  expect(longestSleep("sleep 90; sleep 2m")).toBe(120);
  expect(longestSleep("sleep 1.5h")).toBe(5400);
  expect(longestSleep("ls")).toBe(0);
});
