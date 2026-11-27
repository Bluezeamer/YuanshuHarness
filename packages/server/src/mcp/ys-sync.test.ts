// agent 经 ys 改 mcp.json 与读 mcp.status.json（docs/model/ys-home.md §5）：真实的登记库、文件与 YsEnv 串起来。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { mergeYsHooks, YsEnv } from "../env/ys-env.js";
import { type Db, openDatabase } from "../store/db.js";
import { McpStore, type McpSync } from "../store/mcp.js";
import { McpFile } from "./file.js";
import type { McpRuntime } from "./runtime.js";
import { renderMcpStatus } from "./status-file.js";
import { ysMcpHooks } from "./ys-sync.js";

let home: string;
let db: Db;
let store: McpStore;
let env: YsEnv;
let synced: McpSync[];
let runtime: Partial<McpRuntime> | null;

beforeEach(() => {
  const dir = makeTmpDir("yuanshu-mcp-ys-");
  home = path.join(dir, "ys");
  mkdirSync(home, { recursive: true });
  db = openDatabase(dir);
  store = new McpStore(db, new McpFile(path.join(home, "mcp.json")));
  synced = [];
  runtime = null;
  env = new YsEnv(
    {
      packageDir: path.join(dir, "pkg"),
      home,
      attachmentsDir: path.join(dir, "att"),
    },
    mergeYsHooks(
      ysMcpHooks({
        store,
        secretExists: (id) => id === "s1",
        status: () => renderMcpStatus(store, runtime as McpRuntime | null),
        synced: (r) => synced.push(r),
      }),
    ),
  );
});
afterEach(() => db.close());

const doc = (servers: Record<string, unknown>) =>
  JSON.stringify({ mcpServers: servers });
const status = async () =>
  JSON.parse((await env.readFile("/mcp.status.json")).toString());
const failure = (f: () => Promise<unknown>) =>
  f().then(
    () => null,
    (e: Error) => e.message,
  );

describe("写 /mcp.json", () => {
  test("合法内容：落盘、对账进登记库、通知新增的条目", async () => {
    await env.writeFile(
      "/mcp.json",
      doc({
        fs: { command: "npx", args: ["-y", "srv", "/data"] },
        docs: { type: "http", url: "https://docs.example.com/mcp" },
      }),
    );
    expect(store.list().map((s) => s.name)).toEqual(["docs", "fs"]);
    expect(synced).toEqual([
      { added: ["fs", "docs"], changed: [], removed: [] },
    ]);
  });

  test("再写：只通知改了的与去掉的", async () => {
    await env.writeFile(
      "/mcp.json",
      doc({ a: { command: "x" }, b: { command: "y" } }),
    );
    synced.length = 0;
    await env.writeFile("/mcp.json", doc({ a: { command: "x2" } }));
    expect(synced).toEqual([{ added: [], changed: ["a"], removed: ["b"] }]);
  });

  test("不合规：整次写入报错、不落盘、不对账，原因点名到条目", async () => {
    const good = doc({ a: { command: "x" } });
    await env.writeFile("/mcp.json", good);
    synced.length = 0;
    expect(await failure(() => env.writeFile("/mcp.json", "{ nope"))).toMatch(
      /Invalid mcp\.json: Not valid JSON/,
    );
    expect(await failure(() => env.writeFile("/mcp.json", "[]"))).toMatch(
      /mcpServers/,
    );
    expect(
      await failure(() =>
        env.writeFile(
          "/mcp.json",
          doc({ a: { command: "x" }, bad: { command: "has space" } }),
        ),
      ),
    ).toMatch(/bad: .*command/);
    expect(
      await failure(() =>
        env.writeFile(
          "/mcp.json",
          doc({ "my-srv": { command: "x" }, my_srv: { command: "y" } }),
        ),
      ),
    ).toMatch(/my_srv: .*my-srv/);
    expect(readFileSync(path.join(home, "mcp.json"), "utf8")).toBe(good);
    expect(synced).toEqual([]);
  });

  test("引用密码库里没有的条目：写入失败；有的通过", async () => {
    const entry = (id: string) =>
      doc({ a: { command: "x", env: { T: `\${secret:${id}}` } } });
    expect(
      await failure(() => env.writeFile("/mcp.json", entry("nope"))),
    ).toMatch(/nope/);
    await env.writeFile("/mcp.json", entry("s1"));
    expect(store.get("a")?.config).toMatchObject({
      env: [{ key: "T", secretId: "s1" }],
    });
  });

  test("transfer 的做法（临时文件加 rename）同样校验并通知", async () => {
    const tmp = "/.mcp.json.1a2b3c4d.part";
    await env.writeFile(tmp, "{ nope");
    expect(await failure(() => env.rename(tmp, "/mcp.json"))).toMatch(
      /Invalid/,
    );
    expect(synced).toEqual([]);
    await env.writeFile(tmp, doc({ a: { command: "x" } }));
    await env.rename(tmp, "/mcp.json");
    expect(synced).toEqual([{ added: ["a"], changed: [], removed: [] }]);
  });
});

