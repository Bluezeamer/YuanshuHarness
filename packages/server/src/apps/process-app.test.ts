// dynamic 应用端到端：登记后监督器按 app.yaml 的 start 起真进程，经应用自己的转发端口访问到它（PORT 由监督器注入）；
// 停止后访问是 503；进程崩溃后被拉起；删除应用连进程一起停。用真的 node 子进程与真监听。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { AppService } from "./service.js";

let db: Db;
let home: string;
let work: string;
let svc: AppService | null = null;
const local = new LocalEnv();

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

beforeEach(() => {
  db = openDatabase(makeTmpDir("yuanshu-papp-db-"));
  home = makeTmpDir("yuanshu-papp-home-");
  work = makeTmpDir("yuanshu-papp-work-");
});
afterEach(async () => {
  await svc?.stop();
  svc = null;
  db.close();
});

// 一个只会回「你好 + APP_DATA + 秘密变量」的 node 服务；自带兜底定时器，万一没被停掉也会退出
const SERVER_JS = `
const http = require("node:http");
http.createServer((req, res) => {
  if (req.url === "/crash") { res.end("bye"); setTimeout(() => process.exit(3), 10); return; }
  res.end(JSON.stringify({ data: process.env.APP_DATA, key: process.env.NEWS_KEY, leak: process.env.YS_PAPP_LEAK ?? null }));
}).listen(Number(process.env.PORT), "127.0.0.1");
setTimeout(() => process.exit(0), 60000).unref();
`;

const appMd = (name: string) =>
  `---\nname: ${name}\ndescription: demo\n---\n\n# ${name}\n`;

function draft(name: string): string {
  const dir = path.join(work, `draft-${name}`);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "APP.md"), appMd(name));
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
      "  env:",
      "  - { name: NEWS_KEY, secret: news-key }",
    ].join("\n"),
  );
  writeFileSync(path.join(dir, ".gitignore"), "");
  writeFileSync(path.join(dir, "src", "server.js"), SERVER_JS);
  return dir;
}

