// 手机上的应用：列出应用与状态，点一行在新窗口打开；没有应用时说明怎么来的。
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  appView,
  fakeApi,
  processStatus,
} from "../../features/apps/library/testkit";
import { clearToasts, ToastHost } from "../../ui";
import { NavProvider } from "../nav/NavProvider";
import { createNav } from "../nav/nav";
import { AppsPage } from "./AppsPage";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const open = async (
  apps = [
    appView("tech-digest"),
    appView("reader", {
      kind: "dynamic",
      localPort: 24101,
      run: processStatus({ phase: "stopped" }),
    }),
  ],
) => {
  fakeApi({ apps });
  render(
    <NavProvider nav={createNav()}>
      <AppsPage />
      <ToastHost />
    </NavProvider>,
  );
  await screen.findByText(apps[0]?.name ?? "还没有应用");
};

test("列出应用与状态；点一行在新窗口打开它的转发地址", async () => {
  const win = vi.spyOn(window, "open").mockReturnValue(null);
  await open();
  expect(screen.getByText("在线")).toBeTruthy();
  expect(screen.getByText("已停止")).toBeTruthy();
  fireEvent.click(screen.getByText("reader"));
  expect(win).toHaveBeenCalledWith(
    `http://${window.location.hostname}:24101/`,
    "_blank",
    "noopener",
  );
});

test("没有应用：说明应用是怎么来的", async () => {
  fakeApi({ apps: [] });
  render(
    <NavProvider nav={createNav()}>
      <AppsPage />
    </NavProvider>,
  );
  await screen.findByText("还没有应用");
});
