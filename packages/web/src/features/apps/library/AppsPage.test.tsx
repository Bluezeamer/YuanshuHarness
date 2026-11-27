// 应用页：列表与状态、概览渲染 APP.md、任务页签跳转、历史回退、删除（挂着任务要说怎么处理）、用会话调整、空与错误状态。
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearToasts } from "../../../ui";
import { takeFocusedTask } from "../tasks/focus";
import {
  appView,
  commit,
  type FakeApi,
  mount,
  noActions,
  processStatus,
  reply,
  scriptTask,
} from "./testkit";

let api: FakeApi;
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

const row = (name: string) =>
  screen.getByText(name, { selector: ".u-lrow-label" });
const press = async (name: string | RegExp, scope?: HTMLElement) =>
  act(async () => {
    fireEvent.click(
      (scope ? within(scope) : screen).getByRole("button", { name }),
    );
  });
const dialog = () => screen.getByRole("dialog");
const toastText = () => document.querySelector(".u-toast")?.textContent ?? "";
const detail = (name: string) =>
  screen.getByRole("article", { name: `${name} 详情` });

const seed = () => ({
  apps: [
    appView("tech-digest", { description: "每天汇总科技资讯" }),
    appView("board", { listening: false, description: "看板" }),
  ],
  readmes: {
    "tech-digest":
      "---\nname: tech-digest\ndescription: 每天汇总科技资讯\nkind: static\n---\n\n# 科技资讯\n数据由定时任务写入 data/news.json\n",
  },
});

test("列表按名字排；详情头写类型、来源与状态，没在监听的写明", async () => {
  ({ api } = await mount(seed()));
  expect(
    [...document.querySelectorAll(".u-hc .u-lrow-label")].map(
      (e) => e.textContent,
    ),
  ).toEqual(["board", "tech-digest"]);
  const head = detail("board");
  expect(within(head).getByText("地址没有启用")).toBeTruthy();
  fireEvent.click(row("tech-digest"));
  const tech = detail("tech-digest");
  expect(tech.textContent).toContain("静态页面 · 你登记的");
  expect(within(tech).getByText("在线")).toBeTruthy();
});

test("概览渲染 APP.md 的正文，不显示前置信息", async () => {
  ({ api } = await mount(seed()));
  fireEvent.click(row("tech-digest"));
  await screen.findByRole("heading", { name: "科技资讯" });
  expect(screen.getByText(/数据由定时任务写入/, { exact: false })).toBeTruthy();
  expect(document.body.textContent).not.toContain("kind: static");
});

test("任务页签：列出挂着的任务，点一行记下要选中的任务并跳到任务页", async () => {
  const task = scriptTask("refresh", { id: "t7", app: "tech-digest" });
  ({ api } = await mount({ ...seed(), tasks: { "tech-digest": [task] } }));
  fireEvent.click(row("tech-digest"));
  fireEvent.click(screen.getByRole("tab", { name: /任务/ }));
  const cell = await screen.findByText("refresh");
  fireEvent.click(cell);
  expect(takeFocusedTask()).toBe("t7");
  expect(window.location.pathname).toBe("/apps/tasks");
  // 取走一次就没了
  expect(takeFocusedTask()).toBeNull();
});

test("没有任务时说清怎么挂上", async () => {
  ({ api } = await mount(seed()));
  fireEvent.click(row("tech-digest"));
  fireEvent.click(screen.getByRole("tab", { name: /任务/ }));
  await screen.findByText("还没有任务挂在这个应用上");
});

test("历史：新的在前、标「当前」；回退要点两下，发 POST restore 并提示", async () => {
  ({ api } = await mount({
    ...seed(),
    history: {
      "tech-digest": [
        commit("aaa1111", {
          source: { kind: "agent", session: "s1234567890" },
          summary: "",
        }),
        commit(
          "bbb2222",
          { source: { kind: "user" }, summary: "registered" },
          3_600_000,
        ),
      ],
    },
  }));
  fireEvent.click(row("tech-digest"));
  fireEvent.click(screen.getByRole("tab", { name: "历史" }));
  await screen.findByText("agent 会话 s1234567");
  expect(screen.getByText("登记应用")).toBeTruthy();
  expect(screen.getByText("当前")).toBeTruthy();
  const restore = screen.getByRole("button", { name: "回退到这一版" });
  await act(async () => {
    fireEvent.click(restore);
  });
  expect(api.writes()).toEqual([]);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认回退" }));
  });
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]).toMatchObject({
    method: "POST",
    path: "/api/v1/apps/tech-digest/restore",
    body: { sha: "bbb2222" },
  });
  await waitFor(() => expect(toastText()).toContain("已回退"));
});

test("访问页签：地址是访问 Server 的主机名加转发端口", async () => {
  ({ api } = await mount(seed()));
  fireEvent.click(row("tech-digest"));
  fireEvent.click(screen.getByRole("tab", { name: "访问" }));
  expect(
    await screen.findByText(`http://${window.location.hostname}:24100/`),
  ).toBeTruthy();
});

test("删除：没有任务直接确认；不带 tasks 参数", async () => {
  ({ api } = await mount(seed()));
  fireEvent.click(row("tech-digest"));
  await press("更多操作", detail("tech-digest"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除应用" }));
  expect(dialog().textContent).toContain("不能撤销");
  await press("删除", dialog());
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]).toMatchObject({
    method: "DELETE",
    path: "/api/v1/apps/tech-digest",
    query: "",
  });
  await waitFor(() => expect(toastText()).toContain("已删除应用"));
  await waitFor(() =>
    expect(
      screen.queryByText("tech-digest", { selector: ".u-lrow-label" }),
    ).toBeNull(),
  );
});

