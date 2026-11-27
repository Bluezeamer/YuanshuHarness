// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 测试里要写 ${secret:id} 这类字面量
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { McpFile } from "../mcp/file.js";
import { CapabilityStore } from "./capabilities.js";
import { type Db, openDatabase } from "./db.js";
import { type McpConfig, McpStore, parseMcpConfig } from "./mcp.js";
import { WorkspaceStore } from "./workspaces.js";

let dir: string;
let file: string;
let db: Db;
let store: McpStore;

beforeEach(() => {
  dir = makeTmpDir("yuanshu-mcp-");
  file = path.join(dir, "ys", "mcp.json");
  db = openDatabase(dir);
  store = new McpStore(db, new McpFile(file));
});
afterEach(() => db.close());

const stdio = {
  transport: "stdio" as const,
  command: "npx",
  args: ["-y", "srv"] as string[],
};

describe("parseMcpConfig", () => {
  test("stdio：args 与 env 规整", () => {
    expect(
      parseMcpConfig({ ...stdio, env: [{ key: "A", value: "1" }] }),
    ).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["-y", "srv"],
      env: [{ key: "A", value: "1" }],
    });
    expect(parseMcpConfig({ transport: "stdio", command: "x" })).toEqual({
      transport: "stdio",
      command: "x",
      args: [],
      env: [],
    });
  });

  test("http：密码库引用可带前缀，前缀不能配明文", () => {
    expect(
      parseMcpConfig({
        transport: "http",
        url: "https://example.com/mcp",
        headers: [{ key: "Authorization", secretId: "s1", prefix: "Bearer " }],
      }),
    ).toEqual({
      transport: "http",
      url: "https://example.com/mcp",
      headers: [{ key: "Authorization", secretId: "s1", prefix: "Bearer " }],
    });
    expect(
      parseMcpConfig({
        transport: "http",
        url: "https://example.com",
        headers: [{ key: "A", value: "v", prefix: "x" }],
      }),
    ).toMatch(/prefix/);
  });

  test.each([
    [{ command: "x" }, /transport/],
    [{ transport: "stdio" }, /command/],
    [{ transport: "stdio", command: "x", args: [1] }, /args/],
    [{ transport: "http", url: "ftp://x" }, /url/],
    [{ transport: "http", url: "not a url" }, /url/],
    [
      {
        transport: "stdio",
        command: "x",
        env: [{ key: "A", value: "v", secretId: "s" }],
      },
      /二选一/,
    ],
    [
      {
        transport: "stdio",
        command: "x",
        env: [
          { key: "A", value: "1" },
          { key: "A", value: "2" },
        ],
      },
      /重复/,
    ],
  ])("拒绝无效配置 %#", (raw, msg) => {
    expect(parseMcpConfig(raw)).toMatch(msg);
  });
});

describe("McpStore", () => {
  const cfg: McpConfig = {
    transport: "stdio",
    command: "x",
    args: [],
    env: [],
  };

  test("create / get / list，重名返回 null", () => {
    const a = store.create("a", cfg);
    expect(a?.tools).toBeNull();
    expect(store.create("a", cfg)).toBeNull();
    store.create("b", cfg);
    expect(store.list().map((s) => s.name)).toEqual(["a", "b"]);
    expect(store.get("a")?.config).toEqual(cfg);
    expect(store.get("none")).toBeUndefined();
  });

  test("setTools 写缓存，update 改配置并作废缓存", () => {
    store.create("a", cfg);
    store.setTools("a", [
      { name: "t", description: "d", inputSchema: { type: "object" } },
    ]);
    expect(store.get("a")?.tools).toHaveLength(1);
    expect(store.get("a")?.toolsAt).not.toBeNull();
    const u = store.update("a", {
      transport: "http",
      url: "https://x.example/mcp",
      headers: [],
    });
    expect(u?.config.transport).toBe("http");
    expect(u?.tools).toBeNull();
    expect(u?.toolsAt).toBeNull();
    expect(store.update("none", cfg)).toBeUndefined();
  });

  test("remove 同时清除工作区级分配", () => {
    const wsId = new WorkspaceStore(db).create({ name: "w" }).id;
    const caps = new CapabilityStore(db);
    store.create("a", cfg);
    caps.set(wsId, "mcp", ["a"]);
    caps.set(wsId, "skill", ["a"]);
    expect(store.remove("a")).toBe(true);
    expect(caps.list(wsId, "mcp")).toEqual([]);
    expect(caps.list(wsId, "skill")).toEqual(["a"]);
    expect(store.remove("a")).toBe(false);
  });
});

