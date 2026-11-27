// 保留与清理：会话数与记录数的上限、转正不动、删任务连带、已完成的一次性任务过期（schedule.md §9）。
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { type Db, openDatabase } from "../store/db.js";
import { TaskStore } from "../store/tasks.js";
import {
  COMPLETED_KEEP_MS,
  KEEP_RUNS,
  KEEP_SESSIONS,
  Retention,
  type RetentionDeps,
} from "./retention.js";
import { scriptTask, sessionTask, wakeTask } from "./testkit.js";

const T0 = new Date("2026-06-01T00:00:00.000Z");
const DAY = 24 * 3600 * 1000;

const setup = (over: Partial<RetentionDeps> = {}) => {
  const dir = makeTmpDir("yuanshu-retention-");
  const db: Db = openDatabase(dir);
  const tasks = new TaskStore(db);
  // 会话 id → 挂着的任务 id；转正就是把它改成 null；删掉的从表里去掉
  const sessions = new Map<string, string | null>();
  const removed: string[] = [];
  const retention = new Retention({
    tasks,
    removeSession: async (id) => {
      sessions.delete(id);
      removed.push(id);
      return "ok";
    },
    taskIdOf: (id) => sessions.get(id) ?? null,
    ...over,
  });
  let n = 0;
  // 按先后造运行记录，startedAt 递增；有会话的登记成未转正，有日志的写出文件
  const addRun = (
    taskId: string,
    o: { session?: boolean; log?: boolean; sessionId?: string } = {},
  ) => {
    n++;
    const at = new Date(T0.getTime() - 10 * DAY + n * 60_000).toISOString();
    const sessionId = o.sessionId ?? (o.session === false ? null : `sess-${n}`);
    if (sessionId && o.sessionId === undefined) sessions.set(sessionId, taskId);
    let logPath: string | null = null;
    if (o.log) {
      logPath = path.join(dir, `run-${n}.log`);
      writeFileSync(logPath, "log");
    }
    return tasks.addRun({
      taskId,
      trigger: "schedule",
      dueAt: at,
      startedAt: at,
      endedAt: at,
      status: "succeeded",
      sessionId,
      exitCode: null,
      logPath,
      summary: "",
      denials: [],
    });
  };
  return { dir, tasks, sessions, removed, retention, addRun };
};

