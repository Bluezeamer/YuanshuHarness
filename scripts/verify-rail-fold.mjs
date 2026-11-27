// 会话置顶与折叠的真机检查：起真实 Server（临时数据目录与临时 HOME）+ 无头 Chromium（桌面左轨与手机列表各一个），不需要真实模型。
//  1) 桌面左轨：超过 5 个会话只露前 5 个，底下「显示更多 N 个」，点开全部露出、再点「收起」；不超过 5 个没有这一行
//  2) 悬停会话行出「置顶」按钮：点了排到最前，置顶的不占那 5 个名额；按钮变「取消置顶」，再点恢复
//  3) 正在看的会话即使排在折叠线之后也露出；搜索时不折叠
//  4) 手机列表同一条规则：先露 5 个、「显示更多 N 个」；置顶的不占名额
//  5) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-rail-fold.mjs [--shots 目录]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "./lib/fake-model.mjs";
import { chromium } from "./lib/playwright.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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

mkdirSync(join(repo, "tmp"), { recursive: true });
const base = mkdtempSync(join(repo, "tmp", "railfold-"));
const work = `${realpathSync(base)}/work`;
// 多：8 个会话（超过 5 个）；少：3 个（不折叠）
const SESSIONS = { 多: 8, 少: 3 };
for (const n of Object.keys(SESSIONS))
  mkdirSync(join(work, n), { recursive: true });