describe("McpStore 与 mcp.json", () => {
  const cfg: McpConfig = {
    transport: "stdio",
    command: "x",
    args: [],
    env: [],
  };
  const onDisk = () => JSON.parse(readFileSync(file, "utf8"));
  // 模拟文件被别处（bash、编辑器、agent 经 ys）改了
  const edit = (doc: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
    return store.sync(true);
  };

  test("create 写进文件：stdio 是各家 README 的形状，http 带 type；别的条目与顶层键原样保留", () => {
    store.create("a", {
      transport: "stdio",
      command: "npx",
      args: ["-y", "srv"],
      env: [
        { key: "K", value: "v" },
        { key: "T", secretId: "s1", prefix: "Bearer " },
      ],
    });
    store.create("h", {
      transport: "http",
      url: "https://x.example/mcp",
      headers: [],
    });
    expect(onDisk()).toEqual({
      mcpServers: {
        a: {
          command: "npx",
          args: ["-y", "srv"],
          env: { K: "v", T: "Bearer ${secret:s1}" },
        },
        h: { type: "http", url: "https://x.example/mcp" },
      },
    });
    edit({
      extra: 1,
      mcpServers: { ...onDisk().mcpServers, z: { command: "z" } },
    });
    store.update("a", cfg);
    expect(onDisk()).toMatchObject({
      extra: 1,
      mcpServers: { z: { command: "z" } },
    });
  });

  test("文件里新出现的名字按默认选项登记；选项与状态按名字留在库里，配置没变就不受文件改动影响", () => {
    store.create("a", cfg);
    store.patch("a", { approval: "allow", global: true });
    store.setTools("a", [{ name: "t", description: "d", inputSchema: {} }]);
    const r = edit({
      mcpServers: { a: { command: "x" }, b: { command: "y", args: ["1"] } },
    });
    expect(r).toEqual({ added: ["b"], changed: [], removed: [] });
    expect(store.get("b")).toMatchObject({
      approval: "ask",
      global: false,
      enabled: true,
      exposure: "direct",
    });
    expect(store.get("a")).toMatchObject({ approval: "allow", global: true });
    expect(store.get("a")?.tools).toHaveLength(1);
  });

  test("文件里改了某条配置：工具缓存、握手结果作废，选项还在；不动的条目不受影响", () => {
    store.create("a", cfg);
    store.create("b", cfg);
    for (const n of ["a", "b"]) {
      store.setTools(n, [{ name: "t", description: "d", inputSchema: {} }]);
      store.setHandshake(n, { ok: true, tools: 1, ms: 5, at: "t" });
    }
    store.patch("a", { global: true });
    const r = edit({
      mcpServers: { a: { command: "x2" }, b: { command: "x" } },
    });
    expect(r).toEqual({ added: [], changed: ["a"], removed: [] });
    expect(store.get("a")).toMatchObject({
      tools: null,
      handshake: null,
      global: true,
    });
    expect(store.get("b")?.tools).toHaveLength(1);
    // 只是空白与键顺序变了：配置没变，缓存留着
    edit(
      '{ "mcpServers": {"b": {"command": "x", "args": []}, "a": {"command": "x2"}} }',
    );
    expect(store.get("b")?.tools).toHaveLength(1);
  });

  test("文件里去掉某个名字：它的选项、状态与工作区分配一起清掉", () => {
    const wsId = new WorkspaceStore(db).create({ name: "w" }).id;
    const caps = new CapabilityStore(db);
    store.create("a", cfg);
    store.create("b", cfg);
    caps.set(wsId, "mcp", ["a", "b"]);
    const r = edit({ mcpServers: { b: { command: "x" } } });
    expect(r.removed).toEqual(["a"]);
    expect(store.get("a")).toBeUndefined();
    expect(caps.list(wsId, "mcp")).toEqual(["b"]);
    // 再加回来是全新的一条
    store.create("a", cfg);
    expect(store.get("a")?.approval).toBe("ask");
  });

  test("整个文件读不了：沿用最近一份可读的，修好之后再对账；写入拒绝、不覆盖", () => {
    store.create("a", cfg);
    edit("{ not json");
    expect(store.list().map((s) => s.name)).toEqual(["a"]);
    expect(store.fileState().broken).toMatch(/JSON/);
    expect(() => store.create("b", cfg)).toThrowError(/mcp\.json/);
    expect(() => store.remove("a")).toThrowError(/mcp\.json/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    edit({ mcpServers: { a: { command: "x" }, b: { command: "y" } } });
    expect(store.fileState().broken).toBeNull();
    expect(store.list().map((s) => s.name)).toEqual(["a", "b"]);
  });

  test("文件被截成空的（写到一半）：登记与工作区分配都留着，写完整之后再对账", () => {
    const wsId = new WorkspaceStore(db).create({ name: "w" }).id;
    const caps = new CapabilityStore(db);
    store.create("a", cfg);
    caps.set(wsId, "mcp", ["a"]);
    store.patch("a", { approval: "allow" });
    edit("");
    expect(store.list().map((s) => s.name)).toEqual(["a"]);
    expect(store.fileState().broken).toMatch(/empty/);
    expect(caps.list(wsId, "mcp")).toEqual(["a"]);
    edit({ mcpServers: { a: { command: "x" } } });
    expect(store.get("a")?.approval).toBe("allow");
    expect(caps.list(wsId, "mcp")).toEqual(["a"]);
  });

  test("顶层不是 mcpServers 形状的合法 JSON 同样拒绝写，不动它", () => {
    for (const text of [
      "{}",
      '{"foo":1}',
      "[]",
      '{"mcpServers":[]}',
      "",
      " \n",
    ]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      store.sync(true);
      expect(() => store.create("b", cfg)).toThrowError(/mcp\.json/);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });

  test("某一条读不了只标这一条：其余照常加载，它的选项留着，名字仍被占用", () => {
    store.create("a", cfg);
    store.create("b", cfg);
    store.patch("b", { approval: "allow" });
    edit({ mcpServers: { a: { command: "x" }, b: { command: "has space" } } });
    expect(store.list().map((s) => s.name)).toEqual(["a"]);
    expect(store.fileState().problems).toEqual([
      { name: "b", messages: [expect.stringMatching(/command/)] },
    ]);
    expect(store.conflict("b")).toBe("b");
    expect(store.create("b", cfg)).toBeNull();
    edit({ mcpServers: { a: { command: "x" }, b: { command: "x" } } });
    expect(store.get("b")).toMatchObject({ approval: "allow" });
  });

  test("文件里写了库里的选项：不采用，只在 fileState 里提示", () => {
    edit({
      mcpServers: { a: { command: "x", exposure: "hidden", timeout: 5 } },
    });
    expect(store.get("a")).toMatchObject({ exposure: "direct", timeout: null });
    expect(store.fileState().warnings.a?.join()).toMatch(/timeout \/ exposure/);
  });

  test("pin 把固定后的命令写回文件", () => {
    store.create("a", { ...cfg, command: "npx", args: ["-y", "pkg"] });
    store.pin(
      "a",
      { ...cfg, command: "npx", args: ["-y", "pkg@1.2.3"] },
      "1.2.3",
      [],
      { ok: true, tools: 0, ms: 1, at: "t" },
      null,
    );
    expect(onDisk().mcpServers.a.args).toEqual(["-y", "pkg@1.2.3"]);
    expect(store.sync().changed).toEqual([]);
  });

  test("文件不存在当没有条目；remove 之后文件里也没了", () => {
    expect(store.list()).toEqual([]);
    store.create("a", cfg);
    expect(store.remove("a")).toBe(true);
    expect(onDisk()).toEqual({ mcpServers: {} });
  });
});
