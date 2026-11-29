// 任务服务：时间的语义（最短间隔、after 换算、缺省补跑）、引用要存在、暂停 / 继续 / 改时间后的 next_at。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { serviceKit } from "../../test/support/task-service.js";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import type { HttpError } from "../lib/http-error.js";
import { type NewTaskInput, parseNewTask } from "./input.js";

const T0 = new Date("2026-03-01T00:00:30.000Z");

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

const input = (over: Record<string, unknown> = {}): NewTaskInput =>
  parseNewTask({
    kind: "script",
    name: "a",
    schedule: { cron: "0 * * * *", timezone: "UTC" },
    spec: { host: "local", command: "echo hi" },
    ...over,
  });
const session = (over: Record<string, unknown> = {}) =>
  input({ kind: "session", spec: { prompt: "p" }, ...over });
const wake = (over: Record<string, unknown> = {}) =>
  input({
    kind: "wake",
    spec: { targetSessionId: "s1", prompt: "p" },
    ...over,
  });
const user = { by: "user" } as const;

const problem = (fn: () => unknown): HttpError => {
  try {
    fn();
  } catch (err) {
    return err as HttpError;
  }
  throw new Error("没有抛错");
};

test("创建 cron 任务：缺省值、下一次触发、来源，并通知调度器重排", () => {
  const { service, state } = serviceKit();
  const t = service.create(input(), { by: "agent", sessionId: "s9" });
  expect(t).toMatchObject({
    enabled: true,
    pausedReason: null,
    notify: "failure",
    catchUp: "none",
    nextAt: "2026-03-01T01:00:00.000Z",
    origin: { by: "agent", sessionId: "s9" },
    schedule: { cron: "0 * * * *", timezone: "UTC" },
  });
  expect(state.pokes).toBe(1);
});

