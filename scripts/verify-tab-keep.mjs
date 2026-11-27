// 标签页状态保留的真机检查：起真实 Server（临时数据目录与临时 HOME）+ 假模型 + 无头 Chromium。jsdom 测不出的布局、滚动与 iframe 在这里验。
//  1) 对话流的滚动位置：离开底部后切走再切回、刷新页面，回到原来的位置；贴底的回来仍贴底
//  2) 画布标签保活：切走只是藏起来，缩放与位置、选中的卡片、编辑到一半的卡片原样都在；
//     藏着的画布不吃别处的删除键（xyflow 把删除键挂在 document 上，选中的卡片会被误删）
//  3) 画布的视口、笔记没保存的正文刷新页面后回来（窗格被重挂载的另一类原因：拆分窗格、切窗口、刷新）
//  4) 应用标签保活：iframe 里页面的状态（输入框里的字）切走再切回还在，页面没有被重新载入
//  5) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-tab-keep.mjs [--shots 目录]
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
const base = mkdtempSync(join(repo, "tmp", "tabkeep-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
// 临时 HOME：Server 读 <HOME>/.pi/agent，ysHome 是 <HOME>/.ys，不碰真实的配置
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

// 对话要够长，滚动才有位置可言
const turn = (n) => ({
  text: `${Array.from({ length: 20 }, (_, k) => `第 ${n} 轮第 ${k + 1} 段，用来把对话流撑高。`).join("\n\n")}\n\n结束标记 END${n}`,
});
const draft = `${work}/draft-keep`;
const write = (path, content) => ({
  name: "write",
  args: { path, content },
});
// 应用页面：一个输入框；输入的字只存在页面里，页面一旦被重新载入就没了
const PAGE =
  '<!doctype html><title>keep</title><h1>KEEP-APP</h1><input id="t" aria-label="记事"><script>window.__born = String(Date.now());</script>';
const fake = await startFakeModel(
  [
    turn(1),
    turn(2),
    turn(3),
    {
      tools: [
        write(`${draft}/app.yaml`, "type: static\n"),
        write(
          `${draft}/APP.md`,
          "---\nname: keep\ndescription: 保活验收用的页面\n---\n\n# keep\n",
        ),
        write(`${draft}/.gitignore`, "dist/\n"),
        write(`${draft}/public/index.html`, PAGE),
      ],
    },
    { tools: [{ name: "app_register", args: { path: draft } }] },
    { text: "已登记。MARK-APP" },
  ],
  { delay: 0 },
);

const port = 18600 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const fwdFrom = 25600 + Math.floor(Math.random() * 300);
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
    "--forward-ports",
    `${fwdFrom}-${fwdFrom + 9}`,
  ],
  { stdio: "ignore", cwd: work, env: { ...process.env, HOME: home } },
);
const api = async (method, path, body) => {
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
        ctx: 64000,
        out: 4096,
        source: "manual",
      },
    ],
  });
  if (registered?.error)
    throw new Error(`注册假模型失败：${JSON.stringify(registered)}`);
  // 完全允许档：登记应用不弹审批卡片
  await api("PUT", "/defaults", { permissionTier: "full" });
  const ws = await api("POST", "/workspaces", {
    name: "保留验",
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
      if (m.type() === "error" && !m.text().includes("Failed to load resource"))
        problems.push(`console.error ${m.text().slice(0, 140)}`);
    });
    page.on("response", (r) => {
      if (r.url().includes("/api/v1/") && r.status() >= 400)
        problems.push(
          `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`,
        );
    });
    // 有没保存的画布时刷新会触发 beforeunload 确认：一律放行
    page.on("dialog", (d) => void d.accept());
    const shot = async (name) => {
      if (!SHOTS) return;
      await sleep(300);
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    };
    const paneOf = (type) =>
      page.locator(".ws-pane", {
        has: page.locator(`.ws-pn-tab[data-type="${type}"]`),
      });
    const tabOf = (pane, type) =>
      pane.locator(`.ws-pn-tab[data-type="${type}"]`).first();
    const bodyOf = (tid) => page.locator(`.ws-tabbody[data-tid="${tid}"]`);
    const tidOf = async (pane, type) =>
      tabOf(pane, type).getAttribute("data-tid");

    await page.goto(origin);
    await page.waitForSelector(".sh-app");
    await page.locator(".rl-wh", { hasText: "保留验" }).click();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await sleep(600);

    // ---------- 对话：三轮长回复 ----------
    const chatBox = page.locator("textarea").first();
    const ask = async (text, mark) => {
      await chatBox.fill(text);
      await chatBox.press("Enter");
      await page.getByText(mark).first().waitFor({ timeout: 60000 });
      await sleep(400);
    };
    await ask("问一", "END1");
    await ask("问二", "END2");
    await ask("问三", "END3");

    // ---------- 1) 对话流的滚动位置 ----------
    const chatPane = paneOf("chat");
    const stream = () =>
      page.evaluate(() => {
        const el = document.querySelector("[data-chat-stream]");
        return el
          ? {
              top: Math.round(el.scrollTop),
              gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
              h: el.clientHeight,
            }
          : null;
      });
    const s0 = await stream();
    check("前置：对话流高于视口且贴在底部", s0.gap <= 2 && s0.top > s0.h);

    // 同窗格再开一个标签（文件），作为切走的去处
    await chatPane.getByRole("button", { name: "新建标签页" }).click();
    await page.getByRole("menuitem", { name: /文件/ }).first().click();
    await sleep(500);
    const chatTid = await tidOf(chatPane, "chat");
    const filesTid = await tidOf(chatPane, "files");
    check("前置：对话与文件两个标签在同一个窗格", !!chatTid && !!filesTid);
    const pickTab = async (pane, type) => {
      await tabOf(pane, type).click();
      await sleep(500);
    };

    // 贴底的：切走再回来仍贴底
    await pickTab(chatPane, "files");
    await pickTab(chatPane, "chat");
    const b1 = await stream();
    check("贴底离开：切回来仍贴底", b1.gap <= 2, `距底 ${b1.gap}px`);

    // 离开底部：用滚轮往上翻一段
    const box = await page.locator("[data-chat-stream]").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -1200);
    await sleep(500);
    const s1 = await stream();
    check("前置：往上翻了一段，离开了底部", s1.gap > 400, `距底 ${s1.gap}px`);
    await sleep(500);
    await pickTab(chatPane, "files");
    await pickTab(chatPane, "chat");
    const s2 = await stream();
    check(
      "离开底部再切走、切回：回到原来的位置",
      Math.abs(s2.top - s1.top) <= 2 && s2.gap > 400,
      `之前 ${s1.top}，之后 ${s2.top}`,
    );
    await shot("keep-1-chat-scroll");

    // 刷新页面：同样回到原来的位置
    await sleep(1500);
    await page.reload();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await page.getByText("END3").first().waitFor({ timeout: 30000 });
    await sleep(1500);
    const s3 = await stream();
    check(
      "刷新页面：对话流回到离开时的位置（不是贴底）",
      Math.abs(s3.top - s1.top) <= 2 && s3.gap > 400,
      `之前 ${s1.top}，刷新后 ${s3.top}`,
    );
    // 回到底部后离开：回来仍贴底
    await page.locator("[data-chat-stream]").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await sleep(600);
    await pickTab(chatPane, "files");
    await pickTab(chatPane, "chat");
    const s4 = await stream();
    check("滚回底部再切走、切回：贴底", s4.gap <= 2, `距底 ${s4.gap}px`);

    // ---------- 2) 画布标签保活 ----------
    const filesPane = paneOf("term");
    await filesPane.getByRole("button", { name: "新建标签页" }).click();
    await page.getByRole("menuitem", { name: "画布" }).click();
    await page.waitForSelector(".cv");
    await sleep(500);
    await page.getByRole("button", { name: "新建画布" }).last().click();
    await page.getByLabel("名字", { exact: true }).fill("想法");
    await page.locator('button[type="submit"]', { hasText: "新建" }).click();
    await page.waitForSelector(".cv .react-flow");
    await sleep(500);
    const cvPane = paneOf("canvas");
    const cvTid = await tidOf(cvPane, "canvas");
    const nodes = () => page.locator(".cv .react-flow__node");
    // 新卡片：直接是编辑器，写几个字，Esc 收起
    await page.getByRole("button", { name: "新建卡片" }).click();
    await page.waitForSelector(".cv-node[data-editing] .cm-content");
    await page.keyboard.type("写到一半");
    await page.keyboard.press("Escape");
    await sleep(400);
    // 选中它、放大两次
    await nodes().first().locator(".cv-box").click();
    await page.getByRole("button", { name: "放大" }).click();
    await sleep(300);
    await page.getByRole("button", { name: "放大" }).click();
    await sleep(500);
    const viewport = () =>
      page.evaluate(() => {
        const m = new DOMMatrix(
          getComputedStyle(document.querySelector(".react-flow__viewport"))
            .transform,
        );
        return { z: +m.a.toFixed(3), x: Math.round(m.e), y: Math.round(m.f) };
      });
    const v1 = await viewport();
    check("前置：放大过，缩放比例不是初始的", v1.z > 1.2, JSON.stringify(v1));

    // 切到同窗格的另一个标签（终端），再按删除键：藏着的画布不能响应
    await pickTab(cvPane, "term");
    check(
      "切走：画布标签只是藏起来（还在 DOM 里），另一个标签显示出来",
      (await bodyOf(cvTid).getAttribute("hidden")) !== null &&
        (await bodyOf(cvTid).locator(".cv").count()) === 1,
    );
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("Delete");
    await page.keyboard.press("Backspace");
    await sleep(300);
    await pickTab(cvPane, "canvas");
    const v2 = await viewport();
    check(
      "切回：缩放与位置不变",
      v2.z === v1.z && Math.abs(v2.x - v1.x) <= 1 && Math.abs(v2.y - v1.y) <= 1,
      `${JSON.stringify(v1)} → ${JSON.stringify(v2)}`,
    );
    check(
      "藏着时按删除键 / 退格：选中的卡片没有被删，卡片文字还在",
      (await nodes().count()) === 1 &&
        (await nodes().first().textContent())?.includes("写到一半") === true,
    );

    // 编辑到一半：双击进编辑、敲一个字、切走再切回，编辑器还开着、字还在
    await nodes().first().dblclick();
    await page.waitForSelector(".cv-node[data-editing] .cm-content");
    await page.keyboard.type("！还没写完");
    await sleep(300);
    await pickTab(cvPane, "term");
    await pickTab(cvPane, "canvas");
    const editing = page.locator(".cv-node[data-editing] .cm-content");
    check(
      "编辑到一半切走再切回：编辑器还开着、刚敲的字还在",
      (await editing.count()) === 1 &&
        ((await editing.textContent()) ?? "").includes("！还没写完"),
    );
    await shot("keep-2-canvas");
    await page.keyboard.press("Escape");
    await sleep(300);

    // ---------- 3) 窗格被重挂载：视口与笔记草稿刷新后还在 ----------
    // 先把画布的视口再调一下并记下来
    await page.getByRole("button", { name: "放大" }).click();
    await sleep(600);
    const v3 = await viewport();
    // 画布窗格窄，树栏是悬浮的：新建走窄栏上的快捷按钮，切换要先把鼠标移上去让树栏展开
    const rail = page.locator('[aria-label="画布快捷栏"]');
    const openTreeItem = async (treeId) => {
      await rail.hover();
      const item = page.locator(
        `.cv-tree [data-tree-id="${treeId}"] .u-lrow-main`,
      );
      await item.waitFor({ timeout: 5000 });
      await item.click();
    };
    // 笔记：新建、写几个字、不保存
    await rail.getByRole("button", { name: "新建笔记" }).click();
    await page.getByLabel("名字", { exact: true }).fill("笔记甲");
    await page.locator('button[type="submit"]', { hasText: "新建" }).click();
    await page.waitForSelector(".cv-note-edit .cm-content", { timeout: 15000 });
    await page.keyboard.type("笔记里没存的字");
    await page.waitForSelector(".cv-save");
    await sleep(2500); // 布局与本地记录都按防抖落下
    await page.reload();
    await page.waitForSelector(".cv-note", { timeout: 30000 });
    await sleep(1500);
    const noteText = await page
      .locator(".cv-note-edit .cm-content")
      .textContent();
    check(
      "刷新页面：笔记没保存的正文恢复，仍标「未保存」",
      (noteText ?? "").includes("笔记里没存的字") &&
        (await page.locator(".cv-save").count()) === 1,
      (noteText ?? "").slice(0, 40),
    );
    await shot("keep-3-note-draft");
    // 存好，回到画布：缩放与位置是刷新前的，不是重新适应窗口（渲染态不自动聚焦，先点进编辑器）
    await page.locator(".cv-note-edit .cm-content").click();
    await page.keyboard.press("Control+s");
    await page.waitForSelector(".cv-save", {
      state: "detached",
      timeout: 10000,
    });
    await openTreeItem("想法.canvas");
    await page.waitForSelector(".cv .react-flow__viewport", { timeout: 15000 });
    await sleep(1000);
    const v4 = await viewport();
    check(
      "刷新后回到画布：缩放与位置是刷新前的（不是重新适应窗口）",
      v4.z === v3.z && Math.abs(v4.x - v3.x) <= 1 && Math.abs(v4.y - v3.y) <= 1,
      `${JSON.stringify(v3)} → ${JSON.stringify(v4)}`,
    );

    // ---------- 4) 应用标签保活 ----------
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await ask("把 keep 做成应用", "MARK-APP");
    await page.goto(`${origin}/apps/apps`);
    await page.getByRole("article", { name: "keep 详情" }).waitFor();
    await page.getByRole("button", { name: "在工作区里打开" }).click();
    const frame = page.frameLocator('iframe[title="应用 keep"]');
    await frame.locator("h1").waitFor({ timeout: 15000 });
    const appPane = paneOf("app");
    const appTid = await tidOf(appPane, "app");
    // 同窗格再开一个标签（文件），作为切走的去处
    await appPane.getByRole("button", { name: "新建标签页" }).click();
    await page.getByRole("menuitem", { name: /文件/ }).first().click();
    await sleep(500);
    await pickTab(appPane, "app"); // 新开的标签成了当前标签，先切回应用
    const born = () => frame.locator("body").evaluate(() => window.__born);
    await frame.locator("#t").fill("页面里的状态");
    const born0 = await born();
    await pickTab(appPane, "files");
    check(
      "切走：应用标签只是藏起来，iframe 还在 DOM 里",
      (await bodyOf(appTid).getAttribute("hidden")) !== null &&
        (await bodyOf(appTid).locator("iframe").count()) === 1,
    );
    await sleep(3500); // 应用详情每 3 秒轮询一次；藏着时不轮询，也不该重新载入页面
    await pickTab(appPane, "app");
    check(
      "切回：iframe 里输入框的字还在，页面没有被重新载入",
      (await frame.locator("#t").inputValue()) === "页面里的状态" &&
        (await born()) === born0,
    );
    await shot("keep-4-app");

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
  check("脚本异常", false, String(e?.stack ?? e).slice(0, 700));
} finally {
  proc.kill();
  await fake.close?.();
  rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} 项通过`);
process.exit(failed === 0 ? 0 : 1);
