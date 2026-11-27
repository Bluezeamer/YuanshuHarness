// request_permission：参数校验、登记申诉文字、内层调用交给 ctx.executeTool（判定在权限闸门）。
import { expect, test, vi } from "vitest";
import { DenialLog } from "../permission/scheduled.js";
import { requestPermissionExtension } from "./request-permission.js";

interface Tool {
  execute: (
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    update: unknown,
    ctx: unknown,
  ) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  description: string;
}

function setup(o: { scheduled?: boolean } = {}) {
  const logs = new DenialLog();
  let tool: Tool | undefined;
  requestPermissionExtension({
    callable: () => ["bash", "write"],
    run: () => (o.scheduled === false ? undefined : logs.forSession("s1")),
  })({ registerTool: (t: Tool) => (tool = t) } as never);
  const executeTool = vi.fn(async () => ({
    result: { content: [{ type: "text", text: "ran" }], details: {} },
    isError: false,
  }));
  const ctx = {
    tools: [
      {
        name: "bash",
        description: "",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    ],
    executeTool,
  };
  const call = (params: unknown) =>
    (tool as Tool).execute("tc1", params, undefined, undefined, ctx);
  return { logs, executeTool, call, tool: () => tool as Tool };
}

const ok = {
  tool: "bash",
  arguments: { command: "make" },
  intent: "build as the task says",
  reason: "the task needs it",
};

test("登记申诉文字后把内层调用交给 executeTool，结果原样返回", async () => {
  const { logs, executeTool, call } = setup();
  const r = await call(ok);
  expect(executeTool).toHaveBeenCalledWith("bash", { command: "make" }, {});
  expect(r.content[0]?.text).toBe("ran");
  expect(logs.forSession("s1").appealOf("tc1")).toEqual({
    intent: ok.intent,
    reason: ok.reason,
  });
});

test("内层调用出错（被拒）时错误原样透传", async () => {
  const { executeTool, call } = setup();
  executeTool.mockResolvedValueOnce({
    result: { content: [{ type: "text", text: "refused" }], details: {} },
    isError: true,
  });
  const r = await call(ok);
  expect(r).toMatchObject({ isError: true, content: [{ text: "refused" }] });
});

test("intent 与 reason 必填且有长度上限：不合格不执行，也不登记", async () => {
  const { logs, executeTool, call } = setup();
  for (const bad of [
    { ...ok, intent: "" },
    { ...ok, intent: "x".repeat(301) },
    { ...ok, reason: "   " },
    { ...ok, reason: "x".repeat(1001) },
    { tool: "bash", arguments: {}, intent: "i" },
  ]) {
    const r = await call(bad);
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("NOT executed");
  }
  expect(executeTool).not.toHaveBeenCalled();
  expect(logs.forSession("s1").appealOf("tc1")).toBeUndefined();
});

test("工具名不对或参数不合 schema：报错用本工具的名字，不执行", async () => {
  const { executeTool, call } = setup();
  const unknown = await call({ ...ok, tool: "nope" });
  expect(unknown.isError).toBe(true);
  expect(unknown.content[0]?.text).toContain('no callable tool named "nope"');
  const invalid = await call({ ...ok, arguments: {} });
  expect(invalid.isError).toBe(true);
  expect(invalid.content[0]?.text).toContain("request_permission");
  expect(invalid.content[0]?.text).not.toContain("call_tool");
  expect(executeTool).not.toHaveBeenCalled();
});

test("会话不是定时运行（比如已转正）：不执行", async () => {
  const { executeTool, call } = setup({ scheduled: false });
  const r = await call(ok);
  expect(r.isError).toBe(true);
  expect(r.content[0]?.text).toContain("only for scheduled runs");
  expect(executeTool).not.toHaveBeenCalled();
});

test("工具描述写明字段、长度上限、只能申诉一次与不可申诉的几类", () => {
  const d = setup().tool().description;
  for (const word of ["intent", "reason", "300", "1000", "once", "root shells"])
    expect(d).toContain(word);
});