const fake = await startFakeModel([{ text: "好" }], { delay: 0 });
const TOKEN = "r".repeat(40);
const port = 18700 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const proc = spawn(
  "node",
  [
    join(repo, "packages/server/dist/bin.js"),
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--data-dir",
    join(base, "data"),
  ],
  {
    stdio: "ignore",
    cwd: work,
    // HOME 指到临时目录，免得悄悄用上真实的 ~/.pi
    env: { ...process.env, YUANSHU_TOKEN: TOKEN, HOME: base },
  },
);
const api = async (method, path, body) => {
  const r = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return text ? JSON.parse(text) : null;
};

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
        ctx: 32000,
        out: 4096,
        source: "manual",
      },
    ],
  });
  if (registered?.error)
    throw new Error(`注册假模型失败：${JSON.stringify(registered)}`);
  // 会话按创建顺序建，列表里是新的在前：「多」里 会话 8 在最上面、会话 1 在最底下
  const ids = {};
  for (const name of Object.keys(SESSIONS)) {
    const ws = await api("POST", "/workspaces", {
      name,
      directories: [{ path: join(work, name) }],
    });
    ids[name] = [];
    for (let i = 1; i <= SESSIONS[name]; i++) {
      const { id } = await api("POST", "/sessions", { workspaceId: ws.id });
      await api("PATCH", `/sessions/${id}`, { title: `${name}会话 ${i}` });
      ids[name].push(id);
      await sleep(30); // 更新时间要分得开，顺序才稳定
    }
  }
  const pinned = async (name, i, v) =>
    api("PATCH", `/sessions/${ids[name][i - 1]}`, { pinned: v });

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    // ---------- 桌面左轨 ----------
    const ctx = await browser.newContext({
      viewport: { width: 1600, height: 960 },
    });
    // 令牌进 sessionStorage：界面据此登录
    await ctx.addInitScript(
      (t) => sessionStorage.setItem("yuanshu.token", t),
      TOKEN,
    );
    const page = await ctx.newPage();
    page.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    page.on("console", (m) => {
      if (m.type() === "error" && !m.text().includes("Failed to load resource"))
        problems.push(`console.error ${m.text().slice(0, 140)}`);
    });
    page.on("response", (r) => {
      if (r.url().includes("/api/v1/") && r.status() >= 400)
        problems.push(
          `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`,
        );
    });
    const shot = async (name) => {
      if (!SHOTS) return;
      await sleep(300);
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    };
    const ws = (name) =>
      page.locator(".rl-ws", {
        has: page.locator(".rl-wname", { hasText: new RegExp(`^${name}$`) }),
      });
    const rows = (name) => ws(name).locator(".rl-row");
    const titlesOf = async (name) =>
      (await rows(name).locator(".u-lrow-main").allTextContents()).map(
        (t) => (t.match(new RegExp(`${name}会话 \\d`)) ?? [""])[0],
      );
    const more = (name) => ws(name).locator(".rl-more");

    await page.goto(origin);
    await page.waitForSelector(".sh-app");
    await page.waitForSelector(".rl-ws");
    // 两个工作区都展开
    for (const name of Object.keys(SESSIONS)) {
      const head = ws(name).locator(".rl-chev");
      if ((await head.getAttribute("aria-expanded")) !== "true")
        await head.click();
    }
    await sleep(500);

    // 起手时界面会自己开着某个会话（它算「正在看的」，不占名额）：单击最上面一个，让正在看的是第一个
    await rows("多").first().locator(".u-lrow-main").click();
    await sleep(800);

    // 1) 折叠
    check(
      "超过 5 个：只露前 5 个（新的在前），底下「显示更多 3 个」",
      (await rows("多").count()) === 5 &&
        (await more("多").textContent())?.trim() === "显示更多 3 个",
      JSON.stringify({
        shown: await titlesOf("多"),
        viewing: await ws("多")
          .locator(".rl-row[data-viewing]")
          .locator(".u-lrow-main")
          .allTextContents(),
      }),
    );
    check(
      "不超过 5 个：全露出，没有折叠行",
      (await rows("少").count()) === 3 && (await more("少").count()) === 0,
    );
    await shot("fold-1-collapsed");
    await more("多").click();
    await sleep(300);
    check(
      "点「显示更多」：8 个全露出，那一行变成「收起」",
      (await rows("多").count()) === 8 &&
        (await more("多").textContent())?.trim() === "收起",
    );
    await shot("fold-2-expanded");
    await more("多").click();
    await sleep(300);
    check("点「收起」：回到 5 个", (await rows("多").count()) === 5);

    // 2) 置顶按钮
    const fifth = rows("多").nth(4);
    const fifthTitle = (await titlesOf("多"))[4];
    await fifth.hover();
    await sleep(200);
    await fifth.getByRole("button", { name: "置顶" }).click();
    await sleep(800);
    const afterPin = await titlesOf("多");
    check(
      "悬停行点「置顶」：它排到最前，置顶的不占名额（露出 1 个置顶 + 5 个其余，折起 2 个）",
      afterPin[0] === fifthTitle &&
        afterPin.length === 6 &&
        (await more("多").textContent())?.trim() === "显示更多 2 个",
      JSON.stringify(afterPin),
    );
    await shot("fold-3-pinned");
    await rows("多").first().hover();
    await sleep(200);
    await rows("多").first().getByRole("button", { name: "取消置顶" }).click();
    // 等取消置顶的推送回来（机器忙时 800ms 不够），超时了由下面的检查报失败
    await more("多")
      .filter({ hasText: "显示更多 3 个" })
      .waitFor({ timeout: 5000 })
      .catch(() => {});
    check(
      "再悬停点「取消置顶」：恢复，仍是 5 个 + 「显示更多 3 个」",
      (await rows("多").count()) === 5 &&
        (await more("多").textContent())?.trim() === "显示更多 3 个",
    );

    // 3) 正在看的会话在折叠线之后也露出；搜索时不折叠
    await more("多").click(); // 展开
    await sleep(300);
    await rows("多").last().locator(".u-lrow-main").click(); // 会话 1：最后一个
    await sleep(800);
    await more("多").click(); // 收起
    await sleep(300);
    const keep = await titlesOf("多");
    check(
      "正在看的会话排在折叠线之后：收起后它仍露出（5 个 + 它，折起 2 个）",
      keep.includes("多会话 1") &&
        keep.length === 6 &&
        (await more("多").textContent())?.trim() === "显示更多 2 个",
      JSON.stringify(keep),
    );
    await shot("fold-4-current-kept");
    await page.getByPlaceholder(/搜索/).fill("多会话");
    await sleep(500);
    check(
      "搜索时不折叠：8 个全在，没有折叠行",
      (await rows("多").count()) === 8 && (await more("多").count()) === 0,
    );
    await page.getByPlaceholder(/搜索/).fill("");

    // ---------- 手机列表 ----------
    await pinned("多", 1, true); // 最旧的置顶
    const mctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
    });
    const mp = await mctx.newPage();
    mp.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    mp.on("response", (r) => {
      if (r.url().includes("/api/v1/") && r.status() >= 400)
        problems.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });
    const pairing = await api("POST", "/devices/pairing", {});
    await mp.goto(`${origin}/m/?pair=${pairing.code}`);
    await mp.waitForSelector(".sh-gate input");
    await mp.locator(".sh-gate input").fill("测试手机");
    await mp.getByRole("button", { name: "添加" }).click();
    await mp.waitForSelector(".m-row");
    await mp.goto(`${origin}/m/`);
    await mp.waitForSelector(".m-ws");
    await sleep(600);
    const mws = mp.locator(".m-ws", {
      has: mp.locator(".m-ws-h", { hasText: /^多$/ }),
    });
    const mrows = async () =>
      (await mws.locator(".m-row").allTextContents()).map(
        (t) => (t.match(/多会话 \d/) ?? [t.trim().slice(0, 12)])[0],
      );
    const first = await mrows();
    check(
      "手机列表：置顶的（会话 1）排最前且不占名额，其余先露 5 个，「显示更多 2 个」",
      first[0] === "多会话 1" &&
        first.length === 7 &&
        first[6] === "显示更多 2 个",
      JSON.stringify(first),
    );
    if (SHOTS) await mp.screenshot({ path: join(SHOTS, "fold-5-mobile.png") });
    await mws.getByText("显示更多 2 个").click();
    await sleep(300);
    check(
      "手机点「显示更多」：8 个会话全露出，折叠行消失",
      (await mws.locator(".m-row").count()) === 8,
    );

    // ---------- 收尾 ----------
    await sleep(300);
    const uniq = [...new Set(problems)];
    check(
      "全程没有控制台报错、没有失败的接口请求",
      uniq.length === 0,
      uniq.slice(0, 6).join(" | "),
    );
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (e) {
  check("脚本异常", false, String(e?.stack ?? e).slice(0, 700));
} finally {
  proc.kill();
  await fake.close?.();
  rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} 项通过`);
process.exit(failed === 0 ? 0 : 1);
