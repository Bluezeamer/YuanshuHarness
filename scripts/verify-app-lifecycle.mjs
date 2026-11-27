// 内部应用的真机检查：起真实 Server（临时数据目录）+ 假模型 + 无头 Chromium。
//  1) 登记前的检查：草稿没有 .gitignore → 拒绝，什么都不留
//  2) 登记 static：agent 写 app.yaml / APP.md / .gitignore 与页面，调 app_register（完全允许档不弹卡片）→ 应用出现，转发端口上能打开页面；
//     草稿里的 data/ 与 .gitignore 列出的目录没有带过去，应用目录是自己的 git 仓库
//  3) 登记后的会话经 ys 的 /apps/<名>/ 改页面（已有授权）→ 去抖后应用仓库里多一个 agent 来源的提交，页面立刻是新的
//  4) 任务挂靠：脚本任务挂在应用上，缺省在应用目录里跑、带 APP_DATA；写进 data/ 的文件页面立刻读得到
//  5) 界面：应用页列出应用、概览渲染 APP.md、历史有两条、访问页签写着地址；「在工作区里打开」开出应用标签（iframe 里是应用页面）
//  6) dynamic 应用：登记带 build 与 health，工具结果直接给出首次结论；构建在 Server 上「装」依赖（草稿里的 node_modules 不带过去）；
//     经转发端口访问到它；agent 读 .status.json；改代码后 app_restart 重新构建并生效；
//     构建失败时旧进程照旧在跑（状态 healthy + 构建失败，界面写明）；修好之后恢复；REST 停止后 503、启动后又好了
//  7) app_create：static 骨架立即可访问；dynamic 骨架不启动，agent 写好程序与 app.yaml 后 app_restart 才起来
//  8) 换类型：agent 经 ys 改 app.yaml 的 type，应用跟着换（dynamic → static 停进程），端口不变，再换回并 app_restart
//  9) 删除：挂着任务要先说怎么处理（409），取消挂靠并暂停后应用没了，转发端口不再应答；agent 用 app_delete 删 dynamic 应用
// 手机页（/m/apps）、推送与进程的崩溃重启由单测与集成测试覆盖，这里不验。
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-app-lifecycle.mjs [--shots 目录]
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "./lib/fake-model.mjs";
import { chromium } from "./lib/playwright.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const shotsArg = process.argv.indexOf("--shots");
const SHOTS = shotsArg > 0 ? resolve(process.argv[shotsArg + 1]) : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`,
  );
};

mkdirSync(join(root, "tmp"), { recursive: true });
const base = mkdtempSync(join(root, "tmp", "apps-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
// 临时 HOME：Server 读 <HOME>/.pi/agent，ysHome 是 <HOME>/.ys，不碰真实的配置
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
const dataDir = join(base, "data");
const appDir = (name) => join(home, ".ys", "apps", name);

const appMd = (name, description) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n数据由任务写入 data/。\n`;
const GITIGNORE = "dist/\n.cache/\n";

// dynamic 应用：构建在 Server 上「装」依赖（造一个只有 index.json 的假包），不指望登记时从草稿带过去
const readerYaml = (build) =>
  `type: dynamic\nbuild:\n  command: ${build}\ndynamic:\n  start: node server.js\n  cwd: src\nhealth:\n  path: /health\n  timeout: 20s\n`;
const BUILD_OK =
  '"echo building-reader && mkdir -p src/node_modules/dep && echo 42 > src/node_modules/dep/index.json"';
const BUILD_BAD = '"echo boom-in-build >&2; exit 3"';
const serverJs = (version) => `const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
console.log("reader listening on", process.env.PORT);
const poisoned = fs.existsSync(path.join(__dirname, "node_modules", "poison"));
http.createServer((req, res) => res.end("hello-from-process ${version} " + (process.env.APP_DATA ? "with-data" : "no-data") + " dep-" + require("dep") + (poisoned ? " poisoned" : " clean"))).listen(Number(process.env.PORT), "127.0.0.1");
setTimeout(() => process.exit(0), 180000).unref();
`;
const BLANK_JS = `require("node:http").createServer((req, res) => res.end("BLANK-UP")).listen(Number(process.env.PORT), "127.0.0.1");
setTimeout(() => process.exit(0), 180000).unref();
`;

