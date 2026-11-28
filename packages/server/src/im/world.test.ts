// IM 网关接进真会话池的整条链（docs/model/im.md）：配对、普通消息建会话、命令切会话、
// 附件落进附件区、审批在聊天里答、其他会话的动静、回复里 file: 引用的读取闸门。
// 真池 + 桩模型、真会话库 / 列表流 / 附件区 / ImStore / ImGateway，只有适配器是假的。
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import { waitFor } from "../../test/support/frames.js";
import {
  type FakeAdapter,
  FakeAdapter as FakeAdapterClass,
  readableOf,
} from "../../test/support/im-gateway.js";
import {
  type StubReply,
  startStub,
  stubSessionFactory,
  testData,
  testPool,
  testPresets,
} from "../../test/support/stub.js";
import { EnvHub } from "../env/hub.js";
import { createFileReader } from "../im/file-read.js";
import { ImGateway } from "../im/gateway.js";
import { ImPairing } from "../im/pairing.js";
import type { ImInbound, ImInboundAttachment } from "../im/types.js";
import { AttachmentArea } from "../session/attachments.js";
import { DirectoryResolver } from "../session/directory-resolver.js";
import { SessionLibrary } from "../session/library.js";
import { SessionFeed } from "../session/session-feed.js";
import { WorkspaceService } from "../session/workspaces.js";
import { EnvironmentStore } from "../store/environments.js";
import { ImStore } from "../store/im.js";
import { loadMasterKey, SecretStore } from "../store/secrets.js";
import { WorkspaceDirectoryStore } from "../store/workspace-directories.js";
import { WorkspaceGroupStore } from "../store/workspace-groups.js";
import { WorkspaceLayoutStore } from "../store/workspace-layouts.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("png-body"),
]);

let plan: StubReply[] = [];
const stub = await startStub(() => plan.shift() ?? "好的");
afterAll(() => stub.close());

let seq = 0;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  stub.requests.length = 0;
  plan = [];
});

const nextMsgId = (): string => {
  seq += 1;
  return `m-${seq}`;
};

/** 一个真世界：真池、真库、真网关，假适配器与假工作区服务之外的一切都是真的。 */
function world() {
  const data = testData();
  const presets = testPresets(data);
  const environments = new EnvironmentStore(data.db);
  const attachments = new AttachmentArea(
    data.dir,
    (sessionId) => pool.workspaceIdOf(sessionId) ?? sessionId,
  );
  const hub = new EnvHub(
    environments,
    new SecretStore(data.db, loadMasterKey(data.dir)),
  );
  const t = testPool(stubSessionFactory(stub, {}, true), data, {
    presetView: presets.view,
    modeView: presets.modeView,
    envHub: hub,
    environments,
    attachments,
  });
  const pool = t.pool;
  const library = new SessionLibrary(pool);
  const feed = new SessionFeed({
    list: () => library.list(),
    view: (id) => library.get(id),
    topOf: (id) => id,
    isListed: (id) => pool.isListed(id),
    clearMarks: (id) => pool.store.clearMarks(id),
  });
  pool.attachFeed(feed);
  const directs = new WorkspaceDirectoryStore(data.db);
  const workspaces = new WorkspaceService({
    workspaces: data.workspaces,
    mounts: directs,
    groups: new WorkspaceGroupStore(data.db),
    layouts: new WorkspaceLayoutStore(data.db),
    directories: data.directories,
    pool,
    resolver: new DirectoryResolver({
      hub,
      directories: data.directories,
    }),
    presets: presets.presets,
  });
  const store = new ImStore(data.db, loadMasterKey(data.dir));
  const pairing = new ImPairing();
  const adapters = new Map<string, FakeAdapterClass>();
  const logs: string[] = [];
  const gateway = new ImGateway({
    store,
    pairing,
    pool,
    library,
    workspaces,
    feed,
    saveAttachment: async (sessionId, name, data2) =>
      (await attachments.saveStream(sessionId, name, data2)).path,
    readFile: createFileReader({
      addressBookOf: (id) => pool.addressBookOf(id),
    }),
    createAdapter: (channel) => {
      // 能发文件 / 图片的适配器：file: 引用那条用例要看它收到的 image
      const a = new FakeAdapterClass({ files: true });
      adapters.set(channel.id, a);
      return a;
    },
    log: {
      info: (m) => logs.push(m),
      warn: (m, err) =>
        logs.push(err === undefined ? m : `${m}: ${String(err)}`),
    },
  });
  cleanups.push(
    () => gateway.stop(),
    () => data.close(true),
    () => pool.dispose(),
  );
  const channel = store.createChannel({
    platform: "qq",
    name: "机器人",
    credentials: { appId: "1", appSecret: "2" },
  });
  // 工作区：真的目录 + 真的挂载，池按它的清单建会话
  const dir = path.join(data.dir, "proj");
  mkdirSync(dir, { recursive: true });
  const directory = data.directories.create("proj", dir);
  if (!directory) throw new Error("directory 没建成");
  const workspace = data.workspaces.create({ name: "项目" });
  directs.set(workspace.id, [directory.id]);
  return {
    data,
    pool,
    library,
    attachments,
    store,
    gateway,
    workspaces,
    channel,
    adapter: () => {
      const a = adapters.get(channel.id);
      if (!a) throw new Error("适配器还没起");
      return a;
    },
    logs,
  };
}

