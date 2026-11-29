// 任务输入的解析：只管形状与默认值（时间与引用的语义在 service.test.ts）。
import { expect, test } from "vitest";
import type { HttpError } from "../lib/http-error.js";
import { parseNewTask, parseTaskPatch } from "./input.js";

const thrown = (fn: () => unknown): HttpError => {
  try {
    fn();
  } catch (err) {
    return err as HttpError;
  }
  throw new Error("没有抛错");
};
const script = {
  kind: "script",
  name: "a",
  schedule: { cron: "0 * * * *" },
  spec: { host: "server", command: "echo hi" },
};
const session = {
  kind: "session",
  name: "s",
  schedule: { cron: "0 9 * * *" },
  spec: { prompt: "summarize" },
};

test("script：server 换成本机环境 id，其余字段补缺省", () => {
  expect(parseNewTask(script)).toEqual({
    kind: "script",
    name: "a",
    description: "",
    schedule: { cron: "0 * * * *" },
    spec: {
      host: "local",
      command: "echo hi",
      args: [],
      env: [],
      cwd: null,
      timeoutSec: 600,
      deliver: null,
    },
  });
  expect(
    parseNewTask({ ...script, spec: { host: "h1", command: "x" } }),
  ).toMatchObject({ spec: { host: "h1" } });
});

test("session：配置快照缺省是跟随默认模型、不限能力、档位 auto；档位只写 null 也按 auto", () => {
  const t = parseNewTask(session);
  expect(t.spec).toMatchObject({
    prompt: "summarize",
    maxMinutes: 30,
    promptPresetId: null,
    modePresetIds: [],
    config: {
      model: { mode: "follow-default" },
      capabilities: null,
      permissionTier: "auto",
    },
  });
  const given = parseNewTask({
    ...session,
    spec: {
      prompt: "p",
      config: {
        model: {
          mode: "explicit",
          provider: "a",
          model: "b",
          reasoning: "low",
        },
        capabilities: ["tool:bash"],
        permissionTier: null,
      },
    },
  });
  expect(given.spec).toMatchObject({
    config: {
      model: { mode: "explicit", provider: "a", model: "b", reasoning: "low" },
      capabilities: ["tool:bash"],
      permissionTier: "auto",
    },
  });
});

test("schedule 恰好给 cron / at / after 之一；timezone 只能配合 cron", () => {
  const withSchedule = (schedule: unknown) =>
    thrown(() => parseNewTask({ ...script, schedule })).message;
  expect(withSchedule({})).toContain("exactly one");
  expect(withSchedule({ cron: "0 * * * *", after: "2h" })).toContain(
    "exactly one",
  );
  expect(
    withSchedule({ at: "2030-01-01T00:00:00Z", timezone: "UTC" }),
  ).toContain("timezone");
  expect(
    parseNewTask({
      ...script,
      schedule: { cron: "0 * * * *", timezone: "UTC" },
    }).schedule,
  ).toEqual({ cron: "0 * * * *", timezone: "UTC" });
  expect(
    parseNewTask({ ...script, schedule: { after: "2h" } }).schedule,
  ).toEqual({
    after: "2h",
  });
});

test("deliver：缺省没有；模式缺省 notice；只认 notice / wake；缺 sessionId 报错", () => {
  const withDeliver = (deliver: unknown) =>
    parseNewTask({ ...script, spec: { host: "h1", command: "x", deliver } })
      .spec;
  expect(withDeliver(undefined)).toMatchObject({ deliver: null });
  expect(withDeliver(null)).toMatchObject({ deliver: null });
  expect(withDeliver({ sessionId: "s1" })).toMatchObject({
    deliver: { sessionId: "s1", mode: "notice" },
  });
  expect(withDeliver({ sessionId: "s1", mode: "wake" })).toMatchObject({
    deliver: { sessionId: "s1", mode: "wake" },
  });
  expect(
    thrown(() => withDeliver({ sessionId: "s1", mode: "loud" })).message,
  ).toContain("deliver.mode");
  expect(thrown(() => withDeliver({ mode: "wake" })).message).toContain(
    "deliver.sessionId",
  );
  expect(thrown(() => withDeliver("s1")).message).toContain("deliver");
});

test("形状不对一律 400 并点名字段", () => {
  const bad = (over: Record<string, unknown>) =>
    thrown(() => parseNewTask({ ...script, ...over }));
  expect(bad({ name: "" }).status).toBe(400);
  expect(bad({ name: "x".repeat(65) }).message).toContain("name");
  expect(bad({ kind: "other" }).message).toContain("kind");
  expect(bad({ notify: "loud" }).message).toContain("notify");
  expect(bad({ spec: { host: "h1" } }).message).toContain("command");
  expect(
    bad({ spec: { host: "h1", command: "x", timeoutSec: 6 * 3600 + 1 } })
      .message,
  ).toContain("timeout seconds");
  expect(
    bad({
      spec: {
        host: "h1",
        command: "x",
        env: [
          { key: "A", value: "1" },
          { key: "A", value: "2" },
        ],
      },
    }).message,
  ).toContain("env");
  expect(thrown(() => parseNewTask("x")).message).toContain("object");
  const badConfig = (config: unknown) =>
    thrown(() => parseNewTask({ ...session, spec: { prompt: "p", config } }))
      .message;
  expect(badConfig({ permissionTier: "yolo" })).toContain("permissionTier");
  expect(badConfig({ model: { mode: "explicit", provider: "a" } })).toContain(
    "config.model.model",
  );
  expect(
    thrown(() =>
      parseNewTask({
        kind: "wake",
        name: "w",
        schedule: { after: "1h" },
        spec: { prompt: "p" },
      }),
    ).message,
  ).toContain("targetSessionId");
});

test("改任务：只带给了的字段，spec 按任务的 kind 解析，描述可以清空", () => {
  expect(parseTaskPatch({}, "script")).toEqual({});
  expect(
    parseTaskPatch(
      {
        name: "b",
        description: "",
        enabled: false,
        workspaceId: null,
        spec: { host: "server", command: "y" },
      },
      "script",
    ),
  ).toMatchObject({
    name: "b",
    description: "",
    enabled: false,
    workspaceId: null,
    spec: { host: "local", command: "y" },
  });
  expect(
    thrown(() => parseTaskPatch({ spec: { host: "h1", command: "x" } }, "wake"))
      .message,
  ).toContain("targetSessionId");
  expect(
    thrown(() => parseTaskPatch({ enabled: "no" }, "script")).message,
  ).toContain("enabled");
});