const draft = (name) => `${work}/draft-${name}`;
const write = (path, content, host) => ({
  name: "write",
  args: { ...(host ? { host } : {}), path, content },
});
const ys = (path, content) => write(path, content, "ys");
const fake = await startFakeModel(
  [
    // 1) 没有 .gitignore 的草稿：登记被拒
    {
      tools: [
        write(`${draft("nogit")}/app.yaml`, "type: static\n"),
        write(
          `${draft("nogit")}/APP.md`,
          appMd("nogit", "没有 gitignore 的草稿"),
        ),
        write(`${draft("nogit")}/public/index.html`, "<h1>NOGIT</h1>"),
      ],
    },
    { tools: [{ name: "app_register", args: { path: draft("nogit") } }] },
    { text: "登记被拒。MARK-NOGIT" },
    // 2) 登记 static 应用：声明读自目录；data/ 与 .gitignore 里列的不带过去
    {
      tools: [
        write(`${draft("tech")}/app.yaml`, "type: static\n"),
        write(`${draft("tech")}/APP.md`, appMd("tech", "科技资讯页")),
        write(`${draft("tech")}/.gitignore`, GITIGNORE),
        write(
          `${draft("tech")}/public/index.html`,
          "<!doctype html><title>tech</title><h1>HELLO-TECH-V1</h1>",
        ),
        write(`${draft("tech")}/data/seed.json`, '{"n":1}'),
        write(`${draft("tech")}/.cache/junk.txt`, "junk"),
      ],
    },
    { tools: [{ name: "app_register", args: { path: draft("tech") } }] },
    { text: "已登记。MARK-REGISTERED" },
    // 3) 登记后经 ys 改页面（登记它的会话已有授权，不弹卡片）
    {
      tools: [
        ys(
          "/apps/tech/public/index.html",
          "<!doctype html><title>tech</title><h1>HELLO-TECH-V2</h1>",
        ),
      ],
    },
    { text: "已改。MARK-EDITED" },
    // 6) 登记 dynamic 应用：build + health；草稿里留着的依赖目录不会被带过去
    {
      tools: [
        write(`${draft("reader")}/app.yaml`, readerYaml(BUILD_OK)),
        write(
          `${draft("reader")}/APP.md`,
          appMd("reader", "带后台程序的阅读清单"),
        ),
        write(`${draft("reader")}/.gitignore`, GITIGNORE),
        write(
          `${draft("reader")}/src/node_modules/poison/index.js`,
          "module.exports = 1;",
        ),
        write(`${draft("reader")}/src/server.js`, serverJs("V1")),
      ],
    },
    { tools: [{ name: "app_register", args: { path: draft("reader") } }] },
    { text: "已登记。MARK-READER" },
    // agent 读合成的状态文件
    {
      tools: [
        {
          name: "read",
          args: { host: "ys", path: "/apps/reader/.status.json" },
        },
      ],
    },
    { text: "看过状态。MARK-STATUS" },
    // 改代码后 app_restart：源码变了，重新构建并生效
    { tools: [ys("/apps/reader/src/server.js", serverJs("V2"))] },
    { tools: [{ name: "app_restart", args: { name: "reader" } }] },
    { text: "已重启。MARK-V2" },
    // 构建坏了：旧进程不受影响，工具结果写明失败阶段与日志
    { tools: [ys("/apps/reader/app.yaml", readerYaml(BUILD_BAD))] },
    { tools: [{ name: "app_restart", args: { name: "reader" } }] },
    { text: "构建失败。MARK-BROKEN" },
    { tools: [ys("/apps/reader/app.yaml", readerYaml(BUILD_OK))] },
    { tools: [{ name: "app_restart", args: { name: "reader" } }] },
    { text: "已修好。MARK-FIXED" },
    // 7) app_create：static 骨架立即可访问；dynamic 骨架不启动，写好程序后 app_restart
    {
      tools: [
        {
          name: "app_create",
          args: { name: "note", description: "笔记页", type: "static" },
        },
      ],
    },
    { text: "已创建 note。MARK-NOTE" },
    {
      tools: [
        {
          name: "app_create",
          args: { name: "blank", description: "空壳程序", type: "dynamic" },
        },
      ],
    },
    { text: "已创建 blank。MARK-BLANK" },
    {
      tools: [
        ys("/apps/blank/server.js", BLANK_JS),
        ys(
          "/apps/blank/app.yaml",
          "type: dynamic\ndynamic:\n  start: node server.js\n",
        ),
      ],
    },
    { tools: [{ name: "app_restart", args: { name: "blank" } }] },
    { text: "blank 起来了。MARK-BLANK-UP" },
    // 8) 换类型：dynamic → static（补页面、app.yaml 改 type），再改回 dynamic 并 app_restart
    {
      tools: [
        ys(
          "/apps/reader/public/index.html",
          "<!doctype html><h1>READER-STATIC</h1>",
        ),
        ys("/apps/reader/app.yaml", "type: static\n"),
      ],
    },
    { text: "已改成 static。MARK-TO-STATIC" },
    { tools: [ys("/apps/reader/app.yaml", readerYaml(BUILD_OK))] },
    { tools: [{ name: "app_restart", args: { name: "reader" } }] },
    { text: "已改回 dynamic。MARK-TO-DYNAMIC" },
    // agent 删除应用（完全允许档不弹卡片）
    { tools: [{ name: "app_delete", args: { name: "reader" } }] },
    { text: "已删除。MARK-DELETED" },
  ],
  { delay: 0 },
);

