// 壳里的主机清单：挂载取一次之后，回到页面 / 联网 / 设置页改了连接 / 定时轮询都要重取，
// 否则首次连上、掉线又恢复之后，工作区、窗格头与对话页脚里的主机名会退回显示一串 id，刷新才对。
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ConnectionList } from "../../api/connections";
import type { HostInfo } from "../../features/workspace/layoutContext";
import { refreshHosts, useShellHosts } from "./useShellHosts";

const api = vi.hoisted(() => ({ listConnections: vi.fn() }));
vi.mock("../../api/connections", async (orig) => ({
  ...(await orig<typeof import("../../api/connections")>()),
  listConnections: api.listConnections,
}));

const list = (...conns: [id: string, status: string][]) =>
  ({
    server: { host: "h", environmentId: "local", label: "构建机" },
    connections: conns.map(([id, status]) => ({
      id,
      label: `连接 ${id}`,
      status,
    })),
  }) as unknown as ConnectionList;

let seen: HostInfo[][] = [];
let latest: readonly HostInfo[] = [];
function Probe() {
  latest = useShellHosts() as HostInfo[];
  seen.push(latest as HostInfo[]);
  return null;
}
const settle = () => act(async () => {});

beforeEach(() => {
  vi.useFakeTimers();
  seen = [];
  api.listConnections.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test("挂载时取一次；取失败不挡界面，只有 Server 本机", async () => {
  api.listConnections.mockRejectedValue(new Error("down"));
  render(<Probe />);
  await settle();
  expect(api.listConnections).toHaveBeenCalledTimes(1);
  expect(latest).toEqual([{ id: "server", name: "server" }]);
});

test("设置页改了连接（refreshHosts）：马上重取，刚连上的主机有了名字", async () => {
  api.listConnections.mockResolvedValue(list(["a", "inactive"]));
  render(<Probe />);
  await settle();
  expect(latest.find((h) => h.id === "a")).toMatchObject({ inactive: true });

  api.listConnections.mockResolvedValue(list(["a", "active"]));
  act(() => refreshHosts());
  await settle();
  expect(latest.find((h) => h.id === "a")).toEqual({
    id: "a",
    name: "连接 a",
  });
});

test("回到页面 / 窗口获得焦点 / 联网：重取；页面藏着时不取", async () => {
  api.listConnections.mockResolvedValue(list());
  render(<Probe />);
  await settle();
  const visible = (v: "visible" | "hidden") =>
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: v,
    });

  api.listConnections.mockClear();
  visible("hidden");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(api.listConnections).not.toHaveBeenCalled();

  visible("visible");
  for (const [target, type] of [
    [document, "visibilitychange"],
    [window, "focus"],
    [window, "online"],
  ] as const) {
    api.listConnections.mockClear();
    act(() => {
      target.dispatchEvent(new Event(type));
    });
    expect(api.listConnections).toHaveBeenCalledTimes(1);
  }
});

test("定时轮询发现掉线又恢复（别处改的也能跟上）", async () => {
  api.listConnections.mockResolvedValue(list(["a", "active"]));
  render(<Probe />);
  await settle();
  api.listConnections.mockResolvedValue(list(["a", "inactive"]));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(latest.find((h) => h.id === "a")).toMatchObject({ inactive: true });
  api.listConnections.mockResolvedValue(list(["a", "active"]));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(latest.find((h) => h.id === "a")).toEqual({
    id: "a",
    name: "连接 a",
  });
});

test("清单没变就沿用旧引用，不让整个壳白白重渲染", async () => {
  api.listConnections.mockImplementation(async () => list(["a", "active"]));
  render(<Probe />);
  await settle();
  const first = latest;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(45_000);
  });
  expect(api.listConnections.mock.calls.length).toBeGreaterThan(2);
  expect(latest).toBe(first);
});

test("先发的请求后回来：过时的结果丢掉，以后发的为准", async () => {
  let slow: (l: ConnectionList) => void = () => {};
  api.listConnections.mockResolvedValue(list());
  render(<Probe />);
  await settle();
  api.listConnections.mockImplementationOnce(
    () => new Promise<ConnectionList>((r) => (slow = r)),
  );
  act(() => refreshHosts());
  api.listConnections.mockResolvedValueOnce(list(["new", "active"]));
  act(() => refreshHosts());
  await settle();
  expect(latest.some((h) => h.id === "new")).toBe(true);
  await act(async () => slow(list(["old", "active"])));
  expect(latest.some((h) => h.id === "new")).toBe(true);
  expect(latest.some((h) => h.id === "old")).toBe(false);
});

test("卸载后不再取，也不再响应 refreshHosts", async () => {
  api.listConnections.mockResolvedValue(list());
  const view = render(<Probe />);
  await settle();
  view.unmount();
  api.listConnections.mockClear();
  act(() => {
    refreshHosts();
    window.dispatchEvent(new Event("focus"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(api.listConnections).not.toHaveBeenCalled();
});
