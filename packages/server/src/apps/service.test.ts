// 应用服务：登记（校验、传入、仓库、端口、落库、回滚）、托管、历史与回退、去抖提交、删除、重启后恢复。
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import { createForwardHandler } from "../forward/handler.js";
import { createListen } from "../forward/listener.js";
import type { HttpError } from "../lib/http-error.js";
import { AppStore } from "../store/apps.js";
import { type Db, openDatabase } from "../store/db.js";
import { LOCAL_ENV_ID } from "../store/environments.js";
import { appLaunch } from "./launch.js";
import { freeLoopbackPort, ProcessSupervisor } from "./process.js";
import { parseSubject } from "./repo.js";
import { AppService, type AppServiceDeps } from "./service.js";

let db: Db;
let home: string;
let work: string;
let svc: AppService | null = null;
const local = new LocalEnv();
const user = { by: "user" } as const;
const agent = { by: "agent", sessionId: "s1" } as const;

/** 找一段连续空闲的端口。 */
async function freeRange(size: number): Promise<{ from: number; to: number }> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 30000 + Math.floor(Math.random() * 20000);
    const servers: net.Server[] = [];
    let ok = true;
    for (let port = base; port < base + size; port++) {
      const s = net.createServer();
      const bound = await new Promise<boolean>((done) => {
        s.once("error", () => done(false));
        s.listen(port, "127.0.0.1", () => done(true));
      });
      if (!bound) {
        s.close();
        ok = false;
        break;
      }
      servers.push(s);
    }
    for (const s of servers) await new Promise<void>((d) => s.close(() => d()));
    if (ok) return { from: base, to: base + size - 1 };
  }
  throw new Error("no free port range");
}

const appMd = (name: string, description = "每天汇总科技资讯") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const STATIC_YAML = "type: static\n";

/** 在 work 下做一个草稿目录。.gitignore 必需，缺省给空文件（表示「查过了」）。 */
function draft(name: string, files: Record<string, string> = {}): string {
  const dir = path.join(work, `draft-${name}`);
  const all: Record<string, string> = {
    "APP.md": appMd(name),
    "app.yaml": STATIC_YAML,
    ".gitignore": "",
    "public/index.html": `<h1>${name}</h1>`,
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

beforeEach(() => {
  db = openDatabase(makeTmpDir("yuanshu-apps-svc-"));
  home = makeTmpDir("yuanshu-apps-home-");
  work = makeTmpDir("yuanshu-apps-work-");
  svc = null;
});
afterEach(async () => {
  await svc?.stop();
  db.close();
});

async function make(over: Partial<AppServiceDeps> = {}): Promise<AppService> {
  const range = over.range ?? (await freeRange(5));
  svc = new AppService({
    store: new AppStore(db),
    home,
    local,
    listen: createListen({ host: "127.0.0.1", allowCidrs: [] }),
    range,
    reserved: () => [],
    serverPort: () => null,
    authorize: () => true,
    commitDelayMs: 30,
    ...over,
  });
  return svc;
}

const fetchApp = (port: number, p = "/") =>
  fetch(`http://127.0.0.1:${port}${p}`);
const problem = async (job: Promise<unknown>) =>
  job.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: HttpError) => e,
  );

test("登记 static 应用：进 ysHome、有仓库与首个提交、分到转发端口并能访问、落库", async () => {
  const s = await make();
  const view = await s.register(
    { env: local, path: draft("tech", { "data/feed.json": '{"n":1}' }) },
    agent,
  );
  expect(view).toMatchObject({
    name: "tech",
    kind: "static",
    description: "每天汇总科技资讯",
    problem: null,
    listening: true,
    origin: agent,
  });
  const dir = path.join(home, "apps", "tech");
  expect(readFileSync(path.join(dir, "public/index.html"), "utf8")).toBe(
    "<h1>tech</h1>",
  );
  expect(existsSync(path.join(dir, ".git"))).toBe(true);
  const log = await s.history("tech");
  expect(parseSubject(log[0]?.subject ?? "")).toEqual({
    source: { kind: "agent", session: "s1" },
    summary: "registered",
  });
  const page = await fetchApp(view.localPort);
  expect(await page.text()).toBe("<h1>tech</h1>");
  // data/ 不随登记带过去：登记后再放进去的运行时数据照常托管
  expect(existsSync(path.join(dir, "data"))).toBe(false);
  mkdirSync(path.join(dir, "data"), { recursive: true });
  writeFileSync(path.join(dir, "data", "feed.json"), '{"n":1}');
  expect(
    await (await fetchApp(view.localPort, "/data/feed.json")).json(),
  ).toEqual({ n: 1 });
  expect(s.names()).toEqual(["tech"]);
  expect(s.descriptions()).toEqual({ tech: "每天汇总科技资讯" });
  // 第二个应用拿另一个端口；半成品目录没留下
  const second = await s.register({ env: local, path: draft("other") }, user);
  expect(second.localPort).not.toBe(view.localPort);
  expect(readdirSync(path.join(home, "apps")).sort()).toEqual([
    "other",
    "tech",
  ]);
});

