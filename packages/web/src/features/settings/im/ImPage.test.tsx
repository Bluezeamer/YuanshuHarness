// IM 设置页：渠道列表与详情、新建、启停、更换凭据、配对码、聊天的改绑与解除、删除渠道。
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ImChannelView, ImChatView } from "../../../api/im";
import type { Workspace } from "../../../api/workspaces";
import { choose } from "../../../test/select";
import { clearToasts, ToastHost } from "../../../ui";
import { ImPage } from "./ImPage";

const api = vi.hoisted(() => ({
  listImPlatforms: vi.fn(),
  listImChannels: vi.fn(),
  createImChannel: vi.fn(),
  patchImChannel: vi.fn(),
  deleteImChannel: vi.fn(),
  createImPairing: vi.fn(),
  rebindImChat: vi.fn(),
  deleteImChat: vi.fn(),
}));
vi.mock("../../../api/im", async (orig) => ({
  ...(await orig<typeof import("../../../api/im")>()),
  ...api,
}));
const wsApi = vi.hoisted(() => ({ listWorkspaces: vi.fn() }));
vi.mock("../../../api/workspaces", async (orig) => ({
  ...(await orig<typeof import("../../../api/workspaces")>()),
  ...wsApi,
}));

const SECRET = "s3cret-value-xyz";

const chat = (id: string, over: Partial<ImChatView> = {}): ImChatView => ({
  id,
  channelId: "c1",
  peerId: `PEER${id}0123456789ABCDEF`,
  workspaceId: "w1",
  workspaceName: "论文",
  sessionId: null,
  lastInboundAt: "2026-11-26T08:00:00.000Z",
  proactive: "ok",
  createdAt: "2026-11-26T07:00:00.000Z",
  ...over,
});

const channel = (
  id: string,
  name: string,
  over: Partial<ImChannelView> = {},
): ImChannelView => ({
  id,
  platform: "qq",
  platformLabel: "QQ 机器人",
  name,
  enabled: true,
  createdAt: "2026-11-26T07:00:00.000Z",
  status: { state: "running" },
  credentialsSet: ["appId", "appSecret"],
  chats: [],
  ...over,
});

const ws = (id: string, name: string, archived = false): Workspace =>
  ({ id, name, archived }) as unknown as Workspace;

const PLATFORMS = [
  {
    platform: "qq",
    label: "QQ 机器人",
    credentialFields: [
      { key: "appId", label: "AppID", secret: false },
      { key: "appSecret", label: "AppSecret", secret: true },
    ],
  },
];

let channels: ImChannelView[] = [];