test("cron 没给时区取 Server 所在时区", () => {
  const { service } = serviceKit();
  const t = service.create(input({ schedule: { cron: "0 * * * *" } }), user);
  expect(t.schedule).toMatchObject({
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
});

test("cron 或时区不合法：400，错误里是具体原因", () => {
  const { service } = serviceKit();
  expect(
    problem(() =>
      service.create(input({ schedule: { cron: "61 * * * *" } }), user),
    ),
  ).toMatchObject({ status: 400 });
  expect(
    problem(() =>
      service.create(
        input({ schedule: { cron: "0 * * * *", timezone: "Mars/Base" } }),
        user,
      ),
    ).message,
  ).toContain("Mars/Base");
});

test("会话与唤醒任务的最短间隔 5 分钟，脚本不受限", () => {
  const { service } = serviceKit();
  const every = { cron: "* * * * *", timezone: "UTC" };
  for (const make of [session, wake])
    expect(
      problem(() => service.create(make({ name: "x", schedule: every }), user))
        .message,
    ).toContain("minimum interval");
  expect(service.create(input({ schedule: every }), user).nextAt).toBe(
    "2026-03-01T00:01:00.000Z",
  );
});

test("after 在创建这一刻换成固定的时间点，一次性任务缺省错过补跑", () => {
  const { service } = serviceKit();
  const t = service.create(session({ schedule: { after: "90m" } }), user);
  expect(t).toMatchObject({
    schedule: { at: "2026-03-01T01:30:30.000Z" },
    nextAt: "2026-03-01T01:30:30.000Z",
    catchUp: "once",
  });
  expect(
    service.create(
      session({ name: "b", schedule: { after: "90m" }, catchUp: "none" }),
      user,
    ).catchUp,
  ).toBe("none");
});

test("一次性任务的时间：会话类不少于 5 分钟，脚本只要在未来；没带时区偏移或过去的时间拒绝", () => {
  const { service } = serviceKit();
  expect(
    problem(() => service.create(session({ schedule: { after: "2m" } }), user))
      .message,
  ).toContain("at least 5 minutes");
  expect(
    service.create(input({ schedule: { at: "2026-03-01T00:01:00Z" } }), user)
      .nextAt,
  ).toBe("2026-03-01T00:01:00.000Z");
  expect(
    problem(() =>
      service.create(
        input({ name: "c", schedule: { at: "2026-03-01T00:00:00Z" } }),
        user,
      ),
    ).status,
  ).toBe(400);
  expect(
    problem(() =>
      service.create(
        input({ name: "d", schedule: { at: "2026-03-02T00:00:00" } }),
        user,
      ),
    ).message,
  ).toContain("timezone offset");
});

test("引用的东西要存在：主机、唤醒的目标会话、工作区；非会话任务不带工作区", () => {
  const { service } = serviceKit();
  expect(
    problem(() =>
      service.create(input({ spec: { host: "nope", command: "x" } }), user),
    ).message,
  ).toContain("nope");
  expect(
    problem(() =>
      service.create(
        wake({ spec: { targetSessionId: "gone", prompt: "p" } }),
        user,
      ),
    ).message,
  ).toContain("target session");
  expect(
    problem(() => service.create(session({ workspaceId: "gone" }), user))
      .message,
  ).toContain("workspace");
  expect(service.create(session({ workspaceId: "w1" }), user).workspaceId).toBe(
    "w1",
  );
  expect(
    service.create(input({ name: "s", workspaceId: "w1" }), user).workspaceId,
  ).toBeNull();
});

test("交付：目标会话不存在或已归档被拒；创建时推送缺省告诉一声、工作区缺省取目标会话的", () => {
  const { service, tasks } = serviceKit();
  const deliver = { sessionId: "s1", mode: "notice" as const };
  expect(
    problem(() =>
      service.create(
        input({
          spec: {
            host: "local",
            command: "echo hi",
            deliver: { ...deliver, sessionId: "gone" },
          },
        }),
        user,
      ),
    ).message,
  ).toContain("delivery target session");
  const t = service.create(
    input({ spec: { host: "local", command: "echo hi", deliver } }),
    user,
  );
  expect(t).toMatchObject({ notify: "done", workspaceId: "w1" });
  // 调用方给了就不覆盖：工作区要给与目标会话所在的（w1）不同的值才分得出来，显式 null 也算「给了」
  expect(
    service.create(
      input({
        name: "b",
        notify: "failure",
        workspaceId: "w2",
        spec: { host: "local", command: "echo hi", deliver },
      }),
      user,
    ),
  ).toMatchObject({ notify: "failure", workspaceId: "w2" });
  expect(
    service.create(
      input({
        name: "b2",
        workspaceId: null,
        spec: { host: "local", command: "echo hi", deliver },
      }),
      user,
    ),
  ).toMatchObject({ workspaceId: null });
  // 没有交付的脚本任务不受影响
  const plain = service.create(input({ name: "c" }), user);
  expect(plain).toMatchObject({ notify: "failure", workspaceId: null });
  // 改 spec 时也校验交付的目标
  expect(
    problem(() =>
      service.update(t.id, {
        spec: {
          host: "local",
          command: "echo hi",
          args: [],
          env: [],
          cwd: null,
          timeoutSec: 60,
          deliver: { sessionId: "gone", mode: "wake" },
        },
      }),
    ).message,
  ).toContain("delivery target session");
  expect(tasks.get(t.id)?.spec).toMatchObject({ deliver });
});

test("名称重复 409", () => {
  const { service } = serviceKit();
  service.create(input(), user);
  expect(problem(() => service.create(input({ name: "A" }), user)).status).toBe(
    409,
  );
});

test("暂停：记成用户暂停并清掉 next_at；继续：清暂停原因与失败数，从现在起重算", () => {
  const { service, tasks } = serviceKit();
  const t = service.create(input(), user);
  expect(service.update(t.id, { enabled: false })).toMatchObject({
    enabled: false,
    pausedReason: "user",
    nextAt: null,
  });
  // 自动暂停过：继续要把失败数一并清零
  tasks.patch(t.id, { pausedReason: "failures", failures: 3 });
  vi.setSystemTime(new Date("2026-03-01T05:20:00.000Z"));
  expect(service.update(t.id, { enabled: true })).toMatchObject({
    enabled: true,
    pausedReason: null,
    failures: 0,
    nextAt: "2026-03-01T06:00:00.000Z",
  });
});

test("已跑完的一次性任务继续：时间已过要先改时间", () => {
  const { service, tasks } = serviceKit();
  const t = service.create(
    input({ schedule: { at: "2026-03-01T00:01:00Z" } }),
    user,
  );
  tasks.patch(t.id, {
    enabled: false,
    pausedReason: "completed",
    nextAt: null,
  });
  vi.setSystemTime(new Date("2026-03-01T00:10:00.000Z"));
  expect(
    problem(() => service.update(t.id, { enabled: true })).message,
  ).toContain("already passed");
  expect(
    service.update(t.id, {
      enabled: true,
      schedule: { at: "2026-03-02T00:00:00Z" },
    }),
  ).toMatchObject({ enabled: true, nextAt: "2026-03-02T00:00:00.000Z" });
});

test("改时间：运行中的任务立刻重算下一次，暂停的不动；改了 spec 要重新核对引用", () => {
  const { service } = serviceKit();
  const t = service.create(input(), user);
  expect(
    service.update(t.id, { schedule: { cron: "30 * * * *", timezone: "UTC" } })
      .nextAt,
  ).toBe("2026-03-01T00:30:00.000Z");
  service.update(t.id, { enabled: false });
  expect(
    service.update(t.id, { schedule: { cron: "0 6 * * *", timezone: "UTC" } }),
  ).toMatchObject({ enabled: false, nextAt: null });
  expect(
    problem(() =>
      service.update(t.id, {
        spec: {
          host: "nope",
          command: "x",
          args: [],
          env: [],
          cwd: null,
          timeoutSec: 60,
          deliver: null,
        },
      }),
    ).message,
  ).toContain("nope");
  expect(
    service.update(t.id, { name: "renamed", notify: "done" }),
  ).toMatchObject({ name: "renamed", notify: "done" });
});

test("不存在的任务：改、删、看运行记录都是 404", async () => {
  const { service } = serviceKit();
  expect(problem(() => service.update("nope", {})).status).toBe(404);
  expect(problem(() => service.runs("nope")).status).toBe(404);
  await expect(service.remove("nope")).rejects.toMatchObject({ status: 404 });
});

test("删除：正在运行的拒绝（409），否则经清理模块连带删干净并重排", async () => {
  const { service, state, tasks } = serviceKit();
  const t = service.create(input(), user);
  state.running = true;
  await expect(service.remove(t.id)).rejects.toMatchObject({
    status: 409,
    code: "task_running",
  });
  expect(tasks.get(t.id)).toBeDefined();
  state.running = false;
  const pokes = state.pokes;
  await service.remove(t.id);
  expect(state.removed).toEqual([t.id]);
  expect(tasks.get(t.id)).toBeUndefined();
  expect(state.pokes).toBe(pokes + 1);
});

const finished = {
  trigger: "schedule" as const,
  dueAt: "2026-03-01T00:00:00.000Z",
  startedAt: "2026-03-01T00:00:00.000Z",
  endedAt: "2026-03-01T00:00:05.000Z",
  status: "failed" as const,
  sessionId: null,
  exitCode: 1,
  logPath: null,
  summary: "",
  denials: [],
};

test("界面用的任务：触发的人话、未来三次触发、是否在跑与最近一次运行的摘要；暂停的没有未来触发", () => {
  const { service, state, tasks } = serviceKit();
  const t = service.create(input(), user);
  expect(service.view(t)).toMatchObject({
    scheduleText: expect.any(String),
    upcoming: [
      "2026-03-01T01:00:00.000Z",
      "2026-03-01T02:00:00.000Z",
      "2026-03-01T03:00:00.000Z",
    ],
    running: false,
    lastRun: null,
  });
  tasks.addRun({
    ...finished,
    taskId: t.id,
    denials: [{ tool: "bash", summary: "rm", reason: "no", appeal: "none" }],
  });
  state.running = true;
  expect(service.view(t)).toMatchObject({
    running: true,
    lastRun: { status: "failed", trigger: "schedule", denials: 1 },
  });
  const paused = service.update(t.id, { enabled: false });
  expect(service.view(paused).upcoming).toEqual([]);
  expect(service.views()).toHaveLength(1);
});

test("脚本日志：按任务与运行取；没有日志文件或还没写出来是空串，运行不属于这个任务 404", () => {
  const { service, tasks } = serviceKit();
  const a = service.create(input(), user);
  const b = service.create(input({ name: "b" }), user);
  const dir = makeTmpDir("yuanshu-run-log-");
  const file = path.join(dir, "r1.log");
  const withLog = tasks.addRun({ ...finished, taskId: a.id, logPath: file });
  const noLog = tasks.addRun({ ...finished, taskId: a.id });
  expect(service.runLog(a.id, withLog.id)).toBe("");
  writeFileSync(file, "line 1\nline 2\n");
  expect(service.runLog(a.id, withLog.id)).toBe("line 1\nline 2\n");
  expect(service.runLog(a.id, noLog.id)).toBe("");
  expect(problem(() => service.runLog(b.id, withLog.id)).status).toBe(404);
  expect(problem(() => service.runLog(a.id, "nope")).status).toBe(404);
  expect(problem(() => service.runLog("nope", withLog.id)).status).toBe(404);
});