type World = ReturnType<typeof world>;

const inbound = (
  channelId: string,
  peerId: string,
  text: string,
  attachments: ImInboundAttachment[] = [],
): ImInbound => ({
  channelId,
  peerId,
  msgId: nextMsgId(),
  text,
  attachments,
});

/** 配对一个对端到工作区，并把网关起起来。 */
async function pair(
  w: World,
  workspaceId: string,
  peerId = "peer-1",
): Promise<FakeAdapter> {
  await w.gateway.start();
  const code = w.gateway.createPairing(w.channel.id, workspaceId).code;
  w.adapter().message(inbound(w.channel.id, peerId, `/pair ${code}`));
  await waitFor(
    () =>
      w.adapter().sent.some((s) => textOf(s.out).includes("已绑定到工作区")),
    "配对成功",
  );
  return w.adapter();
}

const textOf = (out: { kind: string; text?: string }): string =>
  out.kind === "text" || out.kind === "choices" ? (out.text ?? "") : "";

const texts = (a: FakeAdapter): string[] =>
  a.sent.length === 0 ? [] : a.sent.map((s) => textOf(s.out));

/** 等这个聊天收到一段包含 needle 的文字；超时把收到的全部文字带进错误里，便于定位。 */
const waitText = async (
  a: FakeAdapter,
  needle: string,
  timeout = 8_000,
): Promise<void> => {
  try {
    await waitFor(
      () => texts(a).some((t) => t.includes(needle)),
      `聊天里出现「${needle}」`,
      timeout,
    );
  } catch (err) {
    throw new Error(`${String(err)}\n收到的：${JSON.stringify(texts(a))}`);
  }
};

const lastRequest = () =>
  JSON.stringify(stub.requests.at(-1)?.body.messages ?? []);

/** 附件区里读文件名（目录还没建出来就当空）。 */
const readdirSyncSafe = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

test("配对 → 发一句文字 → 真池里新建会话、桩模型收到这句话、回复合成一条文字消息", async () => {
  plan = ["第一条回复"];
  const w = world();
  const workspace = w.workspaces.list()[0];
  if (!workspace) throw new Error("工作区没建成");
  // 配对时恢复「最近更新的会话」：这里还没有会话，所以当前会话为空
  const adapter = await pair(w, workspace.id);
  expect(w.store.getChat(w.channel.id, "peer-1")?.workspaceId).toBe(
    workspace.id,
  );

  adapter.message(inbound(w.channel.id, "peer-1", "帮我看看"));
  await waitText(adapter, "第一条回复");

  const sessions = w.library
    .list()
    .filter((v) => v.workspaceId === workspace.id);
  expect(sessions).toHaveLength(1);
  expect(w.store.getChat(w.channel.id, "peer-1")?.sessionId).toBe(
    sessions[0]?.id,
  );
  // 桩模型确实收到了这句话
  expect(lastRequest()).toContain("帮我看看");
  // 助手回复只发一条文字消息（不是逐段 / 多段）
  const replies = texts(adapter).filter((t) => t.includes("第一条回复"));
  expect(replies).toHaveLength(1);
});