beforeEach(() => {
  vi.useFakeTimers({
    now: T0,
    toFake: ["Date", "setInterval", "clearInterval"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

test("每个任务只留最近 30 个运行会话，更早的连会话一起删，记录还在、指向会话的字段清空", async () => {
  const { tasks, sessions, removed, retention, addRun } = setup();
  const t = tasks.create(sessionTask("a"));
  const other = tasks.create(sessionTask("b"));
  for (let i = 0; i < KEEP_SESSIONS + 5; i++) addRun(t.id);
  addRun(other.id);
  retention.afterRun(t.id);
  await retention.whenIdle();
  expect(removed).toEqual([1, 2, 3, 4, 5].map((i) => `sess-${i}`).reverse());
  expect(sessions.size).toBe(KEEP_SESSIONS + 1);
  const runs = tasks.listRuns(t.id, 100);
  expect(runs).toHaveLength(KEEP_SESSIONS + 5);
  expect(runs.filter((r) => r.sessionId === null)).toHaveLength(5);
  expect(tasks.listRuns(other.id)[0]?.sessionId).toBe("sess-36");
});

test("转正的会话不计入 30 个、也不删；wake 类指向的普通会话同样不动", async () => {
  const { tasks, sessions, removed, retention, addRun } = setup();
  const t = tasks.create(sessionTask("a"));
  for (let i = 0; i < KEEP_SESSIONS + 1; i++) addRun(t.id);
  sessions.set("sess-3", null);
  const w = tasks.create(wakeTask("w"));
  for (let i = 0; i < KEEP_SESSIONS + 1; i++)
    addRun(w.id, { sessionId: "target" });
  retention.afterRun(t.id);
  retention.afterRun(w.id);
  await retention.whenIdle();
  expect(removed).toEqual([]);
  expect(tasks.listRuns(t.id, 100).every((r) => r.sessionId !== null)).toBe(
    true,
  );
});

test("正在跑的会话这一轮删不掉：记录保持原样，下一轮再删", async () => {
  let busy = true;
  const s = setup({
    removeSession: async () => (busy ? "running" : "ok"),
  });
  const t = s.tasks.create(sessionTask("a"));
  for (let i = 0; i < KEEP_SESSIONS + 1; i++) s.addRun(t.id);
  s.retention.afterRun(t.id);
  await s.retention.whenIdle();
  expect(s.tasks.listRuns(t.id, 100).every((r) => r.sessionId !== null)).toBe(
    true,
  );
  busy = false;
  s.retention.afterRun(t.id);
  await s.retention.whenIdle();
  expect(
    s.tasks.listRuns(t.id, 100).filter((r) => r.sessionId === null),
  ).toHaveLength(1);
});

test("运行记录只留最近 500 条，被删记录的脚本日志一并删", async () => {
  const { tasks, retention, addRun } = setup();
  const t = tasks.create(scriptTask("a"));
  const runs = [];
  for (let i = 0; i < KEEP_RUNS + 2; i++)
    runs.push(addRun(t.id, { session: false, log: true }));
  retention.afterRun(t.id);
  await retention.whenIdle();
  expect(tasks.listRuns(t.id, KEEP_RUNS + 10)).toHaveLength(KEEP_RUNS);
  const logs = runs.map((r) => existsSync(r.logPath as string));
  expect(logs.slice(0, 2)).toEqual([false, false]);
  expect(logs.slice(2).every(Boolean)).toBe(true);
});

test("删任务：运行记录、日志与未转正的会话一并删，转正的会话留着", async () => {
  const { tasks, sessions, removed, retention, addRun } = setup();
  const t = tasks.create(sessionTask("a"));
  const r1 = addRun(t.id, { log: true });
  addRun(t.id);
  sessions.set("sess-2", null);
  expect(await retention.removeTask(t.id)).toBe(true);
  expect(tasks.get(t.id)).toBeUndefined();
  expect(tasks.getRun(r1.id)).toBeUndefined();
  expect(existsSync(r1.logPath as string)).toBe(false);
  expect(removed).toEqual(["sess-1"]);
  expect(await retention.removeTask(t.id)).toBe(false);
});

test("启动时扫一遍并每小时再扫：已完成的一次性任务过 30 天才删，其余不动", async () => {
  const { tasks, retention, addRun } = setup();
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const done = (name: string, lastRunAt: string) => {
    const t = tasks.create(scriptTask(name, { schedule: { at: lastRunAt } }));
    tasks.patch(t.id, { enabled: false, pausedReason: "completed", lastRunAt });
    return t;
  };
  const old = done("old", ago(COMPLETED_KEEP_MS + DAY));
  const soon = done("soon", ago(COMPLETED_KEEP_MS - DAY / 2));
  const paused = tasks.create(scriptTask("paused"));
  tasks.patch(paused.id, {
    enabled: false,
    pausedReason: "user",
    lastRunAt: ago(COMPLETED_KEEP_MS * 2),
  });
  addRun(old.id, { session: false });
  retention.start();
  await retention.whenIdle();
  expect(tasks.get(old.id)).toBeUndefined();
  expect(tasks.listRuns(old.id)).toEqual([]);
  expect(tasks.get(soon.id)).toBeDefined();
  expect(tasks.get(paused.id)).toBeDefined();
  await vi.advanceTimersByTimeAsync(DAY);
  await retention.whenIdle();
  expect(tasks.get(soon.id)).toBeUndefined();
  expect(tasks.get(paused.id)).toBeDefined();
  retention.stop();
});

test("stop 之后不再扫", async () => {
  const { tasks, retention } = setup();
  retention.start();
  await retention.whenIdle();
  retention.stop();
  const t = tasks.create(scriptTask("a"));
  const lastRunAt = new Date(Date.now() - 2 * COMPLETED_KEEP_MS).toISOString();
  tasks.patch(t.id, { enabled: false, pausedReason: "completed", lastRunAt });
  await vi.advanceTimersByTimeAsync(2 * DAY);
  await retention.whenIdle();
  expect(tasks.get(t.id)).toBeDefined();
});

test("某次清理出错只记一笔，后面的清理照常做", async () => {
  const warn = vi.fn();
  let fail = true;
  const s = setup({
    warn,
    removeSession: async () => {
      if (fail) throw new Error("boom");
      return "ok";
    },
  });
  const t = s.tasks.create(sessionTask("a"));
  for (let i = 0; i < KEEP_SESSIONS + 1; i++) s.addRun(t.id);
  s.retention.afterRun(t.id);
  await s.retention.whenIdle();
  expect(warn).toHaveBeenCalledTimes(1);
  fail = false;
  s.retention.afterRun(t.id);
  await s.retention.whenIdle();
  expect(
    s.tasks.listRuns(t.id, 100).filter((r) => r.sessionId === null),
  ).toHaveLength(1);
});
