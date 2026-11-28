// IM 的 REST：平台清单、渠道增删改与状态、配对码、聊天的改绑与删除；凭据绝不外泄，reload 的时机。
// 真的 Fastify + 真的 ImStore（临时库）、假网关（记录调用）、假工作区表。
import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import type { ChannelStatus } from "../im/gateway.js";
import { ImGatewayError } from "../im/gateway.js";
import { ImPairingError } from "../im/pairing.js";
import { openDatabase } from "../store/db.js";
import { ImStore } from "../store/im.js";
import { WorkspaceStore } from "../store/workspaces.js";
import { imApi } from "./im.js";

const SECRET = "SECRET-app-secret-value";
const APP_ID = "app-id-1020";

let app: FastifyInstance | undefined;
let store: ImStore | undefined;
let workspaces: WorkspaceStore | undefined;

const calls: string[] = [];
let status: ChannelStatus = { state: "running" };
let pairingError: Error | null = null;
let dropCalls: string[] = [];

beforeEach(async () => {
  calls.length = 0;
  dropCalls = [];
  status = { state: "running" };
  pairingError = null;
  const db = openDatabase(makeTmpDir("yuanshu-im-api-"));
  store = new ImStore(db, randomBytes(32));
  workspaces = new WorkspaceStore(db);
  const s = store;
  app = Fastify({ logger: false });
  await app.register(imApi, {
    store: s,
    gateway: {
      reload: async (id: string) => {
        calls.push(`reload:${id}`);
      },
      statusOf: () => status,
      createPairing: (channelId: string, workspaceId: string) => {
        calls.push(`pairing:${channelId}:${workspaceId}`);
        // 真网关在这里自己查渠道与工作区，假网关从 store 里查
        if (!s.getChannel(channelId))
          throw new ImGatewayError("not_found", "渠道不存在");
        if (!workspaces?.get(workspaceId))
          throw new ImGatewayError("not_found", "工作区不存在");
        if (pairingError) throw pairingError;
        return { code: "ABCD2345", expiresAt: "2026-12-01T00:00:00.000Z" };
      },
      dropChat: (id: string) => {
        dropCalls.push(id);
      },
    },
    workspaces: {
      get: (id: string) => {
        const w = workspaces?.get(id);
        return w ? { id: w.id, name: w.name, archived: w.archived } : null;
      },
    },
  });
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const server = (): FastifyInstance => {
  if (!app) throw new Error("应用没建起来");
  return app;
};

const call = (o: {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  url: string;
  body?: unknown;
}) =>
  server().inject({
    method: o.method,
    url: o.url,
    ...(o.body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          payload: JSON.stringify(o.body),
        }),
  });

const createChannel = async (over: Record<string, unknown> = {}) => {
  const res = await call({
    method: "POST",
    url: "/api/v1/im/channels",
    body: {
      platform: "qq",
      name: "我的机器人",
      credentials: { appId: APP_ID, appSecret: SECRET },
      ...over,
    },
  });
  return res;
};

/** 响应里不能出现凭据值：序列化整个 body 再找。 */
const leaksCredentials = (body: string): boolean =>
  body.includes(SECRET) || body.includes(APP_ID);

test("GET /im/platforms：返回平台清单", async () => {
  const res = await call({ method: "GET", url: "/api/v1/im/platforms" });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    platforms: [
      {
        platform: "qq",
        label: "QQ 机器人",
        credentialFields: [
          { key: "appId", label: "AppID", secret: false },
          { key: "appSecret", label: "AppSecret", secret: true },
        ],
      },
    ],
  });
});

test("POST /im/channels：建渠道、起适配器，响应只有 credentialsSet 没有凭据值", async () => {
  const res = await createChannel();
  expect(res.statusCode).toBe(201);
  const body = res.json() as {
    id: string;
    platform: string;
    platformLabel: string;
    name: string;
    enabled: boolean;
    status: { state: string };
    credentialsSet: string[];
    chats: unknown[];
  };
  expect(body).toMatchObject({
    platform: "qq",
    platformLabel: "QQ 机器人",
    name: "我的机器人",
    enabled: true,
    status: { state: "running" },
    credentialsSet: ["appId", "appSecret"],
    chats: [],
  });
  expect(leaksCredentials(res.body)).toBe(false);
  expect(calls).toEqual([`reload:${body.id}`]);
  // 名字 trim 后再存
  expect(store?.getChannel(body.id)?.name).toBe("我的机器人");
});

test("POST /im/channels：平台不在清单 / 名字空 / 名字超 64 字 / 凭据不合格都 400", async () => {
  const bad = [
    { platform: "dingtalk" },
    { platform: "nope" },
    { platform: undefined },
    { name: "  " },
    { name: "x".repeat(65) },
    { credentials: { appId: APP_ID } },
    { credentials: { appId: APP_ID, appSecret: "  " } },
    { credentials: "nope" },
    { credentials: undefined },
  ];
  for (const over of bad) {
    const res = await createChannel(over);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bad_request" });
    expect(leaksCredentials(res.body)).toBe(false);
  }
  expect(calls).toEqual([]);
  expect(store?.listChannels()).toEqual([]);
});