test("登记前的检查：要有两个声明文件与 .gitignore、static 要有页面（output 取自 app.yaml）、不收符号链接", async () => {
  const s = await make();
  const check = async (
    name: string,
    files: Record<string, string>,
    fragment: string,
  ) => {
    const e = await problem(
      s.register({ env: local, path: draft(name, files) }, user),
    );
    expect(e.status, name).toBe(400);
    expect(e.message, name).toContain(fragment);
  };
  // 缺 app.yaml：报错要能告诉 agent 写在哪
  const noYaml = draft("noyaml");
  rmSync(path.join(noYaml, "app.yaml"));
  const missing = await problem(s.register({ env: local, path: noYaml }, user));
  expect(missing.message).toContain("app.yaml");
  expect(missing.message).toContain("APP.md");
  // 名字取自 APP.md：草稿目录叫什么不重要
  const other = draft("dirnamed-x", { "APP.md": appMd("tech2") });
  expect((await s.register({ env: local, path: other }, user)).name).toBe(
    "tech2",
  );
  await s.remove("tech2");
  await check(
    "nodyn",
    { "app.yaml": "type: dynamic" },
    "dynamic.start is required",
  );
  // 页面在 app.yaml 声明的目录里
  await check(
    "distout",
    { "app.yaml": "type: static\nstatic:\n  output: dist" },
    "dist/index.html",
  );
  const dist = draft("distok", {
    "app.yaml": "type: static\nstatic:\n  output: dist",
    "dist/index.html": "<h1>d</h1>",
  });
  rmSync(path.join(dist, "public"), { recursive: true });
  const distView = await s.register({ env: local, path: dist }, user);
  expect(distView.kind).toBe("static");
  expect(await (await fetchApp(distView.localPort)).text()).toBe("<h1>d</h1>");
  await s.remove("distok");
  // 有 build 时页面由构建产生，现在还没有也正常
  const built = draft("built", {
    "app.yaml": "type: static\nbuild:\n  command: npm run build",
  });
  rmSync(path.join(built, "public"), { recursive: true });
  expect(
    (await s.register({ env: local, path: built }, user)).problem,
  ).toBeNull();
  await s.remove("built");
  const noIndex = draft("noindex");
  rmSync(path.join(noIndex, "public"), {
    recursive: true,
  });
  expect(
    (await problem(s.register({ env: local, path: noIndex }, user))).message,
  ).toContain("public/index.html");
  const linked = draft("linked");
  symlinkSync("/etc/hostname", path.join(linked, "public/link"));
  expect(
    (await problem(s.register({ env: local, path: linked }, user))).message,
  ).toContain("symbolic link");
  const withGit = draft("withgit", { ".git/HEAD": "ref" });
  // 草稿本身是 git 仓库很常见：.git 直接跳过，不报错，也不带过去
  const gitView = await s.register({ env: local, path: withGit }, user);
  expect(
    existsSync(path.join(home, "apps", gitView.name, ".git", "HEAD")),
  ).toBe(true);
  expect(
    readFileSync(path.join(home, "apps", gitView.name, ".git", "HEAD"), "utf8"),
  ).not.toBe("ref");
  await s.remove(gitView.name);
  // 任何一次失败都不留东西（只检查过没有进到传入那一步的也一样）
  expect(s.names()).toEqual([]);
  const apps = path.join(home, "apps");
  expect(existsSync(apps) ? readdirSync(apps) : []).toEqual([]);
});

