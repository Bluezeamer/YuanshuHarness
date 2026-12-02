// 工作区布局快捷键的真机检查：起真实 Server（临时数据目录与临时 HOME，真 PTY）+ 无头 Chromium，不需要真实模型。
//  1) Alt+方向键：焦点窗格换到那一侧最近的窗格；到头了不动；焦点在对话输入框里也生效，输入的字不丢；
//     换到的窗格里光标直接落在输入上：对话窗格落在输入框（接着敲就接在草稿后面）、没有输入的标签（文件管理器）落在页签按钮上
//  2) 终端里：Alt+方向键、Alt+W 照常生效、不传给终端（对照：Alt+Q 会让终端收到 ESC q）；换到终端窗格后光标直接在终端里，不用再点
//  3) CodeMirror 里：Alt+方向键也能离开编辑器（不再被编辑器吃掉）；换回编辑器窗格，光标落在正文末尾，敲的字接在末尾；Alt+W 仍然生效
//  4) Ctrl+1…9 切到第 N 个窗口（不存在的窗口弹提示）；窗口条改名（双击 / 右键 / F2、Esc 取消、刷新后还在）与版式对齐
//  5) Alt+1…9 切到当前窗格的第 N 个标签、Alt+` 回到上一个用过的标签（连按互换）、Alt+[ / Alt+] 上一个 / 下一个（绕回）
//  6) 设置页盖在上面、弹窗开着时不响应（Alt+W 不会关掉后面的标签）
//  7) 设置 · 快捷键：录键、冲突提示、保存到 Server；刷新与另一个浏览器里同样生效；全部恢复默认；页面能滚到底
//  8) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-keys.mjs [--shots 目录]
import { spawn } from "node:child_process";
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
const base = mkdtempSync(join(repo, "tmp", "keys-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
writeFileSync(join(work, "lines.txt"), "第一行\n第二行\n");
// 临时 HOME：Server 读 <HOME>/.pi/agent，ysHome 是 <HOME>/.ys，不碰真实的配置
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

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
  const ws = await api("POST", "/workspaces", {
    name: "键位验",
    directories: [{ path: work }],
  });
  await api("POST", "/sessions", { workspaceId: ws.id });

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1700, height: 960 } })
    ).newPage();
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
    const panes = () =>
      page.$$eval(".ws-pane", (els) =>
        els.map((e) => ({
          pid: e.getAttribute("data-pid"),
          left: Math.round(e.getBoundingClientRect().left),
          focus: e.getAttribute("data-focus") === "true",
          tabs: e.querySelectorAll(".ws-pn-tab").length,
        })),
      );
    // 窗格从左到右排好；返回焦点在第几个
    const layout = async () => {
      const ps = (await panes()).sort((a, b) => a.left - b.left);
      return { ps, at: ps.findIndex((p) => p.focus) };
    };
    const winBar = () =>
      page.$$eval('[role="tablist"][aria-label="窗口"] [role="tab"]', (els) =>
        els.map((e) => e.getAttribute("aria-selected") === "true"),
      );

    await page.goto(origin);
    await page.waitForSelector(".sh-app");
    await page.locator(".rl-wh", { hasText: "键位验" }).click();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await sleep(800);

    // ---------- 1) Alt+方向键 ----------
    let lay = await layout();
    check(
      "起点：至少两个窗格，焦点在最左边的对话窗格",
      lay.ps.length >= 2 && lay.at === 0,
      JSON.stringify(lay),
    );
    const chatBox = page.locator("textarea").first();
    await chatBox.click();
    await chatBox.fill("还没发出去的草稿");
    await page.keyboard.press("Alt+ArrowRight");
    await sleep(200);
    lay = await layout();
    check(
      "焦点在对话输入框里按 Alt+→：焦点窗格换到右边那个，输入框里的字不丢",
      lay.at === 1 && (await chatBox.inputValue()) === "还没发出去的草稿",
      JSON.stringify(lay.ps.map((p) => p.focus)),
    );
    // 没有输入的标签（文件管理器）：键盘焦点落在页签按钮上
    const active = () =>
      page.evaluate(() => {
        const a = document.activeElement;
        return {
          role: a?.getAttribute("role") ?? null,
          tag: a?.tagName ?? null,
          cls: a?.className?.toString() ?? "",
          pane: a?.closest(".ws-pane")?.getAttribute("data-pid") ?? null,
        };
      });
    const rightPane = (await layout()).ps[1];
    const onTab = await active();
    check(
      "换到没有输入的窗格（文件管理器）：键盘焦点落在它的页签按钮上",
      onTab.role === "tab" && onTab.pane === rightPane?.pid,
      JSON.stringify(onTab),
    );
    await page.keyboard.press("Alt+ArrowLeft");
    await sleep(300);
    check("Alt+←：回到左边", (await layout()).at === 0);
    check(
      "换回对话窗格：光标直接落在输入框里，接着敲的字接在草稿后面",
      await (async () => {
        const a = await active();
        await page.keyboard.type("续");
        return (
          a.tag === "TEXTAREA" &&
          (await chatBox.inputValue()) === "还没发出去的草稿续"
        );
      })(),
    );
    await chatBox.fill("还没发出去的草稿");
    await page.keyboard.press("Alt+ArrowLeft");
    await sleep(200);
    check("已在最左：Alt+← 不动", (await layout()).at === 0);
    await shot("keys-1-panes");

    // ---------- 2) 终端里 ----------
    // 在最右的窗格里新开一个终端标签
    const lastPane = page.locator(".ws-pane").last();
    await lastPane.getByRole("button", { name: "新建标签页" }).click();
    await page.getByRole("menuitem", { name: /终端/ }).click();
    const term = page.locator(".xterm");
    await term.waitFor({ timeout: 15000 });
    await sleep(1200);
    await term.click();
    // cat -v 把收到的控制字符写成 ^[ 形式，看得出终端有没有收到按键
    await page.keyboard.type("cat -v");
    await page.keyboard.press("Enter");
    await sleep(600);
    const screen = () =>
      page
        .locator(".xterm-rows")
        .first()
        .evaluate((e) => e.textContent ?? "");
    const rightMost = (await layout()).ps.length - 1;
    check(
      "点进终端：焦点窗格是终端所在的最右窗格",
      (await layout()).at === rightMost,
    );
    await page.keyboard.press("Alt+KeyQ");
    await sleep(500);
    check(
      "对照：终端里按 Alt+Q，终端确实收到了 ESC q（cat -v 显示 ^[q）",
      (await screen()).includes("^[q"),
      (await screen()).slice(-120),
    );
    await page.keyboard.press("Alt+ArrowRight"); // 已在最右：什么都不动，也不能传给终端
    await sleep(500);
    const s2 = await screen();
    check(
      "终端里按 Alt+→：不传给终端（屏上没有 ^[[1;3C 之类）",
      !s2.includes("^[[1;3C") && !s2.includes("^[f") && !s2.includes("^[[C"),
      s2.slice(-160),
    );
    await page.keyboard.press("Alt+ArrowLeft");
    await sleep(300);
    const afterLeft = await layout();
    check(
      "终端里按 Alt+←：焦点窗格换到左边那个",
      afterLeft.at === rightMost - 1,
      JSON.stringify(afterLeft.ps.map((p) => p.focus)),
    );
    await shot("keys-2-terminal");

    // 换回终端窗格：光标直接在终端里（不用点），敲的字进终端；前台有 cat，回显在屏上
    await page.keyboard.press("Alt+ArrowRight");
    await sleep(400);
    const inTerm = await page.evaluate(() =>
      document.activeElement?.classList.contains("xterm-helper-textarea"),
    );
    await page.keyboard.type("TERMOK");
    await page.keyboard.press("Enter");
    await sleep(500);
    check(
      "换到终端窗格：光标直接在终端里，不用再点；敲的字进了终端",
      inTerm === true && (await screen()).includes("TERMOK"),
      (await screen()).slice(-80),
    );

    // Alt+W 关终端标签：前台有 cat，会先问「关闭终端？」，确认后才关
    const termTabs = () => page.locator('.ws-pn-tab[data-type="term"]').count();
    const before = await termTabs();
    await page.keyboard.press("Alt+KeyW");
    await page.getByRole("button", { name: "关闭终端" }).click();
    await sleep(800);
    check(
      "终端里按 Alt+W：走关闭终端的确认，确认后终端标签关掉",
      (await termTabs()) === before - 1,
      `${before} → ${await termTabs()}`,
    );

    // ---------- 3) CodeMirror ----------
    // 回到文件管理器标签，双击 lines.txt 固定预览
    await page
      .locator('.ws-pane .ws-pn-tab[data-type="files"] [role="tab"]')
      .first()
      .click();
    const row = page.getByText("lines.txt").first();
    await row.waitFor({ timeout: 15000 });
    await row.dblclick();
    const cm = page.locator(".ws-pv .cm-content");
    await cm.waitFor({ timeout: 15000 });
    await cm.click();
    const textOf = () => cm.evaluate((e) => e.innerText.replace(/\n+$/, ""));
    const paneWithEditor = async () =>
      page.evaluate(
        () =>
          document
            .querySelector(".ws-pv")
            ?.closest(".ws-pane")
            ?.getAttribute("data-pid") ?? null,
      );
    const editorPane = await paneWithEditor();
    check(
      "点进编辑器：焦点窗格是编辑器所在的窗格",
      (await layout()).ps[(await layout()).at]?.pid === editorPane,
    );
    await page.keyboard.press("Alt+ArrowLeft");
    await sleep(300);
    check(
      "CodeMirror 里按 Alt+←：能离开编辑器，窗格焦点换到左边，正文没被动",
      (await layout()).ps[(await layout()).at]?.pid !== editorPane &&
        (await textOf()) === "第一行\n第二行",
      JSON.stringify(await textOf()),
    );
    await page.keyboard.press("Alt+ArrowRight");
    await sleep(400);
    const inEditor = await page.evaluate(
      () => !!document.activeElement?.closest(".cm-content"),
    );
    await page.keyboard.type("尾");
    check(
      "换回编辑器窗格：光标直接在编辑器里、落在正文末尾，敲的字接在末尾",
      inEditor === true && (await textOf()) === "第一行\n第二行\n尾",
      JSON.stringify(await textOf()),
    );
    await shot("keys-3-codemirror");
    const previewTabs = await page
      .locator('.ws-pn-tab[data-type="preview"]')
      .count();
    await page.keyboard.press("Alt+KeyW");
    await sleep(500);
    check(
      "CodeMirror 里按 Alt+W 仍然关标签（改动没保存时只是丢草稿，由标签自己的守卫管）",
      (await page.locator('.ws-pn-tab[data-type="preview"]').count()) <
        previewTabs,
    );

    // ---------- 4) Ctrl+数字切窗口、窗口改名 ----------
    await page.getByRole("button", { name: "新建窗口" }).click();
    await sleep(500);
    check(
      "新建窗口后在第 2 个窗口",
      JSON.stringify(await winBar()) === "[false,true]",
    );
    await page.keyboard.press("Control+Digit1");
    await sleep(300);
    check(
      "Ctrl+1：回到第 1 个窗口",
      JSON.stringify(await winBar()) === "[true,false]",
    );
    await page.keyboard.press("Control+Digit2");
    await sleep(300);
    check(
      "Ctrl+2：切到第 2 个窗口",
      JSON.stringify(await winBar()) === "[false,true]",
    );
    await page.keyboard.press("Control+Digit3");
    await sleep(300);
    check(
      "Ctrl+3：窗口不存在，停在原处并给提示",
      JSON.stringify(await winBar()) === "[false,true]" &&
        (await page.getByText("窗口 3 不存在").count()) > 0,
    );
    await page.keyboard.press("Control+Digit1");
    await sleep(300);

    const winNames = () =>
      page.$$eval('[role="tablist"][aria-label="窗口"] [role="tab"]', (els) =>
        els.map((e) => e.textContent),
      );
    // 窗口条的文字与窗格头的图标左对齐（窗口条左缘不再比窗格头缩进一截）
    const aligned = await page.evaluate(() => {
      const l = document
        .querySelector(".u-wbar-label")
        ?.getBoundingClientRect();
      const i = document
        .querySelector(".u-strip-tab svg")
        ?.getBoundingClientRect();
      return l && i ? Math.abs(l.left - i.left) : null;
    });
    check(
      "窗口条的文字与窗格头的图标左对齐（差 ≤1px）",
      aligned !== null && aligned <= 1,
      String(aligned),
    );
    await page.getByRole("tab", { name: "窗口 2" }).dblclick();
    await page.getByRole("textbox", { name: "窗口名称" }).fill("干活");
    await page.keyboard.press("Enter");
    await sleep(300);
    check(
      "双击窗口改名：Enter 确认，窗口条显示新名字",
      JSON.stringify(await winNames()) === '["窗口 1","干活"]',
      JSON.stringify(await winNames()),
    );
    await page.getByRole("tab", { name: "干活" }).dblclick();
    await page.getByRole("textbox", { name: "窗口名称" }).fill("不该保存");
    await page.keyboard.press("Escape");
    await sleep(300);
    check(
      "改名时按 Esc：取消，名字不变（输入框移除时的失焦不会把它提交）",
      JSON.stringify(await winNames()) === '["窗口 1","干活"]',
      JSON.stringify(await winNames()),
    );
    await page.getByRole("tab", { name: "窗口 1" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "重命名" }).click();
    await page.getByRole("textbox", { name: "窗口名称" }).fill("首页");
    await page.keyboard.press("Enter");
    await sleep(300);
    await page.getByRole("tab", { name: "首页" }).click(); // F2 改的是当前窗口
    await page.keyboard.press("F2");
    await page.getByRole("textbox", { name: "窗口名称" }).fill("   ");
    await page.keyboard.press("Enter");
    await sleep(300);
    check(
      "右键菜单「重命名」改名；F2 改名，清空 = 恢复默认的「窗口 N」",
      JSON.stringify(await winNames()) === '["窗口 1","干活"]',
      JSON.stringify(await winNames()),
    );
    await page.getByRole("tab", { name: "窗口 1" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "重命名" }).click();
    await page
      .getByRole("textbox", { name: "窗口名称" })
      .fill("一个非常非常非常非常长的窗口名字");
    await page.keyboard.press("Enter");
    await sleep(300);
    const clipped = await page.$$eval(".u-wbar-label", (els) =>
      els.map((e) => e.scrollWidth > e.clientWidth),
    );
    check(
      "名字太长：省略号截断，悬停（title）能看到全名",
      clipped[0] === true &&
        (await page
          .getByRole("tab", { name: "一个非常非常非常非常长的窗口名字" })
          .getAttribute("title")) === "一个非常非常非常非常长的窗口名字",
      JSON.stringify(clipped),
    );
    await shot("keys-4-window-names");
    await sleep(1500); // 布局去抖 800ms 后保存
    await page.reload();
    await page.waitForSelector(".u-wbar");
    await sleep(800);
    check(
      "刷新后窗口名还在（跟着布局存在 Server）",
      JSON.stringify(await winNames()) ===
        '["一个非常非常非常非常长的窗口名字","干活"]',
      JSON.stringify(await winNames()),
    );
    await page
      .getByRole("tab", { name: "一个非常非常非常非常长的窗口名字" })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "重命名" }).click();
    await page.getByRole("textbox", { name: "窗口名称" }).fill("");
    await page.keyboard.press("Enter");
    await sleep(300);
    check(
      "清空名字：恢复默认「窗口 1」",
      JSON.stringify(await winNames()) === '["窗口 1","干活"]',
      JSON.stringify(await winNames()),
    );

    // ---------- 5) Alt+数字切标签、Alt+` 来回、Alt+[ / ] ----------
    // 第 1 个窗口的左窗格（对话）里再开两个文件标签，共三个
    const leftPane = page.locator(".ws-pane").first();
    await leftPane.locator(".ws-pn-tab [role=tab]").first().click();
    for (let i = 0; i < 2; i++) {
      await leftPane.getByRole("button", { name: "新建标签页" }).click();
      await page.getByRole("menuitem", { name: /^文件/ }).first().click();
      await sleep(300);
    }
    const tabIndex = () =>
      page.evaluate(() => {
        const p = document.querySelector('.ws-pane[data-focus="true"]');
        const tabs = [...(p?.querySelectorAll(".ws-pn-tab [role=tab]") ?? [])];
        return {
          n: tabs.length,
          at: tabs.findIndex((t) => t.getAttribute("aria-selected") === "true"),
        };
      });
    check(
      "起点：焦点窗格里有三个标签，当前是最后一个",
      JSON.stringify(await tabIndex()) === '{"n":3,"at":2}',
      JSON.stringify(await tabIndex()),
    );
    await page.keyboard.press("Alt+Digit1");
    await sleep(250);
    check("Alt+1：切到第 1 个标签", (await tabIndex()).at === 0);
    await page.keyboard.press("Alt+Digit2");
    await sleep(250);
    check("Alt+2：切到第 2 个标签", (await tabIndex()).at === 1);
    await page.keyboard.press("Alt+Backquote");
    await sleep(250);
    check("Alt+`：回到上一个用过的（第 1 个）", (await tabIndex()).at === 0);
    await page.keyboard.press("Alt+Backquote");
    await sleep(250);
    check(
      "再按 Alt+`：又回到第 2 个（两个标签互换）",
      (await tabIndex()).at === 1,
    );
    await page.keyboard.press("Alt+Digit3");
    await page.keyboard.press("Alt+BracketRight");
    await sleep(250);
    check("Alt+]：最后一个再往后，绕回第 1 个", (await tabIndex()).at === 0);
    await page.keyboard.press("Alt+BracketLeft");
    await sleep(250);
    check("Alt+[：第 1 个再往前，绕回最后一个", (await tabIndex()).at === 2);
    await page.keyboard.press("Alt+Digit9");
    await sleep(250);
    check(
      "Alt+9：没有第 9 个标签，停在原处并给提示",
      (await tabIndex()).at === 2 &&
        (await page.getByText("没有第 9 个标签").count()) > 0,
    );
    await page.keyboard.press("Alt+Digit1");
    await sleep(250);
    check(
      "切标签后键盘焦点跟过去：对话标签里光标直接在输入框",
      await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"),
    );

    // ---------- 6) 盖在上面时不响应 ----------
    const tabsNow = async () => (await panes()).reduce((a, p) => a + p.tabs, 0);
    const n0 = await tabsNow();
    await page.getByText("设置", { exact: true }).first().click();
    await page.waitForSelector(".sh-settings");
    await page.keyboard.press("Alt+KeyW");
    await sleep(400);
    await page.goBack();
    await page.waitForSelector(".ws-pane");
    check("设置页盖在上面：Alt+W 不会关掉后面的标签", (await tabsNow()) === n0);
    await page.getByRole("button", { name: "新建标签页" }).first().click();
    await page.waitForSelector('[role="menu"]');
    await page.keyboard.press("Alt+KeyW");
    await sleep(400);
    check(
      "菜单开着：Alt+W 不响应（标签数没变，菜单还在）",
      (await tabsNow()) === n0 &&
        (await page.locator('[role="menu"]').count()) > 0,
    );
    await page.keyboard.press("Escape");

    // ---------- 7) 设置 · 快捷键 ----------
    await page.goto(`${origin}/settings/keys`);
    await page.waitForSelector(".sh-settings");
    const keyBtn = (name) =>
      page.getByRole("button", { name: new RegExp(`^${name}：.*点击修改$`) });
    await keyBtn("回到上一个用过的标签").waitFor();
    check(
      "快捷键页：按分组列出，默认键显示成 Ctrl+K / Alt+` 这类平台中立文字",
      (await keyBtn("打开命令面板").textContent()) === "CtrlK" &&
        (await keyBtn("回到上一个用过的标签").textContent()) === "Alt`" &&
        (await page.getByRole("region", { name: "固定的按键" }).count()) === 1,
    );
    const scroll = await page.evaluate(() => {
      const sc = document.querySelector(".sh-settings .st-scroll");
      if (!sc) return null;
      const before = sc.scrollTop;
      sc.scrollTop = sc.scrollHeight;
      return {
        overflow: sc.scrollHeight > sc.clientHeight,
        moved: sc.scrollTop > before,
        lastVisible: (() => {
          const rows = document.querySelectorAll(
            '.sh-settings [aria-label="固定的按键"] .u-row',
          );
          const r = rows[rows.length - 1]?.getBoundingClientRect();
          const box = sc.getBoundingClientRect();
          return !!r && r.bottom <= box.bottom + 1 && r.top >= box.top;
        })(),
      };
    });
    check(
      "页面自己能滚：滚到底时最后一条固定按键完整可见",
      scroll?.overflow === true && scroll.moved && scroll.lastVisible,
      JSON.stringify(scroll),
    );
    await page.evaluate(() => {
      const sc = document.querySelector(".sh-settings .st-scroll");
      if (sc) sc.scrollTop = 0;
    });
    await keyBtn("回到上一个用过的标签").click();
    await page.keyboard.press("Control+KeyK");
    check(
      "录键冲突：按 Ctrl+K（命令面板在用）给出原因，仍在录键",
      (await page.getByText("已被「打开命令面板」使用").count()) === 1 &&
        (await page.getByText("按下新的组合键…").count()) === 1,
    );
    await page.keyboard.press("Alt+KeyQ");
    await sleep(200);
    check(
      "按 Alt+Q：键位按钮显示新键，出现保存条（还没保存）",
      (await keyBtn("回到上一个用过的标签").textContent()) === "AltQ" &&
        (await page.getByRole("button", { name: "保存" }).count()) === 1 &&
        JSON.stringify((await api("GET", "/keybindings")).bindings) === "{}",
    );
    await shot("keys-7-settings");
    await page.getByRole("button", { name: "保存" }).click();
    await sleep(500);
    check(
      "保存：键位存到 Server（只存改过的一项）",
      JSON.stringify((await api("GET", "/keybindings")).bindings) ===
        '{"tab.last":"Alt+KeyQ"}',
      JSON.stringify(await api("GET", "/keybindings")),
    );
    await page.goto(origin);
    await page.waitForSelector(".ws-pane");
    await sleep(1000);
    await page.keyboard.press("Alt+Digit1");
    await sleep(250);
    await page.keyboard.press("Alt+Digit2");
    await sleep(250);
    await page.keyboard.press("Alt+KeyQ");
    await sleep(250);
    const afterQ = (await tabIndex()).at;
    await page.keyboard.press("Alt+Backquote");
    await sleep(250);
    check(
      "回到工作区：新键 Alt+Q 回到上一个标签，旧键 Alt+` 不再触发",
      afterQ === 0 && (await tabIndex()).at === 0,
      `afterQ=${afterQ} afterBackquote=${(await tabIndex()).at}`,
    );
    // 另一个浏览器（全新上下文）载入后用的是同一份键位
    const other = await (
      await browser.newContext({ viewport: { width: 1700, height: 960 } })
    ).newPage();
    await other.goto(origin);
    await other.waitForSelector(".ws-pane");
    await sleep(1200);
    const otherTabs = () =>
      other.evaluate(() => {
        const p = document.querySelector('.ws-pane[data-focus="true"]');
        const tabs = [...(p?.querySelectorAll(".ws-pn-tab [role=tab]") ?? [])];
        return tabs.findIndex(
          (t) => t.getAttribute("aria-selected") === "true",
        );
      });
    await other.keyboard.press("Alt+Digit1");
    await sleep(250);
    await other.keyboard.press("Alt+Digit2");
    await sleep(250);
    await other.keyboard.press("Alt+KeyQ");
    await sleep(250);
    check(
      "另一个浏览器里 Alt+Q 同样生效（键位跟着 Server 走）",
      (await otherTabs()) === 0,
      String(await otherTabs()),
    );
    await other.close();

    await page.goto(`${origin}/settings/keys`);
    await keyBtn("回到上一个用过的标签").waitFor();
    check(
      "再进快捷键页：显示的是保存过的键位",
      (await keyBtn("回到上一个用过的标签").textContent()) === "AltQ",
    );
    await page.getByRole("button", { name: "全部恢复默认" }).click();
    await page.getByRole("button", { name: "保存" }).click();
    await sleep(500);
    check(
      "全部恢复默认并保存：Server 里的键位表清空",
      JSON.stringify((await api("GET", "/keybindings")).bindings) === "{}" &&
        (await keyBtn("回到上一个用过的标签").textContent()) === "Alt`",
    );
    await page.goto(origin);
    await page.waitForSelector(".ws-pane");

    // ---------- 8) 收尾 ----------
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
  rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} 项通过`);
process.exit(failed === 0 ? 0 : 1);