test("GET /im/channels：渠道带状态、凭据键名与它的聊天", async () => {
  const created = (await createChannel()).json() as { id: string };
  const ws = workspaces?.create({ name: "项目" });
  if (!ws) throw new Error("工作区没建成");
  const chat = store?.upsertChat({
    channelId: created.id,
    peerId: "peer-1",
    workspaceId: ws.id,
  });
  status = { state: "error", error: "连不上" };
  const res = await call({ method: "GET", url: "/api/v1/im/channels" });
  expect(res.statusCode).toBe(200);
  const body = res.json() as {
    channels: {
      id: string;
      status: unknown;
      credentialsSet: string[];
      chats: { id: string; workspaceName: string | null; peerId: string }[];
    }[];
  };
  expect(body.channels[0]?.id).toBe(created.id);
  expect(body.channels[0]?.status).toEqual({
    state: "error",
    error: "连不上",
  });
  expect(body.channels[0]?.credentialsSet).toEqual(["appId", "appSecret"]);
  expect(body.channels[0]?.chats).toEqual([
    expect.objectContaining({
      id: chat?.id,
      peerId: "peer-1",
      workspaceName: "项目",
    }),
  ]);
  expect(leaksCredentials(res.body)).toBe(false);

  // 聊天没绑工作区 / 绑的工作区已被删：workspaceName 为 null
  store?.setBinding(chat?.id as string, { workspaceId: null });
  const again = await call({ method: "GET", url: "/api/v1/im/channels" });
  expect(
    (again.json() as { channels: { chats: { workspaceName: unknown }[] }[] })
      .channels[0]?.chats[0]?.workspaceName,
  ).toBeNull();
});

test("PATCH /im/channels/:id：改名、开关、整段换凭据，每次都 reload", async () => {
  const created = (await createChannel()).json() as { id: string };
  calls.length = 0;

  const renamed = await call({
    method: "PATCH",
    url: `/api/v1/im/channels/${created.id}`,
    body: { name: "新名字" },
  });
  expect(renamed.statusCode).toBe(200);
  expect((renamed.json() as { name: string }).name).toBe("新名字");
  expect(leaksCredentials(renamed.body)).toBe(false);

  const off = await call({
    method: "PATCH",
    url: `/api/v1/im/channels/${created.id}`,
    body: { enabled: false },
  });
  expect(off.statusCode).toBe(200);
  expect((off.json() as { enabled: boolean }).enabled).toBe(false);

  const creds = await call({
    method: "PATCH",
    url: `/api/v1/im/channels/${created.id}`,
    body: { credentials: { appId: "app-2", appSecret: "secret-2" } },
  });
  expect(creds.statusCode).toBe(200);
  expect((creds.json() as { credentialsSet: string[] }).credentialsSet).toEqual(
    ["appId", "appSecret"],
  );
  expect(creds.body.includes("secret-2")).toBe(false);
  expect(store?.credentialsOf(created.id)).toEqual({
    appId: "app-2",
    appSecret: "secret-2",
  });
  expect(calls).toEqual([
    `reload:${created.id}`,
    `reload:${created.id}`,
    `reload:${created.id}`,
  ]);
});

test("PATCH /im/channels/:id：不存在 404；没有要改的字段 / 字段非法 / 凭据不合格 400", async () => {
  const created = (await createChannel()).json() as { id: string };
  calls.length = 0;

  expect(
    (
      await call({
        method: "PATCH",
        url: "/api/v1/im/channels/nope",
        body: { name: "x" },
      })
    ).statusCode,
  ).toBe(404);

  for (const body of [
    {},
    { name: "" },
    { enabled: "yes" },
    { credentials: {} },
  ]) {
    const res = await call({
      method: "PATCH",
      url: `/api/v1/im/channels/${created.id}`,
      body,
    });
    expect(res.statusCode).toBe(400);
  }
  // 凭据不合格时什么都不改
  expect(store?.credentialsOf(created.id)).toEqual({
    appId: APP_ID,
    appSecret: SECRET,
  });
  expect(calls).toEqual([]);
});

test("DELETE /im/channels/:id：删掉并 reload（只剩停掉那一步）；不存在 404", async () => {
  const created = (await createChannel()).json() as { id: string };
  calls.length = 0;
  const res = await call({
    method: "DELETE",
    url: `/api/v1/im/channels/${created.id}`,
  });
  expect(res.statusCode).toBe(204);
  expect(calls).toEqual([`reload:${created.id}`]);
  expect(store?.getChannel(created.id)).toBeUndefined();

  expect(
    (
      await call({
        method: "DELETE",
        url: `/api/v1/im/channels/${created.id}`,
      })
    ).statusCode,
  ).toBe(404);
});

