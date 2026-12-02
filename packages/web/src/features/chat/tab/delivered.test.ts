import { expect, test } from "vitest";
import { deliveredOf, splitDelivered } from "./delivered";
import type { ToolRow } from "./toolRows";

const MARK =
  '[attach_file] host="ys" path="/attachments/2026-11-27/ab12cd34-季度报告.pdf" (application/pdf, 120.0 KB)';

const row = (name: string, over: Partial<ToolRow> = {}): ToolRow => ({
  id: `${name}-${Math.random()}`,
  name,
  status: "ok",
  ...over,
});

const sent = (
  output = `Delivered "季度报告.pdf" (120.0 KB) to the user.\n${MARK}`,
) => row("send_file", { output });

test("send_file 的结果里的标记行变成附件引用（展示名去掉随机前缀）", () => {
  expect(deliveredOf(sent())).toEqual([
    {
      name: "季度报告.pdf",
      mime: "application/pdf",
      sizeText: "120.0 KB",
      path: "./2026-11-27/ab12cd34-季度报告.pdf",
    },
  ]);
});

test("没跑完、失败、别的工具、没有标记：都没有文件", () => {
  expect(deliveredOf(row("send_file", { status: "running" }))).toEqual([]);
  expect(
    deliveredOf(row("send_file", { status: "error", output: MARK })),
  ).toEqual([]);
  expect(deliveredOf(row("bash", { output: MARK }))).toEqual([]);
  expect(deliveredOf(sent("Delivered it."))).toEqual([]);
  // 不是契约格式的行不认（别的主机、路径不在附件区）
  for (const line of [
    '[attach_file] host="dev1" path="/attachments/y.pdf" (application/pdf, 1 KB)',
    '[attach_file] host="ys" path="/x/y.pdf" (application/pdf, 1 KB)',
  ])
    expect(deliveredOf(sent(line))).toEqual([]);
});

test("文件从折叠的分组里拆出来，前后的普通工具各自成段、顺序不变", () => {
  const a = row("read");
  const b = row("read");
  const d = sent();
  const c = row("bash");
  const parts = splitDelivered([a, b, d, c]);
  expect(parts.map((p) => p.kind)).toEqual(["tools", "files", "tools"]);
  expect(parts[0]).toEqual({ kind: "tools", rows: [a, b] });
  expect(parts[2]).toEqual({ kind: "tools", rows: [c] });
  // 失败的 send_file 仍留在分组里（折叠着，点开行见红字原因）
  const failed = row("send_file", { status: "error", output: "too big" });
  expect(splitDelivered([failed])).toEqual([{ kind: "tools", rows: [failed] }]);
});
