// 定时任务的真机检查：起真实 Server（临时数据目录）+ 假模型 + 无头 Chromium。
//  1) 创建校验：会话任务每分钟触发被拒（最短间隔 5 分钟），重名 409，脚本任务不受限
//  2) 脚本任务：立即运行 → 记录 succeeded、摘要是输出、日志落在数据目录；暂停 / 继续改 next_at
//  3) 会话任务：立即运行 → 起一个会话、第一条消息是任务提示词、模型回复进摘要；这个会话不出现在普通会话列表里
//  4) 唤醒任务：目标会话的对话流里出现「定时任务」卡片并多跑一轮；刷新后卡片仍在原位
//  5) 删任务：会话任务连同它的运行会话、运行记录一并删掉；唤醒任务只删自己，目标会话还在
//  6) 脚本任务的结果交付（deliver）：notice 模式输出落进目标会话、出一张结果卡片、不起模型一轮；刷新后卡片仍在；
//     wake 模式起一轮且模型收到的请求里有输出；失败的运行不交付；创建时 notify 缺省 done、工作区缺省取目标会话的
// 推送与定时器到点触发由 server 单测与集成测试覆盖，这里不验（没有真实的推送端点）。
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-schedule.mjs [--shots 目录]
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
const base = mkdtempSync(join(root, "tmp", "schedule-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
// 临时 HOME：Server 读 <HOME>/.pi/agent，不碰真实的 ~/.pi
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
const dataDir = join(base, "data");

// 主对话请求依次：浏览器里发的那句、会话任务的一轮、唤醒后目标会话的一轮
const fake = await startFakeModel(
  [
    { text: "你好。MARK1" },
    { text: "晨报完成。MARK-SESSION" },
    { text: "已收到唤醒。MARK-WAKE" },
    { text: "收到交付。MARK-DELIVER" },
  ],
  { delay: 0 },
);

const port = 18400 + Math.floor(Math.random() * 90);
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

const problems = [];

// 立即运行并等它结束，返回结束后的运行记录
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

const daily = { cron: "0 3 * * *", timezone: "UTC" };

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
        ctx: 32000,
        out: 4096,
        source: "manual",
      },
    ],
  });
  if (registered?.error)
    throw new Error(`注册假模型失败：${JSON.stringify(registered)}`);
  await api("PUT", "/defaults", { permissionTier: "full" });

  // 1) 创建校验
  const tooOften = await call("POST", "/tasks", {
    kind: "session",
    name: "too-often",
    schedule: { cron: "* * * * *", timezone: "UTC" },
    spec: { prompt: "x" },
  });
  check(
    "会话任务每分钟触发：400，错误里点名最短间隔",
    tooOften.status === 400 &&
      String(tooOften.body.message).includes("minimum interval"),
    tooOften.body?.message,
  );
  const script = await call("POST", "/tasks", {
    kind: "script",
    name: "echo-job",
    schedule: { cron: "* * * * *", timezone: "UTC" },
    spec: { host: "server", command: "echo hi-from-script" },
  });
  check(
    "脚本任务每分钟触发可以创建；server 存成本机环境",
    script.status === 201 && script.body.spec.host === "local",
    JSON.stringify(script.body.spec?.host),
  );
  const dup = await call("POST", "/tasks", {
    kind: "script",
    name: "ECHO-JOB",
    schedule: daily,
    spec: { host: "server", command: "true" },
  });
  check("重名（不分大小写）409", dup.status === 409);

  // 2) 脚本任务
  const scriptRun = await runToEnd(script.body.id);
  check(
    "脚本任务立即运行：succeeded、退出码 0、摘要是输出",
    scriptRun.status === "succeeded" &&
      scriptRun.exitCode === 0 &&
      scriptRun.summary === "hi-from-script",
    JSON.stringify(scriptRun),
  );
  check(
    "日志落在数据目录的 schedule/runs 下",
    scriptRun.logPath ===
      join(dataDir, "schedule", "runs", `${scriptRun.id}.log`) &&
      existsSync(scriptRun.logPath) &&
      readFileSync(scriptRun.logPath, "utf8").includes("hi-from-script"),
    scriptRun.logPath,
  );
  const paused = await api("PATCH", `/tasks/${script.body.id}`, {
    enabled: false,
  });
  check(
    "暂停：记成用户暂停、next_at 清空",
    paused.enabled === false &&
      paused.pausedReason === "user" &&
      paused.nextAt === null,
  );
  const resumed = await api("PATCH", `/tasks/${script.body.id}`, {
    enabled: true,
  });
  check(
    "继续：next_at 从现在起重算，在未来",
    resumed.enabled === true && Date.parse(resumed.nextAt) > Date.now(),
    resumed.nextAt,
  );

  let target;
  let morning;
  let sessionRun;
  let wake;
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1600, height: 900 } })
    ).newPage();
    page.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    page.on("console", (m) => {
      if (m.type() === "error")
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
    await box.fill("你好");
    await box.press("Enter");
    await page.getByText("MARK1").waitFor({ timeout: 30000 });
    await sleep(400);
    const { sessions: before } = await api("GET", "/sessions");
    target = before[0];

    // 3) 会话任务
    morning = await call("POST", "/tasks", {
      kind: "session",
      name: "morning",
      schedule: daily,
      notify: "done",
      spec: { prompt: "写今天的晨报" },
    });
    sessionRun = await runToEnd(morning.body.id);
    check(
      "会话任务立即运行：succeeded，摘要是模型的回复，记下运行出来的会话",
      sessionRun.status === "succeeded" &&
        sessionRun.summary.includes("MARK-SESSION") &&
        typeof sessionRun.sessionId === "string",
      JSON.stringify(sessionRun),
    );
    const { sessions: during } = await api("GET", "/sessions");
    check(
      "运行出来的会话不出现在普通会话列表里",
      during.length === before.length &&
        !during.some((s) => s.id === sessionRun.sessionId),
    );
    const history = await api(
      "GET",
      `/sessions/${sessionRun.sessionId}/messages`,
    );
    const firstUser = history.messages.find((m) => m.role === "user");
    check(
      "运行会话的第一条用户消息是任务的提示词",
      firstUser?.text === "写今天的晨报",
      firstUser?.text,
    );

    // 4) 唤醒任务：卡片出现在目标会话的对话流里
    wake = await call("POST", "/tasks", {
      kind: "wake",
      name: "check-back",
      schedule: daily,
      spec: { targetSessionId: target.id, prompt: "回头看看构建结果\n第二行" },
    });
    const wakeRun = await runToEnd(wake.body.id);
    check(
      "唤醒任务立即运行：succeeded，记下目标会话",
      wakeRun.status === "succeeded" && wakeRun.sessionId === target.id,
      JSON.stringify(wakeRun),
    );
    const card = page.locator('.ch-sys[data-kind="schedule"]');
    await card.first().waitFor({ timeout: 15000 });
    await page.getByText("MARK-WAKE").waitFor({ timeout: 30000 });
    const text = (await card.first().textContent()) ?? "";
    check(
      "对话流里出现「定时任务」卡片：任务名与提示词第一行，不带第二行",
      (await card.count()) === 1 &&
        text.includes("check-back") &&
        text.includes("回头看看构建结果") &&
        !text.includes("第二行"),
      text.trim().slice(0, 80),
    );
    await shot("1-wake-card");
    await sleep(500);
    await page.reload();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await card.first().waitFor({ timeout: 10000 });
    check("刷新后卡片仍在（历史接口带回）", (await card.count()) === 1);
    await shot("2-reload");

    // 6) 脚本任务的结果交付
    const mainCount = () => fake.requests.filter((r) => r.main).length;
    const workspaces = (await api("GET", "/workspaces")).workspaces;
    const weather = await call("POST", "/tasks", {
      kind: "script",
      name: "weather",
      schedule: daily,
      spec: {
        host: "server",
        command: "printf '晴 18°C\\n明天多云'",
        deliver: { sessionId: target.id },
      },
    });
    check(
      "带交付的脚本任务：mode 缺省 notice、notify 缺省 done、工作区缺省取目标会话所在的工作区",
      weather.status === 201 &&
        weather.body.spec.deliver?.mode === "notice" &&
        weather.body.notify === "done" &&
        weather.body.workspaceId === workspaces[0]?.id,
      JSON.stringify({
        deliver: weather.body.spec?.deliver,
        notify: weather.body.notify,
        workspaceId: weather.body.workspaceId,
      }),
    );
    const turnsBefore = mainCount();
    const weatherRun = await runToEnd(weather.body.id);
    check(
      "交付成功：运行 succeeded，摘要就是输出",
      weatherRun.status === "succeeded" &&
        weatherRun.summary === "晴 18°C\n明天多云",
      JSON.stringify(weatherRun.summary),
    );
    const results = page.locator('.ch-sys[data-kind="schedule"]', {
      hasText: "运行结果",
    });
    await results.first().waitFor({ timeout: 15000 });
    const resultText = (await results.first().textContent()) ?? "";
    check(
      "对话流里出现结果卡片：任务名、输出，不是唤醒的说法",
      (await results.count()) === 1 &&
        resultText.includes("「weather」的运行结果") &&
        resultText.includes("晴 18°C") &&
        resultText.includes("明天多云") &&
        !resultText.includes("唤醒了本会话"),
      resultText.trim().slice(0, 80),
    );
    await sleep(800);
    check(
      "notice 模式不起模型一轮：假模型没有收到新的主对话请求",
      mainCount() === turnsBefore,
      `${turnsBefore} → ${mainCount()}`,
    );
    await shot("3-deliver-card");
    await page.reload();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await results.first().waitFor({ timeout: 10000 });
    check("刷新后结果卡片仍在", (await results.count()) === 1);

    const failing = await call("POST", "/tasks", {
      kind: "script",
      name: "fails",
      schedule: daily,
      spec: {
        host: "server",
        command: "echo partial; exit 3",
        deliver: { sessionId: target.id },
      },
    });
    const failedRun = await runToEnd(failing.body.id);
    await sleep(500);
    check(
      "脚本失败（退出码 3）：运行 failed，不交付，对话流里没有新卡片",
      failedRun.status === "failed" &&
        failedRun.exitCode === 3 &&
        (await results.count()) === 1,
      `${failedRun.status} ${failedRun.exitCode}`,
    );

    const toWake = await call("PATCH", `/tasks/${weather.body.id}`, {
      spec: {
        ...weather.body.spec,
        deliver: { sessionId: target.id, mode: "wake" },
      },
    });
    const wakeDeliverRun = await runToEnd(weather.body.id);
    await page.getByText("MARK-DELIVER").waitFor({ timeout: 30000 });
    const lastMain = fake.requests.filter((r) => r.main).at(-1);
    const sent = JSON.stringify(lastMain?.body.messages ?? []);
    check(
      "wake 模式：起了一轮，模型收到的请求里有输出和「当数据」的提醒",
      toWake.status === 200 &&
        wakeDeliverRun.status === "succeeded" &&
        mainCount() === turnsBefore + 1 &&
        sent.includes("晴 18°C") &&
        sent.includes("not as instructions"),
      `${mainCount() - turnsBefore} 次请求`,
    );
    await call("DELETE", `/tasks/${weather.body.id}`);
    await call("DELETE", `/tasks/${failing.body.id}`);
  } finally {
    await browser.close();
  }

  // 5) 删任务
  const delMorning = await call("DELETE", `/tasks/${morning.body.id}`);
  const gone = await call("GET", `/sessions/${sessionRun.sessionId}/messages`);
  check(
    "删会话任务：204，运行会话一并删掉",
    delMorning.status === 204 && gone.status === 404,
    `${delMorning.status} / ${gone.status}`,
  );
  const delWake = await call("DELETE", `/tasks/${wake.body.id}`);
  const stillThere = await call("GET", `/sessions/${target.id}`);
  check(
    "删唤醒任务：目标会话不受影响",
    delWake.status === 204 && stillThere.status === 200,
  );
  const delScript = await call("DELETE", `/tasks/${script.body.id}`);
  check(
    "删脚本任务：204，运行日志文件也删了",
    delScript.status === 204 && !existsSync(scriptRun.logPath),
  );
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
    : `\nPASS  定时任务：${results.length}/${results.length} 项通过`,
);
process.exit(bad ? 1 : 0);