test("文件集决定拷什么与计什么：.gitignore 与固定排除之外的文件照常到位，data/ 与依赖目录不带过去", async () => {
  const s = await make();
  const withModules = draft("mods", {
    ".gitignore": "dist/\nsecret.txt\n",
    "node_modules/x/index.js": "x",
    "src/node_modules/y/index.js": "y",
    ".venv/bin/python": "py",
    "src/__pycache__/a.pyc": "c",
    "src/app.js": "app",
    "src/data/seed.json": "[]",
    "data/feed.json": "{}",
    "dist/bundle.js": "bundled",
    "secret.txt": "private",
  });
  const report = await s.inspect({ env: local, path: withModules });
  // 被排除的顶层条目列出来给卡片；.git 与 .gitignore 之外都算
  expect(report.excluded.sort()).toEqual([
    ".venv",
    "data",
    "dist",
    "node_modules",
    "secret.txt",
  ]);
  const plain = await s.inspect({
    env: local,
    path: draft("base", {
      ".gitignore": "dist/\nsecret.txt\n",
      "src/app.js": "app",
      "src/data/seed.json": "[]",
    }),
  });
  // 被排除的不计入文件数与大小（两边的内容一一对应）
  expect({ files: report.files, bytes: report.bytes }).toEqual({
    files: plain.files,
    bytes: plain.bytes,
  });
  await s.register({ env: local, path: withModules }, user);
  const dir = path.join(home, "apps", "mods");
  expect(readFileSync(path.join(dir, "src/app.js"), "utf8")).toBe("app");
  expect(existsSync(path.join(dir, "src/data/seed.json"))).toBe(true);
  for (const gone of [
    "node_modules",
    ".venv",
    "src/node_modules",
    "src/__pycache__",
    "data",
    "dist",
    "secret.txt",
  ])
    expect(existsSync(path.join(dir, gone)), gone).toBe(false);
  // 仓库里也没有被排除的东西；Server 的固定排除落在 .git/info/exclude 里
  const exclude = readFileSync(
    path.join(dir, ".git", "info", "exclude"),
    "utf8",
  );
  expect(exclude).toContain("/data/");
  expect(exclude).toContain("node_modules/");
  expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(
    "dist/\nsecret.txt\n",
  );
});

test("规则把声明文件排掉就不行：报错指出是哪条", async () => {
  const s = await make();
  const e = await problem(
    s.inspect({
      env: local,
      path: draft("noyaml-by-rule", { ".gitignore": "app.yaml\n" }),
    }),
  );
  expect(e.status).toBe(400);
  expect(e.message).toContain("excludes app.yaml");
});

test("缺 .gitignore：拒绝登记，并说怎么补", async () => {
  const s = await make();
  const dir = draft("noignore");
  rmSync(path.join(dir, ".gitignore"));
  const e = await problem(s.inspect({ env: local, path: dir }));
  expect(e.status).toBe(400);
  expect(e.code).toBe("bad_app");
  expect(e.message).toContain("The draft has no .gitignore");
  expect(e.message).toContain("an empty file says you checked");
  // 目录当 .gitignore 也不行
  rmSync(path.join(dir, ".gitignore"), { force: true });
  mkdirSync(path.join(dir, ".gitignore"));
  expect(
    (await problem(s.inspect({ env: local, path: dir }))).message,
  ).toContain("no .gitignore");
  expect(
    existsSync(path.join(home, "apps"))
      ? readdirSync(path.join(home, "apps"))
      : [],
  ).toEqual([]);
});

test("符号链接：被规则排除的不算问题，没排除的仍然拒绝", async () => {
  const s = await make();
  const excludedLink = draft("skip-link", { ".gitignore": "private-link\n" });
  symlinkSync("/etc/hostname", path.join(excludedLink, "private-link"));
  const report = await s.inspect({ env: local, path: excludedLink });
  expect(report.excluded).toEqual(["private-link"]);
  expect(
    (await s.register({ env: local, path: excludedLink }, user)).name,
  ).toBe("skip-link");
  const keptLink = draft("kept-link");
  symlinkSync("/etc/hostname", path.join(keptLink, "public/leak"));
  expect(
    (await problem(s.inspect({ env: local, path: keptLink }))).message,
  ).toContain("symbolic link");
});

test("重名拒绝（409）；ysHome 里已有同名的野目录也拒绝；非法名字 400", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("one") }, user);
  expect(
    (await problem(s.register({ env: local, path: draft("one") }, user)))
      .status,
  ).toBe(409);
  mkdirSync(path.join(home, "apps", "stray"), { recursive: true });
  const e = await problem(
    s.register({ env: local, path: draft("stray") }, user),
  );
  expect(e.status).toBe(409);
  expect(existsSync(path.join(home, "apps", "stray"))).toBe(true);
  const bad = draft("Bad_Name");
  expect(
    (await problem(s.register({ env: local, path: bad }, user))).status,
  ).toBe(400);
});