test("第二句复用同一个会话；/new 之后是新会话；/list 列出两个；/switch 切回去", async () => {
  plan = ["第一轮", "第二轮", "第三轮"];
  const w = world();
  const workspace = w.workspaces.list()[0];
  if (!workspace) throw new Error("工作区没建成");
  const adapter = await pair(w, workspace.id);

  adapter.message(inbound(w.channel.id, "peer-1", "第一句"));
  await waitText(adapter, "第一轮");
  const first = w.store.getChat(w.channel.id, "peer-1")?.sessionId;
  expect(first).toBeTruthy();

  adapter.message(inbound(w.channel.id, "peer-1", "第二句"));
  await waitText(adapter, "第二轮");
  expect(w.store.getChat(w.channel.id, "peer-1")?.sessionId).toBe(first);
  expect(
    w.library.list().filter((v) => v.workspaceId === workspace.id),
  ).toHaveLength(1);

  adapter.message(inbound(w.channel.id, "peer-1", "/new"));
  await waitText(adapter, "已新建会话");
  const second = w.store.getChat(w.channel.id, "peer-1")?.sessionId;
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);

  adapter.message(inbound(w.channel.id, "peer-1", "第三句"));
  await waitText(adapter, "第三轮");
  expect(w.store.getChat(w.channel.id, "peer-1")?.sessionId).toBe(second);

  // /list：两个会话都在，编号来自真实的 SessionView.no（`#0002`，命令里写去掉前导 0 的形式）
  const views = w.library.list().filter((v) => v.workspaceId === workspace.id);
  expect(views).toHaveLength(2);
  const bare = (v: { no: string | null }) =>
    (v.no ?? "").replace(/^#/, "").replace(/^0+(?=\d)/, "");
  const nos = views.map(bare);
  expect(nos.every((n) => /^[0-9]+$/.test(n))).toBe(true);
  adapter.message(inbound(w.channel.id, "peer-1", "/list"));
  await waitText(adapter, `▶ ${nos[0] as string}  `);
  const list = texts(adapter).find((t) => t.includes("▶ ")) ?? "";
  expect(list).toContain(nos[1] as string);

  // /switch 到另一个会话：回到它
  const target = views.find((v) => bare(v) === nos[1]);
  adapter.message(
    inbound(w.channel.id, "peer-1", `/switch ${nos[1] as string}`),
  );
  await waitText(adapter, "已切换到");
  expect(w.store.getChat(w.channel.id, "peer-1")?.sessionId).toBe(target?.id);
});

test("带附件的消息：真的落进附件区，桩模型收到的请求里带附件引用", async () => {
  plan = ["收到图了"];
  const w = world();
  const workspace = w.workspaces.list()[0];
  if (!workspace) throw new Error("工作区没建成");
  const adapter = await pair(w, workspace.id);

  adapter.message(
    inbound(w.channel.id, "peer-1", "看这张", [
      { name: "shot.png", open: async () => readableOf(PNG.toString()) },
    ]),
  );
  await waitText(adapter, "收到图了");

  const sessionId = w.store.getChat(w.channel.id, "peer-1")?.sessionId ?? "";
  // 附件区（按工作区一块）里真的有一份内容正确的文件
  const area = w.attachments.pathOf(sessionId);
  const day = readdirSyncSafe(area);
  expect(day).toHaveLength(1);
  const files = readdirSyncSafe(path.join(area, day[0] as string));
  expect(files).toHaveLength(1);
  const saved = path.join(area, day[0] as string, files[0] as string);
  expect(readFileSync(saved).toString()).toBe(PNG.toString());
  // 桩模型收到的请求里带附件引用（[attach_file] 标记行）
  expect(lastRequest()).toContain("[attach_file]");
});

test("审批弹窗：助手要写工作区外的文件，聊天里收到编号选项，回复「1」后真的执行", async () => {
  const w = world();
  const workspace = w.workspaces.list()[0];
  if (!workspace) throw new Error("工作区没建成");
  const adapter = await pair(w, workspace.id);
  // 工作区外的路径：规则档下写它会弹审批（与 WebUI 里同一个闸门）
  const target = path.join(w.data.dir, "outside.txt");
  plan = [
    { tool: "write", args: { host: "local", path: target, content: "hi" } },
    "写好了",
  ];
  adapter.message(inbound(w.channel.id, "peer-1", "写个文件"));

  await waitText(adapter, "仅此次通过");
  const shown = texts(adapter).find((t) => t.includes("仅此次通过")) ?? "";
  // 编号选项：1 是通过、2 是拒绝；remember 会生成永久规则，不在聊天里给
  expect(shown).toContain("1. 仅此次通过");
  expect(shown).toContain("2. 拒绝");
  expect(shown).not.toContain("3. 通过并记住");
  expect(shown).toContain("要「通过并记住」请在 WebUI 里处理");

  adapter.message(inbound(w.channel.id, "peer-1", "1"));
  await waitText(adapter, "写好了");
  expect(readFileSync(target, "utf8")).toBe("hi");
  const sessionId = w.store.getChat(w.channel.id, "peer-1")?.sessionId ?? "";
  expect(w.pool.get(sessionId)?.prompts.list()).toEqual([]);
});

