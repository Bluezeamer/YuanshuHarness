// 定时任务整条链：真池与桩模型、真调度器、三类运行器、保留与清理、任务服务（schedule.md）。
// 单元测试各管一段，这里只验它们接在一起之后：定时器到点跑、会话任务出来的会话藏在列表之外、
// 唤醒在目标会话里出卡片、删任务把运行会话一并删掉、一次运行结束该推什么。
import path from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import { collector, waitFor } from "../../test/support/frames.js";
import {
  startStub,
  stubSessionFactory,
  testData,
  testPool,
  testPresets,
} from "../../test/support/stub.js";
import { LocalEnv } from "../env/local.js";
import { DenialLog } from "../permission/scheduled.js";
import { taskPushBody, taskPushKind } from "../push/task.js";
import { readNotices } from "../store/history.js";
import { findSessionFile } from "../store/sessions.js";
import { TaskStore } from "../store/tasks.js";
import { parseNewTask } from "./input.js";
import { Retention } from "./retention.js";
import { scriptRunner } from "./run-script.js";
import { SessionRunner } from "./run-session.js";
import { wakeRunner } from "./run-wake.js";
import { TaskScheduler } from "./scheduler.js";
import { TaskService } from "./service.js";
import type { TaskRecord, TaskRun } from "./types.js";

const stub = await startStub(() => "done");
afterAll(() => stub.close());

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
  stub.requests.length = 0;
});

function world() {
  const data = testData();
  const presets = testPresets(data);
  const denials = new DenialLog();
  const { pool } = testPool(stubSessionFactory(stub, {}), data, {
    presetView: presets.view,
    modeView: presets.modeView,
    denials,
    taskMaxMinutes: () => 5,
  });
  const tasks = new TaskStore(data.db);
  const sessionRunner = new SessionRunner({
    pool,
    denials,
    workspaceExists: () => true,
  });
  pool.attachTasks(sessionRunner);
  const retention = new Retention({
    tasks,
    removeSession: (id) => pool.remove(id),
    taskIdOf: (id) => pool.taskIdOf(id),
  });
  // 一次运行结束后的出口：记下该推什么（真实接线推给设备，见 server.ts）
  const reported: Array<{ task: TaskRecord; run: TaskRun }> = [];
  const local = new LocalEnv();
  const scheduler = new TaskScheduler({
    tasks,
    runners: {
      script: scriptRunner({
        env: (id) => (id === "local" ? local : null),
        reveal: () => null,
        dataDir: data.dir,
      }),
      session: (ctx) => sessionRunner.run(ctx),
      wake: wakeRunner({ wake: (id, text, n) => pool.wake(id, text, n) }),
    },
    onRun: (task, run) => {
      reported.push({ task, run });
      retention.afterRun(task.id);
    },
  });
  const service = new TaskService({
    tasks,
    scheduler,
    retention,
    hostExists: (id) => id === "local",
    workspaceExists: () => true,
    sessionAlive: (id) => pool.info(id) !== null,
    appExists: () => false,
  });
  scheduler.start();
  cleanups.push(
    () => scheduler.stop(),
    () => data.close(true),
    () => pool.dispose(),
  );
  const finished = async (taskId: string, n = 1) => {
    await waitFor(
      () =>
        tasks.listRuns(taskId).filter((r) => r.status !== "running").length >=
          n && reported.length >= n,
      "运行结束",
      15_000,
    );
    await scheduler.whenIdle();
    await retention.whenIdle();
  };
  return { data, pool, tasks, scheduler, service, reported, finished };
}

const user = { by: "user" } as const;
const daily = { cron: "0 9 * * *", timezone: "UTC" };