test("转发端口段用完：登记整体回滚，什么都不留", async () => {
  const range = await freeRange(1);
  const s = await make({ range });
  await s.register({ env: local, path: draft("first") }, user);
  const e = await problem(
    s.register({ env: local, path: draft("second") }, user),
  );
  expect(e.code).toBe("range_exhausted");
  expect(s.names()).toEqual(["first"]);
  expect(existsSync(path.join(home, "apps", "second"))).toBe(false);
});

test("分配端口避开转发占用的与 Server 自己的", async () => {
  const range = await freeRange(3);
  const s = await make({
    range,
    reserved: () => [range.from],
    serverPort: () => range.from + 1,
  });
  const view = await s.register({ env: local, path: draft("p") }, user);
  expect(view.localPort).toBe(range.from + 2);
});

test("agent 改应用：去抖提交，信息带来源会话；历史与回退", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("tech") }, user);
  const dir = path.join(home, "apps", "tech");
  writeFileSync(path.join(dir, "public/index.html"), "<h1>v2</h1>");
  s.touched("tech", "s9");
  s.touched("tech");
  await new Promise((r) => setTimeout(r, 120));
  const log = await s.history("tech");
  expect(log).toHaveLength(2);
  expect(parseSubject(log[0]?.subject ?? "").source).toEqual({
    kind: "agent",
    session: "s9",
  });
  // 用户在界面外改了（没经 ys）：看历史时被记成外部改动
  writeFileSync(path.join(dir, "public/index.html"), "<h1>v3</h1>");
  const withExternal = await s.history("tech");
  expect(parseSubject(withExternal[0]?.subject ?? "").source).toEqual({
    kind: "external",
  });
  // 回退到第一个提交
  const first = withExternal.at(-1);
  expect(await s.restoreTo("tech", first?.sha ?? "")).not.toBeNull();
  expect(readFileSync(path.join(dir, "public/index.html"), "utf8")).toBe(
    "<h1>tech</h1>",
  );
  expect(
    (
      await problem(
        Promise.resolve().then(() => s.restoreTo("tech", "deadbeef")),
      )
    ).status,
  ).toBe(400);
});

test("删除：监听关掉、记录与目录（含 data/）都没了；不存在 404", async () => {
  const s = await make();
  const view = await s.register(
    { env: local, path: draft("tech", { "data/x.json": "{}" }) },
    user,
  );
  await s.remove("tech");
  await expect(fetchApp(view.localPort)).rejects.toThrow();
  expect(s.names()).toEqual([]);
  expect(existsSync(path.join(home, "apps", "tech"))).toBe(false);
  expect((await problem(s.remove("tech"))).status).toBe(404);
  expect((await problem(s.get("tech"))).status).toBe(404);
});

test("重启后恢复：同一个端口重新监听；清掉登记留下的半成品", async () => {
  const s = await make();
  const view = await s.register({ env: local, path: draft("tech") }, user);
  mkdirSync(path.join(home, "apps", ".staging-dead"), { recursive: true });
  await s.stop();
  await expect(fetchApp(view.localPort)).rejects.toThrow();
  const again = await make({
    range: { from: view.localPort, to: view.localPort + 4 },
  });
  await again.restore();
  expect(await (await fetchApp(view.localPort)).text()).toBe("<h1>tech</h1>");
  expect((await again.get("tech")).listening).toBe(true);
  expect(existsSync(path.join(home, "apps", ".staging-dead"))).toBe(false);
});

test("详情与指纹：描述来自 APP.md 并随文件变；public 或 data 变了指纹就变；APP.md 坏了写进 problem", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("tech") }, user);
  const dir = path.join(home, "apps", "tech");
  const before = await s.get("tech");
  expect(before.rev).toMatch(/^\d+-\d+$/);
  expect((await s.list())[0]?.rev).toBeUndefined();
  await new Promise((r) => setTimeout(r, 15));
  mkdirSync(path.join(dir, "data"), { recursive: true });
  writeFileSync(path.join(dir, "data/new.json"), "{}");
  expect((await s.get("tech")).rev).not.toBe(before.rev);
  writeFileSync(path.join(dir, "APP.md"), appMd("tech", "新的描述"));
  expect(s.descriptions()).toEqual({ tech: "新的描述" });
  expect(s.readme("tech")).toContain("# tech");
  writeFileSync(path.join(dir, "APP.md"), "broken");
  const broken = await s.get("tech");
  expect(broken.problem).toContain("front matter");
  expect(s.descriptions()).toEqual({ tech: "" });
});

