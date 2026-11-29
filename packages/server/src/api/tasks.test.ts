// 定时任务接口：状态码、请求体错误、暂停继续、立即运行与运行记录。业务规则在 schedule/service.test.ts。
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { serviceKit } from "../../test/support/task-service.js";
import { tasksApi } from "./tasks.js";

let app: FastifyInstance;
let kit: ReturnType<typeof serviceKit>;

beforeEach(async () => {
  kit = serviceKit();
  app = Fastify();
  tasksApi(app, { tasks: kit.service });
  await app.ready();
});
afterEach(() => app.close());

const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: unknown,
) =>
  app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as never }),
  });
const body = {
  kind: "script",
  name: "backup",
  schedule: { cron: "0 3 * * *", timezone: "UTC" },
  spec: { host: "server", command: "echo hi" },
};
const create = async () =>
  (await call("POST", "/api/v1/tasks", body)).json() as { id: string };

test("创建 201 返回任务（来源是用户），列表与详情都看得到", async () => {
  const res = await call("POST", "/api/v1/tasks", body);
  expect(res.statusCode).toBe(201);
  const task = res.json();
  expect(task).toMatchObject({
    name: "backup",
    origin: { by: "user" },
    spec: { host: "local" },
  });
  expect((await call("GET", "/api/v1/tasks")).json().tasks).toHaveLength(1);
  expect((await call("GET", `/api/v1/tasks/${task.id}`)).json().name).toBe(
    "backup",
  );
});

test("请求体不合法 400 带 message；重名 409；不存在 404", async () => {
  const bad = await call("POST", "/api/v1/tasks", {
    ...body,
    spec: { host: "server" },
  });
  expect(bad.statusCode).toBe(400);
  expect(bad.json()).toMatchObject({
    error: "bad_request",
    message: expect.stringContaining("command"),
  });
  await create();
  expect((await call("POST", "/api/v1/tasks", body)).statusCode).toBe(409);
  expect((await call("GET", "/api/v1/tasks/nope")).statusCode).toBe(404);
  expect((await call("PATCH", "/api/v1/tasks/nope", {})).statusCode).toBe(404);
  expect((await call("DELETE", "/api/v1/tasks/nope")).statusCode).toBe(404);
  expect((await call("POST", "/api/v1/tasks/nope/run")).statusCode).toBe(404);
});

test("PATCH 暂停再继续；spec 按任务的 kind 解析", async () => {
  const { id } = await create();
  const paused = await call("PATCH", `/api/v1/tasks/${id}`, { enabled: false });
  expect(paused.json()).toMatchObject({ enabled: false, pausedReason: "user" });
  expect(
    (await call("PATCH", `/api/v1/tasks/${id}`, { enabled: true })).json()
      .enabled,
  ).toBe(true);
  const wrong = await call("PATCH", `/api/v1/tasks/${id}`, {
    spec: { targetSessionId: "s1", prompt: "p" },
  });
  expect(wrong.statusCode).toBe(400);
});

test("PATCH 改 spec：按任务自己的 kind 解析", async () => {
  const wake = await call("POST", "/api/v1/tasks", {
    kind: "wake",
    name: "nudge",
    schedule: { cron: "0 3 * * *", timezone: "UTC" },
    spec: { targetSessionId: "s1", prompt: "one" },
  });
  const res = await call("PATCH", `/api/v1/tasks/${wake.json().id}`, {
    spec: { targetSessionId: "s1", prompt: "two" },
  });
  expect(res.json()).toMatchObject({ spec: { prompt: "two" } });
});

test("DELETE 204；运行中 409", async () => {
  const { id } = await create();
  kit.state.running = true;
  expect((await call("DELETE", `/api/v1/tasks/${id}`)).json()).toMatchObject({
    error: "task_running",
  });
  kit.state.running = false;
  expect((await call("DELETE", `/api/v1/tasks/${id}`)).statusCode).toBe(204);
  expect((await call("GET", `/api/v1/tasks/${id}`)).statusCode).toBe(404);
});

test("立即运行 201 返回运行记录；运行记录接口按 limit 截取", async () => {
  const { id } = await create();
  for (let i = 0; i < 3; i++) {
    const run = await call("POST", `/api/v1/tasks/${id}/run`);
    expect(run.statusCode).toBe(201);
    expect(run.json()).toMatchObject({
      taskId: id,
      trigger: "manual",
      status: "running",
    });
  }
  expect(
    (await call("GET", `/api/v1/tasks/${id}/runs`)).json().runs,
  ).toHaveLength(3);
  expect(
    (await call("GET", `/api/v1/tasks/${id}/runs?limit=2`)).json().runs,
  ).toHaveLength(2);
  expect(
    (await call("GET", `/api/v1/tasks/${id}/runs?limit=0`)).statusCode,
  ).toBe(400);
  expect(
    (await call("GET", `/api/v1/tasks/${id}/runs?limit=501`)).statusCode,
  ).toBe(400);
});

test("列表、详情与创建返回界面用的视图；脚本日志接口按运行取", async () => {
  const res = await call("POST", "/api/v1/tasks", body);
  const task = res.json();
  expect(task).toMatchObject({ running: false, lastRun: null });
  expect(task.upcoming).toHaveLength(3);
  expect(
    (await call("GET", "/api/v1/tasks")).json().tasks[0].scheduleText,
  ).toBe(task.scheduleText);
  const run = (await call("POST", `/api/v1/tasks/${task.id}/run`)).json();
  expect(
    (await call("GET", `/api/v1/tasks/${task.id}`)).json().lastRun,
  ).toMatchObject({ id: run.id, status: "running" });
  expect(
    (await call("GET", `/api/v1/tasks/${task.id}/runs/${run.id}/log`)).json(),
  ).toEqual({ text: "" });
  expect(
    (await call("GET", `/api/v1/tasks/${task.id}/runs/nope/log`)).statusCode,
  ).toBe(404);
});

test("交付：创建与修改都经 parseSpec 带上 deliver，视图里原样看得到", async () => {
  const res = await call("POST", "/api/v1/tasks", {
    ...body,
    spec: {
      host: "server",
      command: "echo hi",
      deliver: { sessionId: "s1", mode: "notice" },
    },
  });
  expect(res.statusCode).toBe(201);
  const task = res.json();
  expect(task.spec.deliver).toEqual({ sessionId: "s1", mode: "notice" });
  // 缺省推送告诉一声，工作区取目标会话的
  expect(task).toMatchObject({ notify: "done", workspaceId: "w1" });
  expect(
    (await call("GET", `/api/v1/tasks/${task.id}`)).json().spec.deliver,
  ).toEqual({ sessionId: "s1", mode: "notice" });
  expect(
    (await call("GET", "/api/v1/tasks")).json().tasks[0].spec.deliver,
  ).toEqual({ sessionId: "s1", mode: "notice" });
  const patched = await call("PATCH", `/api/v1/tasks/${task.id}`, {
    spec: {
      host: "server",
      command: "echo hi",
      deliver: { sessionId: "s1", mode: "wake" },
    },
  });
  expect(patched.json().spec.deliver).toEqual({
    sessionId: "s1",
    mode: "wake",
  });
});
