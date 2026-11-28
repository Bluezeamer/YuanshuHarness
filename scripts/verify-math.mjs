// LaTeX 公式渲染的真机检查：起真实 Server（临时数据目录与临时 HOME）+ 假模型 + 无头 Chromium，不需要真实模型。
//  1) 对话回复：`$..$`、`$$..$$`、`\(..\)`、`\[..\]` 都排版成公式，KaTeX 的字体真的加载了；代码里的 `$x$`、`\(x\)` 不动
//  2) 写错的公式不抛，用错误色（令牌 --danger）排出来；很宽的公式在自己那一块里横向滚动，不撑破页面
//  3) 选中整条回复再复制：剪贴板里是 Markdown 原文（公式块也在）；只选了一截带公式的句子、或只拖选公式的一部分，
//     复制的也是公式的原文（看着是排版好的，复制出来是 TeX 源码）
//  4) 用户气泡不渲染公式，`$x^2$` 保持原样
//  5) 文件预览里的渲染态：行内与独占一块的公式（没有光标时排版，点进去露出 TeX 原文）
//  6) KaTeX 加载失败（chunk 被拦）时公式显示 TeX 原文、页面不出错；拦截解除后下一条带公式的回复能正常排版
//  7) 全程没有控制台报错、没有失败的接口请求（第 6 项故意拦掉的请求除外）
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-math.mjs [--shots 目录]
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
const base = mkdtempSync(join(repo, "tmp", "math-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
writeFileSync(
  join(work, "公式.md"),
  [
    "# 公式",
    "",
    "行内 $a^2+b^2$ 与 \\(c\\)。",
    "",
    "$$",
    "\\frac{a}{b}",
    "$$",
    "",
    "\\[",
    "\\sqrt{x}",
    "\\]",
  ].join("\n"),
);
// 临时 HOME：Server 读 <HOME>/.pi/agent，ysHome 是 <HOME>/.ys，不碰真实的配置
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

// 很宽的一条：一百项相加，远超对话列的宽度
const WIDE = Array.from({ length: 100 }, (_, i) => `x_{${i + 1}}`).join("+");
const REPLY = [
  "质能方程 $E=mc^2$，勾股 \\(a^2+b^2=c^2\\)。",
  "",
  "$$",
  "\\int_0^1 x\\,dx=\\frac12",
  "$$",
  "",
  "\\[",
  "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
  "\\]",
  "",
  "写错的：$\\notacommand{x}$；行内代码 `\\(x\\)` 不动。",
  "",
  "```python",
  'price = "$5"  # $x$',
  "```",
  "",
  "很宽的：",
  "",
  "$$",
  WIDE,
  "$$",
].join("\n");

const fake = await startFakeModel(
  [{ text: REPLY }, { text: "再来一个 $z^2$ 公式。" }],
  { delay: 5 },
);

const port = 19000 + Math.floor(Math.random() * 90);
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
const watch = (page, { blocked = false } = {}) => {
  page.on("pageerror", (e) =>
    problems.push(`pageerror ${e.message.split("\n")[0]}`),
  );
  page.on("console", (m) => {
    // 被拦掉的 chunk 会让浏览器报一条「加载资源失败」，那是故意的
    if (m.type() === "error" && !(blocked && /Failed to load/.test(m.text())))
      problems.push(`console.error ${m.text().slice(0, 140)}`);
  });
  page.on("response", (r) => {
    if (r.url().includes("/api/v1/") && r.status() >= 400)
      problems.push(
        `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`,
      );
  });
};

async function main() {
  let up = false;
  for (let i = 0; i < 600 && !up; i++) {
    try {
      up = (await fetch(`${origin}/healthz`)).ok;
    } catch {}
    if (!up) await sleep(100);
  }
  if (!up) throw new Error("Server 60 秒内没有起来（机器负载高时启动会很慢）");
  await api("POST", "/providers", {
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
  const ws = await api("POST", "/workspaces", {
    name: "公式验",
    directories: [{ path: work }],
  });
  await api("POST", "/sessions", { workspaceId: ws.id });

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
    ).newPage();
    watch(page);
    const shot = async (name) => {
      if (!SHOTS) return;
      await sleep(300);
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    };

    await page.goto(origin);
    await page.waitForSelector(".sh-app");
    await page.locator(".rl-wh", { hasText: "公式验" }).click();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await sleep(500);
    const box = page.locator("textarea").first();
    await box.fill("算一下 $x^2$ 的导数，\\(y\\) 呢");
    await box.press("Enter");
    // 回复渲染完：最后那条很宽的公式也排版出来了
    await page.waitForFunction(
      () => document.querySelectorAll(".ch-md .katex-display").length >= 3,
      null,
      { timeout: 30000 },
    );
    await sleep(500);
    await shot("math-1-reply");

    // ---------- 1) 排版与字体 ----------
    const counts = await page.evaluate(() => {
      const md = [...document.querySelectorAll(".ch-md")].find((e) =>
        e.querySelector(".katex"),
      );
      return {
        katex: md.querySelectorAll(".katex").length,
        display: md.querySelectorAll(".katex-display").length,
        inCode: md.querySelectorAll("code .katex, pre .katex").length,
        inlineCode: md.querySelector("p code")?.textContent,
        fenced: md.querySelector(".md-src")?.textContent ?? "",
      };
    });
    check(
      "四种写法都排版成公式：行内 3（含写错的那个）+ 独占一块 3",
      counts.katex === 6 && counts.display === 3,
      JSON.stringify(counts),
    );
    check(
      "代码里的不动：行内代码 `\\(x\\)` 与围栏里的 `$x$` 照原样",
      counts.inCode === 0 &&
        counts.inlineCode === "\\(x\\)" &&
        counts.fenced.includes('"$5"  # $x$'),
    );
    const fonts = await page
      .waitForFunction(
        () =>
          [...document.fonts].filter(
            (f) => f.family.includes("KaTeX") && f.status === "loaded",
          ).length > 0,
        null,
        { timeout: 10000 },
      )
      .then(
        () => true,
        () => false,
      );
    check("KaTeX 的字体真的加载了（样式里的字体地址解析对了）", fonts);

    // ---------- 2) 写错的公式、很宽的公式 ----------
    const bad = await page.evaluate(() => {
      const md = [...document.querySelectorAll(".ch-md")].find((e) =>
        e.querySelector(".katex"),
      );
      const probe = document.createElement("span");
      probe.style.color = "var(--danger)";
      document.body.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      const el = [...md.querySelectorAll(".katex-html *")].find(
        (e) => e.children.length === 0 && e.textContent === "\\notacommand",
      );
      return {
        text: el?.textContent,
        color: el && getComputedStyle(el).color,
        danger,
      };
    });
    check(
      "写错的公式不抛，原文用错误色（令牌 --danger）排出来",
      bad.text === "\\notacommand" && bad.color === bad.danger,
      JSON.stringify(bad),
    );
    const wide = await page.evaluate(() => {
      const md = [...document.querySelectorAll(".ch-md")].find((e) =>
        e.querySelector(".katex"),
      );
      const el = [...md.querySelectorAll(".katex-display")].at(-1);
      return {
        overflowX: getComputedStyle(el).overflowX,
        scroll: el.scrollWidth,
        client: el.clientWidth,
        page: document.documentElement.scrollWidth,
        inner: window.innerWidth,
        mdOverflow: md.scrollWidth > md.clientWidth,
      };
    });
    check(
      "很宽的公式在自己那一块里横向滚动，不撑破对话与页面",
      wide.overflowX === "auto" &&
        wide.scroll > wide.client * 2 &&
        wide.page <= wide.inner &&
        !wide.mdOverflow,
      JSON.stringify(wide),
    );

    // ---------- 3) 复制 ----------
    const copied = await page.evaluate(() => {
      const md = [...document.querySelectorAll(".ch-md")].find((e) =>
        e.querySelector(".katex"),
      );
      const r = document.createRange();
      r.setStartBefore(md.firstElementChild);
      r.setEndAfter(md.lastElementChild);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      let got = null;
      const grab = (e) => {
        got = e.clipboardData.getData("text/plain");
      };
      document.addEventListener("copy", grab);
      document.execCommand("copy");
      document.removeEventListener("copy", grab);
      return got;
    });
    check(
      "选中整条回复再复制：剪贴板里是 Markdown 原文（含公式块、\\(..\\) 的原写法）",
      copied === REPLY,
      JSON.stringify(copied?.slice(0, 120)),
    );

    // 只选一部分：句子里带公式的一截、拖选公式的一部分、整块公式里的一部分，复制出来都是公式的原文
    const partial = await page.evaluate(() => {
      const md = [...document.querySelectorAll(".ch-md")].find((e) =>
        e.querySelector(".katex"),
      );
      const copyOf = (setup) => {
        const r = document.createRange();
        setup(r);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        let got = null;
        const grab = (e) => {
          got = e.clipboardData.getData("text/plain");
        };
        document.addEventListener("copy", grab);
        document.execCommand("copy");
        document.removeEventListener("copy", grab);
        return got;
      };
      const inline = md.querySelectorAll("p [data-md-atom]");
      const display = md.querySelector("[data-md-atom] .katex-display");
      const leaf = (el) =>
        document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
      return {
        sentence: copyOf((r) => {
          r.setStart(md.querySelector("p").firstChild, 0);
          r.setEndAfter(inline[0]);
        }),
        inner: copyOf((r) => {
          const t = leaf(inline[1].querySelector(".katex-html"));
          r.setStart(t, 0);
          r.setEnd(t, 1);
        }),
        block: copyOf((r) => {
          const t = leaf(display.querySelector(".katex-html"));
          r.setStart(t, 0);
          r.setEnd(t, 1);
        }),
      };
    });
    check(
      "选句子里带公式的一截：公式换回原文",
      partial.sentence === "质能方程 $E=mc^2$",
      JSON.stringify(partial.sentence),
    );
    check(
      "只拖选行内公式的一部分：整个公式的原文（\\(..\\) 保持原写法）",
      partial.inner === "\\(a^2+b^2=c^2\\)",
      JSON.stringify(partial.inner),
    );
    check(
      "只拖选整块公式的一部分：整块的原文（连 $$）",
      partial.block === "$$\n\\int_0^1 x\\,dx=\\frac12\n$$",
      JSON.stringify(partial.block),
    );

    // ---------- 4) 用户气泡 ----------
    const mine = await page.evaluate(() => {
      const md = [...document.querySelectorAll(".ch-md")].find((e) =>
        e.textContent.includes("算一下"),
      );
      return {
        text: md?.textContent,
        katex: md?.querySelectorAll(".katex").length,
      };
    });
    check(
      "用户气泡不渲染公式：$x^2$ 保持原样",
      mine.katex === 0 && mine.text?.includes("$x^2$"),
      JSON.stringify(mine),
    );

    // ---------- 5) 文件预览 ----------
    await page
      .locator('.ws-fm-row[data-name="公式.md"] .u-lrow-main')
      .dblclick();
    await page.locator(".ws-pv .cm-content").waitFor();
    await page
      .locator(".ws-pv .cm-live .katex")
      .first()
      .waitFor({ timeout: 15000 });
    const pv = await page.evaluate(() => ({
      katex: document.querySelectorAll(".ws-pv .cm-live .katex").length,
      display: document.querySelectorAll(".ws-pv .cm-live .katex-display")
        .length,
    }));
    check(
      "文件预览里渲染态：行内 2 + 独占一块 2",
      pv.katex === 4 && pv.display === 2,
      JSON.stringify(pv),
    );
    await shot("math-2-preview");
    // 点进公式：TeX 原文露出，排版结果（整块的）留在下面
    // 按坐标点：CI 的 Chromium 里 Playwright 的 click() 会把落点误判成被 .cm-line 拦住而一直重试，真鼠标点同一处公式正常展开
    const formula = await page
      .locator(".ws-pv .cm-live .cm-math-inline")
      .first()
      .boundingBox();
    await page.mouse.click(
      formula.x + formula.width / 2,
      formula.y + formula.height / 2,
    );
    await sleep(400);
    const open = await page.evaluate(() => ({
      mark: document.querySelector(".ws-pv .cm-live .cm-math")?.textContent,
      katex: document.querySelectorAll(".ws-pv .cm-live .katex").length,
    }));
    check(
      "点进行内公式：它的 TeX 原文露出来（别的公式照旧排版）",
      /\$|\\\(/.test(open.mark ?? "") && open.katex === 3,
      JSON.stringify(open),
    );

    // ---------- 6) 加载失败的回退 ----------
    // 站点注册了 service worker，它发出的请求 Playwright 的拦截管不到
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    const page2 = await ctx.newPage();
    watch(page2, { blocked: true });
    await page2.route("**/assets/katexPlugin-*", (route) => route.abort());
    await page2.goto(origin);
    await page2.waitForSelector(".sh-app");
    await page2.locator(".rl-wh", { hasText: "公式验" }).click();
    await page2.getByRole("log", { name: "对话记录" }).waitFor();
    await page2.locator(".ch-md code.math-inline").first().waitFor();
    await sleep(800);
    const fallback = await page2.evaluate(() => ({
      katex: document.querySelectorAll(".ch-md .katex").length,
      raw: document.querySelector(".ch-md code.math-inline")?.textContent,
      block: document.querySelector(".ch-md pre code.math-display")
        ?.textContent,
    }));
    check(
      "KaTeX 加载失败：行内与独占一块的公式都显示 TeX 原文，页面没出错",
      fallback.katex === 0 &&
        fallback.raw === "E=mc^2" &&
        fallback.block?.includes("\\int_0^1"),
      JSON.stringify(fallback),
    );
    await page2.unroute("**/assets/katexPlugin-*");
    const box2 = page2.locator("textarea").first();
    await box2.fill("再来一个");
    await box2.press("Enter");
    const retried = await page2
      .waitForFunction(
        () =>
          [...document.querySelectorAll(".ch-md")].some(
            (e) =>
              e.textContent.includes("再来一个") &&
              e.querySelector(".katex") !== null,
          ),
        null,
        { timeout: 30000 },
      )
      .then(
        () => true,
        () => false,
      );
    check("拦截解除后，下一条带公式的回复能正常排版（加载会重试）", retried);
    await ctx.close();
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
    : `PASS  公式渲染：${results.length}/${results.length} 项通过`,
);
process.exit(failed ? 1 : 0);