// 模型最近一次收到的工具结果。同一轮里的工具并行执行：写文件与 app_restart 要分成两轮，否则 restart 会读到旧文件
const lastToolResult = () => {
  const msgs = fake.requests.filter((r) => r.main).at(-1)?.body.messages ?? [];
  const m = [...msgs].reverse().find((x) => x.role === "tool");
  return typeof m?.content === "string"
    ? m.content
    : JSON.stringify(m?.content ?? "");
};

const port = 18500 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const fwdFrom = 25000 + Math.floor(Math.random() * 500);
const proc = spawn(
  "node",
  [
    join(root, "packages/server/dist/bin.js"),
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--data-dir",
    dataDir,
    "--forward-ports",
    `${fwdFrom}-${fwdFrom + 9}`,
  ],
  { stdio: "ignore", cwd: work, env: { ...process.env, HOME: home } },
);
const call = async (method, path, body) => {
  const r = await fetch(`${origin}/api/v1${path}`, {
    method,
    // 没有请求体就不带 content-type（带了而体为空，Fastify 回 400）
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const api = async (method, path, body) => (await call(method, path, body)).body;
const open = async (appPort, path = "/") => {
  const r = await fetch(`http://127.0.0.1:${appPort}${path}`);
  return { status: r.status, text: await r.text() };
};
const getApp = async (name) => (await call("GET", `/apps/${name}`)).body;
async function until(fn, what, tries = 100) {
  for (let i = 0; i < tries; i++) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`等不到：${what}`);
}

const problems = [];

async function main() {
  let up = false;
  for (let i = 0; i < 600 && !up; i++) {
    try {
      up = (await fetch(`${origin}/healthz`)).ok;
    } catch {}
    if (!up) await sleep(100);
  }
  if (!up) throw new Error("Server 60 秒内没有起来（机器负载高时启动会很慢）");
  const registered = await api("POST", "/providers", {
    name: "假模型",
    slug: "fake",
    api: "openai-completions",
    baseUrl: fake.baseUrl,
    apiKey: "x",
    models: [
      {
        id: "fake",
        name: "fake",
        reasoning: true,
        levels: ["off", "low", "high"],
        input: ["text"],
        ctx: 64000,
        out: 4096,
        source: "manual",
      },
    ],
  });
  if (registered?.error)
    throw new Error(`注册假模型失败：${JSON.stringify(registered)}`);
  await api("PUT", "/defaults", { permissionTier: "full" });

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1600, height: 900 } })
    ).newPage();
    page.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    page.on("console", (m) => {
      if (m.type() === "error" && !m.text().includes("Failed to load resource"))
        problems.push(`console.error ${m.text().slice(0, 140)}`);
    });
    const shot = (n) =>
      SHOTS ? page.screenshot({ path: join(SHOTS, `${n}.png`) }) : null;

    await page.goto(origin);
    await page.getByRole("button", { name: "新建工作区" }).first().click();
    await page.getByLabel("目录路径").fill(work);
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await sleep(500);
    const box = page.locator("textarea").first();
    const say = async (text, mark) => {
      await box.fill(text);
      await box.press("Enter");
      await page.getByText(mark).waitFor({ timeout: 90000 });
      await sleep(300);
    };

    // 1) 没有 .gitignore：被拒，什么都不留
    await say("把 nogit 做成应用", "MARK-NOGIT");
    check(
      "草稿没有 .gitignore：登记被拒、说明里点名 .gitignore、没有留下应用与目录",
      /\.gitignore/.test(lastToolResult()) &&
        (await api("GET", "/apps")).apps.length === 0 &&
        !existsSync(appDir("nogit")),
      lastToolResult().slice(0, 120),
    );

    // 2) 登记 static 应用
    await say("把资讯页做成应用", "MARK-REGISTERED");
    const listed = (await api("GET", "/apps")).apps;
    const tech = listed.find((a) => a.name === "tech");
    check(
      "app_register：应用出现，类型 static、在监听、登记人是这个会话、端口在转发段内",
      listed.length === 1 &&
        tech?.kind === "static" &&
        tech.listening === true &&
        tech.origin?.by === "agent" &&
        tech.localPort >= fwdFrom &&
        tech.localPort <= fwdFrom + 9,
      JSON.stringify(tech),
    );
    check(
      "登记结果直接给出首次结论（static：在线）",
      /App "tech" is ready/.test(lastToolResult()),
      lastToolResult().slice(0, 160),
    );
    const home1 = await open(tech.localPort);
    const seed = await open(tech.localPort, "/data/seed.json");
    check(
      "转发端口上能打开页面；草稿里的 data/ 没有带过去",
      home1.status === 200 &&
        home1.text.includes("HELLO-TECH-V1") &&
        seed.status === 404,
      `${home1.status} / ${seed.status}`,
    );
    check(
      "应用目录是自己的 git 仓库；.gitignore 列出的目录没带过去；Server 的固定排除写进了 .git/info/exclude",
      existsSync(join(appDir("tech"), "app.yaml")) &&
        existsSync(join(appDir("tech"), ".gitignore")) &&
        existsSync(join(appDir("tech"), ".git")) &&
        !existsSync(join(appDir("tech"), ".cache")) &&
        readFileSync(
          join(appDir("tech"), ".git", "info", "exclude"),
          "utf8",
        ).includes("node_modules/"),
    );

    // 3) 经 ys 改页面：有授权、页面立刻是新的、历史里记下 agent 来源
    await say("标题改成 V2", "MARK-EDITED");
    const home2 = await open(tech.localPort);
    check(
      "经 ys 的 /apps/tech/ 改页面：不弹卡片，页面立刻是新的",
      home2.text.includes("HELLO-TECH-V2"),
      home2.text.slice(0, 80),
    );
    const history = await until(async () => {
      const h = (await api("GET", "/apps/tech/history")).commits;
      return h.length >= 2 ? h : null;
    }, "去抖后的 agent 提交");
    check(
      "历史：最新一条是 agent 来源，第一条是登记",
      history[0].source.kind === "agent" &&
        history.at(-1).summary === "registered",
      JSON.stringify(history.map((c) => c.source.kind)),
    );

    // 4) 任务挂靠：缺省在应用目录里跑、带 APP_DATA
    const task = await call("POST", "/tasks", {
      kind: "script",
      name: "refresh",
      app: "tech",
      schedule: { cron: "0 3 * * *", timezone: "UTC" },
      spec: {
        host: "local",
        command:
          'pwd > "$APP_DATA/where.txt"; echo \'{"n":2}\' > "$APP_DATA/out.json"',
      },
    });
    check(
      "脚本任务挂在应用上创建成功",
      task.status === 201 && task.body.app === "tech",
      JSON.stringify(task.body),
    );
    const wake = await call("POST", "/tasks", {
      kind: "wake",
      name: "wake-app",
      app: "tech",
      schedule: { cron: "0 3 * * *", timezone: "UTC" },
      spec: { targetSessionId: tech.origin.sessionId, prompt: "p" },
    });
    check(
      "唤醒任务不能挂应用：400",
      wake.status === 400 && /app/i.test(String(wake.body?.message)),
      String(wake.body?.message),
    );
    const started = await call("POST", `/tasks/${task.body.id}/run`);
    const out = await until(async () => {
      const r = await open(tech.localPort, "/data/out.json");
      return r.status === 200 ? r : null;
    }, "任务写进 data/ 的文件");
    check(
      "任务运行：写进 $APP_DATA 的文件页面立刻读得到；缺省目录是应用目录",
      started.status === 201 &&
        out.text.includes('"n":2') &&
        readFileSync(
          join(appDir("tech"), "data", "where.txt"),
          "utf8",
        ).trim() === appDir("tech"),
    );

    // 5) 界面
    await page.goto(`${origin}/apps/apps`);
    await page.getByRole("article", { name: "tech 详情" }).waitFor();
    // 渲染器按需加载，等它出来
    await page.getByText("数据由任务写入").waitFor({ timeout: 10000 });
    check("应用页：列表有 tech，概览渲染 APP.md 正文", true);
    // 样式层顺序：tailwind 的层必须排在所有 components 之前，否则 preflight 把组件样式压掉（页面看起来像没有样式）
    const firstLayer = await page.evaluate(() => {
      for (const sheet of document.styleSheets)
        for (const rule of sheet.cssRules)
          if (rule instanceof CSSLayerBlockRule) return rule.name;
      return null;
    });
    check(
      "刷新 /apps/apps：样式层顺序对（tailwind 的层在最前）",
      firstLayer === "properties" || firstLayer === "theme",
      String(firstLayer),
    );
    await shot("1-apps-overview");
    await page.getByRole("tab", { name: /任务/ }).click();
    check(
      "任务页签：列出挂着的 refresh",
      (await page.getByText("refresh", { exact: true }).count()) > 0,
    );
    await page.getByRole("tab", { name: "历史" }).click();
    await page.getByText("登记应用").waitFor();
    check("历史页签：有「登记应用」", true);
    await shot("2-apps-history");
    await page.getByRole("tab", { name: "访问" }).click();
    check(
      "访问页签：地址是访问 Server 的主机名加转发端口",
      (await page.getByText(`http://127.0.0.1:${tech.localPort}/`).count()) > 0,
    );
    await page.getByRole("button", { name: "在工作区里打开" }).click();
    const frame = page.frameLocator('iframe[title="应用 tech"]');
    await frame.locator("h1").waitFor({ timeout: 15000 });
    check(
      "在工作区里打开：应用标签里是应用页面（跨源 iframe）",
      (await frame.locator("h1").textContent()) === "HELLO-TECH-V2",
    );
    await shot("3-app-tab");

    // 6) dynamic 应用：build + health + app_restart
    await say("再做一个带后台程序的", "MARK-READER");
    const reader = await getApp("reader");
    check(
      "dynamic 应用登记后健康、构建成功",
      reader.kind === "dynamic" &&
        reader.status.phase === "healthy" &&
        reader.status.build.state === "ok",
      JSON.stringify(reader.status),
    );
    check(
      "登记结果直接给出首次结论（dynamic：healthy、入口、构建成功）",
      /App "reader" is healthy/.test(lastToolResult()) &&
        /Entry: http:\/\/127\.0\.0\.1:\d+/.test(lastToolResult()) &&
        /build ran and succeeded/.test(lastToolResult()),
      lastToolResult().slice(0, 240),
    );
    const hit = await until(async () => {
      const r = await open(reader.localPort);
      return r.status === 200 ? r : null;
    }, "dynamic 应用的页面");
    check(
      "经转发端口访问到进程；PORT 与 APP_DATA 已注入；依赖由构建在 Server 上装好，草稿里的依赖目录没带过去",
      hit.text === "hello-from-process V1 with-data dep-42 clean" &&
        !existsSync(join(appDir("reader"), "src", "node_modules", "poison")),
      hit.text,
    );
    const buildLog = (await api("GET", "/apps/reader/log?source=build")).text;
    const runLog = await until(async () => {
      const t = (await api("GET", "/apps/reader/log")).text;
      return t.includes("reader listening on") ? t : null;
    }, "运行日志里的输出");
    check(
      "构建日志与运行日志各有输出",
      buildLog.includes("building-reader") &&
        runLog.includes("reader listening on"),
      buildLog.slice(0, 60),
    );
    await say("看看状态文件", "MARK-STATUS");
    check(
      "agent 读 ys:/apps/reader/.status.json：现算的状态，没有写进应用目录",
      /"phase": "healthy"/.test(lastToolResult()) &&
        !existsSync(join(appDir("reader"), ".status.json")),
      lastToolResult().slice(0, 200),
    );
    await say("改成 V2 并重启", "MARK-V2");
    const v2 = await until(async () => {
      const r = await open(reader.localPort);
      return r.text.includes("V2") ? r : null;
    }, "V2 生效");
    check(
      "app_restart：源码变了所以重新构建，新代码生效，结果是 healthy",
      v2.text === "hello-from-process V2 with-data dep-42 clean" &&
        /App "reader" is healthy/.test(lastToolResult()) &&
        /build ran and succeeded/.test(lastToolResult()),
      lastToolResult().slice(0, 200),
    );
    await say("把构建弄坏", "MARK-BROKEN");
    const broken = await getApp("reader");
    const stillUp = await open(reader.localPort);
    check(
      "构建失败：结果写明阶段与输出；旧进程照旧在跑；状态 healthy 但构建失败",
      /build failed/.test(lastToolResult()) &&
        lastToolResult().includes("boom-in-build") &&
        stillUp.text.includes("V2") &&
        broken.status.phase === "healthy" &&
        broken.status.build.state === "failed",
      lastToolResult().slice(0, 200),
    );
    check(
      "构建日志里有失败的输出",
      (await api("GET", "/apps/reader/log?source=build")).text.includes(
        "boom-in-build",
      ),
    );
    // 界面：运行页写明「最近一次构建失败」
    await page.goto(`${origin}/apps/apps`);
    await page
      .getByRole("button", { name: /^reader/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "运行" }).click();
    await page
      .getByText("最近一次构建失败")
      .first()
      .waitFor({ timeout: 10000 });
    check("界面：运行页写明最近一次构建失败，运行的仍是旧版本", true);
    await shot("4-run-build-failed");
    await say("再修好", "MARK-FIXED");
    const fixed = await getApp("reader");
    check(
      "修好之后：构建成功、仍然 healthy",
      /App "reader" is healthy/.test(lastToolResult()) &&
        fixed.status.phase === "healthy" &&
        fixed.status.build.state === "ok",
      JSON.stringify(fixed.status),
    );
    await page.goto(`${origin}/apps/apps`);
    await page
      .getByRole("button", { name: /^reader/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "运行" }).click();
    await page.getByText("健康检查通过").first().waitFor({ timeout: 10000 });
    check("界面：运行页写明运行中与健康检查通过", true);
    await shot("5-run-healthy");
    await call("POST", "/apps/reader/stop");
    const stopped = await open(reader.localPort);
    const afterStop = (await getApp("reader")).run.phase;
    check(
      "停止：转发端口 503、状态 stopped",
      stopped.status === 503 && afterStop === "stopped",
      `${stopped.status} / ${afterStop}`,
    );
    const startRes = await call("POST", "/apps/reader/start");
    await until(
      async () => (await open(reader.localPort)).status === 200,
      "重新启动",
    );
    check("启动：又能访问", startRes.status === 204 || startRes.status === 200);

    // 7) app_create
    await say("新建一个页面应用", "MARK-NOTE");
    const note = await getApp("note");
    const noteHit = await open(note.localPort);
    check(
      "app_create static：骨架文件齐全，转发端口立即能打开占位页",
      note.kind === "static" &&
        existsSync(join(appDir("note"), "APP.md")) &&
        existsSync(join(appDir("note"), "app.yaml")) &&
        existsSync(join(appDir("note"), ".gitignore")) &&
        noteHit.status === 200 &&
        noteHit.text.includes("note"),
      `${noteHit.status}`,
    );
    await say("再新建一个程序空壳", "MARK-BLANK");
    const blank = await getApp("blank");
    check(
      "app_create dynamic：空壳不启动（stopped、没有端口应答），工具结果指向 app_restart",
      blank.kind === "dynamic" &&
        blank.run.phase === "stopped" &&
        blank.status.phase === "stopped" &&
        /app_restart/.test(lastToolResult()),
      lastToolResult().slice(0, 200),
    );
    await say("写好程序并启动", "MARK-BLANK-UP");
    const blankUp = await until(async () => {
      const r = await open(blank.localPort);
      return r.text === "BLANK-UP" ? r : null;
    }, "blank 起来");
    const blankAfter = await getApp("blank");
    check(
      "写好程序与 app.yaml 后 app_restart：启动并 healthy",
      blankUp.status === 200 &&
        blankAfter.status.phase === "healthy" &&
        /App "blank" is healthy/.test(lastToolResult()),
      lastToolResult().slice(0, 160),
    );

    // 8) 换类型：app.yaml 的 type 是唯一真源，应用跟着换，端口不变
    await say("改成纯页面", "MARK-TO-STATIC");
    const asStatic = await until(async () => {
      const v = await getApp("reader");
      return v.kind === "static" ? v : null;
    }, "reader 换成 static");
    const staticHit = await open(reader.localPort);
    check(
      "dynamic → static：登记跟上、进程停了、同一个端口改成托管页面",
      asStatic.localPort === reader.localPort &&
        asStatic.run === null &&
        staticHit.text.includes("READER-STATIC"),
      staticHit.text.slice(0, 60),
    );
    await say("再改回程序", "MARK-TO-DYNAMIC");
    const asDynamic = await until(async () => {
      const v = await getApp("reader");
      return v.kind === "dynamic" && v.status.phase === "healthy" ? v : null;
    }, "reader 换回 dynamic 并就绪");
    const dynamicHit = await until(async () => {
      const r = await open(reader.localPort);
      return r.text.startsWith("hello-from-process") ? r : null;
    }, "换回 dynamic 之后进程又在应答");
    check(
      "static → dynamic：app_restart 之后起进程、端口不变",
      asDynamic.localPort === reader.localPort &&
        dynamicHit.text.includes("dep-42"),
      dynamicHit.text,
    );

    // 9) 删除：挂着任务要先说怎么处理
    const refused = await call("DELETE", "/apps/tech");
    check(
      "删除挂着任务的应用：409 app_has_tasks，应用还在",
      refused.status === 409 &&
        refused.body.error === "app_has_tasks" &&
        (await call("GET", "/apps/tech")).status === 200,
      JSON.stringify(refused.body),
    );
    const removed = await call("DELETE", "/apps/tech?tasks=detach");
    const detached = await api("GET", `/tasks/${task.body.id}`);
    check(
      "取消挂靠并暂停：204，任务暂停原因 app-removed，应用目录没了",
      removed.status === 204 &&
        detached.enabled === false &&
        detached.pausedReason === "app-removed" &&
        detached.app === null &&
        !existsSync(appDir("tech")),
      JSON.stringify(detached.pausedReason),
    );
    let closed = false;
    try {
      await open(tech.localPort);
    } catch {
      closed = true;
    }
    check("删除之后转发端口不再应答", closed);
    await say("把 reader 删掉", "MARK-DELETED");
    let readerClosed = false;
    try {
      await open(reader.localPort);
    } catch {
      readerClosed = true;
    }
    check(
      "agent 的 app_delete：应用没了、目录没了、进程已停、端口不再应答",
      (await call("GET", "/apps/reader")).status === 404 &&
        !existsSync(appDir("reader")) &&
        readerClosed,
    );
  } finally {
    await browser.close();
  }
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
} finally {
  proc.kill("SIGTERM");
  await fake.close();
  // 机器上全局 pi 扩展的 fs.watch 句柄会让优雅退出一直挂着，等 5 秒不退就强杀
  await Promise.race([new Promise((r) => proc.on("exit", r)), sleep(5000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true });
}

const uniq = [...new Set(problems)];
check("全程没有控制台报错", uniq.length === 0, uniq.slice(0, 5).join(" | "));
if (crashed)
  console.log(
    `脚本异常：${String(crashed.message).split("\n").slice(0, 4).join(" | ")}`,
  );
const bad = results.filter((r) => !r).length + (crashed ? 1 : 0);
console.log(
  bad
    ? `\n未通过：${bad} 项`
    : `\nPASS  内部应用：${results.length}/${results.length} 项通过`,
);
process.exit(bad ? 1 : 0);
