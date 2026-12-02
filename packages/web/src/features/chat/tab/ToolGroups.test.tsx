import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ToolRuns } from "./ToolGroups";
import type { ToolRow } from "./toolRows";

const api = vi.hoisted(() => ({
  attachmentBlob: vi.fn(),
  downloadAttachment: vi.fn(),
}));
vi.mock("../../../api/attachments", () => api);

const MARK =
  '[attach_file] host="ys" path="/attachments/2026-11-27/ab12cd34-季度报告.pdf" (application/pdf, 120.0 KB)';

const sendFile = (over: Partial<ToolRow> = {}): ToolRow => ({
  id: "t1",
  name: "send_file",
  status: "ok",
  args: { path: "/data/季度报告.pdf" },
  output: `Delivered "季度报告.pdf" (120.0 KB) to the user.\n${MARK}`,
  ...over,
});

afterEach(() => {
  cleanup();
  api.downloadAttachment.mockReset();
});

test("send_file 交给用户的文件直接显示成附件卡片，点一下下载，不藏在折叠的分组里", () => {
  api.downloadAttachment.mockResolvedValue({ ok: true });
  render(<ToolRuns rows={[sendFile()]} sessionId="s1" />);
  expect(screen.queryByText("调用了 send_file")).toBeNull();
  const card = screen.getByRole("button", { name: "下载附件 季度报告.pdf" });
  expect(card.textContent).toContain("application/pdf · 120.0 KB");
  fireEvent.click(card);
  expect(api.downloadAttachment).toHaveBeenCalledWith(
    null,
    "s1",
    "./2026-11-27/ab12cd34-季度报告.pdf",
    "季度报告.pdf",
  );
});

test("send_file 失败时留在分组里，默认折叠（组头有红点），点开组再点开行才见原因，没有附件卡片", () => {
  render(
    <ToolRuns
      rows={[sendFile({ status: "error", output: "The file is too large" })]}
      sessionId="s1"
    />,
  );
  expect(screen.getByText("调用了 send_file")).toBeTruthy();
  expect(screen.queryByText("The file is too large")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /调用了 send_file/ }));
  expect(screen.queryByText("The file is too large")).toBeNull();
  openRow(/send_file/);
  expect(screen.getByText("The file is too large")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /下载附件/ })).toBeNull();
});

const open = (name: RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};
// 组展开后，组头与行的名字里都有工具名：行在组头之后
const openRow = (name: RegExp) => {
  fireEvent.click(
    screen.getAllByRole("button", { name }).at(-1) as HTMLElement,
  );
};

test("bash 展开后给完整命令（多行、很长都不省略）与全部参数，再接输出；行上仍只有第一行摘要", () => {
  const command = `set -e\ncd /srv/app\n${"echo step && ".repeat(30)}true`;
  const { container } = render(
    <ToolRuns
      rows={[
        {
          id: "b1",
          name: "bash",
          status: "ok",
          args: JSON.stringify({ command, host: "dev1", timeout: 30 }),
          output: "all done",
        },
      ]}
      sessionId="s1"
    />,
  );
  open(/运行了 1 条命令/);
  expect(container.querySelector(".ch-arg")?.textContent).toBe("dev1 · set -e");
  expect(container.querySelector(".ch-call")).toBeNull();
  openRow(/bash/);
  const keys = [...container.querySelectorAll(".ch-k")].map(
    (e) => e.textContent,
  );
  expect(keys).toEqual(["command", "host", "timeout"]);
  const values = [...container.querySelectorAll(".ch-v")].map(
    (e) => e.textContent,
  );
  expect(values).toEqual([command, "dev1", "30"]);
  expect(container.querySelector(".ch-out")?.textContent).toBe("all done");
});

test("没有输出的调用（MCP、子代理这类）也能展开看完整参数，嵌套对象整段给", () => {
  const { container } = render(
    <ToolRuns
      rows={[
        {
          id: "m1",
          name: "mcp__foo__search",
          status: "running",
          args: { query: "a\nb", filter: { tags: ["x", "y"], limit: 5 } },
        },
      ]}
      sessionId="s1"
    />,
  );
  open(/调用了 mcp__foo__search/);
  openRow(/mcp__foo__search/);
  const values = [...container.querySelectorAll(".ch-v")].map(
    (e) => e.textContent,
  );
  expect(values).toEqual([
    "a\nb",
    JSON.stringify({ tags: ["x", "y"], limit: 5 }, null, 2),
  ]);
  expect(container.querySelector(".ch-out")).toBeNull();
});

test("没有参数也没有输出的行不可展开", () => {
  render(
    <ToolRuns
      rows={[{ id: "x1", name: "ping", status: "ok", args: {} }]}
      sessionId="s1"
    />,
  );
  open(/调用了 ping/);
  expect(
    screen.getByText("ping").closest("button")?.hasAttribute("aria-expanded"),
  ).toBe(false);
});

test("edit 展开：完整路径与 diff 在上，工具输出（含失败原因）在下", () => {
  const path = `${"deep/".repeat(30)}a.ts`;
  const { container } = render(
    <ToolRuns
      rows={[
        {
          id: "e1",
          name: "edit",
          status: "error",
          args: JSON.stringify({ path, oldText: "a", newText: "b" }),
          output: "oldText not found",
        },
      ]}
      sessionId="s1"
    />,
  );
  open(/编辑了 1 个文件/);
  openRow(/edit/);
  expect(container.querySelector(".ch-v")?.textContent).toBe(path);
  expect(container.querySelector(".md-block")).not.toBeNull();
  expect(
    container.querySelector('.ch-out[data-kind="error"]')?.textContent,
  ).toBe("oldText not found");
});
