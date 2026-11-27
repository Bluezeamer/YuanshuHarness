// 「应用」页 · 定时任务的真机检查：起真实 Server（临时数据目录）+ 假模型 + 无头 Chromium，量 jsdom 测不出的事。
//  1) 左轨入口：有没看过的失败运行时「应用」上亮小点，打开任务页后熄灭；
//  2) 对齐与滚动：搜索框与页面留白同一个 x；30 个任务时左列表、右详情各自能滚到底，页面本身不溢出；
//  3) 保存：改命令出保存条，保存后服务端真的变了；有未保存的修改时切任务先问；
//  4) 新建：弹窗里建脚本任务，服务端有、列表选中它；弹窗在 900 高的窗口里不被裁掉；
//  5) 运行：立即运行后运行记录里多一条，展开看日志；会话任务的运行能在工作区里打开那次的会话；
//  6) 用会话调整：新建会话并把开场草稿放进输入框；
//  7) 暂停、删除（二次确认）与服务端一致。
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-apps.mjs [--shots 目录]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
const dataDir = join(base, "data");

const fake = await startFakeModel(
  Array.from({ length: 6 }, () => ({ text: "晨报完成。MARK-SESSION" })),
  { delay: 0 },
);

const port = 18500 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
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
  ],
  { stdio: "ignore", cwd: work, env: { ...process.env, HOME: home } },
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
const problems = [];

async function runToEnd(taskId) {
  const started = await call("POST", `/tasks/${taskId}/run`);
  if (started.status !== 201)
    throw new Error(`立即运行失败：${JSON.stringify(started)}`);
  for (let i = 0; i < 300; i++) {
    const { runs } = await api("GET", `/tasks/${taskId}/runs`);
    const run = runs.find((r) => r.id === started.body.id);
    if (run && run.status !== "running") return run;
    await sleep(100);
  }
  throw new Error("运行 30 秒内没有结束");
}

const daily = { cron: "0 8 * * *", timezone: "Asia/Shanghai" };
const NEWS_PROMPT = `${"整理今天的科技新闻，按公司分组，每条一句话，附上来源链接。\n".repeat(6)}最后给出三条值得深读的文章。`;

async function seed() {
  const dir = join(base, "ws-main");
  mkdirSync(dir, { recursive: true });
  const w1 = await api("POST", "/workspaces", {
    directories: [{ path: dir }],
    name: "元枢",
  });
  const dir2 = join(base, "ws-site");
  mkdirSync(dir2, { recursive: true });
  await api("POST", "/workspaces", {
    directories: [{ path: dir2 }],
    name: "官网",
  });
  const ok = await call("POST", "/tasks", {
    kind: "script",
    name: "echo-ok",
    description: "每天早上报个平安",
    schedule: daily,
    spec: { host: "server", command: "echo hi-from-script" },
  });
  const bad = await call("POST", "/tasks", {
    kind: "script",
    name: "fail-job",
    schedule: { cron: "30 2 * * *", timezone: "UTC" },
    spec: { host: "server", command: "echo boom >&2; exit 3" },
  });
  const news = await call("POST", "/tasks", {
    kind: "session",
    name: "news",
    description: "科技新闻晨报",
    schedule: daily,
    workspaceId: w1.id,
    spec: { prompt: NEWS_PROMPT },
  });
  const off = await call("POST", "/tasks", {
    kind: "script",
    name: "paused-job",
    schedule: { cron: "0 0 * * 0", timezone: "UTC" },
    spec: { host: "server", command: "true" },
  });
  await api("PATCH", `/tasks/${off.body.id}`, { enabled: false });
  for (let i = 0; i < 26; i++)
    await call("POST", "/tasks", {
      kind: "script",
      name: `filler-${String(i).padStart(2, "0")}`,
      schedule: { cron: "5 * * * *", timezone: "UTC" },
      spec: { host: "server", command: "true" },
    });
  await runToEnd(ok.body.id);
  await runToEnd(bad.body.id);
  await runToEnd(news.body.id);
}

const rowOf = (page, name) =>
  page
    .locator(".st-rail .u-lrow-label")
    .filter({ hasText: new RegExp(`^${name}$`) })
    .first();
const taskByName = async (name) =>
  (await api("GET", "/tasks")).tasks.find((t) => t.name === name);