test("其他会话的动静：同一工作区里另一个会话进入 blocked，聊天收到一行带 /switch 的提示", async () => {
  plan = ["好"];
  const w = world();
  const workspace = w.workspaces.list()[0];
  if (!workspace) throw new Error("工作区没建成");
  const adapter = await pair(w, workspace.id);
  // 先让聊天有自己的当前会话
  adapter.message(inbound(w.channel.id, "peer-1", "你好"));
  await waitText(adapter, "好");
  const current = w.store.getChat(w.channel.id, "peer-1")?.sessionId;

  // 另一个会话：在池里建出来再开一个弹窗，它就成了 blocked
  const other = await w.pool.create({ workspaceId: workspace.id });
  expect(other.id).not.toBe(current);
  const otherEntry = w.pool.get(other.id);
  if (!otherEntry) throw new Error("另一个会话不在池里");
  void otherEntry.prompts.ask({
    source: "question",
    title: "取个名字",
    options: [{ id: "a", label: "甲" }],
  });

  await waitFor(
    () => texts(adapter).some((t) => t.includes("在等你处理")),
    "其他会话的提醒",
    15_000,
  );
  const line = texts(adapter).find((t) => t.includes("在等你处理")) ?? "";
  const no = (w.library.get(other.id)?.no ?? "")
    .replace(/^#/, "")
    .replace(/^0+(?=\d)/, "");
  expect(no).not.toBe("");
  expect(line).toContain(`/switch ${no}`);
});

test("file: 引用：目录内的真文件发成图片；目录外与敏感名回「没能读取文件」", async () => {
  plan = ["图在这", "敏感", "外面"];
  const w = world();
  const workspace = w.workspaces.list()[0];
  if (!workspace) throw new Error("工作区没建成");
  const adapter = await pair(w, workspace.id);
  // 工作区主目录（会话的 local 主机就是它）
  const base = w.data.directories.get(
    w.data.workspaceDirectories.get(workspace.id)[0] as string,
  )?.path as string;
  const png = path.join(base, "shot.png");
  writeFileSync(png, PNG);
  const secret = path.join(base, ".env");
  writeFileSync(secret, "SECRET=1");
  const outside = path.join(w.data.dir, "outside.png");
  writeFileSync(outside, PNG);

  plan = [
    `看图 ![](${`file:local:${png}`})`,
    `敏感 [x](${`file:local:${secret}`})`,
    `外面 ![](${`file:local:${outside}`})`,
  ];
  adapter.message(inbound(w.channel.id, "peer-1", "发图"));
  await waitText(adapter, "看图");
  await waitFor(
    () => adapter.sent.some((s) => s.out.kind === "image"),
    "回复里的图片被发出去",
  );
  const image = adapter.sent.find((s) => s.out.kind === "image");
  expect(image?.out.kind === "image" && image.out.name).toBe("shot.png");
  expect(image?.out.kind === "image" && image.out.bytes.equals(PNG)).toBe(true);

  // 敏感名 / 目录外：都只回一句「没能读取文件」，不发任何文件
  const filesBefore = adapter.sent.filter(
    (s) => s.out.kind === "file" || s.out.kind === "image",
  ).length;
  adapter.message(inbound(w.channel.id, "peer-1", "发敏感文件"));
  await waitText(adapter, "没能读取文件");
  adapter.message(inbound(w.channel.id, "peer-1", "发外面的"));
  await waitFor(
    () => texts(adapter).filter((t) => t.includes("没能读取文件")).length >= 2,
    "目录外的图片也读不到",
  );
  expect(
    adapter.sent.filter((s) => s.out.kind === "file" || s.out.kind === "image")
      .length,
  ).toBe(filesBefore);
  expect(existsSync(secret)).toBe(true);
});
