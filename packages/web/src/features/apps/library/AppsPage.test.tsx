// 应用页：列表与状态、概览渲染 APP.md、任务页签跳转、历史回退、删除（挂着任务要说怎么处理）、用会话调整、空与错误状态、从仓库安装与更新。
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
  preview,
  processStatus,
  reply,
  scriptTask,
  updateInfo,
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

// ---- 从仓库安装与更新（apps.md §8）----

const SRC = "https://github.com/acme/news-board";
const source = (over: Record<string, unknown> = {}) => ({
  url: SRC,
  branch: "main",
  commit: "abc1234",
  pinned: false,
  ...over,
});
const installSeed = () => ({
  ...seed(),
  previews: { [SRC]: preview() },
});

const openInstall = async () => {
  await press("从仓库安装");
  fireEvent.change(screen.getByLabelText("仓库地址"), {
    target: { value: SRC },
  });
};

test("安装：先检查，预览写明会执行什么与信任说明；确认后带提交号发 POST install 并选中新应用", async () => {
  ({ api } = await mount(installSeed()));
  await openInstall();
  await press("检查", dialog());
  await waitFor(() => expect(dialog().textContent).toContain("npm ci"));
  const d = dialog();
  expect(d.textContent).toContain("安装应用「news-board」？");
  expect(d.textContent).toContain("node server.js");
  expect(d.textContent).toContain("NEWS_API_KEY（密码库）");
  expect(d.textContent).toContain("github.com/acme/news-board");
  expect(d.textContent).toContain("12 个文件，共 47 KB");
  expect(d.textContent).toContain("以 Server 的用户身份");
  // 预览不装任何东西
  expect(api.writes().map((c) => c.path)).toEqual([
    "/api/v1/apps/install/preview",
  ]);
  await press("安装", d);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const install = api.writes().at(-1);
  expect(install?.path).toBe("/api/v1/apps/install");
  expect(install?.body).toEqual({ source: SRC, commit: "a".repeat(40) });
  await waitFor(() => detail("news-board"));
  expect(toastText()).toContain("已安装应用「news-board」");
});

test("安装：分支或标签随地址一起发；预览里「返回修改」回到第一步", async () => {
  ({ api } = await mount(installSeed()));
  await openInstall();
  fireEvent.change(screen.getByLabelText("分支或标签（可选）"), {
    target: { value: "v1" },
  });
  await press("检查", dialog());
  await waitFor(() => expect(dialog().textContent).toContain("npm ci"));
  expect(api.writes()[0]?.body).toEqual({ source: SRC, ref: "v1" });
  await press("返回修改", dialog());
  expect(screen.getByLabelText("仓库地址")).toBeTruthy();
});

test("安装：检查失败时错误留在弹窗里，仍停在第一步，什么都没装", async () => {
  ({ api } = await mount(installSeed()));
  await press("从仓库安装");
  fireEvent.change(screen.getByLabelText("仓库地址"), {
    target: { value: "https://example.com/nope" },
  });
  await press("检查", dialog());
  await waitFor(() => expect(dialog().textContent).toContain("填写有误"));
  expect(screen.getByLabelText("仓库地址")).toBeTruthy();
  expect(api.writes().map((c) => c.path)).toEqual([
    "/api/v1/apps/install/preview",
  ]);
});

test("安装：预览之后来源有了新提交，安装被拒并提示重新检查", async () => {
  const s = installSeed();
  ({ api } = await mount(s));
  await openInstall();
  await press("检查", dialog());
  await waitFor(() => expect(dialog().textContent).toContain("npm ci"));
  s.previews[SRC] = preview({
    source: {
      url: "github.com/acme/news-board",
      ref: null,
      commit: "d".repeat(40),
    },
  });
  await press("安装", dialog());
  await waitFor(() =>
    expect(dialog().textContent).toContain("重新检查一次再确认"),
  );
});

test("没有应用时空状态里也有「从仓库安装」", async () => {
  ({ api } = await mount({ apps: [] }));
  expect(
    within(
      screen.getByText("还没有应用").closest(".u-empty") as HTMLElement,
    ).getByRole("button", { name: "从仓库安装" }),
  ).toBeTruthy();
});

test("来源：从仓库装来的应用概览写来源，静默检查一次；已是最新就只说一句", async () => {
  ({ api } = await mount({
    apps: [appView("news-board")],
    sources: { "news-board": source() },
  }));
  await waitFor(() =>
    expect(detail("news-board").textContent).toContain("已是最新"),
  );
  expect(detail("news-board").textContent).toContain(
    "github.com/acme/news-board · main · abc1234",
  );
  expect(
    api.calls.filter((c) => c.path.endsWith("/update/check")),
  ).toHaveLength(1);
});

