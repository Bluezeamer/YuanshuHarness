// 定时任务页：左列表分组、详情草稿与保存、暂停 / 运行 / 删除、新建、运行记录。用带状态的假服务端，断言发给服务端的请求。
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { choose } from "../../../test/select";
import { clearToasts } from "../../../ui";
import {
  type FakeApi,
  lastRunOf,
  mount,
  reply,
  run,
  scriptTask,
  sessionTask,
  wakeTask,
} from "./testkit";

let api: FakeApi;
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  clearToasts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sections = () =>
  [...document.querySelectorAll(".st-rail-sec")].map((sec) => ({
    head: sec.querySelector(".st-rail-grp .u-lrow-label")?.textContent ?? null,
    items: [...sec.querySelectorAll(".u-hc .u-lrow-label")].map(
      (e) => e.textContent,
    ),
  }));
const row = (name: string) =>
  screen.getByText(name, { selector: ".u-lrow-label" });
const bar = () => screen.queryByRole("region", { name: "保存" });
const press = async (name: string | RegExp, scope?: HTMLElement) =>
  act(async () => {
    fireEvent.click(
      (scope ? within(scope) : screen).getByRole("button", { name }),
    );
  });
const type = (label: string, value: string, scope?: HTMLElement) =>
  fireEvent.change((scope ? within(scope) : screen).getByLabelText(label), {
    target: { value },
  });
const dialog = () => screen.getByRole("dialog");
const toastText = () => document.querySelector(".u-toast")?.textContent ?? "";

const seed = () => [
  scriptTask("backup", {
    id: "t1",
    lastRun: lastRunOf(run("r1", { status: "failed" })),
  }),
  sessionTask("news", { id: "t2", description: "每天看新闻" }),
  wakeTask("nudge", { id: "t3", enabled: false, pausedReason: "user" }),
];

test("左列表按状态分组：失败在前，已暂停在后；选中的详情头写状态", async () => {
  api = await mount({ tasks: seed() });
  expect(sections()).toEqual([
    { head: "失败", items: ["backup"] },
    { head: "正常", items: ["news"] },
    { head: "已暂停", items: ["nudge"] },
  ]);
  const head = screen.getByRole("article", { name: "backup 详情" });
  expect(within(head).getByText("上次失败")).toBeTruthy();
  expect(head.textContent).toContain("脚本 · 每天 08:00");
  fireEvent.click(row("nudge"));
  expect(
    within(screen.getByRole("article", { name: "nudge 详情" })).getByText(
      "已暂停",
    ),
  ).toBeTruthy();
});

test("改字段出保存条；保存只发有变化的部分（spec 整个替换），成功后保存条消失", async () => {
  api = await mount({ tasks: seed() });
  expect(bar()).toBeNull();
  type("命令", "ls -l");
  expect(bar()).toBeTruthy();
  await press("保存");
  await waitFor(() => expect(bar()).toBeNull());
  const [w] = api.writes();
  expect(w).toMatchObject({ method: "PATCH", path: "/api/v1/tasks/t1" });
  expect(w?.body).toEqual({
    spec: {
      host: "local",
      command: "ls -l",
      args: [],
      env: [],
      cwd: null,
      timeoutSec: 600,
      deliver: null,
    },
  });
  expect(toastText()).toContain("已保存");
});

test("保存前校验：名称为空不发请求，草稿与保存条保留", async () => {
  api = await mount({ tasks: seed() });
  type("名称", " ");
  await press("保存");
  expect(api.writes()).toEqual([]);
  expect(toastText()).toContain("名称不能为空");
  expect(bar()).toBeTruthy();
});

test("服务端的错误按码翻成人话：重名 409", async () => {
  api = await mount({ tasks: seed() });
  type("名称", "NEWS");
  await press("保存");
  await waitFor(() => expect(toastText()).toContain("已有同名任务"));
  expect(bar()).toBeTruthy();
});

test("切页签草稿还在；放弃还原", async () => {
  api = await mount({ tasks: seed() });
  type("命令", "ls -l");
  fireEvent.click(screen.getByRole("tab", { name: "运行记录" }));
  await screen.findByText("还没有运行记录");
  expect(bar()).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "设置" }));
  expect((screen.getByLabelText("命令") as HTMLTextAreaElement).value).toBe(
    "ls -l",
  );
  await press("放弃");
  expect((screen.getByLabelText("命令") as HTMLTextAreaElement).value).toBe(
    "echo hi",
  );
});

test("暂停与继续：发 enabled，提示结果", async () => {
  api = await mount({ tasks: seed() });
  await press("暂停");
  await waitFor(() =>
    expect(api.writes().at(-1)?.body).toEqual({ enabled: false }),
  );
  await screen.findByRole("button", { name: "继续" });
  await press("继续");
  await waitFor(() =>
    expect(api.writes().at(-1)?.body).toEqual({ enabled: true }),
  );
});

