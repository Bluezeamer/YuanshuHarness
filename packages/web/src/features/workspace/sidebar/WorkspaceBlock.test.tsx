import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SidebarController } from "./controller";
import { aggregate, type Sess, type Ws } from "./model";
import { WorkspaceBlock } from "./WorkspaceBlock";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const w: Ws = {
  id: "w1",
  name: "元枢",
  path: "/repo/api",
  extraDirs: 1,
  host: "local",
  group: null,
  description: "接口与前端",
  dirs: ["/repo/api", "build-box:/srv/web"],
  sessions: [
    {
      id: "s1",
      title: "整理接口文档",
      status: "running",
      ago: ["3", "分钟"],
    },
  ],
};

const c = {
  query: "",
  open: new Set<string>(),
  archivedOpen: new Set<string>(),
  moreOpen: new Set<string>(),
  viewing: new Set<string>(),
  currentSession: null,
  currentWorkspace: null,
  selection: null,
  groups: [],
  drag: null,
  shown: (x: Ws) => x.sessions,
  aggOf: (x: Ws) => aggregate(x.sessions),
} as unknown as SidebarController;

const head = () =>
  screen.getByRole("button", { name: /元枢/ }).closest(".u-hc") as HTMLElement;

test("悬停工作区头：卡片给出描述、对话统计与全部目录", () => {
  render(<WorkspaceBlock ws={w} index={0} c={c} />);
  fireEvent.pointerEnter(head());
  act(() => vi.advanceTimersByTime(500));
  const text = screen.getByRole("tooltip").textContent ?? "";
  for (const t of [
    "元枢",
    "接口与前端",
    "1 个 · 1 个执行中",
    "主目录/repo/api",
    "附加目录build-box:/srv/web",
  ])
    expect(text).toContain(t);
});

test("没有描述就不出正文；头上不再挂原生 title", () => {
  const { description: _, ...bare } = w;
  render(<WorkspaceBlock ws={bare} index={0} c={c} />);
  expect(
    screen.getByRole("button", { name: /元枢/ }).getAttribute("title"),
  ).toBeNull();
  fireEvent.pointerEnter(head());
  act(() => vi.advanceTimersByTime(500));
  expect(screen.getByRole("tooltip").querySelector(".u-hc-text")).toBeNull();
});

// ---- 超过 5 个会话折叠 ----

const sess = (i: number, over: Partial<Sess> = {}): Sess => ({
  id: `s${i}`,
  title: `会话${i}`,
  status: "idle",
  ago: ["1", "小时"],
  ...over,
});
const crowd = (
  n: number,
  over: (i: number) => Partial<Sess> = () => ({}),
): Ws => ({
  ...w,
  sessions: Array.from({ length: n }, (_, i) => sess(i, over(i))),
});
const open1 = (extra: object = {}) =>
  ({
    ...c,
    open: new Set(["w1"]),
    toggleMore: vi.fn(),
    shown: (x: Ws) => x.sessions,
    ...extra,
  }) as unknown as SidebarController;
// 折叠行（工作区头的展开 / 收起箭头也叫「收起」，不能按名字找）
const more = () => document.querySelector(".rl-more");
const titles = () =>
  screen
    .queryAllByRole("button", { name: /^会话\d/ })
    .map((b) => b.textContent);

test("超过 5 个：只露前 5 个，底下一行「显示更多 N 个」，点它交给控制器展开", () => {
  const ctl = open1();
  render(<WorkspaceBlock ws={crowd(8)} index={0} c={ctl} />);
  expect(titles()).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "显示更多 3 个" }));
  expect(ctl.toggleMore).toHaveBeenCalledWith("w1");
});

test("展开之后全部露出，那一行变成「收起」", () => {
  render(
    <WorkspaceBlock
      ws={crowd(8)}
      index={0}
      c={open1({ moreOpen: new Set(["w1"]) })}
    />,
  );
  expect(titles()).toHaveLength(8);
  expect(more()?.textContent).toBe("收起");
});

test("不超过 5 个：没有折叠行", () => {
  render(<WorkspaceBlock ws={crowd(5)} index={0} c={open1()} />);
  expect(titles()).toHaveLength(5);
  expect(more()).toBeNull();
});

test("置顶的不占名额；正在看的会话即使排在后面也露出", () => {
  // s7 置顶，s6 是当前会话：露出 s7 + 前 5 个 + s6，只折起 s5
  const ws = crowd(8, (i) => (i === 7 ? { pinned: true } : {}));
  render(
    <WorkspaceBlock
      ws={ws}
      index={0}
      c={open1({ currentSession: "s6", viewing: new Set(["s6"]) })}
    />,
  );
  expect(titles()).toEqual(
    ["会话7", "会话0", "会话1", "会话2", "会话3", "会话4", "会话6"].map((t) =>
      expect.stringContaining(t),
    ),
  );
  expect(screen.getByRole("button", { name: "显示更多 1 个" })).toBeTruthy();
});

test("搜索时不折叠：命中的会话都要看得到", () => {
  render(
    <WorkspaceBlock ws={crowd(8)} index={0} c={open1({ query: "会话" })} />,
  );
  expect(titles()).toHaveLength(8);
  expect(more()).toBeNull();
});