test("详情的问题：app.yaml 缺了写进 problem；描述只看 APP.md，不受 app.yaml 影响", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("tech") }, user);
  const dir = path.join(home, "apps", "tech");
  rmSync(path.join(dir, "app.yaml"));
  const view = await s.get("tech");
  expect(view.problem).toContain("app.yaml is missing");
  // 声明有问题时详情里的描述为空；状态映射只读 APP.md，不受 app.yaml 影响
  expect(view.description).toBe("");
  expect(s.descriptions()).toEqual({ tech: "每天汇总科技资讯" });
  // 类型对不上时一句说明：这台 Server 不跑 dynamic 应用
  writeFileSync(
    path.join(dir, "app.yaml"),
    "type: dynamic\ndynamic:\n  start: node x",
  );
  expect((await s.get("tech")).problem).toBe(
    "app.yaml says type dynamic, but the app is still static: this server does not run dynamic apps.",
  );
});

test("没有进程层时不支持 dynamic 应用", async () => {
  const s = await make();
  const d = draft("dyn", {
    "app.yaml": "type: dynamic\ndynamic:\n  start: node server.js",
  });
  const e = await problem(s.register({ env: local, path: d }, user));
  expect(e.code).toBe("unsupported");
});

// ---- app_create ----

/** 一个能跑起来的 dynamic 服务（空壳没有程序，这里在创建之后补上）。 */
const SERVER_JS = `
const http = require("node:http");
http.createServer((req, res) => res.end("hello from " + process.env.PORT)).listen(Number(process.env.PORT), "127.0.0.1");
setTimeout(() => process.exit(0), 60000).unref();
`;

async function withProcesses(): Promise<AppService> {
  const range = await freeRange(5);
  const supervisor = new ProcessSupervisor({
    launch: appLaunch({ home, reveal: () => null }),
    pickPort: freeLoopbackPort,
    logFile: (name) => path.join(home, "apps", name, "data", ".run.log"),
  });
  svc = new AppService({
    store: new AppStore(db),
    home,
    local,
    listen: createListen({ host: "127.0.0.1", allowCidrs: [] }),
    range,
    reserved: () => [],
    serverPort: () => null,
    authorize: () => true,
    proxy: createForwardHandler({
      env: (id) => (id === LOCAL_ENV_ID ? local : null),
      authorize: () => true,
    }),
    processes: supervisor,
    commitDelayMs: 30,
  });
  return svc;
}

test("create static：骨架到位、仓库有首个提交、立刻能访问占位页", async () => {
  const s = await make();
  const view = await s.create(
    { name: "news", description: "新闻汇总", type: "static" },
    agent,
  );
  expect(view).toMatchObject({
    name: "news",
    kind: "static",
    description: "新闻汇总",
    problem: null,
    listening: true,
    enabled: true,
    run: null,
  });
  const dir = path.join(home, "apps", "news");
  for (const rel of ["APP.md", "app.yaml", ".gitignore", "public/index.html"])
    expect(existsSync(path.join(dir, rel)), rel).toBe(true);
  expect(readFileSync(path.join(dir, "app.yaml"), "utf8")).toBe(
    "type: static\n",
  );
  expect(
    readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8"),
  ).toContain("/data/");
  const log = await s.history("news");
  expect(parseSubject(log[0]?.subject ?? "")).toEqual({
    source: { kind: "agent", session: "s1" },
    summary: "created",
  });
  const page = await (await fetchApp(view.localPort)).text();
  expect(page).toContain("<h1>news</h1>");
  expect(page).toContain("Not written yet");
});

test("create dynamic：enabled=false、不起进程；补上程序后启动照常工作", async () => {
  const s = await withProcesses();
  const view = await s.create(
    { name: "board", description: "看板", type: "dynamic" },
    agent,
  );
  expect(view).toMatchObject({ kind: "dynamic", enabled: false });
  expect(view.run?.phase).toBe("stopped");
  expect((await s.get("board")).enabled).toBe(false);
  // 空壳没起来：转发端口上是「没有在运行」的 503（不是「正在启动」）
  const off = await fetchApp(view.localPort);
  expect(off.status).toBe(503);
  expect(await off.text()).toBe("应用没有在运行");
  expect(off.headers.get("retry-after")).toBeNull();
  const dir = path.join(home, "apps", "board");
  expect(existsSync(path.join(dir, "public/index.html"))).toBe(false);

  // 补上程序（agent 会在应用目录里写），再启动
  writeFileSync(path.join(dir, "server.js"), SERVER_JS);
  await s.setRunning("board", true);
  let text = "";
  for (let i = 0; i < 100 && !text.includes("hello from"); i++) {
    text = await (await fetchApp(view.localPort)).text().catch(() => "");
    if (!text.includes("hello from"))
      await new Promise((r) => setTimeout(r, 50));
  }
  expect(text).toContain("hello from");
});