beforeEach(() => {
  sessionStorage.clear();
  for (const fn of [...Object.values(api), ...Object.values(wsApi)])
    fn.mockReset();
  channels = [
    channel("c1", "我的机器人", {
      chats: [chat("1"), chat("2", { proactive: "blocked" })],
    }),
    channel("c2", "备用", { status: { state: "error", error: "凭据被拒绝" } }),
  ];
  api.listImPlatforms.mockResolvedValue({ ok: true, data: PLATFORMS });
  api.listImChannels.mockImplementation(async () => ({
    ok: true,
    data: channels,
  }));
  wsApi.listWorkspaces.mockResolvedValue([
    ws("w1", "论文"),
    ws("w2", "实验"),
    ws("w3", "旧项目", true),
  ]);
  api.patchImChannel.mockImplementation(async (_t, id, patch) => {
    const cur = channels.find((c) => c.id === id) as ImChannelView;
    const next = {
      ...cur,
      ...("enabled" in patch ? { enabled: patch.enabled } : {}),
      ...("name" in patch ? { name: patch.name } : {}),
    };
    channels = channels.map((c) => (c.id === id ? next : c));
    return { ok: true, data: next };
  });
  api.deleteImChannel.mockImplementation(async (_t, id) => {
    channels = channels.filter((c) => c.id !== id);
    return { ok: true, data: undefined };
  });
  api.createImPairing.mockResolvedValue({
    ok: true,
    data: {
      code: "ABCD2345",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  api.rebindImChat.mockResolvedValue({ ok: true, data: chat("1") });
  api.deleteImChat.mockResolvedValue({ ok: true, data: undefined });
});
afterEach(() => {
  cleanup();
  clearToasts();
});

const mount = async () => {
  render(
    <>
      <ImPage />
      <ToastHost />
    </>,
  );
  await screen.findByRole("article", { name: "我的机器人 详情" });
};

const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));
const menuItem = async (name: string | RegExp) =>
  screen.findByRole("menuitem", { name });

test("列出渠道：行上是名字与平台，详情是状态、凭据键名与已配对的聊天；凭据的值不出现", async () => {
  await mount();
  const rail = screen.getByRole("complementary", { name: "渠道" });
  expect(within(rail).getByText("我的机器人")).toBeTruthy();
  expect(within(rail).getByText("备用")).toBeTruthy();
  const detail = screen.getByRole("article", { name: "我的机器人 详情" });
  expect(detail.textContent).toContain("已连接");
  expect(detail.textContent).toContain("已设置 AppID、AppSecret");
  // 两个聊天；第二个的主动消息受限有标记
  expect(detail.textContent).toContain("论文 · 最近消息");
  expect(detail.textContent).toContain("主动消息受限");
  expect(document.body.textContent).not.toContain(SECRET);
});

test("连接失败的渠道：详情里写出原因", async () => {
  await mount();
  fireEvent.click(
    within(screen.getByRole("complementary", { name: "渠道" })).getByText(
      "备用",
    ),
  );
  const detail = await screen.findByRole("article", { name: "备用 详情" });
  expect(detail.textContent).toContain("连接失败：凭据被拒绝");
});

test("没有渠道：说明用途并给新建入口；读取失败可重试", async () => {
  channels = [];
  render(<ImPage />);
  await screen.findByText("还没有渠道", { selector: ".u-empty-title" });
  cleanup();

  channels = [channel("c1", "我的机器人")];
  api.listImChannels.mockResolvedValueOnce({ ok: false, kind: "server" });
  render(<ImPage />);
  await screen.findByText("读取渠道失败");
  click("重试");
  await screen.findByRole("article", { name: "我的机器人 详情" });
});

test("新建渠道：凭据没填完不能提交；提交后选中新渠道；凭据按平台字段发出", async () => {
  channels = [];
  api.createImChannel.mockImplementation(async (_t, input) => {
    const c = channel("c9", input.name);
    channels = [c];
    return { ok: true, data: c };
  });
  render(<ImPage />);
  const empty = (
    await screen.findByText("还没有渠道", { selector: ".u-empty-title" })
  ).parentElement as HTMLElement;
  fireEvent.click(within(empty).getByRole("button", { name: "新建渠道" }));
  const dlg = await screen.findByRole("dialog", { name: "新建渠道" });
  const submit = within(dlg).getByRole("button", { name: "创建并连接" });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(within(dlg).getByLabelText("AppID"), {
    target: { value: " 1024 " },
  });
  fireEvent.change(within(dlg).getByLabelText("AppSecret"), {
    target: { value: SECRET },
  });
  // 密钥用密码框
  expect(within(dlg).getByLabelText("AppSecret").getAttribute("type")).toBe(
    "password",
  );
  fireEvent.click(submit);
  await waitFor(() =>
    expect(api.createImChannel).toHaveBeenCalledWith(null, {
      platform: "qq",
      name: "QQ 机器人",
      credentials: { appId: "1024", appSecret: SECRET },
    }),
  );
  await screen.findByRole("article", { name: "QQ 机器人 详情" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("新建失败：原因留在弹窗里", async () => {
  api.createImChannel.mockResolvedValue({ ok: false, kind: "bad_request" });
  await mount();
  click("新建渠道");
  const dlg = await screen.findByRole("dialog", { name: "新建渠道" });
  fireEvent.change(within(dlg).getByLabelText("AppID"), {
    target: { value: "1" },
  });
  fireEvent.change(within(dlg).getByLabelText("AppSecret"), {
    target: { value: "2" },
  });
  fireEvent.click(within(dlg).getByRole("button", { name: "创建并连接" }));
  await within(dlg).findByText(/输入有误/);
});

test("停用与启用：发 enabled，状态随之变；重新连接也是 enabled:true", async () => {
  await mount();
  click("停用");
  await waitFor(() =>
    expect(api.patchImChannel).toHaveBeenCalledWith(null, "c1", {
      enabled: false,
    }),
  );
  await screen.findByRole("button", { name: "启用" });
  expect(
    screen.getByRole("article", { name: "我的机器人 详情" }).textContent,
  ).toContain("已停用");
  click("启用");
  await waitFor(() =>
    expect(api.patchImChannel).toHaveBeenLastCalledWith(null, "c1", {
      enabled: true,
    }),
  );
  await screen.findByRole("button", { name: "停用" });
  click("更多操作");
  fireEvent.click(await menuItem("重新连接"));
  await waitFor(() => expect(api.patchImChannel).toHaveBeenCalledTimes(3));
});

test("更换凭据：整段重填，保存后只发凭据；旧值不回显", async () => {
  api.patchImChannel.mockResolvedValueOnce({ ok: true, data: channels[0] });
  await mount();
  click("更换凭据");
  const dlg = await screen.findByRole("dialog", { name: "更换凭据" });
  expect((within(dlg).getByLabelText("AppID") as HTMLInputElement).value).toBe(
    "",
  );
  fireEvent.change(within(dlg).getByLabelText("AppID"), {
    target: { value: "7" },
  });
  fireEvent.change(within(dlg).getByLabelText("AppSecret"), {
    target: { value: SECRET },
  });
  fireEvent.click(within(dlg).getByRole("button", { name: "保存并重连" }));
  await waitFor(() =>
    expect(api.patchImChannel).toHaveBeenCalledWith(null, "c1", {
      credentials: { appId: "7", appSecret: SECRET },
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("重命名", async () => {
  await mount();
  click("更多操作");
  fireEvent.click(await menuItem(/^重命名/));
  const dlg = await screen.findByRole("dialog", { name: "重命名渠道" });
  const ok = within(dlg).getByRole("button", {
    name: "确定",
  }) as HTMLButtonElement;
  expect(ok.disabled).toBe(true); // 没改
  fireEvent.change(within(dlg).getByLabelText("名称"), {
    target: { value: "主力" },
  });
  fireEvent.click(ok);
  await waitFor(() =>
    expect(api.patchImChannel).toHaveBeenCalledWith(null, "c1", {
      name: "主力",
    }),
  );
  await screen.findByRole("article", { name: "主力 详情" });
});

test("配对：默认选第一个没归档的工作区；生成后显示完整命令；没连上时不能生成", async () => {
  await mount();
  const pick = screen.getByLabelText("绑定到工作区");
  expect(pick.getAttribute("data-value")).toBe("w1");
  choose(pick, "w2");
  click("生成配对码");
  await waitFor(() =>
    expect(api.createImPairing).toHaveBeenCalledWith(null, "c1", "w2"),
  );
  await screen.findByText("/pair ABCD2345");
  // 归档的工作区不在选项里
  fireEvent.click(pick);
  expect(screen.queryByRole("option", { name: "旧项目" })).toBeNull();
  fireEvent.click(pick);

  // 另一个渠道（连接失败）：按钮置灰
  fireEvent.click(
    within(screen.getByRole("complementary", { name: "渠道" })).getByText(
      "备用",
    ),
  );
  await screen.findByRole("article", { name: "备用 详情" });
  expect(
    (screen.getByRole("button", { name: "生成配对码" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test("配对码太多（409）：提示原因", async () => {
  api.createImPairing.mockResolvedValueOnce({ ok: false, kind: "conflict" });
  await mount();
  click("生成配对码");
  await screen.findByText(/配对码已满/);
});

test("聊天：改绑到另一个工作区", async () => {
  await mount();
  fireEvent.click(
    screen.getAllByRole("button", {
      name: /^聊天 PEER.*的操作$/,
    })[0] as HTMLElement,
  );
  fireEvent.click(await menuItem("改绑工作区…"));
  const dlg = await screen.findByRole("dialog", { name: "改绑工作区" });
  const ok = within(dlg).getByRole("button", {
    name: "确定",
  }) as HTMLButtonElement;
  expect(ok.disabled).toBe(true); // 还是原来的工作区
  choose(within(dlg).getByLabelText("工作区"), "w2");
  fireEvent.click(ok);
  await waitFor(() =>
    expect(api.rebindImChat).toHaveBeenCalledWith(
      null,
      expect.any(String),
      "w2",
    ),
  );
});

test("聊天：解除配对要确认", async () => {
  await mount();
  fireEvent.click(
    screen.getAllByRole("button", {
      name: /^聊天 PEER.*的操作$/,
    })[0] as HTMLElement,
  );
  fireEvent.click(await menuItem("解除配对"));
  const dlg = await screen.findByRole("dialog", { name: "解除配对" });
  expect(api.deleteImChat).not.toHaveBeenCalled();
  fireEvent.click(within(dlg).getByRole("button", { name: "解除" }));
  await waitFor(() => expect(api.deleteImChat).toHaveBeenCalledWith(null, "1"));
});

test("删除渠道：要确认，删完选中剩下的那个", async () => {
  await mount();
  click("更多操作");
  fireEvent.click(await menuItem(/^删除渠道/));
  const dlg = await screen.findByRole("dialog", { name: "删除「我的机器人」" });
  expect(api.deleteImChannel).not.toHaveBeenCalled();
  fireEvent.click(within(dlg).getByRole("button", { name: "删除" }));
  await waitFor(() =>
    expect(api.deleteImChannel).toHaveBeenCalledWith(null, "c1"),
  );
  await screen.findByRole("article", { name: "备用 详情" });
});