test("跑完的一次性任务没有「继续」：时间已过，要先改时间", async () => {
  api = await mount({
    tasks: [
      scriptTask("once", {
        id: "t9",
        schedule: { at: "2020-01-01T00:00:00Z" },
        enabled: false,
        pausedReason: "completed",
      }),
    ],
  });
  expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  expect(screen.queryByRole("button", { name: "暂停" })).toBeNull();
});

test("立即运行：发 POST /run，提示已开始", async () => {
  api = await mount({ tasks: seed() });
  await press("立即运行");
  await waitFor(() =>
    expect(api.writes().at(-1)).toMatchObject({
      method: "POST",
      path: "/api/v1/tasks/t1/run",
    }),
  );
  await waitFor(() => expect(toastText()).toContain("已开始运行"));
});

test("删除要二次确认；会话任务的确认文案提到运行出来的会话", async () => {
  api = await mount({ tasks: seed() });
  fireEvent.click(row("news"));
  await press("更多操作");
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除任务" }));
  expect(dialog().textContent).toContain("每次运行新开的会话");
  expect(api.writes()).toEqual([]);
  await press("删除", dialog());
  await waitFor(() =>
    expect(api.writes().at(-1)).toMatchObject({
      method: "DELETE",
      path: "/api/v1/tasks/t2",
    }),
  );
  await waitFor(() =>
    expect(api.tasks().map((t) => t.name)).not.toContain("news"),
  );
});

test("新建脚本任务：缺命令不发请求；填完发 POST，创建后选中它", async () => {
  api = await mount({ tasks: seed() });
  await press("新建任务");
  type("名称", "report", dialog());
  await press("创建", dialog());
  expect(api.writes()).toEqual([]);
  expect(dialog().textContent).toContain("命令不能为空");
  type("命令", "echo ok", dialog());
  await press("创建", dialog());
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]).toMatchObject({
    method: "POST",
    path: "/api/v1/tasks",
    body: {
      kind: "script",
      name: "report",
      schedule: { cron: "0 8 * * *" },
      spec: { host: "local", command: "echo ok" },
    },
  });
  await screen.findByRole("article", { name: "report 详情" });
});

test("新建会话任务：工作区缺省取第一个，档位与最长运行随表单发出", async () => {
  api = await mount({ tasks: seed() });
  await press("新建任务");
  fireEvent.click(within(dialog()).getByRole("radio", { name: "会话" }));
  type("名称", "digest", dialog());
  type("提示词", "整理一下", dialog());
  fireEvent.click(within(dialog()).getByRole("radio", { name: "按规则" }));
  await press("创建", dialog());
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]?.body).toMatchObject({
    kind: "session",
    workspaceId: "w1",
    spec: { prompt: "整理一下", config: { permissionTier: "rules" } },
  });
});

test("改会话任务的工作区：下拉选另一个，保存带 workspaceId", async () => {
  api = await mount({ tasks: seed() });
  fireEvent.click(row("news"));
  choose(screen.getByLabelText("工作区"), "w2");
  await press("保存");
  await waitFor(() =>
    expect(api.writes().at(-1)?.body).toEqual({ workspaceId: "w2" }),
  );
});

test("所属应用：脚本任务选上应用，保存带 app 且主机改回 Server 本机；选回「不属于」发 null", async () => {
  api = await mount({
    tasks: [
      scriptTask("backup", {
        id: "t1",
        spec: {
          host: "gpu",
          command: "echo hi",
          args: [],
          env: [],
          cwd: null,
          timeoutSec: 600,
          deliver: null,
        },
      }),
    ],
    apps: ["tech"],
  });
  choose(screen.getByLabelText("所属应用"), "tech");
  await press("保存");
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]?.body).toMatchObject({
    app: "tech",
    spec: { host: "local", command: "echo hi" },
  });
  choose(screen.getByLabelText("所属应用"), "");
  await press("保存");
  await waitFor(() => expect(api.writes()).toHaveLength(2));
  expect(api.writes()[1]?.body).toEqual({ app: null });
});

test("所属应用：唤醒任务没有这一项；新建时选了应用，POST 带 app", async () => {
  api = await mount({ tasks: seed(), apps: ["tech"] });
  fireEvent.click(row("nudge"));
  expect(screen.queryByLabelText("所属应用")).toBeNull();
  await press("新建任务");
  type("名称", "refresh", dialog());
  type("命令", "echo ok", dialog());
  choose(within(dialog()).getByLabelText("所属应用"), "tech");
  await press("创建", dialog());
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]?.body).toMatchObject({ kind: "script", app: "tech" });
});

const SESSIONS = [
  {
    id: "s1",
    title: "每日简报",
    no: "#0007",
    updatedAt: "2026-11-28T01:00:00.000Z",
  },
  {
    id: "s2",
    title: "新对话",
    no: null,
    updatedAt: "2026-11-27T01:00:00.000Z",
  },
];