test("进程在 starting 时转发端口回「应用正在启动」（带 Retry-After），就绪后照常转发", async () => {
  const s = await withProcesses();
  const view = await s.create(
    { name: "slow", description: "慢启动", type: "dynamic" },
    user,
  );
  // 程序先睡一会儿才监听：就绪探测期间 phase 是 starting
  writeFileSync(
    path.join(home, "apps", "slow", "server.js"),
    [
      "const http = require('node:http');",
      "setTimeout(() => {",
      "  http.createServer((q, r) => r.end('up')).listen(Number(process.env.PORT), '127.0.0.1');",
      "}, 1200);",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  // 起进程不等就绪：start 返回时进程已 spawn
  void s.setRunning("slow", true);
  let early: Response | null = null;
  for (let i = 0; i < 100 && early === null; i++) {
    const run = (await s.get("slow")).run;
    if (run?.phase === "starting") early = await fetchApp(view.localPort);
    else await new Promise((r) => setTimeout(r, 20));
  }
  expect(early?.status).toBe(503);
  expect(early?.headers.get("retry-after")).toBe("2");
  expect(await early?.text()).toBe("应用正在启动");
  // 就绪之后转发通
  let text = "";
  for (let i = 0; i < 200 && text !== "up"; i++) {
    text = await (await fetchApp(view.localPort)).text().catch(() => "");
    if (text !== "up") await new Promise((r) => setTimeout(r, 50));
  }
  expect(text).toBe("up");
  expect((await s.get("slow")).run?.phase).toBe("running");
});

test("create 的检查：非法 name / 空描述 / 非法类型 / 重名 / 这台 Server 不跑 dynamic", async () => {
  const s = await make();
  const bad = async (declared: {
    name: string;
    description: string;
    type: "static" | "dynamic";
  }) => problem(s.create(declared, user));
  expect(
    (await bad({ name: "Bad_Name", description: "x", type: "static" })).status,
  ).toBe(400);
  expect(
    (await bad({ name: "ok", description: "   ", type: "static" })).message,
  ).toContain("description is required");
  expect(
    (await bad({ name: "ok", description: "x", type: "process" as never }))
      .message,
  ).toContain("static");
  expect(
    (await bad({ name: "ok", description: "x", type: "dynamic" })).code,
  ).toBe("unsupported");
  await s.create({ name: "taken", description: "x", type: "static" }, user);
  expect(
    (await bad({ name: "taken", description: "x", type: "static" })).status,
  ).toBe(409);
  // 失败都不留目录与记录
  expect(s.names()).toEqual(["taken"]);
  expect(readdirSync(path.join(home, "apps"))).toEqual(["taken"]);
});

test("create 失败回滚：端口用完时不留目录与记录", async () => {
  const range = await freeRange(1);
  const s = await make({ range });
  await s.create({ name: "first", description: "x", type: "static" }, user);
  const e = await problem(
    s.create({ name: "second", description: "x", type: "static" }, user),
  );
  expect(e.code).toBe("range_exhausted");
  expect(s.names()).toEqual(["first"]);
  expect(readdirSync(path.join(home, "apps"))).toEqual(["first"]);
});

test("create 之后：对账与重启恢复正常（dynamic 空壳不会被拉起）", async () => {
  const s = await withProcesses();
  await s.create({ name: "dyn", description: "x", type: "dynamic" }, agent);
  const shell = await s.create(
    { name: "shell", description: "x", type: "dynamic" },
    agent,
  );
  const stat = await s.create(
    { name: "page", description: "x", type: "static" },
    agent,
  );
  // app.yaml 被改成 static：对账跟上
  const dir = path.join(home, "apps", "dyn");
  writeFileSync(path.join(dir, "app.yaml"), STATIC_YAML);
  mkdirSync(path.join(dir, "public"), { recursive: true });
  writeFileSync(path.join(dir, "public", "index.html"), "<h1>dyn</h1>");
  await s.reconcile("dyn");
  expect((await s.get("dyn")).kind).toBe("static");
  // 重启恢复：static 立刻能访问，dynamic 的空壳仍然停着
  await s.stop();
  const again = await withProcesses();
  await again.restore();
  expect((await again.get("dyn")).listening).toBe(true);
  expect(
    await (await fetchApp((await again.get("dyn")).localPort)).text(),
  ).toBe("<h1>dyn</h1>");
  expect(await (await fetchApp(stat.localPort)).text()).toContain(
    "Not written yet",
  );
  const shellView = await again.get("shell");
  expect(shellView.enabled).toBe(false);
  expect(shellView.run?.phase).toBe("stopped");
  expect(await (await fetchApp(shell.localPort)).status).toBe(503);
});

// ---- 构建产物与状态（第 3b 批） ----

test("构建输出目录写进 .git/info/exclude：登记时按清单写，提交前按当前清单重写", async () => {
  const s = await make();
  const dir = draft("withbuild", {
    "app.yaml": [
      "type: static",
      "build:",
      "  command: echo build",
      "static:",
      "  output: dist",
    ].join("\n"),
  });
  rmSync(path.join(dir, "public"), { recursive: true });
  await s.register({ env: local, path: dir }, user);
  const excludeFile = path.join(
    home,
    "apps",
    "withbuild",
    ".git",
    "info",
    "exclude",
  );
  expect(readFileSync(excludeFile, "utf8")).toContain("/dist/");
  // 清单改了输出目录：下次提交前重写
  writeFileSync(
    path.join(home, "apps", "withbuild", "app.yaml"),
    [
      "type: static",
      "build:",
      "  command: echo build",
      "static:",
      "  output: out",
    ].join("\n"),
  );
  await s.commitNow("withbuild");
  const rewritten = readFileSync(excludeFile, "utf8");
  expect(rewritten).toContain("/out/");
  expect(rewritten).not.toContain("/dist/");
  // 没有 build 的 static 应用不排除页面目录
  const plain = await s.register({ env: local, path: draft("plain") }, user);
  expect(
    readFileSync(
      path.join(home, "apps", "plain", ".git", "info", "exclude"),
      "utf8",
    ),
  ).not.toContain("/public/");
  expect(plain.problem).toBeNull();
});

test("没有 build 时状态是 none、不会 pending；日志的两个来源都读得到", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("tech") }, user);
  const view = await s.get("tech");
  expect(view.status).toMatchObject({
    phase: "ready",
    build: { state: "none", at: null, error: null },
    health: null,
    entry: null,
    pending: false,
  });
  expect(s.logTail("tech", 1024, "build")).toBe("");
  expect(s.logTail("tech")).toBe("");
});

