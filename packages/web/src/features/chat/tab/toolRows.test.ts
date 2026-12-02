import { expect, test } from "vitest";
import { callOf, resultOf, viewOf } from "./toolRows";

test("文件类工具的摘要把 host 与路径合起来读，没写 host 只显示路径", () => {
  expect(viewOf("read", { path: "src/a.ts" }).primary).toBe("src/a.ts");
  expect(
    viewOf("send_file", { host: "dev1", path: "/out/r.pdf" }).primary,
  ).toBe("dev1 · /out/r.pdf");
  expect(viewOf("read", { host: "dev1", path: "/data/x.log" }).primary).toBe(
    "dev1 · /data/x.log",
  );
  expect(
    viewOf("write", { host: "dev1:train", path: "out/a.txt", content: "x" })
      .primary,
  ).toBe("dev1:train · out/a.txt");
  expect(
    viewOf("edit", { host: "local:proj", path: "a.ts", edits: [] }).primary,
  ).toBe("local:proj · a.ts");
});

test("grep / find 是「检索词 in 位置」，ls 只给位置；只写 host 不写 path 时只显示 host", () => {
  expect(viewOf("grep", { host: "dev1:train", pattern: "loss" }).primary).toBe(
    "loss in dev1:train",
  );
  expect(
    viewOf("find", { host: "dev1", path: "/var/log", pattern: "*.log" })
      .primary,
  ).toBe("*.log in dev1 · /var/log");
  expect(viewOf("ls", { host: "dev1:train" }).primary).toBe("dev1:train");
});

test("transfer_files 两端各带各的 host", () => {
  expect(
    viewOf("transfer_files", {
      from_host: "dev1",
      from: "/data/ckpt.pt",
      to: "models/ckpt.pt",
    }).primary,
  ).toBe("dev1 · /data/ckpt.pt → models/ckpt.pt");
});

test("bash 指定了运行目录时，摘要先写 host 再写命令", () => {
  expect(viewOf("bash", { command: "ls" }).primary).toBe("ls");
  expect(
    viewOf("bash", { host: "dev1:train", command: "pytest -x\nmore" }).primary,
  ).toBe("dev1:train · pytest -x");
});

test("callOf：参数逐字段完整给出，空值不列；write / edit 的正文单独成 body，不重复列在字段里", () => {
  const row = (name: string, args: unknown) => ({
    id: "1",
    name,
    status: "ok" as const,
    args,
  });
  expect(
    callOf(row("grep", { pattern: "a\nb", path: "", glob: null, n: 3 })),
  ).toEqual({
    fields: [
      { key: "pattern", text: "a\nb" },
      { key: "n", text: "3" },
    ],
    body: undefined,
  });
  expect(callOf(row("write", { path: "a.ts", content: "x\ny" }))).toEqual({
    fields: [{ key: "path", text: "a.ts" }],
    body: { kind: "code", text: "x\ny" },
  });
  const edit = callOf(
    row("edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }),
  );
  expect(edit?.fields).toEqual([{ key: "path", text: "a.ts" }]);
  expect(edit?.body).toEqual({ kind: "diff", text: "- a\n+ b" });
  expect(callOf(row("ping", {}))).toBeNull();
  // 参数 JSON 还在流式生成：原文整段摆着
  expect(callOf(row("bash", '{"command": "ls -'))).toEqual({
    fields: [{ key: "arguments", text: '{"command": "ls -' }],
    body: undefined,
  });
});

test("resultOf：只管输出，失败的标成 error；没有输出返回 null", () => {
  const base = { id: "1", name: "bash", args: {} };
  expect(resultOf({ ...base, status: "ok" })).toBeNull();
  expect(resultOf({ ...base, status: "ok", output: "hi" })).toEqual({
    kind: "result",
    text: "hi",
  });
  expect(resultOf({ ...base, status: "error", output: "boom" })?.kind).toBe(
    "error",
  );
});
