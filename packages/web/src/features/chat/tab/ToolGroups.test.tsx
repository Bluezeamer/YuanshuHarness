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

test("send_file 失败时留在分组里，默认展开露出原因，没有附件卡片", () => {
  render(
    <ToolRuns
      rows={[sendFile({ status: "error", output: "The file is too large" })]}
      sessionId="s1"
    />,
  );
  expect(screen.getByText("调用了 send_file")).toBeTruthy();
  expect(screen.getByText("The file is too large")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /下载附件/ })).toBeNull();
});
