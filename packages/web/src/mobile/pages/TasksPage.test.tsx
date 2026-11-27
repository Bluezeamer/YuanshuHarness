// 手机上的定时任务：按状态分组、点开看状态与最近的运行、暂停 / 继续、立即运行；打开着就记下「看过」。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fakeApi,
  lastRunOf,
  run,
  scriptTask,
  sessionTask,
} from "../../features/apps/tasks/testkit";
import { clearToasts, ToastHost } from "../../ui";
import { NavProvider } from "../nav/NavProvider";
import { createNav } from "../nav/nav";
import { TasksPage } from "./TasksPage";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

const seed = () => [
  scriptTask("backup", {
    id: "t1",
    lastRun: lastRunOf(run("r1", { status: "failed" })),
  }),
  sessionTask("news", { id: "t2" }),
];

const open = async (seeded = seed(), runs = {}, ready = "backup") => {
  const api = fakeApi({ tasks: seeded, runs });
  render(
    <NavProvider nav={createNav()}>
      <TasksPage />
      <ToastHost />
    </NavProvider>,
  );
  await screen.findByText(ready);
  return api;
};
const press = async (name: string) =>
  act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp(`^${name}$`) }),
    );
  });

test("按状态分组，失败在前；点开一行看状态、动作与最近的运行", async () => {
  await open(seed(), {
    t1: [
      run("r1", {
        taskId: "t1",
        status: "failed",
        summary: "boom\nsecond",
        denials: [{ tool: "bash", summary: "x", reason: "y", appeal: "none" }],
      }),
    ],
  });
  expect(
    [...document.querySelectorAll(".m-sec-h")].map((e) => e.textContent),
  ).toEqual(["失败", "正常"]);
  fireEvent.click(screen.getByText("backup"));
  await screen.findByText("boom");
  const body = document.querySelector(".m-task-body") as HTMLElement;
  expect(within(body).getByText("失败")).toBeTruthy();
  expect(within(body).getByText("1 个被拒")).toBeTruthy();
  expect(body.textContent).not.toContain("second");
  expect(body.textContent).toContain("下次运行");
});

test("暂停与立即运行：发给服务端，提示结果", async () => {
  const api = await open();
  fireEvent.click(screen.getByText("backup"));
  await press("暂停");
  await waitFor(() =>
    expect(api.writes().at(-1)?.body).toEqual({ enabled: false }),
  );
  await screen.findByRole("button", { name: "继续" });
  await press("立即运行");
  await waitFor(() =>
    expect(api.writes().at(-1)).toMatchObject({
      method: "POST",
      path: "/api/v1/tasks/t1/run",
    }),
  );
});

test("打开着就记下「看过」；没有任务时给一句话", async () => {
  await open([], {}, "还没有定时任务");
  expect(
    Object.keys(localStorage).some((k) => k.includes("tasks:seen-at")),
  ).toBe(true);
});
