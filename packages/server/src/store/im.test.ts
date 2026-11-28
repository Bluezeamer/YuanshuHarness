// IM 渠道与聊天的落库：凭据列里没有明文、upsertChat 幂等并清旧会话、只改出现的键、
// 删工作区置空 workspace_id、删渠道级联删聊天（设计见 docs/model/im.md §2）。
import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { type Db, openDatabase } from "./db.js";
import { ImStore } from "./im.js";
import { WorkspaceStore } from "./workspaces.js";

const NOW = 1_800_000_000_000;

const setup = () => {
  const db: Db = openDatabase(makeTmpDir("yuanshu-im-"));
  const key = randomBytes(32);
  const clock = { t: NOW };
  return {
    db,
    key,
    clock,
    store: new ImStore(db, key, () => clock.t),
    workspaces: new WorkspaceStore(db),
  };
};

const CREDS = { appId: "1000", appSecret: "SECRET_APP_SECRET" };

test("createChannel / getChannel / listChannels / updateChannel / deleteChannel", () => {
  const { store } = setup();
  const a = store.createChannel({
    platform: "qq",
    name: "我的机器人",
    credentials: CREDS,
  });
  expect(a).toEqual({
    id: expect.any(String),
    platform: "qq",
    name: "我的机器人",
    enabled: true,
    createdAt: new Date(NOW).toISOString(),
  });
  expect(a).not.toHaveProperty("credentials");
  expect(store.getChannel(a.id)).toEqual(a);

  const b = store.createChannel({
    platform: "dingtalk",
    name: "钉钉",
    credentials: { token: "x" },
  });
  expect(
    store
      .listChannels()
      .map((c) => c.id)
      .sort(),
  ).toEqual([a.id, b.id].sort());

  const patched = store.updateChannel(a.id, { enabled: false });
  expect(patched).toMatchObject({ name: "我的机器人", enabled: false });
  expect(store.updateChannel("nope", { name: "x" })).toBeUndefined();

  expect(store.deleteChannel(b.id)).toBe(true);
  expect(store.deleteChannel(b.id)).toBe(false);
  expect(store.listChannels().map((c) => c.id)).toEqual([a.id]);
});

test("凭据列里没有明文；credentialsOf 往返；换密钥读不出", () => {
  const { db, store } = setup();
  const c = store.createChannel({
    platform: "qq",
    name: "bot",
    credentials: CREDS,
  });
  const raw = db
    .prepare("SELECT credentials FROM im_channels WHERE id = ?")
    .get(c.id) as { credentials: Buffer };
  expect(Buffer.isBuffer(raw.credentials)).toBe(true);
  expect(raw.credentials.toString("utf8")).not.toContain(CREDS.appSecret);
  expect(raw.credentials.toString("hex")).not.toContain(
    Buffer.from(CREDS.appSecret).toString("hex"),
  );
  expect(store.credentialsOf(c.id)).toEqual(CREDS);
  expect(store.credentialsOf("nope")).toBeUndefined();

  // 覆盖整段凭据
  store.updateChannel(c.id, {
    credentials: { appId: "2000", appSecret: "S2" },
  });
  expect(store.credentialsOf(c.id)).toEqual({ appId: "2000", appSecret: "S2" });

  const wrong = new ImStore(db, randomBytes(32));
  expect(() => wrong.credentialsOf(c.id)).toThrow();
  // 列表与单个视图都不带凭据
  expect(JSON.stringify(store.listChannels())).not.toContain("S2");
});

test("upsertChat 对同一 (渠道, 对端) 幂等，并清掉旧会话指针", () => {
  const { store, workspaces } = setup();
  const ch = store.createChannel({
    platform: "qq",
    name: "bot",
    credentials: CREDS,
  });
  const w1 = workspaces.create({ name: "一" });
  const w2 = workspaces.create({ name: "二" });

  const first = store.upsertChat({
    channelId: ch.id,
    peerId: "openid-1",
    workspaceId: w1.id,
  });
  expect(first).toMatchObject({
    channelId: ch.id,
    peerId: "openid-1",
    workspaceId: w1.id,
    sessionId: null,
    lastInboundAt: null,
    proactive: "ok",
  });
  store.setBinding(first.id, { sessionId: "s-live" });
  store.touchInbound(first.id);
  store.setProactive(first.id, "blocked");

  const again = store.upsertChat({
    channelId: ch.id,
    peerId: "openid-1",
    workspaceId: w2.id,
  });
  expect(again.id).toBe(first.id);
  expect(again.workspaceId).toBe(w2.id);
  // 只清会话指针，别的状态不动
  expect(again.sessionId).toBeNull();
  expect(again.proactive).toBe("blocked");
  expect(store.listChats()).toHaveLength(1);
});

