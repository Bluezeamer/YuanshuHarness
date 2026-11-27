// 小项优化的真机检查：起真实 Server（临时数据目录）+ 假模型 + 无头 Chromium。jsdom 测不出的版式、拖拽与键盘行为在这里验。
//  1) 输入框聚焦时 PageUp / PageDown 滚对话流：对话流往上 / 往下翻将近一屏，输入框里的光标不动；带 Shift 的不拦
//  2) 子代理观测标签的输入栏与主会话同一套外壳：720 居中、与对话流的阅读列对齐，不再撑满窗格
//  3) 编辑文件时「磁盘上的文件已被改动」只在磁盘相对开始编辑时的版本真的变了才出现：
//     同内容重写（只动 mtime）不提示，内容真变了才提示，还原后提示消失、编辑器里是磁盘现在的内容；只动 mtime 的情况下保存不报冲突
//  4) 拖标签到含 iframe 的窗格（HTML 预览）：指针在 iframe 上时窗格也能收到落点（反向对照：放开 iframe 的指针事件就收不到）
//  5) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-polish.mjs [--shots 目录]
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
const base = mkdtempSync(join(repo, "tmp", "polish-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
// 临时 HOME：Server 读 <HOME>/.pi/agent，不碰真实的 ~/.pi
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

const NOTE = join(work, "note.md");
writeFileSync(NOTE, "# 笔记\n\n原来的正文\n");
writeFileSync(join(work, "page.html"), "<h1 id=h>页面</h1><p>内容</p>\n");

const turn = (n) => ({
  text: `${Array.from({ length: 20 }, (_, k) => `第 ${n} 轮第 ${k + 1} 段，用来把对话流撑高。`).join("\n\n")}\n\n结束标记 END${n}`,
});
// 前 3 轮纯文字；第 4 轮派一个子代理（子代理的那一次请求拿到下一条）；第 6 条是主会话的收尾
const fake = await startFakeModel(
  [
    turn(1),
    turn(2),
    turn(3),
    { tools: [{ name: "spawn_subagent", args: { task: "数一数" } }] },
    { text: "子代理做完了。结束标记 SUBEND" },
    { text: "主会话收尾。结束标记 PARENTEND" },
  ],
  { delay: 0 },
);

const port = 18300 + Math.floor(Math.random() * 90);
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
    headers: { "content-type": "application/json" },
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
  const ws = await api("POST", "/workspaces", {
    name: "打磨",
    directories: [{ path: work }],
  });
  await api("POST", "/sessions", { workspaceId: ws.id });

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1600, height: 960 } })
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
    await page.locator(".rl-wh", { hasText: "打磨" }).click();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await sleep(600);

    // ---------- 1) PageUp / PageDown ----------
    const chatBox = page.locator("textarea").first();
    const ask = async (text, mark) => {
      await chatBox.fill(text);
      await chatBox.press("Enter");
      await page.getByText(mark).first().waitFor({ timeout: 30000 });
      await sleep(400);
    };
    await ask("问一", "END1");
    await ask("问二", "END2");
    await ask("问三", "END3");
    const stream = () =>
      page.evaluate(() => {
        const el = document.querySelector("[data-chat-stream]");
        return el
          ? {
              top: el.scrollTop,
              client: el.clientHeight,
              gap: el.scrollHeight - el.scrollTop - el.clientHeight,
            }
          : null;
      });
    const s0 = await stream();
    check("前置：对话流高于视口且贴在底部", s0.gap <= 2 && s0.top > s0.client);
    await chatBox.fill("abc");
    await chatBox.focus();
    const caret = () => chatBox.evaluate((el) => el.selectionStart);
    const c0 = await caret();
    await page.keyboard.press("PageUp");
    await sleep(300);
    const s1 = await stream();
    const moved = s0.top - s1.top;
    check(
      "输入框聚焦时 PageUp：对话流往上翻将近一屏",
      moved > s0.client * 0.7 && moved < s0.client * 1.05,
      `翻了 ${Math.round(moved)}px（一屏 ${s0.client}px）`,
    );
    check("PageUp 没有移动输入框里的光标", (await caret()) === c0);
    await page.keyboard.press("PageDown");
    await sleep(300);
    const s2 = await stream();
    check("PageDown：对话流往下翻回来", s2.top - s1.top > s0.client * 0.7);
    const before = (await stream()).top;
    await page.keyboard.press("Shift+PageUp");
    await sleep(300);
    check(
      "带 Shift 的 PageUp 不拦（对话流没动）",
      (await stream()).top === before,
    );
    await chatBox.fill("");
    await shot("polish-1-pgup");

    // ---------- 2) 子代理观测标签的输入栏 ----------
    await ask("派个子代理", "PARENTEND");
    // 树里最外层是主代理，子代理是它下面的 [data-subagent]
    const row = page
      .locator("[data-subagent] [data-subagent] .u-lrow-main")
      .first();
    // 窗格窄时右栏是竖排标签、悬停向左展开成卡片；宽时树常驻
    if (!(await row.isVisible().catch(() => false)))
      await page.locator('[data-rail="sub"]').hover();
    await row.waitFor({ timeout: 20000 }).catch(async (e) => {
      await shot("polish-2-no-sub-row");
      throw e;
    });
    await row.click();
    await page.locator("[data-exec-form]").waitFor({ timeout: 15000 });
    await sleep(500);
    const geo = await page.evaluate(() => {
      const f = document.querySelector("[data-exec-form]");
      const card = f.querySelector(".ch-rin");
      const pane = f.closest(".ws-pane");
      const cr = card.getBoundingClientRect();
      const pr = pane.getBoundingClientRect();
      return {
        card: { l: cr.left, r: cr.right, w: cr.width },
        pane: { l: pr.left, r: pr.right, w: pr.width },
        formClass: f.className,
      };
    });
    const leftGap = geo.card.l - geo.pane.l;
    const rightGap = geo.pane.r - geo.card.r;
    check(
      "子代理输入栏用主会话的 ch-dock 外壳",
      geo.formClass.includes("ch-dock"),
    );
    check(
      "子代理输入卡不超过 720 宽，且在窗格里水平居中",
      geo.card.w <= 721 && Math.abs(leftGap - rightGap) <= 2,
      `卡宽 ${Math.round(geo.card.w)}，窗格宽 ${Math.round(geo.pane.w)}，左右空隙 ${Math.round(leftGap)} / ${Math.round(rightGap)}`,
    );
    check(
      "窗格比 720 宽时，输入卡没有撑满窗格",
      geo.pane.w <= 760 || geo.card.w < geo.pane.w - 40,
    );
    await shot("polish-2-sub-composer");

    // ---------- 3) 编辑文件：「磁盘上的文件已被改动」按基线判断 ----------
    await page.locator(".ws-pn-tab[data-type='files']").first().click();
    await page
      .locator('.ws-fm-row[data-name="note.md"] .u-lrow-main')
      .dblclick();
    await page.locator(".ws-pv-edit .cm-content").waitFor({ timeout: 15000 });
    await page.locator(".ws-pv-edit .cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("我在编辑");
    await page.locator(".ws-pv-dirty").waitFor({ timeout: 5000 });
    const banner = page.getByText("磁盘上的文件已被改动");
    // 同内容重写：只动 mtime
    writeFileSync(NOTE, "# 笔记\n\n原来的正文\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(NOTE, later, later);
    await sleep(3500);
    check(
      "同内容重写（只动 mtime）：没有「已被改动」提示",
      (await banner.count()) === 0,
    );
    // 内容真的变了
    writeFileSync(NOTE, "# 笔记\n\n别处改过的正文\n");
    await banner.waitFor({ timeout: 8000 }).catch(() => {});
    check("内容真的变了：出现「已被改动」提示", (await banner.count()) === 1);
    await shot("polish-3-moved");
    await page.getByRole("button", { name: "还原" }).click();
    await sleep(500);
    const afterRevert = await page
      .locator(".ws-pv-edit .cm-content")
      .innerText();
    check(
      "还原之后提示消失，编辑器里是磁盘现在的内容（别处改过的那一版），不是我敲的字也不是开始编辑时的旧版",
      (await banner.count()) === 0 &&
        afterRevert.includes("别处改过的正文") &&
        !afterRevert.includes("我在编辑"),
      JSON.stringify(afterRevert),
    );
    // 只动 mtime 时保存不报冲突：磁盘上写同样的内容（还原后基线就是现在这一版）
    writeFileSync(NOTE, "# 笔记\n\n别处改过的正文\n");
    await sleep(2000);
    await page.locator(".ws-pv-edit .cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("再改一点");
    await page.locator(".ws-pv-dirty").waitFor({ timeout: 5000 });
    const latest = new Date(Date.now() + 9000);
    utimesSync(NOTE, latest, latest);
    await page.keyboard.press("Control+s");
    await sleep(1200);
    // 冲突框的标题；「磁盘上的文件已被改动」那条提示文字里也含这几个字，所以按弹窗找
    const conflicted = await page.locator(".u-modal").count();
    const saved = await page.locator(".ws-pv-dirty").count();
    check(
      "只动 mtime、内容没变时保存：不弹冲突框，保存成功",
      conflicted === 0 && saved === 0,
      `冲突框 ${conflicted}，仍显示未保存 ${saved}`,
    );

    // ---------- 4) 拖标签到含 iframe 的窗格 ----------
    await page
      .locator('.ws-fm-row[data-name="page.html"] .u-lrow-main')
      .dblclick();
    await page.getByRole("radio", { name: "预览" }).click();
    await page.locator("iframe.ws-pv-html-frame").waitFor({ timeout: 10000 });
    await sleep(500);
    const framePane = page.locator(".ws-pane", {
      has: page.locator("iframe.ws-pv-html-frame"),
    });
    const chatTab = page
      .locator(".ws-pane:not(:has(iframe)) .ws-pn-tab[data-type='chat']")
      .first();
    const hasOtherPane = (await chatTab.count()) > 0;
    check("前置：对话标签在另一个窗格里", hasOtherPane);
    if (hasOtherPane) {
      const dzOver = async () => {
        const f = await page.locator("iframe.ws-pv-html-frame").boundingBox();
        const t = await chatTab.boundingBox();
        await page.mouse.move(t.x + 20, t.y + t.height / 2);
        await page.mouse.down();
        await page.mouse.move(t.x + 36, t.y + t.height / 2 + 6, { steps: 3 });
        // 指针落在 iframe 的正中
        await page.mouse.move(f.x + f.width / 2, f.y + f.height / 2, {
          steps: 12,
        });
        await page.mouse.move(f.x + f.width / 2 + 3, f.y + f.height / 2 + 2);
        await sleep(400);
        const dz = await framePane.first().getAttribute("data-dz");
        const dnd = await page.evaluate(
          () => document.documentElement.dataset.dnd ?? null,
        );
        await page.keyboard.press("Escape");
        await page.mouse.up();
        await sleep(300);
        return { dz, dnd };
      };
      const ok = await dzOver();
      check(
        "拖拽期间根元素带 data-dnd，指针在 iframe 上时窗格仍亮出落点",
        ok.dnd === "tab" && ok.dz !== null && ok.dz !== "",
        `dnd=${ok.dnd} dz=${ok.dz}`,
      );
      // 反向对照：把 iframe 的指针事件放开，窗格就收不到落点了
      await page.addStyleTag({
        content: "[data-dnd] iframe { pointer-events: auto !important; }",
      });
      const bad = await dzOver();
      check(
        "反向对照：放开 iframe 的指针事件，落点收不到（说明上面那条真是这个样式在起作用）",
        bad.dz === null || bad.dz === "",
        `dz=${bad.dz}`,
      );
      await shot("polish-4-iframe-drag");
    }

    // ---------- 5) 收尾 ----------
    await sleep(500);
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
  check("脚本异常", false, String(e?.stack ?? e).slice(0, 600));
} finally {
  proc.kill();
  await fake.close?.();
  rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} 项通过`);
process.exit(failed === 0 ? 0 : 1);