test("定时器到点触发脚本任务：记一次运行、日志落盘、next_at 推进到未来；推送按任务自己的 notify 定", async () => {
  const w = world();
  const t = w.tasks.create({
    ...parseNewTask({
      kind: "script",
      name: "tick",
      schedule: { cron: "* * * * *", timezone: "UTC" },
      notify: "done",
      spec: { host: "local", command: "echo from-timer" },
    }),
    enabled: true,
    pausedReason: null,
    app: null,
    notify: "done",
    catchUp: "none",
    nextAt: new Date(Date.now() + 300).toISOString(),
    origin: user,
    workspaceId: null,
  } as never);
  w.scheduler.poke();
  await w.finished(t.id);

  const [run] = w.tasks.listRuns(t.id);
  expect(run).toMatchObject({
    trigger: "schedule",
    status: "succeeded",
    exitCode: 0,
  });
  expect(run?.summary).toBe("from-timer");
  expect(
    w.tasks.get(t.id)?.nextAt &&
      Date.parse(w.tasks.get(t.id)?.nextAt as string),
  ).toBeGreaterThan(Date.now());
  const { task, run: reportedRun } = w
    .reported[0] as (typeof w.reported)[number];
  expect(taskPushKind(task, reportedRun)).toBe("task_done");
  expect(taskPushBody(task, reportedRun)).toBe("exit code 0");
});

test("会话任务：运行出来的会话藏在列表之外、标题带任务名与时间、第一条消息是提示词；删任务连会话一起删", async () => {
  const w = world();
  const t = w.service.create(
    parseNewTask({
      kind: "session",
      name: "morning",
      schedule: daily,
      notify: "done",
      spec: { prompt: "summarize the news" },
    }),
    user,
  );
  const started = await w.service.runNow(t.id);
  await w.finished(t.id);

  const run = w.tasks.getRun(started.id);
  expect(run).toMatchObject({
    trigger: "manual",
    status: "succeeded",
    summary: "done",
  });
  const sid = run?.sessionId as string;
  expect(w.pool.taskIdOf(sid)).toBe(t.id);
  expect(w.pool.isListed(sid)).toBe(false);
  expect(w.pool.info(sid)?.name).toMatch(
    /^morning · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
  );
  expect(JSON.stringify(stub.requests.at(-1)?.body)).toContain(
    "summarize the news",
  );
  const { task, run: reportedRun } = w
    .reported[0] as (typeof w.reported)[number];
  expect(taskPushKind(task, reportedRun)).toBe("task_done");
  expect(taskPushBody(task, reportedRun)).toBe("done");

  await w.service.remove(t.id);
  expect(w.pool.info(sid)).toBeNull();
  expect(w.tasks.getRun(started.id)).toBeUndefined();
});

test("唤醒任务：目标会话里出一张带任务名的卡片并跑一轮，历史里也看得到这张卡片", async () => {
  const w = world();
  const target = await w.pool.create();
  const entry = w.pool.get(target.id);
  const frames = collector();
  entry?.subscribe(frames);
  const t = w.service.create(
    parseNewTask({
      kind: "wake",
      name: "check-back",
      schedule: daily,
      spec: { targetSessionId: target.id, prompt: "look at the build again" },
    }),
    user,
  );
  const started = await w.service.runNow(t.id);
  await waitFor(
    () => frames.types().includes("run.ended"),
    "目标会话跑完一轮",
    15_000,
  );
  await w.finished(t.id);

  expect(w.tasks.getRun(started.id)).toMatchObject({
    status: "succeeded",
    sessionId: target.id,
  });
  const notice = frames.frames.find((f) => f.type === "notice");
  expect(notice?.data).toMatchObject({
    kind: "schedule",
    schedule: { taskName: "check-back", prompt: "look at the build again" },
  });
  expect(frames.types().indexOf("notice")).toBeLessThan(
    frames.types().indexOf("run.ended"),
  );
  expect(JSON.stringify(stub.requests.at(-1)?.body)).toContain(
    "look at the build again",
  );

  const file = findSessionFile(w.data.sessionDir, target.id) as string;
  expect(readNotices(file, path.dirname(file), target.id)).toMatchObject([
    { kind: "schedule", schedule: { taskName: "check-back" } },
  ]);
});