async function build(): Promise<AppService> {
  const supervisor = new ProcessSupervisor({
    launch: appLaunch({
      home,
      reveal: (id) => (id === "news-key" ? "s3cret" : null),
    }),
    pickPort: freeLoopbackPort,
    logFile: (name) => path.join(home, "apps", name, "data", ".run.log"),
  });
  svc = new AppService({
    store: new AppStore(db),
    home,
    local,
    listen: createListen({ host: "127.0.0.1", allowCidrs: [] }),
    range: await freeRange(5),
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

const get = async (port: number, p = "/") => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`);
  return { status: res.status, text: await res.text() };
};

/** 期望失败，拿到那个 HttpError。 */
const rejects = async (job: Promise<unknown>): Promise<HttpError> =>
  job.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: HttpError) => e,
  );

async function until<T>(fn: () => Promise<T | null | false>): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out");
}

test("登记后起进程：经应用的转发端口访问得到；PORT、APP_DATA 与密码库变量到位，Server 的变量不继承", async () => {
  process.env.YS_PAPP_LEAK = "server-only";
  const s = await build();
  const app = await s.register(
    { env: local, path: draft("pl") },
    {
      by: "user",
    },
  );
  // 登记后的首次应用在后台跑：登记返回时还没起进程
  expect(app.run?.phase).toBe("stopped");
  const out = await until(async () => {
    const r = await get(app.localPort);
    return r.status === 200 ? r : null;
  });
  const body = JSON.parse(out.text);
  expect(body.key).toBe("s3cret");
  expect(body.data).toBe(path.join(home, "apps", "pl", "data"));
  expect(body.leak).toBeNull();
  delete process.env.YS_PAPP_LEAK;
});

test("停止后访问是 503、启动后又好了；崩溃的进程被拉起来", async () => {
  const s = await build();
  const app = await s.register(
    { env: local, path: draft("pl") },
    {
      by: "user",
    },
  );
  await until(async () => (await get(app.localPort)).status === 200);
  await s.setRunning("pl", false);
  expect((await get(app.localPort)).status).toBe(503);
  expect((await s.get("pl")).enabled).toBe(false);

  await s.setRunning("pl", true);
  await until(async () => (await get(app.localPort)).status === 200);
  const before = (await s.get("pl")).run?.pid;
  await get(app.localPort, "/crash");
  // 崩溃后退避 1 秒重启，换了新进程
  await until(async () => {
    const run = (await s.get("pl")).run;
    return run?.phase === "running" && run.pid !== before ? run : null;
  });
  await until(async () => (await get(app.localPort)).status === 200);
  expect(s.logTail("pl")).toBe("");
});

test("删除应用：进程一起停掉，端口不再有人应答", async () => {
  const s = await build();
  const app = await s.register(
    { env: local, path: draft("pl") },
    {
      by: "user",
    },
  );
  await until(async () => (await get(app.localPort)).status === 200);
  const pid = (await s.get("pl")).run?.pid as number;
  await s.remove("pl");
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(get(app.localPort)).rejects.toThrow();
});

const DYNAMIC_YAML = [
  "type: dynamic",
  "dynamic:",
  "  start: node server.js",
  "  cwd: src",
].join("\n");
const STATIC_YAML = "type: static\n";

test("app.yaml 的 type 改了，应用跟着换：static → dynamic 只换类型、apply 才起进程，dynamic → static 停进程，端口不变", async () => {
  const s = await build();
  const dir = draft("sw");
  // 先登记成 static：草稿里加页面，app.yaml 写 static
  mkdirSync(path.join(dir, "public"), { recursive: true });
  writeFileSync(path.join(dir, "public", "index.html"), "<h1>page</h1>");
  writeFileSync(path.join(dir, "app.yaml"), STATIC_YAML);
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  expect((await get(app.localPort)).text).toBe("<h1>page</h1>");

  // agent 把类型改成 dynamic（经 ys 写文件后会调 touched）
  const file = path.join(home, "apps", "sw", "app.yaml");
  writeFileSync(file, DYNAMIC_YAML);
  s.touched("sw");
  await until(async () => (await s.get("sw")).kind === "dynamic");
  // 换成 dynamic 不直接起进程（可能要先构建）：停着，等 apply
  const swapped = await s.get("sw");
  expect(swapped.run?.phase).toBe("stopped");
  expect(swapped.status.pending).toBe(true);
  expect((await s.apply("sw")).status).toBe("ok");
  const out = await until(async () => {
    const r = await get(app.localPort);
    return r.status === 200 && r.text.includes("data") ? r : null;
  });
  expect(JSON.parse(out.text).data).toBe(path.join(home, "apps", "sw", "data"));
  expect((await s.get("sw")).localPort).toBe(app.localPort);
  expect((await s.get("sw")).run?.phase).toBe("running");

  // 再改回 static：进程停了，同一个端口又回到文件托管
  const pid = (await s.get("sw")).run?.pid as number;
  writeFileSync(file, STATIC_YAML);
  const view = await s.get("sw");
  expect(view.kind).toBe("static");
  expect(view.problem).toBeNull();
  expect(view.run).toBeNull();
  expect(() => process.kill(pid, 0)).toThrow();
  expect((await get(app.localPort)).text).toBe("<h1>page</h1>");
});

test("换不了的类型原样留着并写明原因：改成 static 但没有 public/index.html", async () => {
  const s = await build();
  const app = await s.register(
    { env: local, path: draft("nb") },
    {
      by: "user",
    },
  );
  await until(async () => (await get(app.localPort)).status === 200);
  writeFileSync(path.join(home, "apps", "nb", "app.yaml"), STATIC_YAML);
  const view = await s.get("nb");
  expect(view.kind).toBe("dynamic");
  expect(view.problem).toContain("public/index.html is missing");
  expect(view.run?.phase).toBe("running");
  // 补上页面后再对账，就换过去了
  mkdirSync(path.join(home, "apps", "nb", "public"), { recursive: true });
  writeFileSync(
    path.join(home, "apps", "nb", "public", "index.html"),
    "<h1>ok</h1>",
  );
  await s.reconcile("nb");
  expect((await s.get("nb")).kind).toBe("static");
  expect((await get(app.localPort)).text).toBe("<h1>ok</h1>");
});

test("改成带 build 的 static：页面由构建产生，现在还没有也能换过去", async () => {
  const s = await build();
  const app = await s.register(
    { env: local, path: draft("bs") },
    { by: "user" },
  );
  await until(async () => (await get(app.localPort)).status === 200);
  writeFileSync(
    path.join(home, "apps", "bs", "app.yaml"),
    "type: static\nbuild:\n  command: npm run build\nstatic:\n  output: dist\n",
  );
  await s.reconcile("bs");
  const view = await s.get("bs");
  expect(view.kind).toBe("static");
  expect(view.problem).toBeNull();
  expect(view.run).toBeNull();
});

test("停机期间改了 type：重启恢复时先跟上再按新类型拉起", async () => {
  const s = await build();
  const dir = draft("rs");
  mkdirSync(path.join(dir, "public"), { recursive: true });
  writeFileSync(path.join(dir, "public", "index.html"), "<h1>p</h1>");
  writeFileSync(path.join(dir, "app.yaml"), STATIC_YAML);
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  await s.stop();
  writeFileSync(path.join(home, "apps", "rs", "app.yaml"), DYNAMIC_YAML);
  const s2 = await build();
  await s2.restore();
  const view = await s2.get("rs");
  expect(view.kind).toBe("dynamic");
  await until(async () => (await get(app.localPort)).text.includes("data"));
});

// 启动命令先睡一会儿才监听端口：health 有 path，期间转发端口回「应用正在启动」，就绪后 200。
const SLOW_JS = `
const http = require("node:http");
setTimeout(() => {
  http.createServer((req, res) => {
    res.end(req.url === "/health" ? "ok" : "body");
  }).listen(Number(process.env.PORT), "127.0.0.1");
}, 1200);
setTimeout(() => process.exit(0), 60000).unref();
`;

const slowDraft = (name: string, health: string): string => {
  const dir = draft(name);
  writeFileSync(path.join(dir, "src", "server.js"), SLOW_JS);
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
      "health:",
      `  path: /health`,
      `  timeout: ${health}`,
    ].join("\n"),
  );
  return dir;
};

test("health 有 path 且程序晚些才监听：期间回「应用正在启动」，就绪后 200", async () => {
  const s = await build();
  const app = await s.register(
    { env: local, path: slowDraft("slow", "30s") },
    { by: "user" },
  );
  // 登记返回时还没有进程：后台 apply 起来之后才进入 starting
  expect(app.run?.phase).toBe("stopped");
  const starting = await until(async () => {
    const run = (await s.get("slow")).run;
    return run?.phase === "starting" ? run : null;
  });
  expect(starting.port).not.toBeNull();
  const early = await get(app.localPort);
  expect(early.status).toBe(503);
  expect(early.text).toBe("应用正在启动");
  expect((await s.get("slow")).run?.phase).toBe("starting");
  // 就绪之后转发照常
  await until(async () => (await get(app.localPort)).status === 200);
  expect((await s.get("slow")).run?.phase).toBe("running");
  expect((await get(app.localPort, "/health")).text).toBe("ok");
});

test("始终不监听：health 超时后进入 backoff，error 说明 health 检查失败", async () => {
  const s = await build();
  // 1s 是清单允许的最短超时；程序从不监听端口
  const dir = draft("dead");
  writeFileSync(
    path.join(dir, "src", "server.js"),
    // 活着但不监听：等 health 超时把它杀掉
    "setInterval(() => {}, 1000);",
  );
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
      "health:",
      "  timeout: 1s",
    ].join("\n"),
  );
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  const run = await until(async () => {
    const r = (await s.get("dead")).run;
    return r?.phase === "backoff" ? r : null;
  });
  expect(run.failures).toBe(1);
  expect(run.error?.startsWith("health check failed: ")).toBe(true);
  expect(run.error).toContain("(waited 1s)");
  // 之前起的进程已经被杀掉了
  if (run.pid !== null)
    expect(() => process.kill(run.pid as number, 0)).toThrow();
  expect((await get(app.localPort)).status).toBe(503);
  // 别留在退避里反复重试：停掉它
  await s.setRunning("dead", false);
});

// ---- 构建、apply、状态（第 3b 批） ----

/** 在应用目录里就地改文件（模拟 agent 经 ys 改）。 */
const write = (name: string, rel: string, text: string): void => {
  const file = path.join(home, "apps", name, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** 把页面写进 dist/ 的构建命令；顺带打一行日志。 */
const PAGE_BUILD =
  'mkdir -p dist && printf "<h1>built</h1>" > dist/index.html && echo built-page';

/** 一个 static + build 应用的草稿：源码在 src/，页面由构建产生。 */
function buildDraft(name: string, command = PAGE_BUILD): string {
  const dir = draft(name);
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: static",
      "build:",
      `  command: ${JSON.stringify(command)}`,
      "static:",
      "  output: dist",
    ].join("\n"),
  );
  return dir;
}

test("static + build：apply 后 ok/ready，改源码后 pending，再 apply 才重建", async () => {
  const s = await build();
  const dir = buildDraft("sb");
  writeFileSync(path.join(dir, "src", "page.txt"), "one");
  const view = await s.register({ env: local, path: dir }, { by: "user" });
  await until(
    async () => (await get(view.localPort)).text === "<h1>built</h1>",
  );
  await until(async () => (await s.get("sb")).status.build.state === "ok");

  const detail = await s.get("sb");
  expect(detail.status.phase).toBe("ready");
  expect(detail.status.build.state).toBe("ok");
  expect(detail.status.build.at).not.toBeNull();
  expect(detail.status.pending).toBe(false);
  // 构建产生的东西都在：页面在 dist/，日志在 data/
  expect(existsSync(path.join(home, "apps", "sb", "dist", "index.html"))).toBe(
    true,
  );
  expect(
    readFileSync(path.join(home, "apps", "sb", "data", ".build.log"), "utf8"),
  ).toContain("built-page");

  // 改源码：还没应用
  write("sb", "src/page.txt", "two");
  expect((await s.get("sb")).status.pending).toBe(true);
  // 列表不算 pending（不遍历目录）
  const listed = (await s.list()).find((a) => a.name === "sb");
  expect(listed?.status.pending).toBeUndefined();

  const applied = await s.apply("sb");
  expect(applied).toMatchObject({ status: "ok", phase: "ready", built: true });
  expect((await s.get("sb")).status.pending).toBe(false);

  // 源码没变：再 apply 不重建
  const again = await s.apply("sb");
  expect(again).toMatchObject({ status: "ok", built: false });
});

test("static + build：构建失败留旧页面、状态标失败、日志有输出", async () => {
  const s = await build();
  // 第一次构建成功，第二次失败：靠源码里的标记决定
  const command =
    'if [ -f fail ]; then echo "boom from build"; exit 2; fi; mkdir -p dist && echo old > dist/index.html';
  const dir = buildDraft("sbf", command);
  await s.register({ env: local, path: dir }, { by: "user" });
  await until(async () => (await s.get("sbf")).status.build.state === "ok");
  const port = (await s.get("sbf")).localPort;
  expect(await (await get(port)).text).toBe("old\n");

  write("sbf", "fail", "1");
  const verdict = await s.apply("sbf");
  expect(verdict).toMatchObject({
    status: "failed",
    stage: "build",
    error: "build exited with code 2",
  });
  if (verdict.status === "failed")
    expect(verdict.logTail).toContain("boom from build");
  // 旧页面还在，阶段照运行情况给，失败只体现在 build.state
  expect((await get(port)).text).toBe("old\n");
  const detail = await s.get("sbf");
  expect(detail.status.phase).toBe("ready");
  expect(detail.status.build.state).toBe("failed");
  expect(detail.status.build.error).toBe("build exited with code 2");
  expect(s.logTail("sbf", 4096, "build")).toContain("boom from build");
});

test("restartProcess 对 static + build 触发重建；对 static 无 build 是 400", async () => {
  const s = await build();
  await s.register({ env: local, path: buildDraft("rb") }, { by: "user" });
  await until(async () => (await s.get("rb")).status.build.state === "ok");
  // 指纹没变：重启不真构建
  await s.restartProcess("rb");
  const unchanged = await s.apply("rb");
  expect(unchanged).toMatchObject({ status: "ok", built: false });
  // 改源码后重启就是重建
  write("rb", "src/page.txt", "changed");
  await s.restartProcess("rb");
  expect((await s.get("rb")).status.build.state).toBe("ok");
  expect((await s.get("rb")).status.pending).toBe(false);

  await s.create(
    { name: "plain", description: "x", type: "static" },
    {
      by: "user",
    },
  );
  const e = await rejects(s.restartProcess("plain"));
  expect(e.status).toBe(400);
  expect(e.message).toBe(
    "Only apps with a build or a program can be restarted.",
  );
});

test("dynamic + build + health：构建装依赖后启动，转发表访问与健康都通", async () => {
  const s = await build();
  const dir = draft("db");
  // 程序 require 一个只有构建才会产出的包
  writeFileSync(
    path.join(dir, "src", "server.js"),
    [
      "const http = require('node:http');",
      "const dep = require('fakepkg');",
      "http.createServer((req, res) => {",
      "  res.end(req.url === '/health' ? 'ok' : dep.word);",
      "}).listen(Number(process.env.PORT), '127.0.0.1');",
      "setTimeout(() => process.exit(0), 60000).unref();",
    ].join("\n"),
  );
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "build:",
      "  command: |",
      "    mkdir -p src/node_modules/fakepkg",
      "    echo 'module.exports = { word: \"hello\" };' > src/node_modules/fakepkg/index.js",
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
      "health:",
      "  path: /health",
      "  timeout: 15s",
    ].join("\n"),
  );
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  // 登记后的首次应用在后台：先构建再起进程
  await until(async () => (await get(app.localPort)).status === 200);
  const detail = await s.get("db");
  expect(detail.status.phase).toBe("healthy");
  expect(detail.status.build.state).toBe("ok");
  expect(detail.status.entry).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(detail.status.health).toMatchObject({ path: "/health" });
  expect(await (await get(app.localPort)).text).toBe("hello");
});

test("刚就绪就探一轮：健康检查结论不必等下一个周期", async () => {
  const s = await build();
  await s.restore();
  const app = await s.register(
    { env: local, path: draft("hk") },
    { by: "user" },
  );
  await until(async () => (await get(app.localPort)).status === 200);
  await until(async () => (await s.get("hk")).status.health?.state === "ok");
});

test("dynamic + build：health 不通是 failed/start，进程照监督器退避", async () => {
  const s = await build();
  const dir = draft("dh");
  // 活着但不监听：health 超时算启动失败
  writeFileSync(
    path.join(dir, "src", "server.js"),
    "setInterval(() => {}, 1000);",
  );
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "build:",
      '  command: "echo deps-installed"',
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
      "health:",
      "  timeout: 1s",
    ].join("\n"),
  );
  const view = await s.register({ env: local, path: dir }, { by: "user" });
  // 等后台的首次应用把构建跑完，再问一次结论（build 已在 .build.json 里）
  await until(async () => (await s.get("dh")).status.build.state === "ok");
  const verdict = await s.apply("dh");
  expect(verdict.status).toBe("failed");
  if (verdict.status === "failed") {
    expect(verdict.stage).toBe("start");
    expect(verdict.error).toContain("health check failed");
  }
  // 构建的输出在构建日志里，进程日志里没有
  expect(s.logTail("dh", 4096, "build")).toContain("deps-installed");
  const detail = await s.get("dh");
  expect(detail.status.phase).toBe("backoff");
  expect((await get(view.localPort)).status).toBe(503);
  await s.setRunning("dh", false);
});

test("构建失败不停旧进程（dynamic）", async () => {
  const s = await build();
  const dir = draft("keep");
  writeFileSync(path.join(dir, "src", "server.js"), SERVER_JS);
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "build:",
      '  command: "if [ -f fail ]; then exit 7; fi; echo fine"',
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
    ].join("\n"),
  );
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  await until(async () => (await get(app.localPort)).status === 200);
  const pid = (await s.get("keep")).run?.pid as number;
  write("keep", "fail", "1");
  const verdict = await s.apply("keep");
  expect(verdict).toMatchObject({ status: "failed", stage: "build" });
  // 旧进程还在、还能访问
  expect((await s.get("keep")).run?.pid).toBe(pid);
  expect(() => process.kill(pid, 0)).not.toThrow();
  expect((await get(app.localPort)).status).toBe(200);
  expect((await s.get("keep")).status.phase).toBe("healthy");
});

test("register 后台 apply 起 dynamic；create 的空壳不被 apply 起", async () => {
  const s = await build();
  const app = await s.register(
    { env: local, path: draft("bg") },
    { by: "user" },
  );
  expect(app.run?.phase).toBe("stopped");
  await until(async () => (await get(app.localPort)).status === 200);
  expect((await s.get("bg")).run?.phase).toBe("running");

  const shell = await s.create(
    { name: "hollow", description: "空壳", type: "dynamic" },
    { by: "user" },
  );
  // 空壳没有程序：等一会儿也不该起进程，转发端口仍是「没有在运行」
  await new Promise((r) => setTimeout(r, 200));
  expect((await s.get("hollow")).enabled).toBe(false);
  expect((await s.get("hollow")).run?.phase).toBe("stopped");
  expect((await get(shell.localPort)).status).toBe(503);
});

test("restore 不阻塞：构建很慢也立刻返回，随后状态变 healthy", async () => {
  const s = await build();
  const dir = draft("slowr");
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "build:",
      '  command: "sleep 1; echo built"',
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
    ].join("\n"),
  );
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  await until(async () => (await get(app.localPort)).status === 200);
  await s.stop();
  // 停机期间源码又变了：恢复时要真重建（1 秒），restore 不能等它
  write("slowr", "src/touched.txt", "changed");

  const again = await build();
  const started = Date.now();
  await again.restore();
  // restore 只排进后台：构建要 1 秒，这里必须远快于它
  expect(Date.now() - started).toBeLessThan(800);
  await until(async () => (await get(app.localPort)).status === 200);
  expect((await again.get("slowr")).status.phase).toBe("healthy");
});

test("applyWithin：预算用完给 unfinished，apply 继续跑完", async () => {
  const s = await build();
  const dir = draft("slowbuild");
  writeFileSync(path.join(dir, "src", "server.js"), SERVER_JS);
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: dynamic",
      "build:",
      '  command: "sleep 1; echo built"',
      "dynamic:",
      "  start: node server.js",
      "  cwd: src",
    ].join("\n"),
  );
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  // 后台 apply 已经在跑（或即将跑）：重启会返回同一个在飞的 apply
  const flying = s.restartProcess("slowbuild");
  const verdict = await s.applyWithin("slowbuild", 100, { force: true });
  expect(verdict.status).toBe("unfinished");
  if (verdict.status === "unfinished") expect(verdict.stage).toBe("build");
  // 同一个应用在飞的 apply 是同一个 promise：不排第二个
  expect(s.apply("slowbuild")).toBe(s.apply("slowbuild"));
  await flying;
  await until(async () => (await get(app.localPort)).status === 200);
  const detail = await s.get("slowbuild");
  expect(detail.status.phase).toBe("healthy");
  expect(detail.status.build.state).toBe("ok");
});

test("删除应用时在飞的构建被取消，不留残留进程", async () => {
  const s = await build();
  const dir = draft("gone");
  writeFileSync(
    path.join(dir, "app.yaml"),
    [
      "type: static",
      "build:",
      '  command: "sleep 5; echo never"',
      "static:",
      "  output: dist",
    ].join("\n"),
  );
  await s.register({ env: local, path: dir }, { by: "user" });
  await until(
    async () => (await s.get("gone")).status.build.state === "building",
  );
  const flying = s.apply("gone");
  const started = Date.now();
  await s.remove("gone");
  // 被取消的 apply 不会挂着：构建被杀（命令要睡 5 秒），结论是 failed
  const verdict = await flying;
  expect(Date.now() - started).toBeLessThan(2000);
  expect(verdict).toMatchObject({
    status: "failed",
    stage: "manifest",
    error: "The app was deleted",
  });
  expect(s.names()).toEqual([]);
});

test("setRunning 起不来时抛 app_failed 409；停止照常", async () => {
  const s = await build();
  const dir = draft("broken");
  writeFileSync(path.join(dir, "src", "server.js"), "process.exit(4);");
  const view = await s.register({ env: local, path: dir }, { by: "user" });
  // 后台的首次应用会失败并落到 failed/start；这里换个已停止的起点重试
  await until(async () => (await s.get("broken")).enabled);
  await s.setRunning("broken", false);
  expect((await s.get("broken")).enabled).toBe(false);
  const e = await rejects(s.setRunning("broken", true));
  expect(e.status).toBe(409);
  expect(e.code).toBe("app_failed");
  expect(e.message.startsWith("start: ")).toBe(true);
  expect((await s.get("broken")).enabled).toBe(true);
  expect((await get(view.localPort)).status).toBe(503);
  await s.setRunning("broken", false);
});

// ---- app_restart 的等价路径（第 3c 批）：改代码 → applyWithin(force) → 新代码生效 ----

test("改代码后 applyWithin(force) 给 ok/healthy，新代码生效，peek 冒烟到新页面", async () => {
  const s = await build();
  const dir = draft("rstart");
  writeFileSync(path.join(dir, "src", "server.js"), SERVER_JS);
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  await until(async () => (await get(app.localPort)).status === 200);
  const before = (await s.get("rstart")).run?.pid as number;

  // agent 经 ys 改了程序（app_restart 会带 force，不等指纹）
  write("rstart", "src/server.js", SERVER_JS.replace("json", "text"));
  const verdict = await s.applyWithin("rstart", 120_000, {
    enable: true,
    force: true,
  });
  expect(verdict).toMatchObject({
    status: "ok",
    phase: "healthy",
    built: false,
  });
  if (verdict.status === "ok")
    expect(verdict.entry).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  // 换了新进程，访问到的是新代码（text/plain 而不是 json）
  expect((await s.get("rstart")).run?.pid).not.toBe(before);
  await until(async () => (await get(app.localPort)).status === 200);
  // peek 直接问进程：状态与大小都给得出来（这个程序没有 title）
  const peek = await s.peek("rstart");
  expect(peek?.status).toBe(200);
  expect(peek?.title).toBeNull();
  expect(peek?.bytes).toBeGreaterThan(0);
  // 状态文件也反映出来了
  expect(JSON.parse(s.statusJson("rstart")).phase).toBe("healthy");
  await s.setRunning("rstart", false);
});

test("static + build：改源码后 applyWithin(force) 真重建，页面换成新的", async () => {
  const s = await build();
  const dir = buildDraft("rb2");
  writeFileSync(path.join(dir, "src", "page.txt"), "one");
  const app = await s.register({ env: local, path: dir }, { by: "user" });
  await until(async () => (await get(app.localPort)).text === "<h1>built</h1>");
  // 让构建产出跟随源码
  write(
    "rb2",
    "app.yaml",
    [
      "type: static",
      "build:",
      '  command: "mkdir -p dist && cat src/page.txt > dist/index.html"',
      "static:",
      "  output: dist",
    ].join("\n"),
  );
  write("rb2", "src/page.txt", "<h1>v2</h1>");
  const verdict = await s.applyWithin("rb2", 120_000, { force: true });
  expect(verdict).toMatchObject({ status: "ok", phase: "ready", built: true });
  expect((await get(app.localPort)).text).toBe("<h1>v2</h1>");
  expect((await s.peek("rb2"))?.bytes).toBe("<h1>v2</h1>".length);
});