test("apply 一个 static 无 build 的应用：ok/ready，不构建", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("plain2") }, user);
  expect(await s.apply("plain2")).toEqual({
    status: "ok",
    phase: "ready",
    entry: null,
    built: false,
  });
});

test("apply 的清单坏了给 failed/manifest；页面不在给 failed/output", async () => {
  const s = await make();
  await s.register({ env: local, path: draft("broken2") }, user);
  writeFileSync(path.join(home, "apps", "broken2", "app.yaml"), "type: nope\n");
  const bad = await s.apply("broken2");
  expect(bad).toMatchObject({ status: "failed", stage: "manifest" });
  if (bad.status === "failed") expect(bad.error).toContain("type must be");
  writeFileSync(path.join(home, "apps", "broken2", "app.yaml"), STATIC_YAML);
  rmSync(path.join(home, "apps", "broken2", "public"), { recursive: true });
  const missing = await s.apply("broken2");
  expect(missing).toMatchObject({
    status: "failed",
    stage: "output",
    error: "public/index.html is missing",
  });
});

// ---- peek 与 .status.json（第 3c 批） ----

test("peek：static 直接读页面（状态恒 200、标题去空白截断）；页面不在返回 null", async () => {
  const s = await make();
  await s.register(
    {
      env: local,
      path: draft("peek", {
        "public/index.html":
          "<html><head><title>\n  科技  汇总 \n</title></head>",
      }),
    },
    user,
  );
  expect(await s.peek("peek")).toEqual({
    status: 200,
    title: "科技 汇总",
    bytes: readFileSync(path.join(home, "apps", "peek", "public", "index.html"))
      .length,
  });
  // 没有 title 的页面：title 为 null，照样能冒烟
  writeFileSync(
    path.join(home, "apps", "peek", "public", "index.html"),
    "<h1>hi</h1>",
  );
  expect(await s.peek("peek")).toEqual({
    status: 200,
    title: null,
    bytes: "<h1>hi</h1>".length,
  });
  // 长标题截到 120 字符
  writeFileSync(
    path.join(home, "apps", "peek", "public", "index.html"),
    `<title>${"x".repeat(200)}</title>`,
  );
  expect((await s.peek("peek"))?.title).toHaveLength(120);
  rmSync(path.join(home, "apps", "peek", "public"), { recursive: true });
  expect(await s.peek("peek")).toBeNull();
  expect((await problem(s.peek("ghost"))).status).toBe(404);
});

