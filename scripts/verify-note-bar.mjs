// 画布笔记视图工具条在窄窗格里的真机检查：起真实 Server（临时数据目录与临时 HOME）+ 无头 Chromium，不需要真实模型。
// 笔记视图的控件（预览 / 编辑、添加到对话、未保存、还原、保存）挤在右侧那一列里，最挤的情况是：名字很长、有未保存的改动。
//  1) 默认布局下（工具条三百多像素）：「预览 / 编辑」各一行不换行，所有控件都落在工具条里，工具条不溢出；
//     「添加到对话」只剩图标（读屏名字还在）
//  2) 再窄（视口缩到 900）：「添加到对话」整个收起，「保存」仍在工具条里
//  3) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-note-bar.mjs [--shots 目录]
import { execSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
const base = mkdtempSync(join(repo, "tmp", "notebar-"));
const work = `${realpathSync(base)}/work`;
const dir = join(work, "proj");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "a.md"), "# a\n");
// 项目是个 git 仓库：创建画布时要把 .canvas/ 写进它的 info/exclude
execSync(
  "git init -q && git add -A && git -c user.name=t -c user.email=t@t.t commit -qm init",
  { cwd: dir },
);
// 临时 HOME：Server 读 <HOME>/.pi/agent，不碰真实的配置
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

const port = 19300 + Math.floor(Math.random() * 90);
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
  { stdio: "ignore", cwd: work, env: { ...process.env, HOME: home } },
);
const api = async (method, path, body) => {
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
  const ws = await api("POST", "/workspaces", {
    name: "笔记条",
    directories: [{ path: dir }],
  });
  await api("POST", "/sessions", { workspaceId: ws.body.id });

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1860, height: 1000 } })
    ).newPage();
    page.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    page.on("console", (m) => {
      if (m.type() === "error")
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

    await page.goto(origin);
    await page.waitForSelector(".sh-app");
    await page.locator(".rl-wh", { hasText: "笔记条" }).click();
    await page.waitForSelector(".ws-pane");
    await sleep(800);
    await page
      .locator(".ws-pane", {
        has: page.locator('.ws-pn-tab[data-type="files"]'),
      })
      .getByRole("button", { name: "新建标签页" })
      .click();
    await page.getByRole("menuitem", { name: "画布" }).click();
    await page.waitForSelector(".cv");
    await sleep(500);
    await page.getByRole("button", { name: "新建画布" }).last().click();
    await page.getByLabel("名字", { exact: true }).fill("想法");
    await page.locator('button[type="submit"]', { hasText: "新建" }).click();
    await page.waitForSelector(".cv .react-flow");
    await sleep(500);
    if ((await page.locator(".cv-tree").count()) === 0)
      await page.getByRole("button", { name: "展开树栏" }).click();
    await page
      .locator(".cv-tree-head")
      .getByRole("button", { name: "新建" })
      .click();
    await page.getByRole("menuitem", { name: "新建笔记" }).click();
    // 名字取长一点：工具条上的名字是最先让出位置的
    const name = page.getByLabel("名字", { exact: true });
    await name.fill("一篇名字相当长的用户研究笔记");
    await name.press("Enter");
    await page.locator(".cv-note").waitFor({ timeout: 10000 });
    await sleep(800);
    // 敲几个字，「未保存 / 还原 / 保存」都出来：最挤的情况
    await page.locator(".cv-note-edit .cm-content").click();
    await page.keyboard.type("先写几个字");
    await sleep(300);

    // 量工具条：宽度、是否溢出、「预览 / 编辑」各占几行、哪些按钮跑到了条外
    const measure = () =>
      page.evaluate(() => {
        const bar = document.querySelector(".cv-bar");
        const box = bar.getBoundingClientRect();
        const lines = (el) => {
          const r = document.createRange();
          r.selectNodeContents(el);
          return new Set([...r.getClientRects()].map((x) => Math.round(x.top)))
            .size;
        };
        const shown = (el) => el.getBoundingClientRect().width > 0;
        const buttons = [...document.querySelectorAll(".cv-tail button")];
        const quote = document.querySelector(".cv-tail .cv-quote");
        return {
          width: Math.round(box.width),
          overflow: bar.scrollWidth > bar.clientWidth + 1,
          segLines: [
            ...document.querySelectorAll(".cv-tail .u-seg button"),
          ].map(lines),
          outside: buttons
            .filter(
              (b) =>
                shown(b) &&
                (b.getBoundingClientRect().left < box.left - 1 ||
                  b.getBoundingClientRect().right > box.right + 1),
            )
            .map((b) => b.textContent),
          save: buttons.some((b) => b.textContent === "保存" && shown(b)),
          quoteShown: quote ? shown(quote) : null,
          quoteName: quote?.getAttribute("aria-label") ?? null,
          quoteTextShown: quote?.querySelector(".cv-quotetxt")
            ? shown(quote.querySelector(".cv-quotetxt"))
            : null,
        };
      });
    const fits = (m) =>
      !m.overflow &&
      m.segLines.length === 2 &&
      m.segLines.every((n) => n === 1) &&
      m.outside.length === 0 &&
      m.save;

    const normal = await measure();
    await shot("note-bar-1-default");
    check(
      "默认布局：「预览 / 编辑」各一行、「保存」等控件都在工具条里、工具条不溢出；「添加到对话」只剩图标，读屏名字还在",
      normal.width < 520 &&
        fits(normal) &&
        normal.quoteShown === true &&
        normal.quoteTextShown === false &&
        normal.quoteName === "添加到对话",
      JSON.stringify(normal),
    );

    await page.setViewportSize({ width: 900, height: 1000 });
    await sleep(800);
    const narrow = await measure();
    await shot("note-bar-2-narrow");
    check(
      "更窄：「添加到对话」整个收起，「保存」与「预览 / 编辑」仍完整在工具条里",
      narrow.width < normal.width &&
        fits(narrow) &&
        narrow.quoteShown === false,
      JSON.stringify(narrow),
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
  // 机器上全局 pi 扩展的 fs.watch 句柄会让优雅退出一直挂着，等 5 秒不退就强杀
  await Promise.race([new Promise((r) => proc.on("exit", r)), sleep(5000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true });
}

const uniq = [...new Set(problems)];
check(
  "全程没有控制台报错、没有失败的接口请求",
  uniq.length === 0,
  uniq.slice(0, 5).join(" | "),
);
if (crashed) {
  console.error(`脚本异常：${crashed.stack ?? crashed}`);
  process.exit(1);
}
const failed = results.filter((x) => !x).length;
console.log(
  failed
    ? `未通过：${failed} 项`
    : `PASS  笔记工具条窄窗格：${results.length}/${results.length} 项通过`,
);
process.exit(failed ? 1 : 0);