test("POST /im/channels/:id/pairing：成功回码；渠道或工作区不存在 404；待用码满 409", async () => {
  const created = (await createChannel()).json() as { id: string };
  const ws = workspaces?.create({ name: "项目" });
  if (!ws) throw new Error("工作区没建成");

  const ok = await call({
    method: "POST",
    url: `/api/v1/im/channels/${created.id}/pairing`,
    body: { workspaceId: ws.id },
  });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual({
    code: "ABCD2345",
    expiresAt: "2026-12-01T00:00:00.000Z",
  });

  const noChannel = await call({
    method: "POST",
    url: "/api/v1/im/channels/nope/pairing",
    body: { workspaceId: ws.id },
  });
  expect(noChannel.statusCode).toBe(404);
  expect(noChannel.json()).toMatchObject({ error: "not_found" });

  pairingError = new ImGatewayError("not_found", "工作区不存在");
  const noWorkspace = await call({
    method: "POST",
    url: `/api/v1/im/channels/${created.id}/pairing`,
    body: { workspaceId: "nope" },
  });
  expect(noWorkspace.statusCode).toBe(404);

  pairingError = new ImPairingError("too_many_pending", "已经 3 个了");
  const tooMany = await call({
    method: "POST",
    url: `/api/v1/im/channels/${created.id}/pairing`,
    body: { workspaceId: ws.id },
  });
  expect(tooMany.statusCode).toBe(409);
  expect(tooMany.json()).toMatchObject({
    error: "too_many_pending",
    message: "已经 3 个了",
  });

  // 缺 workspaceId 是参数问题
  pairingError = null;
  expect(
    (
      await call({
        method: "POST",
        url: `/api/v1/im/channels/${created.id}/pairing`,
        body: {},
      })
    ).statusCode,
  ).toBe(400);
});

test("PATCH /im/chats/:id：改绑到未归档的工作区，清掉会话指针并释放连接件", async () => {
  const created = (await createChannel()).json() as { id: string };
  const a = workspaces?.create({ name: "甲" });
  const b = workspaces?.create({ name: "乙" });
  const archived = workspaces?.create({ name: "旧" });
  if (!a || !b || !archived) throw new Error("工作区没建成");
  workspaces?.setArchived(archived.id, true);
  const chat = store?.upsertChat({
    channelId: created.id,
    peerId: "peer-1",
    workspaceId: a.id,
  });
  store?.setBinding(chat?.id as string, { sessionId: "sess-old" });

  const res = await call({
    method: "PATCH",
    url: `/api/v1/im/chats/${chat?.id}`,
    body: { workspaceId: b.id },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({
    id: chat?.id,
    channelId: created.id,
    peerId: "peer-1",
    workspaceId: b.id,
    workspaceName: "乙",
    sessionId: null,
    proactive: "ok",
  });
  expect(dropCalls).toEqual([chat?.id]);
  expect(store?.getChatById(chat?.id as string)?.sessionId).toBeNull();

  // 工作区存在但已归档：400，且不做任何改动
  const toArchived = await call({
    method: "PATCH",
    url: `/api/v1/im/chats/${chat?.id}`,
    body: { workspaceId: archived.id },
  });
  expect(toArchived.statusCode).toBe(400);
  expect(store?.getChatById(chat?.id as string)?.workspaceId).toBe(b.id);

  // 工作区不存在：400
  expect(
    (
      await call({
        method: "PATCH",
        url: `/api/v1/im/chats/${chat?.id}`,
        body: { workspaceId: "nope" },
      })
    ).statusCode,
  ).toBe(400);

  // 聊天不存在：404
  expect(
    (
      await call({
        method: "PATCH",
        url: "/api/v1/im/chats/nope",
        body: { workspaceId: b.id },
      })
    ).statusCode,
  ).toBe(404);
  expect(dropCalls).toEqual([chat?.id]);
});

test("DELETE /im/chats/:id：删掉并释放连接件；不存在 404", async () => {
  const created = (await createChannel()).json() as { id: string };
  const ws = workspaces?.create({ name: "项目" });
  if (!ws) throw new Error("工作区没建成");
  const chat = store?.upsertChat({
    channelId: created.id,
    peerId: "peer-1",
    workspaceId: ws.id,
  });

  const res = await call({
    method: "DELETE",
    url: `/api/v1/im/chats/${chat?.id}`,
  });
  expect(res.statusCode).toBe(204);
  expect(dropCalls).toEqual([chat?.id]);
  expect(store?.getChatById(chat?.id as string)).toBeUndefined();

  expect(
    (
      await call({
        method: "DELETE",
        url: `/api/v1/im/chats/${chat?.id}`,
      })
    ).statusCode,
  ).toBe(404);
});