test("删除：挂着任务要选怎么处理，缺省取消挂靠并暂停；选一并删除发 tasks=delete", async () => {
  const task = scriptTask("refresh", { id: "t7", app: "tech-digest" });
  ({ api } = await mount({ ...seed(), tasks: { "tech-digest": [task] } }));
  fireEvent.click(row("tech-digest"));
  // 详情读到之后，任务才进得了确认框
  await waitFor(() =>
    expect(api.calls.some((c) => c.path === "/api/v1/apps/tech-digest")).toBe(
      true,
    ),
  );
  await waitFor(() =>
    expect(screen.getByRole("tab", { name: /任务/ }).textContent).toContain(
      "1",
    ),
  );
  await press("更多操作", detail("tech-digest"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除应用" }));
  expect(dialog().textContent).toContain("「refresh」");
  expect(
    within(dialog()).getByRole("radio", { name: "取消挂靠并暂停" }),
  ).toHaveProperty("ariaChecked", "true");
  fireEvent.click(within(dialog()).getByRole("radio", { name: "一并删除" }));
  await press("删除", dialog());
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]).toMatchObject({ query: "tasks=delete" });
});

test("用会话调整：交给壳新建会话；失败时提示原因", async () => {
  const actions = noActions({
    adjustApp: vi.fn(async () => "先建一个工作区，再用会话调整应用"),
  });
  ({ api } = await mount(seed(), actions));
  fireEvent.click(row("tech-digest"));
  await press("更多操作", detail("tech-digest"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "用会话调整" }));
  await waitFor(() => expect(actions.adjustApp).toHaveBeenCalledTimes(1));
  expect(
    (actions.adjustApp as ReturnType<typeof vi.fn>).mock.calls[0]?.[0],
  ).toMatchObject({
    name: "tech-digest",
  });
  await waitFor(() => expect(toastText()).toContain("先建一个工作区"));
});

test("agent 登记的应用：菜单里能回到登记它的对话；你登记的没有这一项", async () => {
  const actions = noActions();
  ({ api } = await mount(
    {
      apps: [
        appView("by-agent", { origin: { by: "agent", sessionId: "s9" } }),
        appView("by-user"),
      ],
    },
    actions,
  ));
  fireEvent.click(row("by-agent"));
  await press("更多操作", detail("by-agent"));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "回到登记它的对话" }),
  );
  expect(actions.openSession).toHaveBeenCalledWith("s9");

  fireEvent.click(row("by-user"));
  await press("更多操作", detail("by-user"));
  await screen.findByRole("menuitem", { name: "用会话调整" });
  expect(
    screen.queryByRole("menuitem", { name: "回到登记它的对话" }),
  ).toBeNull();
});

test("在工作区里打开：交给壳开应用标签", async () => {
  const actions = noActions();
  ({ api } = await mount(seed(), actions));
  fireEvent.click(row("tech-digest"));
  await press("在工作区里打开", detail("tech-digest"));
  expect(actions.openApp).toHaveBeenCalledWith("tech-digest");
});

test("没有应用：空状态说清应用是怎么来的", async () => {
  ({ api } = await mount({}));
  await screen.findByText("还没有应用");
  expect(document.body.textContent).toContain("登记成应用");
});

test("读取失败：整块报错并给重试", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => reply(500, {})),
  );
  const { AppsPage } = await import("./AppsPage");
  const { createAppsStore } = await import("./store");
  const { render } = await import("@testing-library/react");
  render(<AppsPage store={createAppsStore({ token: () => "t" })} />);
  await screen.findByText("读取应用失败");
  expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
});

test("运行页签：只有 dynamic 应用（或有 build 的）有；写状态与失败原因，日志末尾；停止与重启发 POST", async () => {
  ({ api } = await mount({
    apps: [
      appView("tech-digest"),
      appView("reader", {
        kind: "dynamic",
        run: processStatus({
          restarts: 1,
          error: "exited with code 1\nTypeError: boom",
          lastExit: { code: 1, signal: null, at: new Date().toISOString() },
        }),
      }),
    ],
    logs: { reader: "listening on 40001\n" },
  }));
  fireEvent.click(row("tech-digest"));
  expect(screen.queryByRole("tab", { name: "运行" })).toBeNull();
  fireEvent.click(row("reader"));
  fireEvent.click(screen.getByRole("tab", { name: "运行" }));
  expect(await screen.findByText("运行中（已自动重启 1 次）")).toBeTruthy();
  expect(screen.getByText(/TypeError: boom/)).toBeTruthy();
  expect(screen.getByText(/上次退出：退出码 1/)).toBeTruthy();
  expect((await screen.findByTestId("app-log")).textContent).toContain(
    "listening on 40001",
  );
  await press("停止");
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]).toMatchObject({
    method: "POST",
    path: "/api/v1/apps/reader/stop",
  });
  await press("重启");
  await waitFor(() => expect(api.writes()).toHaveLength(2));
  expect(api.writes()[1]).toMatchObject({
    path: "/api/v1/apps/reader/restart",
  });
});

test("运行页签：已停止的应用给「启动」", async () => {
  ({ api } = await mount({
    apps: [
      appView("reader", {
        kind: "dynamic",
        run: processStatus({ phase: "stopped", pid: null, port: null }),
      }),
    ],
  }));
  fireEvent.click(screen.getByRole("tab", { name: "运行" }));
  await press("启动");
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]).toMatchObject({ path: "/api/v1/apps/reader/start" });
});