describe("读 /mcp.status.json", () => {
  test("还没检测：state 是 unchecked，带传输与提示；库里的选项不出现在状态里", async () => {
    await env.writeFile(
      "/mcp.json",
      doc({ a: { command: "x", exposure: "hidden" } }),
    );
    const s = await status();
    expect(s.file).toEqual({ ok: true, error: null, invalidEntries: [] });
    expect(s.servers.a).toMatchObject({
      state: "unchecked",
      enabled: true,
      transport: "stdio",
      checkedAt: null,
      error: null,
      tools: null,
    });
    expect(s.servers.a.warnings[0]).toMatch(/exposure/);
  });

  test("检测之后：成功给工具名，失败给原因（含 stderr 的尾巴）；正在检测与禁用各有状态", async () => {
    await env.writeFile(
      "/mcp.json",
      doc({
        ok: { command: "a" },
        bad: { command: "b" },
        busy: { command: "c" },
        off: { command: "d" },
      }),
    );
    store.setTools("ok", [{ name: "echo", description: "", inputSchema: {} }]);
    store.setHandshake("ok", { ok: true, tools: 1, ms: 12, at: "t1" });
    store.setHandshake("bad", {
      ok: false,
      tools: 0,
      ms: 3,
      at: "t2",
      error: "启动失败：spawn b ENOENT；stderr：b: not found",
    });
    store.patch("off", { enabled: false });
    runtime = {
      isChecking: (n: string) => n === "busy",
      lastSteps: (n: string) =>
        n === "ok"
          ? {
              start: { state: "ok", ms: 5 },
              handshake: { state: "ok", ms: 6 },
              list: { state: "ok", ms: 1 },
            }
          : undefined,
    };
    const s = (await status()).servers;
    expect(s.ok).toMatchObject({
      state: "ok",
      checkedAt: "t1",
      tools: ["echo"],
      steps: { start: { state: "ok", ms: 5 } },
    });
    expect(s.bad).toMatchObject({
      state: "error",
      error: expect.stringMatching(/stderr：b: not found/),
    });
    expect(s.busy.state).toBe("checking");
    expect(s.off.state).toBe("disabled");
  });

  test("文件里读不了的条目与整个文件读不了，都在 file 里说明；其余条目照常列出", async () => {
    await env.writeFile("/mcp.json", doc({ a: { command: "x" } }));
    writeFileSync(
      path.join(home, "mcp.json"),
      doc({ a: { command: "x" }, bad: { command: "has space" } }),
    );
    store.sync(true);
    let s = await status();
    expect(s.file.ok).toBe(false);
    expect(s.file.invalidEntries).toEqual([
      { name: "bad", errors: [expect.stringMatching(/command/)] },
    ]);
    expect(Object.keys(s.servers)).toEqual(["a"]);
    writeFileSync(path.join(home, "mcp.json"), "{ nope");
    store.sync(true);
    s = await status();
    expect(s.file.error).toMatch(/JSON/);
    expect(Object.keys(s.servers)).toEqual(["a"]);
  });
});
