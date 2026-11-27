// 连接变了要通知壳里的主机清单重取：左轨、窗格头、对话页脚里的主机名都来自那份清单。
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createRemoteStore } from "./store";
import { conn } from "./testkit";

const api = vi.hoisted(() => ({
  listConnections: vi.fn(),
  listCredentials: vi.fn(),
  listDirectories: vi.fn(),
  listSessions: vi.fn(),
  activateConnection: vi.fn(),
  getConnection: vi.fn(),
}));
vi.mock("../../../api/connections", async (orig) => ({
  ...(await orig<typeof import("../../../api/connections")>()),
  listConnections: api.listConnections,
  listCredentials: api.listCredentials,
  activateConnection: api.activateConnection,
  getConnection: api.getConnection,
}));
vi.mock("../../../api/directories", () => ({
  listDirectories: api.listDirectories,
}));
vi.mock("../../../api/sessions", () => ({ listSessions: api.listSessions }));
const hosts = vi.hoisted(() => ({ refreshHosts: vi.fn() }));
vi.mock("../../../app/shell/useShellHosts", () => hosts);

const server = { host: "h", environmentId: "local", label: "构建机" };

beforeEach(() => {
  vi.resetAllMocks();
  api.listConnections.mockResolvedValue({
    server,
    connections: [conn("gpu")],
  });
  api.listCredentials.mockResolvedValue([]);
  api.listDirectories.mockResolvedValue({ ok: true, data: [] });
  api.listSessions.mockResolvedValue({ ok: true, data: [] });
});
afterEach(() => vi.useRealTimers());

test("载入连接、激活后状态变了：通知主机清单重取；只是切换「正在激活」标记不通知", async () => {
  const store = createRemoteStore({ token: () => "t", pollMs: 1 });
  await store.start();
  store.stop();
  expect(hosts.refreshHosts).toHaveBeenCalledTimes(1);

  hosts.refreshHosts.mockClear();
  api.activateConnection.mockResolvedValue(conn("gpu", { status: "active" }));
  expect((await store.activate("gpu")).ok).toBe(true);
  // 激活请求回来换了一份连接视图，通知一次；starting 标记开 / 关各自也改了状态，但连接没变，不通知
  expect(hosts.refreshHosts).toHaveBeenCalledTimes(1);
});
