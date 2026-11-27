// 应用浮窗：分区切换走前端路由、关闭回到 /（右上角与 Esc）、有未保存的修改时先问、未知分区给出说明。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useBindDirty } from "../settings/frame/leave";
import { AppsWindow } from "./AppsWindow";

// 两个分区只要占位：真页面各有自己的测试，这里只管浮窗这层壳
vi.mock("./routes", async () => {
  const { createElement } = await import("react");
  const Dirty = () => {
    useBindDirty({
      dirty: true,
      save: async () => true,
      discard: () => {},
    });
    return createElement("p", null, "任务占位");
  };
  return {
    appsRoutes: [
      {
        path: "apps",
        label: "应用",
        element: createElement("p", null, "应用占位"),
      },
      { path: "tasks", label: "定时任务", element: createElement(Dirty) },
    ],
  };
});

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

const mount = (page?: string) => {
  history.replaceState(null, "", `/apps/${page ?? "apps"}`);
  render(<AppsWindow page={page} />);
};
const close = () =>
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }),
  );

test("缺省落在第一个分区；分区在窗头上切换，走前端路由", () => {
  mount();
  expect(screen.getByText("应用占位")).toBeTruthy();
  expect(
    screen.getByRole("radio", { name: "应用" }).getAttribute("aria-checked"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("radio", { name: "定时任务" }));
  expect(location.pathname).toBe("/apps/tasks");
});

test("右上角关闭与 Esc 都回到 /", () => {
  mount("apps");
  close();
  expect(location.pathname).toBe("/");
  history.replaceState(null, "", "/apps/apps");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(location.pathname).toBe("/");
});

test("有未保存的修改时，关闭与切分区都先问；取消后留在原处", async () => {
  mount("tasks");
  close();
  const ask = screen.getByRole("dialog", { name: "有未保存的修改" });
  expect(location.pathname).toBe("/apps/tasks");
  await act(async () => {
    fireEvent.click(within(ask).getByRole("button", { name: "取消" }));
  });
  expect(screen.queryByRole("dialog", { name: "有未保存的修改" })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "应用" }));
  expect(screen.getByRole("dialog", { name: "有未保存的修改" })).toBeTruthy();
  expect(location.pathname).toBe("/apps/tasks");
});

test("未知分区给出说明而不是白屏", () => {
  mount("nope");
  expect(screen.getByText("没有这个应用页")).toBeTruthy();
});