test("setBinding 只改出现的键，可以置空；touchInbound 写当前时间", () => {
  const { store, workspaces, clock } = setup();
  const ch = store.createChannel({
    platform: "qq",
    name: "bot",
    credentials: CREDS,
  });
  const w = workspaces.create({ name: "w" });
  const chat = store.upsertChat({
    channelId: ch.id,
    peerId: "p",
    workspaceId: w.id,
  });

  expect(store.setBinding(chat.id, { sessionId: "s1" })?.workspaceId).toBe(
    w.id,
  );
  expect(store.setBinding(chat.id, {})?.sessionId).toBe("s1");
  const cleared = store.setBinding(chat.id, { sessionId: null });
  expect(cleared?.sessionId).toBeNull();
  expect(cleared?.workspaceId).toBe(w.id);
  expect(store.setBinding(chat.id, { workspaceId: null })?.workspaceId).toBe(
    null,
  );
  expect(store.setBinding("nope", { sessionId: "x" })).toBeUndefined();

  clock.t += 60_000;
  store.touchInbound(chat.id);
  expect(store.getChatById(chat.id)?.lastInboundAt).toBe(
    new Date(NOW + 60_000).toISOString(),
  );
});

test("删工作区后 workspace_id 置空（外键 ON DELETE SET NULL）", () => {
  const { store, workspaces } = setup();
  const ch = store.createChannel({
    platform: "qq",
    name: "bot",
    credentials: CREDS,
  });
  const w = workspaces.create({ name: "w" });
  const chat = store.upsertChat({
    channelId: ch.id,
    peerId: "p",
    workspaceId: w.id,
  });
  store.setBinding(chat.id, { sessionId: "s1" });

  workspaces.remove(w.id);
  const after = store.getChatById(chat.id);
  expect(after?.workspaceId).toBeNull();
  // 聊天本身还在，会话指针也还在（由网关在用的时候校验）
  expect(after?.sessionId).toBe("s1");
  expect(store.chatsOfWorkspace(w.id)).toEqual([]);
});

test("删渠道级联删聊天；chatsOfWorkspace 与 listChats 的筛选", () => {
  const { db, store, workspaces } = setup();
  const ch = store.createChannel({
    platform: "qq",
    name: "bot",
    credentials: CREDS,
  });
  const other = store.createChannel({
    platform: "dingtalk",
    name: "ding",
    credentials: { token: "t" },
  });
  const w1 = workspaces.create({ name: "一" });
  const w2 = workspaces.create({ name: "二" });
  const a = store.upsertChat({
    channelId: ch.id,
    peerId: "a",
    workspaceId: w1.id,
  });
  store.upsertChat({ channelId: ch.id, peerId: "b", workspaceId: w2.id });
  store.upsertChat({ channelId: other.id, peerId: "c", workspaceId: w1.id });

  // 同一毫秒内建的聊天，uuidv7 的先后不保证；这里只看集合
  const peers = (chats: { peerId: string }[]) =>
    chats.map((c) => c.peerId).sort();
  expect(peers(store.listChats(ch.id))).toEqual(["a", "b"]);
  expect(peers(store.listChats(other.id))).toEqual(["c"]);
  expect(store.listChats()).toHaveLength(3);
  expect(peers(store.chatsOfWorkspace(w1.id))).toEqual(["a", "c"]);

  store.deleteChannel(ch.id);
  expect(db.prepare("SELECT count(*) AS n FROM im_chats").get()).toEqual({
    n: 1,
  });
  expect(store.getChatById(a.id)).toBeUndefined();
  expect(store.getChat(other.id, "c")?.peerId).toBe("c");
});

test("deleteChat 命中返回 true，重复删是 false", () => {
  const { store, workspaces } = setup();
  const ch = store.createChannel({
    platform: "qq",
    name: "bot",
    credentials: CREDS,
  });
  const w = workspaces.create({ name: "w" });
  const chat = store.upsertChat({
    channelId: ch.id,
    peerId: "p",
    workspaceId: w.id,
  });
  expect(store.deleteChat(chat.id)).toBe(true);
  expect(store.deleteChat(chat.id)).toBe(false);
});