async function main() {
  let up = false;
  for (let i = 0; i < 600 && !up; i++) {
    try {
      up = (await fetch(`${origin}/healthz`)).ok;
    } catch {}
    if (!up) await sleep(100);
  }
  if (!up) throw new Error("Server 60 秒内没有起来");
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
        ctx: 32000,
        out: 4096,
        source: "manual",
      },
    ],
  });
  if (registered?.error)
    throw new Error(`注册假模型失败：${JSON.stringify(registered)}`);
  await api("PUT", "/defaults", { permissionTier: "full" });
  await seed();

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await ctx.newPage();
    page.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    page.on("console", (m) => {
      if (m.type() === "error")
        problems.push(`console.error ${m.text().slice(0, 140)}`);
    });
    const shot = (n) =>
      SHOTS ? page.screenshot({ path: join(SHOTS, `${n}.png`) }) : null;

    // 浮窗右上角的关闭（背后的标签页也有「关闭标签」，所以限定在浮窗里）
    const closeWindow = () =>
      page
        .locator(".ap-win")
        .getByRole("button", { name: "关闭", exact: true })
        .click();
    // 左轨「应用」先落在「应用」分区，再点浮窗头上的「定时任务」
    const gotoTasks = async () => {
      await page.getByRole("button", { name: /^应用/ }).first().click();
      await page.getByRole("radio", { name: "定时任务" }).click();
      await page.getByRole("complementary", { name: "定时任务" }).waitFor();
    };

    // 1) 左轨入口与小点
    await page.goto(origin);
    const entry = page.getByRole("button", { name: /^应用/ }).first();
    await entry.waitFor();
    const dot = entry.locator('[role="img"]');
    await dot.waitFor({ timeout: 10000 });
    check(
      "有没看过的失败运行：左轨「应用」上亮着小点",
      (await dot.count()) === 1,
    );
    await shot("1-rail-dot");
    await entry.click();
    await page.waitForURL("**/apps/apps");
    await page.getByRole("radio", { name: "定时任务" }).click();
    await page.waitForURL("**/apps/tasks");
    await page.getByRole("complementary", { name: "定时任务" }).waitFor();
    await sleep(600);
    await closeWindow();
    await page.waitForURL(`${origin}/`);
    check(
      "打开过任务页之后小点熄灭",
      (await page
        .getByRole("button", { name: /^应用/ })
        .first()
        .locator('[role="img"]')
        .count()) === 0,
    );

    // 1b) 浮窗：不占满整屏、背后还是工作区；右上角、Esc、点遮罩都能关；地址照旧，刷新还在原处
    await entry.click();
    await page.waitForURL("**/apps/apps");
    await page.locator(".ap-win").waitFor();
    await sleep(500);
    const win = await page.locator(".ap-win").boundingBox();
    const vp = page.viewportSize();
    check(
      "应用是浮窗：不占满整屏（宽 ≤ 1040、四周留边），背后的左轨还在",
      win.width <= 1040 &&
        win.x > 0 &&
        win.y > 0 &&
        win.y + win.height < vp.height &&
        (await entry.isVisible()),
      JSON.stringify({ win, vp }),
    );
    await shot("1b-window");
    await page.keyboard.press("Escape");
    await page.waitForURL(`${origin}/`);
    await entry.click();
    await page.locator(".ap-win").waitFor();
    await page.mouse.click(4, 4);
    await page.waitForURL(`${origin}/`);
    check("Esc 与点遮罩都能关掉浮窗，回到 /", true);
    await page.goto(`${origin}/apps/tasks`);
    await page.getByRole("complementary", { name: "定时任务" }).waitFor();
    check(
      "刷新 /apps/tasks：浮窗还在，停在「定时任务」分区",
      (await page
        .getByRole("radio", { name: "定时任务" })
        .getAttribute("aria-checked")) === "true",
    );
    await closeWindow();
    await page.waitForURL(`${origin}/`);

    // 2) 分组、对齐与滚动
    await gotoTasks();
    await sleep(600);
    const groups = await page
      .locator(".st-rail-grp .u-lrow-label")
      .allTextContents();
    check(
      "左列表按状态分组：失败 / 正常 / 已暂停",
      JSON.stringify(groups) === JSON.stringify(["失败", "正常", "已暂停"]),
      JSON.stringify(groups),
    );
    const lefts = await page.evaluate(() => {
      const l = (s) => document.querySelector(s)?.getBoundingClientRect().left;
      return { main: l(".st-main"), search: l(".st-rail .u-search") };
    });
    check(
      "搜索框落在页面留白上（距主区左缘 24）",
      Math.round(lefts.search - lefts.main) === 24,
      JSON.stringify(lefts),
    );
    const rail = await page.evaluate(() => {
      const el = document.querySelector(".st-rail-list");
      const before = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      return {
        scrollable: el.scrollHeight > el.clientHeight + 20,
        moved: el.scrollTop > before,
        pageFits:
          document.documentElement.scrollHeight <= window.innerHeight + 1,
      };
    });
    check(
      "30 个任务：左列表自己能滚、页面本身不溢出",
      rail.scrollable && rail.moved && rail.pageFits,
      JSON.stringify(rail),
    );
    await rowOf(page, "news").scrollIntoViewIfNeeded();
    await rowOf(page, "news").click();
    await page.getByRole("article", { name: "news 详情" }).waitFor();
    await sleep(500);
    const detail = await page.evaluate(() => {
      const el = document.querySelector(".st-detail");
      el.scrollTop = el.scrollHeight;
      const last = [...document.querySelectorAll(".st-block")].at(-1);
      const r = last.getBoundingClientRect();
      return {
        scrollable: el.scrollHeight > el.clientHeight,
        lastBottom: Math.round(r.bottom),
        vh: window.innerHeight,
      };
    });
    check(
      "会话任务的详情自己能滚，最后一块（策略）滚得进视口",
      detail.scrollable && detail.lastBottom <= detail.vh,
      JSON.stringify(detail),
    );
    await page.evaluate(() => {
      document.querySelector(".st-detail").scrollTop = 0;
    });
    await sleep(200);
    await shot("2-session-task");

    // 3) 保存与离开保护
    await rowOf(page, "echo-ok").click();
    await page.getByRole("article", { name: "echo-ok 详情" }).waitFor();
    await page.getByLabel("命令").fill("echo changed");
    await page.getByRole("region", { name: "保存" }).waitFor();
    await shot("3-save-bar");
    await rowOf(page, "news").click();
    const leave = page.getByRole("dialog", { name: "有未保存的修改" });
    await leave.waitFor();
    check("有未保存的修改时切任务先问", true);
    await leave.getByRole("button", { name: "取消" }).click();
    await closeWindow();
    await leave.waitFor();
    check("有未保存的修改时关浮窗也先问，取消后还在原处", true);
    await leave.getByRole("button", { name: "取消" }).click();
    check(
      "取消之后浮窗还开着",
      page.url().includes("/apps/tasks") &&
        (await page.locator(".ap-win").count()) === 1,
    );
    await page
      .getByRole("region", { name: "保存" })
      .getByRole("button", { name: "保存" })
      .click();
    await page
      .getByRole("region", { name: "保存" })
      .waitFor({ state: "hidden" });
    const saved = await taskByName("echo-ok");
    check(
      "保存后服务端的命令变了",
      saved.spec.command === "echo changed",
      saved.spec.command,
    );

    // 4) 新建
    await page.getByRole("button", { name: "新建任务" }).click();
    const dialog = page.getByRole("dialog", { name: "新建定时任务" });
    await dialog.waitFor();
    await dialog.getByLabel("名称").fill("report");
    await dialog.getByLabel("命令").fill("echo report");
    await sleep(400);
    await shot("4-new-dialog");
    const fit = await page.evaluate(() => {
      const r = document
        .querySelector('[role="dialog"]')
        .getBoundingClientRect();
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        vh: innerHeight,
      };
    });
    check(
      "新建弹窗在 900 高的窗口里不被裁掉",
      fit.top >= 0 && fit.bottom <= fit.vh,
      JSON.stringify(fit),
    );
    await dialog.getByRole("button", { name: "创建" }).click();
    await page.getByRole("article", { name: "report 详情" }).waitFor();
    const created = await taskByName("report");
    check(
      "新建后服务端有这个任务，列表选中它",
      created?.kind === "script" && created.spec.command === "echo report",
    );

    // 5) 运行
    await rowOf(page, "echo-ok").click();
    await page.getByRole("article", { name: "echo-ok 详情" }).waitFor();
    await page.getByRole("button", { name: "立即运行" }).click();
    await page.getByRole("tab", { name: "运行记录" }).click();
    await page.locator(".tk-row").nth(1).waitFor({ timeout: 15000 });
    check(
      "立即运行后运行记录里多一条",
      (await page.locator(".tk-row").count()) === 2,
    );
    await page.locator(".tk-row").first().click();
    await page.getByRole("button", { name: "查看日志" }).click();
    await page.locator(".tk-log").waitFor();
    check(
      "展开一条运行看得到脚本日志",
      (await page.locator(".tk-log").textContent()).includes("changed"),
    );
    await shot("5-runs");

    await rowOf(page, "fail-job").click();
    await page.getByRole("tab", { name: "运行记录" }).click();
    await page.locator(".tk-row").first().waitFor();
    await page.locator(".tk-row").first().click();
    check(
      "失败的运行：状态失败、退出码 3",
      (await page.locator(".tk-row").first().textContent()).includes("失败") &&
        (await page.locator(".tk-rd").textContent()).includes("退出码 3"),
    );

    await rowOf(page, "news").click();
    await page.getByRole("tab", { name: "运行记录" }).click();
    await page.locator(".tk-row").first().click();
    await page.getByRole("button", { name: "打开这次运行的会话" }).click();
    await page.waitForURL(`${origin}/`);
    await page.getByText("MARK-SESSION").first().waitFor({ timeout: 20000 });
    check("会话任务的运行：点开后在工作区里看到那次的对话", true);
    await shot("6-run-session");

    // 6) 用会话调整
    await gotoTasks();
    await rowOf(page, "echo-ok").click();
    await page.getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("menuitem", { name: "用会话调整" }).click();
    await page.waitForURL(`${origin}/`);
    const box = page.locator("textarea").first();
    await box.waitFor();
    await sleep(600);
    const draft = await box.inputValue();
    check(
      "用会话调整：回到工作区，新会话的输入框里有开场草稿",
      draft.includes('task_list name="echo-ok"') &&
        draft.endsWith("What I want changed: "),
      draft.slice(0, 60),
    );
    await shot("7-adjust");

    // 7) 暂停与删除
    await gotoTasks();
    await rowOf(page, "echo-ok").click();
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await page.getByRole("button", { name: "继续", exact: true }).waitFor();
    check(
      "暂停：服务端记成用户暂停",
      (await taskByName("echo-ok")).pausedReason === "user",
    );
    check(
      "暂停后详情仍是这个任务（没有跳到列表第一项）",
      (await page.getByRole("article", { name: "echo-ok 详情" }).count()) === 1,
    );
    await page.getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("menuitem", { name: "删除任务" }).click();
    const confirm = page.getByRole("dialog", { name: /删除任务/ });
    await confirm.waitFor();
    check("删除先二次确认，服务端此时还在", !!(await taskByName("echo-ok")));
    await confirm.getByRole("button", { name: "删除" }).click();
    await confirm.waitFor({ state: "hidden" });
    check("确认后服务端删掉了", !(await taskByName("echo-ok")));
    await shot("8-after-delete");

    // 窄窗口：左列表不压坏详情
    await page.setViewportSize({ width: 1000, height: 700 });
    await sleep(500);
    await shot("9-narrow");
    check(
      "1000 宽下页面不横向溢出",
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );

    check(
      "全程没有控制台报错",
      problems.length === 0,
      problems.slice(0, 3).join(" | "),
    );
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (e) {
  check("脚本没有中途出错", false, String(e?.stack ?? e).slice(0, 600));
} finally {
  await fake.close();
  // 机器上全局 pi 扩展的 fs.watch 句柄会让优雅退出一直挂着，等 5 秒不退就强杀
  proc.kill();
  await Promise.race([new Promise((r) => proc.on("exit", r)), sleep(5000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((x) => !x).length;
console.log(
  failed === 0
    ? `\nverify-apps PASS（${results.length} 项检查）`
    : `\nverify-apps FAIL（${failed}/${results.length} 项未通过）`,
);
process.exit(failed === 0 ? 0 : 1);
