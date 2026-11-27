// 对话页脚里的主机名：按会话所在工作区的叫法，主目录所在的主机叫 local，Server 机器不是它时叫 server。

import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { LibrarySession } from "../../api/sessionLibrary";
import type { Workspace } from "../../api/workspaces";
import type { ChatTabEnv } from "../../features/chat/tab";
import type { HostInfo } from "../../features/workspace/layoutContext";
import { LibraryProvider } from "../../features/workspace/library/LibraryProvider";
import type {
  LibraryState,
  LibraryStore,
} from "../../features/workspace/library/libraryStore";
import { useChatMeta } from "./useChatMeta";
import { refreshHosts } from "./useShellHosts";

vi.mock("./useShellHosts", () => ({ refreshHosts: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.mocked(refreshHosts).mockClear();
});

const dir = (id: string, environmentId: string) => ({
  id,
  name: id,
  path: `/${id}`,
  environmentId,
  role: "local",
});

// w1 的主目录在 Server 上，附加目录在 gpu；w2 的主目录在 gpu，附加目录在 Server 上
const workspaces = [
  { id: "w1", directories: [dir("d1", "local"), dir("d2", "gpu-1")] },
  { id: "w2", directories: [dir("d3", "gpu-1"), dir("d4", "local")] },
] as unknown as Workspace[];

const session = (id: string, directoryId: string) =>
  ({ id, title: id, status: "idle", directoryId }) as unknown as LibrarySession;

const HOSTS = [
  { id: "server", name: "server" },
  { id: "gpu-1", name: "gpu" },
];

function placeOf(
  id: string,
  hosts: readonly HostInfo[] = HOSTS,
): string | undefined {
  const state = {
    workspaces,
    groups: [],
    sessions: [
      session("s1", "d1"),
      session("s2", "d2"),
      session("s3", "d3"),
      session("s4", "d4"),
    ],
    ready: true,
    live: true,
    failed: false,
  } as unknown as LibraryState;
  const store = {
    getState: () => state,
    subscribe: () => () => {},
    start: () => () => {},
  } as unknown as LibraryStore;
  let env: ChatTabEnv | undefined;
  const Probe = () => {
    env = useChatMeta(hosts).env;
    return null;
  };
  render(
    <LibraryProvider store={store}>
      <Probe />
    </LibraryProvider>,
  );
  return env?.meta(id)?.place?.hostName;
}

test("同一台机器在不同工作区里的叫法不同：主目录所在叫 local，其余叫 server 或连接名", () => {
  expect(placeOf("s1")).toBe("local"); // w1 的主目录在 Server 上
  expect(placeOf("s2")).toBe("gpu");
  expect(placeOf("s3")).toBe("local"); // w2 的主目录在 gpu 上
  expect(placeOf("s4")).toBe("server");
});

test("没连着的主机照样有名字：页脚显示登记的连接名，不退回显示连接 id", () => {
  const cold = HOSTS.map((h) =>
    h.id === "gpu-1" ? { ...h, inactive: true as const } : h,
  );
  expect(placeOf("s2", cold)).toBe("gpu");
  expect(placeOf("s3", cold)).toBe("local");
});

test("工作区引用了清单里还没有的主机：马上让清单重取；都认得就不动", () => {
  placeOf("s1"); // HOSTS 里有 server 与 gpu-1，两个工作区用到的主机都在
  expect(refreshHosts).not.toHaveBeenCalled();
  placeOf("s1", [{ id: "server", name: "server" }]); // 缺 gpu-1
  expect(refreshHosts).toHaveBeenCalled();
});