test("来源：本机创建的应用没有来源行，也不联网检查", async () => {
  ({ api } = await mount(seed()));
  expect(detail("board").textContent).not.toContain("来源");
  expect(api.calls.some((c) => c.path.endsWith("/update/check"))).toBe(false);
});

test("来源：固定在标签的应用只写来源，没有更新按钮，也不检查", async () => {
  ({ api } = await mount({
    apps: [appView("news-board")],
    sources: { "news-board": source({ branch: null, pinned: true }) },
  }));
  expect(detail("news-board").textContent).toContain(
    "固定在这个版本，没有更新",
  );
  expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  expect(api.calls.some((c) => c.path.endsWith("/update/check"))).toBe(false);
});

test("更新：上游有新提交 → 确认弹窗列出提交与命令变化；确认带 to 发 POST update", async () => {
  ({ api } = await mount({
    apps: [appView("news-board")],
    sources: { "news-board": source() },
    updates: {
      "news-board": updateInfo({
        ahead: 2,
        changes: [{ field: "start", from: "node a.js", to: "node b.js" }],
      }),
    },
  }));
  await waitFor(() =>
    expect(detail("news-board").textContent).toContain("上游有 2 个新提交"),
  );
  await press("更新…");
  const d = dialog();
  expect(d.textContent).toContain("Add dark mode");
  expect(d.textContent).toContain("启动命令：node a.js → node b.js");
  expect(d.textContent).toContain("这台机器上有 2 个你或 agent");
  await press("更新", d);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const call = api
    .writes()
    .find((c) => c.path === "/api/v1/apps/news-board/update");
  expect(call?.body).toEqual({ to: "b".repeat(40) });
  expect(toastText()).toContain("已更新，正在构建并重启");
});

test("更新：命令没变时确认弹窗这样说", async () => {
  ({ api } = await mount({
    apps: [appView("news-board")],
    sources: { "news-board": source() },
    updates: { "news-board": updateInfo() },
  }));
  await waitFor(() => screen.getByRole("button", { name: "更新…" }));
  await press("更新…");
  expect(dialog().textContent).toContain("构建与启动命令没有变化");
});

test("更新：合并停在冲突上时提示交给 agent", async () => {
  const actions = noActions();
  ({ api } = await mount(
    {
      apps: [appView("news-board")],
      sources: { "news-board": source() },
      updates: { "news-board": updateInfo() },
      updateResults: {
        "news-board": { status: "conflict", files: ["app.js"] },
      },
    },
    actions,
  ));
  await waitFor(() => screen.getByRole("button", { name: "更新…" }));
  await press("更新…");
  await press("更新", dialog());
  await waitFor(() => expect(toastText()).toContain("停在冲突上"));
});

test("冲突中：「让 agent 处理」交给壳新建会话并带冲突草稿；放弃更新要点两下发 abort", async () => {
  const actions = noActions();
  ({ api } = await mount(
    {
      apps: [appView("news-board")],
      sources: { "news-board": source() },
      merging: { "news-board": true },
      updates: {
        "news-board": updateInfo({
          merging: true,
          upToDate: false,
          conflicts: ["app.js"],
        }),
      },
    },
    actions,
  ));
  await waitFor(() =>
    expect(detail("news-board").textContent).toContain(
      "合并停在冲突上（app.js）",
    ),
  );
  await press("让 agent 处理");
  expect(actions.adjustApp).toHaveBeenCalledTimes(1);
  const [, draft] = vi.mocked(actions.adjustApp).mock.calls[0] ?? [];
  expect(draft).toContain("app_update");
  expect(draft).toContain("finish");
  await press("放弃更新");
  expect(api.writes().some((c) => c.path.endsWith("/update/abort"))).toBe(
    false,
  );
  await press("确认放弃");
  await waitFor(() =>
    expect(
      api
        .writes()
        .some((c) => c.path === "/api/v1/apps/news-board/update/abort"),
    ).toBe(true),
  );
});

test("让 agent 更新：交给壳新建会话并带拉新草稿", async () => {
  const actions = noActions();
  ({ api } = await mount(
    {
      apps: [appView("news-board")],
      sources: { "news-board": source() },
      updates: { "news-board": updateInfo() },
    },
    actions,
  ));
  await waitFor(() => screen.getByRole("button", { name: "让 agent 更新" }));
  await press("让 agent 更新");
  const [, draft] = vi.mocked(actions.adjustApp).mock.calls[0] ?? [];
  expect(draft).toContain('"news-board"');
  expect(draft).toContain("app_update");
});