test("peek：dynamic 对进程端口发一次真 GET；没在运行返回 null", async () => {
  const s = await withProcesses();
  await s.create({ name: "dyn", description: "x", type: "dynamic" }, agent);
  // 空壳没起进程：端口也还没分配
  expect(await s.peek("dyn")).toBeNull();
  writeFileSync(
    path.join(home, "apps", "dyn", "server.js"),
    [
      "require('node:http').createServer((q, r) => {",
      "  r.setHeader('content-type', 'text/html');",
      "  r.end('<html><title>Board</title><p>hello</p>');",
      "}).listen(Number(process.env.PORT), '127.0.0.1');",
      "setTimeout(() => process.exit(0), 60000).unref();",
    ].join("\n"),
  );
  writeFileSync(
    path.join(home, "apps", "dyn", "app.yaml"),
    "type: dynamic\ndynamic:\n  start: node server.js\n",
  );
  await s.setRunning("dyn", true);
  expect(await s.peek("dyn")).toEqual({
    status: 200,
    title: "Board",
    bytes: Buffer.byteLength("<html><title>Board</title><p>hello</p>"),
  });
  await s.setRunning("dyn", false);
  expect(await s.peek("dyn")).toBeNull();
});

test("statusJson：字段齐全、pending 与详情一致；应用不存在 404", async () => {
  const s = await make();
  const dir = draft("stat", {
    "app.yaml": [
      "type: static",
      "build:",
      '  command: "mkdir -p public && echo built > public/index.html"',
    ].join("\n"),
  });
  await s.register({ env: local, path: dir }, user);
  await s.apply("stat");
  const detail = await s.get("stat");
  const file = JSON.parse(s.statusJson("stat")) as Record<string, unknown>;
  expect(Object.keys(file).sort()).toEqual([
    "build",
    "enabled",
    "entry",
    "health",
    "logs",
    "merging",
    "name",
    "pending",
    "phase",
    "problem",
    "run",
    "type",
    "updatedAt",
  ]);
  expect(file).toMatchObject({
    name: "stat",
    type: "static",
    enabled: true,
    problem: null,
    phase: "ready",
    entry: null,
    pending: false,
    run: null,
    merging: false,
    logs: { build: "data/.build.log", run: "data/.run.log" },
  });
  expect(file.build).toEqual(detail.status.build);
  expect(typeof file.updatedAt).toBe("string");
  // 改源码后 pending 跟上：与详情用的是同一个判断（data/ 与构建产物不算源码）
  mkdirSync(path.join(home, "apps", "stat", "src"), { recursive: true });
  writeFileSync(path.join(home, "apps", "stat", "src", "page.txt"), "x");
  expect(JSON.parse(s.statusJson("stat")).pending).toBe(true);
  expect((await s.get("stat")).status.pending).toBe(true);
  expect((await problem(s.get("ghost"))).status).toBe(404);
  expect(() => s.statusJson("ghost")).toThrow(/No app named "ghost"/);
});

test("dynamic 的 statusJson：phase / entry / health / run 都跟着进程走", async () => {
  const s = await withProcesses();
  await s.create({ name: "dyn", description: "x", type: "dynamic" }, agent);
  writeFileSync(
    path.join(home, "apps", "dyn", "server.js"),
    "require('node:http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');\nsetTimeout(() => process.exit(0), 60000).unref();",
  );
  writeFileSync(
    path.join(home, "apps", "dyn", "app.yaml"),
    "type: dynamic\ndynamic:\n  start: node server.js\nhealth:\n  path: /health\n",
  );
  const stopped = JSON.parse(s.statusJson("dyn")) as {
    phase: string;
    enabled: boolean;
    entry: unknown;
    health: { path: string };
    run: { phase: string };
  };
  expect(stopped.phase).toBe("stopped");
  expect(stopped.enabled).toBe(false);
  expect(stopped.entry).toBeNull();
  expect(stopped.health.path).toBe("/health");
  expect(stopped.run.phase).toBe("stopped");

  await s.setRunning("dyn", true);
  const running = JSON.parse(s.statusJson("dyn")) as {
    phase: string;
    entry: string;
    run: { phase: string; port: number };
  };
  expect(running.phase).toBe("healthy");
  expect(running.entry).toBe(`http://127.0.0.1:${running.run.port}`);
  await s.setRunning("dyn", false);
});