test("交付：只有脚本任务有这一块；选了会话才出现交付方式，推送自动从「仅失败」改成「每次完成」", async () => {
  api = await mount({ tasks: seed(), sessions: SESSIONS });
  const region = () => screen.queryByRole("region", { name: "交付" });
  // 先看别的类型（草稿一改，切走会被离开保护拦住）
  fireEvent.click(row("news"));
  expect(region()).toBeNull();
  fireEvent.click(row("nudge"));
  expect(region()).toBeNull();
  fireEvent.click(row("backup"));
  expect(region()).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "并唤醒模型" })).toBeNull();
  choose(screen.getByLabelText("结果交给"), "s1");
  expect(screen.getByRole("radio", { name: "并唤醒模型" })).toBeTruthy();
  expect(
    screen
      .getByRole("radio", { name: "每次完成" })
      .getAttribute("aria-checked"),
  ).toBe("true");
});

test("交付：保存发整个 spec（带 deliver 与 mode），选回「不交付」发 null", async () => {
  api = await mount({ tasks: seed(), sessions: SESSIONS });
  choose(screen.getByLabelText("结果交给"), "s1");
  fireEvent.click(screen.getByRole("radio", { name: "并唤醒模型" }));
  await press("保存");
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]?.body).toMatchObject({
    notify: "done",
    spec: { deliver: { sessionId: "s1", mode: "wake" } },
  });
  choose(screen.getByLabelText("结果交给"), "");
  await press("保存");
  await waitFor(() => expect(api.writes()).toHaveLength(2));
  expect(api.writes()[1]?.body).toMatchObject({ spec: { deliver: null } });
});

test("交付：新建脚本任务选了会话，POST 的 spec 带 deliver，缺省方式是只记录", async () => {
  api = await mount({ tasks: seed(), sessions: SESSIONS });
  await press("新建任务");
  type("名称", "weather", dialog());
  type("命令", "curl -s wttr.in", dialog());
  choose(within(dialog()).getByLabelText("结果交给"), "s1");
  await press("创建", dialog());
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(api.writes()[0]?.body).toMatchObject({
    kind: "script",
    notify: "done",
    spec: { deliver: { sessionId: "s1", mode: "notice" } },
  });
});

test("运行记录：状态、被拒动作与申诉结果、脚本日志", async () => {
  api = await mount({
    tasks: seed(),
    runs: {
      t1: [
        run("r1", {
          taskId: "t1",
          status: "failed",
          exitCode: 2,
          logPath: "/x/r1.log",
          summary: "boom\nsecond line",
          denials: [
            {
              tool: "bash",
              summary: "rm -rf /data",
              reason: "destructive",
              appeal: "denied",
            },
          ],
        }),
      ],
    },
    logs: { r1: "line one\nline two" },
  });
  fireEvent.click(screen.getByRole("tab", { name: "运行记录" }));
  const tr = await screen.findByText("boom", { exact: false });
  expect(
    within(tr.closest("tr") as HTMLElement).getByText("失败"),
  ).toBeTruthy();
  expect(screen.getByText("1 个被拒")).toBeTruthy();
  fireEvent.click(tr);
  expect(screen.getByText("rm -rf /data")).toBeTruthy();
  expect(screen.getByText("申诉被拒")).toBeTruthy();
  expect(screen.getByText(/退出码 2/)).toBeTruthy();
  await press("查看日志");
  await screen.findByText(/line one/);
});

test("立即运行后，打开着的运行记录跟着多出新的一条", async () => {
  api = await mount({
    tasks: seed(),
    runs: { t1: [run("r1", { taskId: "t1" })] },
  });
  fireEvent.click(screen.getByRole("tab", { name: "运行记录" }));
  await waitFor(() =>
    expect(document.querySelectorAll(".tk-row")).toHaveLength(1),
  );
  await press("立即运行");
  await waitFor(() =>
    expect(document.querySelectorAll(".tk-row")).toHaveLength(2),
  );
});

test("打开页面就记下「看过」：左轨的小点据此熄灭", async () => {
  expect(localStorage.length).toBe(0);
  api = await mount({ tasks: seed() });
  expect(
    Object.keys(localStorage).some((k) => k.includes("tasks:seen-at")),
  ).toBe(true);
});

test("唤醒任务：目标会话不能在这里改，只能改提示词", async () => {
  api = await mount({ tasks: seed() });
  fireEvent.click(row("nudge"));
  expect(screen.getByRole("button", { name: "打开会话" })).toBeTruthy();
  expect(screen.queryByLabelText("命令")).toBeNull();
  type("提示词", "改了");
  await press("保存");
  await waitFor(() =>
    expect(api.writes().at(-1)?.body).toEqual({
      spec: { targetSessionId: "s1", prompt: "改了" },
    }),
  );
});

test("没有任务：空状态说清能做什么，并给新建入口", async () => {
  api = await mount({ tasks: [] });
  expect(screen.getByText("还没有定时任务")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "新建任务" })).toHaveLength(2);
});

test("读取失败：整块报错并给重试", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => reply(500, {})),
  );
  const { render } = await import("@testing-library/react");
  const { TasksPage } = await import("./TasksPage");
  render(<TasksPage />);
  await screen.findByText("读取定时任务失败");
  expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
});
