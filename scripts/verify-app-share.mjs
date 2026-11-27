// 应用的分享与安装（apps.md §8）的真机检查：起真实 Server（临时数据目录与 HOME）+ 假模型 + 无头 Chromium。
// 「上游」是本机目录里的 git 仓库，经 git 自己的 url.<…>.insteadOf（GIT_CONFIG_* 环境变量）把 https://example.test/ 改写过去——
// 这也正是文档里给网络受限环境的镜像办法，所以这里同时验了它。
//  1) 界面安装：检查（预览写明类型、命令与信任说明，什么都没装）→ 安装：应用出现、页面能打开、概览写来源与「已是最新」
//  2) 上游有新提交：检查更新 → 确认弹窗列出提交 → 更新后页面是新的、历史里是上游的提交
//  3) 本机改过、上游改了同一处：更新停在冲突上（界面给「让 agent 处理」与「放弃更新」），冲突期间历史与自动提交都不动；放弃后回到更新前
//  4) agent：app_update pull 遇冲突 → 经 ys 改好 → app_update finish 完成合并；app_install 从另一个仓库安装
//  5) 固定在标签的安装没有更新；预览之后上游又动了，安装被拒
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-app-share.mjs [--shots 目录]
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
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
const base = mkdtempSync(join(root, "tmp", "app-share-"));
const real = realpathSync(base);
const work = join(real, "work");
mkdirSync(work, { recursive: true });
const home = join(real, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
const dataDir = join(real, "data");
const appDir = (name) => join(home, ".ys", "apps", name);
// 上游仓库都放在这里：https://example.test/<owner>/<repo> 被改写成 file://<upstream>/<owner>/<repo>
const upstream = join(real, "upstream");
mkdirSync(upstream, { recursive: true });

const git = (dir, ...args) =>
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=Upstream",
      "-c",
      "user.email=upstream@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();

const page1 = (mark) =>
  `<!doctype html><title>news</title>\n<h1>${mark}</h1>\n<p>footer</p>\n`;
const appMd = (name, description) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

/** 做一个上游应用仓库（static、只有一个页面），返回它的目录。 */
function makeUpstream(name, description, mark) {
  const dir = join(upstream, "acme", name);
  mkdirSync(join(dir, "public"), { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "APP.md"), appMd(name, description));
  writeFileSync(join(dir, "app.yaml"), "type: static\n");
  writeFileSync(join(dir, ".gitignore"), "dist/\n");
  writeFileSync(join(dir, "public", "index.html"), page1(mark));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first version");
  return dir;
}
const edit = (dir, mark, subject) => {
  writeFileSync(join(dir, "public", "index.html"), page1(mark));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", subject);
};

const news = makeUpstream("news", "每天的新闻页", "NEWS-V1");
makeUpstream("mini", "小工具", "MINI-V1");
const late = makeUpstream("late", "预览之后会变的页面", "LATE-V1");
const pinned = makeUpstream("pinned", "固定版本的页面", "PINNED-V1");
git(pinned, "tag", "v1");
edit(pinned, "PINNED-V2", "second version");

const resolved = "NEWS-RESOLVED";
const ys = (path, content) => ({
  name: "write",
  args: { host: "ys", path, content },
});
const fake = await startFakeModel(
  [
    // 4) agent 拉新遇到冲突 → 经 ys 改好 → 完成合并
    {
      tools: [{ name: "app_update", args: { name: "news", action: "pull" } }],
    },
    { text: "拉新停在冲突上。MARK-PULL" },
    { tools: [ys("/apps/news/public/index.html", page1(resolved))] },
    {
      tools: [{ name: "app_update", args: { name: "news", action: "finish" } }],
    },
    { text: "已完成合并。MARK-FINISH" },
    // agent 安装另一个应用
    {
      tools: [
        { name: "app_install", args: { source: "example.test/acme/mini" } },
      ],
    },
    { text: "已安装 mini。MARK-INSTALL" },
  ],
  { delay: 0 },
);

const lastToolResult = () => {
  const msgs = fake.requests.filter((r) => r.main).at(-1)?.body.messages ?? [];
  const m = [...msgs].reverse().find((x) => x.role === "tool");
  return typeof m?.content === "string"
    ? m.content
    : JSON.stringify(m?.content ?? "");
};

const port = 18600 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const fwdFrom = 25600 + Math.floor(Math.random() * 300);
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
  {
    stdio: "ignore",
    cwd: work,
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${upstream}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://example.test/",
    },
  },
);
const call = async (method, path, body) => {
  const r = await fetch(`${origin}/api/v1${path}`, {
    method,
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
async function until(fn, what, tries = 150) {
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
    const sessionId = (await api("GET", "/sessions"))?.sessions?.[0]?.id;

    // 1) 界面安装
    await page.goto(`${origin}/apps/apps`);
    await page.getByRole("button", { name: "从仓库安装" }).first().click();
    // 应用浮窗本身也是 dialog，安装弹窗叠在它上面
    const dlg = page.getByRole("dialog").last();
    await dlg.getByLabel("仓库地址").fill("example.test/acme/news");
    await dlg.getByRole("button", { name: "检查" }).click();
    await dlg.getByText("安装应用「news」？").waitFor({ timeout: 30000 });
    const previewText = await dlg.innerText();
    check(
      "预览写明名称、类型、来源提交与信任说明",
      previewText.includes("静态页面") &&
        previewText.includes("example.test/acme/news") &&
        /[0-9a-f]{7}/.test(previewText) &&
        previewText.includes("转发端口"),
      previewText.slice(0, 200).replace(/\n/g, " "),
    );
    check(
      "检查不装任何东西：没有应用、没有目录",
      (await api("GET", "/apps")).apps.length === 0 &&
        !existsSync(appDir("news")),
    );
    await shot("1-install-preview");
    await dlg.getByRole("button", { name: "安装", exact: true }).click();
    await page.getByRole("article", { name: "news 详情" }).waitFor({
      timeout: 30000,
    });
    const installed = await until(async () => {
      const a = await getApp("news");
      return a?.status?.phase === "ready" ? a : null;
    }, "news 在线");
    const home1 = await open(installed.localPort);
    check(
      "安装：应用出现、在线，转发端口上是上游的页面",
      home1.status === 200 && home1.text.includes("NEWS-V1"),
      `${home1.status}`,
    );
    check(
      "来源读自应用仓库的 origin：仓库、分支、提交；应用目录里有 .git",
      installed.source?.url === "https://example.test/acme/news" &&
        installed.source.branch === "main" &&
        installed.source.pinned === false &&
        existsSync(join(appDir("news"), ".git")),
      JSON.stringify(installed.source),
    );
    const article = page.getByRole("article", { name: "news 详情" });
    await article.getByText("已是最新").waitFor({ timeout: 30000 });
    check("概览写来源，打开时静默检查一次：已是最新", true);
    await shot("2-installed");

    // 2) 上游有新提交：检查更新 → 确认弹窗 → 更新
    edit(news, "NEWS-V2", "Make the headline bigger");
    await article.getByRole("button", { name: "检查更新" }).click();
    await article.getByText("上游有 1 个新提交").waitFor({ timeout: 30000 });
    await article.getByRole("button", { name: "更新…" }).click();
    const confirm = page.getByRole("dialog", { name: "更新应用「news」" });
    await confirm.getByText("Make the headline bigger").waitFor();
    check(
      "确认弹窗列出上游的提交与「命令没有变化」",
      (await confirm.innerText()).includes("构建与启动命令没有变化"),
    );
    await shot("3-update-confirm");
    await confirm.getByRole("button", { name: "更新", exact: true }).click();
    await until(async () => {
      const r = await open(installed.localPort);
      return r.text.includes("NEWS-V2") ? r : null;
    }, "更新后的页面");
    const history = (await api("GET", "/apps/news/history")).commits;
    check(
      "更新后页面是新的；历史里有上游的提交",
      history.some((c) => c.summary.includes("Make the headline bigger")),
      JSON.stringify(history.map((c) => c.summary)),
    );

    // 3) 本机改了第一行、上游也改了：更新停在冲突上
    writeFileSync(
      join(appDir("news"), "public", "index.html"),
      page1("NEWS-LOCAL"),
    );
    await api("GET", "/apps/news/history"); // 看历史会把没提交的改动记下来
    edit(news, "NEWS-V3", "Change the headline again");
    await article.getByRole("button", { name: "检查更新" }).click();
    await article.getByText("上游有 1 个新提交").waitFor({ timeout: 30000 });
    check(
      "本机有修改时，确认弹窗说明会与上游合并",
      await (async () => {
        await article.getByRole("button", { name: "更新…" }).click();
        const d = page.getByRole("dialog", { name: "更新应用「news」" });
        const ok = (await d.innerText()).includes("会与上游合并");
        await d.getByRole("button", { name: "更新", exact: true }).click();
        return ok;
      })(),
    );
    await article.getByText("合并停在冲突上").waitFor({ timeout: 30000 });
    const merging = await getApp("news");
    check(
      "冲突：详情里 merging 为真；界面给「让 agent 处理」与「放弃更新」",
      merging.merging === true &&
        (await article
          .getByRole("button", { name: "让 agent 处理" })
          .count()) === 1 &&
        (await article.getByRole("button", { name: "放弃更新" }).count()) === 1,
    );
    const during = (await api("GET", "/apps/news/history")).commits.length;
    await sleep(500);
    check(
      "冲突期间看历史不会把带标记的文件提交进去",
      (await api("GET", "/apps/news/history")).commits.length === during,
    );
    await shot("4-conflict");
    await article.getByRole("button", { name: "放弃更新" }).click();
    await article.getByRole("button", { name: "确认放弃" }).click();
    await until(
      async () => (await getApp("news")).merging === false,
      "放弃更新",
    );
    check(
      "放弃更新：回到更新前，本机的修改还在",
      readFileSync(
        join(appDir("news"), "public", "index.html"),
        "utf8",
      ).includes("NEWS-LOCAL"),
    );

    // 4) agent：pull 遇冲突 → 改好 → finish
    await call("POST", "/apps/news/grant", { sessionId });
    await say("把 news 更新到上游", "MARK-PULL");
    check(
      "app_update pull：停在冲突上，结果点名冲突文件",
      /conflict/i.test(lastToolResult()) &&
        lastToolResult().includes("public/index.html"),
      lastToolResult().slice(0, 200),
    );
    check("pull 之后应用在合并中", (await getApp("news")).merging === true);
    await say("把冲突解决掉", "MARK-FINISH");
    const finished = await getApp("news");
    check(
      "app_update finish：合并完成，页面是解决后的内容",
      finished.merging === false &&
        readFileSync(
          join(appDir("news"), "public", "index.html"),
          "utf8",
        ).includes(resolved),
      lastToolResult().slice(0, 200),
    );
    const merged = (await api("GET", "/apps/news/history")).commits;
    check("历史里有这次合并", merged.length >= 4, String(merged.length));

    // agent 安装另一个应用
    await say("装一个 mini", "MARK-INSTALL");
    const miniApp = await until(async () => {
      const a = await getApp("mini");
      return a?.status?.phase === "ready" ? a : null;
    }, "mini 在线");
    const miniPage = await open(miniApp.localPort);
    check(
      "app_install：应用装好并在线，来源记在仓库里",
      miniPage.text.includes("MINI-V1") &&
        miniApp.source?.url === "https://example.test/acme/mini" &&
        /Installed|installed/.test(lastToolResult()),
      lastToolResult().slice(0, 200),
    );

    // 5) 固定在标签：没有更新
    await page.goto(`${origin}/apps/apps`);
    await page.getByRole("button", { name: "从仓库安装" }).first().click();
    const dlg2 = page.getByRole("dialog").last();
    await dlg2.getByLabel("仓库地址").fill("example.test/acme/pinned");
    await dlg2.getByLabel("分支或标签（可选）").fill("v1");
    await dlg2.getByRole("button", { name: "检查" }).click();
    await dlg2.getByText("安装应用「pinned」？").waitFor({ timeout: 30000 });
    // 预览之后上游又动了（给 v1 之外的分支加提交不影响 v1）：这里改成让标签之外的东西不影响，直接安装
    await dlg2.getByRole("button", { name: "安装", exact: true }).click();
    const pinnedArticle = page.getByRole("article", { name: "pinned 详情" });
    await pinnedArticle.waitFor({ timeout: 30000 });
    await pinnedArticle.getByText("固定在这个版本，没有更新").waitFor();
    const pinnedApp = await until(async () => {
      const a = await getApp("pinned");
      return a?.status?.phase === "ready" ? a : null;
    }, "pinned 在线");
    check(
      "固定在标签：装的是标签那一版，界面没有更新按钮，接口也不让更新",
      (await open(pinnedApp.localPort)).text.includes("PINNED-V1") &&
        pinnedApp.source?.pinned === true &&
        (await pinnedArticle
          .getByRole("button", { name: "检查更新" })
          .count()) === 0 &&
        (await call("POST", "/apps/pinned/update", { to: "a".repeat(40) }))
          .status === 400,
    );
    await shot("5-pinned");

    // 预览之后来源又动了：安装被拒，什么都不留
    const pre = await call("POST", "/apps/install/preview", {
      source: "example.test/acme/late",
    });
    edit(late, "LATE-V2", "late moves on");
    const stale = await call("POST", "/apps/install", {
      source: "example.test/acme/late",
      commit: pre.body.source.commit,
    });
    check(
      "预览之后上游又有了新提交：安装 409 source_changed，没有应用、没有遗留的 staging",
      pre.status === 200 &&
        stale.status === 409 &&
        stale.body.error === "source_changed" &&
        (await api("GET", "/apps")).apps.every((a) => a.name !== "late") &&
        !readdirSync(join(home, ".ys", "apps")).some((n) =>
          n.startsWith(".staging-"),
        ),
      JSON.stringify(stale.body),
    );
    check(
      "同名应用已存在：预览直接 409 app_exists",
      (
        await call("POST", "/apps/install/preview", {
          source: "example.test/acme/news",
        })
      ).body?.error === "app_exists",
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
    : `\nPASS  应用的分享与安装：${results.length}/${results.length} 项通过`,
);
process.exit(bad ? 1 : 0);
