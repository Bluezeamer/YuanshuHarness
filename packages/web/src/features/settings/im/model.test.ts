// IM 设置页的纯逻辑：状态点、对端缩写、凭据表单、失败文案。
import { expect, test } from "vitest";
import type { ImChannelView, ImChatView } from "../../../api/im";
import {
  channelState,
  chatSub,
  credentialsReady,
  emptyCredentials,
  failureText,
  openWorkspaces,
  shortPeer,
} from "./model";

const channel = (over: Partial<ImChannelView> = {}): ImChannelView => ({
  id: "c1",
  platform: "qq",
  platformLabel: "QQ 机器人",
  name: "我的机器人",
  enabled: true,
  createdAt: "2026-11-26T08:00:00.000Z",
  status: { state: "running" },
  credentialsSet: ["appId", "appSecret"],
  chats: [],
  ...over,
});

test("状态点：关着的开关压过网关状态；其余按网关状态", () => {
  expect(channelState(channel()).label).toBe("已连接");
  expect(channelState(channel({ status: { state: "starting" } })).label).toBe(
    "连接中",
  );
  expect(
    channelState(channel({ status: { state: "error", error: "x" } })).tone,
  ).toBe("danger");
  expect(channelState(channel({ status: { state: "stopped" } })).label).toBe(
    "未运行",
  );
  // 停用的渠道即使状态还是 running（刷新前的残留）也显示已停用
  expect(channelState(channel({ enabled: false })).label).toBe("已停用");
});

test("对端 id 太长只留头尾", () => {
  expect(shortPeer("abc")).toBe("abc");
  expect(shortPeer("E2F4A1B3C5D7F9A0B2C4D6")).toBe("E2F4…C4D6");
});

test("聊天副标题：工作区名与最近消息；工作区没了与没发过消息各有说法", () => {
  const chat: ImChatView = {
    id: "t1",
    channelId: "c1",
    peerId: "p",
    workspaceId: "w1",
    workspaceName: "论文",
    sessionId: null,
    lastInboundAt: "2026-11-26T08:00:00.000Z",
    proactive: "ok",
    createdAt: "2026-11-26T07:00:00.000Z",
  };
  expect(chatSub(chat, () => "刚刚")).toBe("论文 · 最近消息 刚刚");
  expect(
    chatSub({ ...chat, workspaceName: null, lastInboundAt: null }, () => "x"),
  ).toBe("工作区已删除 · 还没有发过消息");
});

test("凭据表单：每个字段都填了（去空白后非空）才算好", () => {
  const fields = [
    { key: "appId", label: "AppID", secret: false },
    { key: "appSecret", label: "AppSecret", secret: true },
  ];
  const empty = emptyCredentials(fields);
  expect(empty).toEqual({ appId: "", appSecret: "" });
  expect(credentialsReady(fields, empty)).toBe(false);
  expect(credentialsReady(fields, { appId: "1", appSecret: "  " })).toBe(false);
  expect(credentialsReady(fields, { appId: "1", appSecret: "2" })).toBe(true);
});

test("只有没归档的工作区能绑", () => {
  const all = [
    { id: "a", archived: false },
    { id: "b", archived: true },
  ] as never;
  expect(openWorkspaces(all).map((w) => w.id)).toEqual(["a"]);
});

test("失败文案：冲突专指配对码已满，未知类型有兜底", () => {
  expect(failureText("conflict")).toContain("配对码已满");
  expect(failureText("network")).toContain("网络");
  expect(failureText("whatever")).toBe("操作失败，请重试");
});
