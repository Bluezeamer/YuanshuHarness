// Markdown 渲染态的真机检查：起真实 Server（临时数据目录与临时 HOME）+ 无头 Chromium，不需要真实模型。
//  1) 文件预览里的 md 默认是渲染态：标记隐藏、光标进到哪个节点哪个节点的标记才露出；源码模式标记全显、有行号；格式快捷键 Ctrl+B
//  2) 渲染 ⇄ 源码来回切：同一个编辑器（光标、撤销栈、未保存标记原样保留，滚动不回到顶部）
//  3) 输入法：在 **粗体** 中间组词、上屏，文档与标记都不乱
//  4) 块级对象：frontmatter 折叠成属性块、行内与整块公式排版、图片显示、mermaid 成图；点进去源码在它们下面展开；Ctrl+点击链接打开
//     图、公式、mermaid 这些块小部件一直在源码上方：光标挪进挪出时它还是同一个 DOM、位置不动（源码在它下面展开），不重新载入、不重新渲染
//  5) 太长的 md 只有源码，工具条说明原因
//  6) 画布卡片：编辑态（渲染）与展示态的标题、正文、列表、公式行纵向位置相差在 3 个像素以内；公式在卡片里也排版（卡片里没有图片）
//  7) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-wysiwyg.mjs [--shots 目录]
import { execSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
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

// 纯色 PNG，现造：不依赖仓库外的文件
function png(w, h) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x66)]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(join(repo, "tmp"), { recursive: true });
const base = mkdtempSync(join(repo, "tmp", "wysiwyg-"));
const work = `${realpathSync(base)}/work`;
const dir = join(work, "proj");
mkdirSync(dir, { recursive: true });

const port = 19500 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;

writeFileSync(
  join(dir, "rich.md"),
  [
    "# 标题一",
    "",
    `正文有**加粗**与*强调*、\`代码\`、[链接](${origin}/healthz)。`,
    "",
    "- 项一",
    "- 项二",
    "",
    "> 引用",
    "",
  ].join("\n"),
);
writeFileSync(
  join(dir, "long.md"),
  Array.from(
    { length: 150 },
    (_, i) => `第 ${i + 1} 段：用来把文档撑长，方便滚动。`,
  ).join("\n\n"),
);
writeFileSync(join(dir, "ime.md"), "前**粗体**后\n");
writeFileSync(join(dir, "pic.png"), png(120, 80));
writeFileSync(join(dir, "wide.png"), png(900, 300));
// 图片出现在各种位置的文档：光标进出时图片都不能动（独占一行、列表、引用、夹在文字中间、链接里、行尾有字）
const CONTEXTS = {
  alone: "![配图](./wide.png)",
  list: "- ![配图](./wide.png)",
  quote: "> ![配图](./wide.png)",
  inline: "前文 ![配图](./wide.png) 后文",
  linked: "[![配图](./wide.png)](http://example.com)",
  caption: "![配图](./wide.png) 图 1：说明",
};
for (const [k, v] of Object.entries(CONTEXTS))
  writeFileSync(
    join(dir, `ctx-${k}.md`),
    [
      ...Array.from(
        { length: 24 },
        (_, i) => `上段 ${i + 1}：一些正文，用来把图片顶到视口中间。`,
      ),
      v,
      ...Array.from(
        { length: 24 },
        (_, i) => `下段 ${i + 1}：图片后面的正文。`,
      ),
      "",
    ].join("\n\n"),
  );
// 长文档：图片隔着几屏文字，用来看切走再切回、刷新之后滚动位置落在同一处
writeFileSync(
  join(dir, "scroll.md"),
  Array.from({ length: 30 }, (_, k) =>
    [
      ...Array.from(
        { length: 5 },
        (_, i) => `第 ${k} 段 ${i}：一些正文，用来占位。`,
      ),
      "![配图](./wide.png)",
    ].join("\n\n"),
  ).join("\n\n"),
);
writeFileSync(
  join(dir, "blocks.md"),
  [
    "---",
    "name: demo-skill",
    "description: 一句话说明",
    "---",
    "",
    "# 块级对象",
    "",
    "行内公式 $a^2+b^2=c^2$ 在文字里。",
    "",
    "$$",
    "\\frac{1}{3}",
    "$$",
    "",
    "![配图](./pic.png)",
    "",
    "```mermaid",
    "graph TD",
    "  A[开始] --> B[结束]",
    "```",
    "",
    "最后一段。",
    "",
  ].join("\n"),
);
writeFileSync(join(dir, "big.md"), `# 大文件\n${"字".repeat(200_000)}\n`);
// 项目是个 git 仓库：创建画布时要把 .canvas/ 写进它的 info/exclude
execSync(
  "git init -q && git add -A && git -c user.name=t -c user.email=t@t.t commit -qm init",
  { cwd: dir },
);
// 临时 HOME：Server 读 <HOME>/.pi/agent，不碰真实的配置
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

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
    name: "渲染验",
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
    // 图片内容的请求：缓存生效的话，光标挪来挪去也只有首次的那一次
    const picReads = [];
    page.on("request", (r) => {
      if (/\/files\/content\?.*pic\.png/.test(decodeURIComponent(r.url())))
        picReads.push(r.url());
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
    await page.locator(".rl-wh", { hasText: "渲染验" }).click();
    await page.waitForSelector(".ws-fm-row");
    await sleep(800);

    const open = async (name) => {
      await page.locator(".ws-pn-tab[data-type='files']").first().click();
      await page
        .locator(`.ws-fm-row[data-name="${name}"] .u-lrow-main`)
        .click();
      await page.locator(".ws-pv .cm-content").waitFor();
      await sleep(600);
    };
    const content = () => page.locator(".ws-pv .cm-content");
    const text = () => content().evaluate((e) => e.textContent ?? "");
    const mode = (name) => page.getByRole("radio", { name });

    // ---------- 1) 标记隐藏与显形 ----------
    await open("rich.md");
    await page.locator(".ws-pv .cm-live .cm-h1").waitFor();
    const t0 = await text();
    check(
      "md 默认是渲染态：标题、加粗、强调、行内码、链接的标记都隐藏，只剩文字",
      !t0.includes("# ") &&
        !t0.includes("**") &&
        !t0.includes("`") &&
        !t0.includes("](") &&
        t0.includes("标题一") &&
        (await mode("渲染").getAttribute("aria-checked")) === "true",
      JSON.stringify(t0.slice(0, 60)),
    );
    await shot("wysiwyg-1-rendered");
    await page.locator(".ws-pv .cm-live .cm-strong").click();
    await sleep(400);
    const t1 = await text();
    check(
      "光标进到加粗里：它的 ** 露出来，别处的标记（强调、行内码、链接）仍隐藏",
      t1.includes("**加粗**") &&
        !t1.includes("*强调*") &&
        !t1.includes("`代码`") &&
        !t1.includes("](") &&
        !t1.includes("# "),
      JSON.stringify(t1.slice(0, 80)),
    );
    await shot("wysiwyg-2-caret-in-bold");
    // 格式快捷键：选中两个字，Ctrl+B 包上加粗
    await page.keyboard.press("Control+End");
    await page.keyboard.type("尾巴");
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("Control+b");
    await sleep(300);
    check(
      "选中文字按 Ctrl+B：包成 **加粗**（再按一次是取消）",
      (await text()).includes("**尾巴**") &&
        (await page
          .locator(".ws-pv .cm-live .cm-strong", { hasText: "尾巴" })
          .count()) === 1,
    );
    await page.keyboard.press("Control+b");
    await sleep(300);
    check("再按一次 Ctrl+B：取消加粗", !(await text()).includes("**尾巴**"));
    // Ctrl+点击链接：新标签页打开（本机地址，不向外发请求）；直接点击是放光标
    await page.locator(".ws-pv .cm-live .cm-link").waitFor();
    const popup = page.waitForEvent("popup", { timeout: 8000 }).then(
      (p) => p,
      () => null,
    );
    await page
      .locator(".ws-pv .cm-live .cm-link")
      .click({ modifiers: ["Control"] });
    const opened = await popup;
    check(
      "Ctrl+点击链接：在新标签页打开",
      opened?.url().startsWith(`${origin}/healthz`) === true,
      opened?.url(),
    );
    await opened?.close();
    await mode("源码").click();
    await sleep(600);
    const src = await text();
    check(
      "切到源码：标记全显（# 、**、`、](），有行号，没有渲染态的外观",
      src.includes("# 标题一") &&
        src.includes("**加粗**") &&
        src.includes("](") &&
        (await page.locator(".ws-pv .cm-live").count()) === 0 &&
        (await page.locator(".ws-pv .cm-lineNumbers").count()) === 1,
    );
    await shot("wysiwyg-3-source");

    // ---------- 2) 模式往返：同一个编辑器 ----------
    await open("long.md");
    await page.locator(".ws-pv .cm-live").waitFor();
    const scroller = page.locator(".ws-pv .cm-scroller");
    await scroller.evaluate((e) => {
      e.scrollTop = 1500;
    });
    await sleep(400);
    await page
      .locator(".ws-pv .cm-line", { hasText: "第 40 段" })
      .first()
      .click();
    await page.keyboard.press("End");
    await page.keyboard.type("甲");
    await sleep(300);
    const dirty = () => page.locator(".ws-pv-dirty").count();
    check("敲了字：标「未保存」", (await dirty()) === 1);
    await mode("源码").click();
    await sleep(600);
    const topSource = await scroller.evaluate((e) => e.scrollTop);
    check(
      "切到源码：「未保存」仍在，滚动没有回到顶部（编辑器没有重建）",
      (await dirty()) === 1 && topSource > 300,
      `scrollTop=${topSource}`,
    );
    await page.keyboard.type("乙");
    await mode("渲染").click();
    await sleep(600);
    check(
      "切回渲染：「未保存」仍在，光标还在原处（继续敲字接在「乙」后面）",
      (await dirty()) === 1 &&
        (
          await page.evaluate(
            () => getSelection()?.anchorNode?.textContent ?? "",
          )
        ).includes("第 40 段"),
    );
    await page.keyboard.type("丙");
    await sleep(300);
    check(
      "同一处连续敲的「甲乙丙」跨两次切换都在",
      (
        await page
          .locator(".ws-pv .cm-line", { hasText: "第 40 段" })
          .first()
          .textContent()
      )?.includes("甲乙丙") === true,
    );
    // 撤销栈跨模式保留：撤销三次回到磁盘内容，「未保存」消失
    for (let i = 0; i < 3; i++) await page.keyboard.press("Control+z");
    await sleep(400);
    check(
      "撤销栈跨模式保留：撤销后回到磁盘内容，「未保存」消失",
      !(await text()).includes("甲") && (await dirty()) === 0,
    );

    // ---------- 3) 输入法 ----------
    await open("ime.md");
    await page.locator(".ws-pv .cm-live .cm-strong").waitFor();
    await page.locator(".ws-pv .cm-live .cm-strong").click();
    await sleep(400);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", {
      text: "ni",
      selectionStart: 2,
      selectionEnd: 2,
    });
    await sleep(200);
    const during = await text();
    await cdp.send("Input.insertText", { text: "你好" });
    await sleep(500);
    const after = await text();
    check(
      "在 **粗体** 中间组词：组词中、上屏后标记都在，文字落在粗体里不乱",
      during.includes("**") && after.replace(/\s/g, "") === "前**粗你好体**后",
      JSON.stringify([during, after]),
    );
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => !document.querySelector(".ws-pv-dirty"));
    check(
      "保存：磁盘上是「前**粗你好体**后」",
      readFileSync(join(dir, "ime.md"), "utf8") === "前**粗你好体**后\n",
      JSON.stringify(readFileSync(join(dir, "ime.md"), "utf8")),
    );

    // ---------- 4) 块级对象 ----------
    await open("blocks.md");
    await page
      .locator(".ws-pv .cm-live .md-img img")
      .waitFor({ timeout: 15000 });
    await page
      .locator(".ws-pv .cm-live .cm-mermaid svg")
      .waitFor({ timeout: 20000 });
    await page
      .locator(".ws-pv .cm-live .cm-math-block .katex-display")
      .waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".ws-pv .cm-live .md-img img")].every(
        (i) => i.complete && i.naturalWidth > 0,
      ),
    );
    const blocks = await page.evaluate(() => {
      const q = (s) => document.querySelector(`.ws-pv .cm-live ${s}`);
      return {
        keys: [
          ...document.querySelectorAll(".ws-pv .cm-live .cm-props dt"),
        ].map((e) => e.textContent),
        inline: q(".cm-math-inline .katex") !== null,
        display: q(".cm-math-block .katex-display") !== null,
        img: [q(".md-img img").naturalWidth, q(".md-img img").naturalHeight],
        mermaid: q(".cm-mermaid svg") !== null,
        text: document.querySelector(".ws-pv .cm-content").textContent,
      };
    });
    check(
      "块级对象：frontmatter 折叠成属性块、行内与整块公式排版、图片显示（120×80）、mermaid 成图；它们的源码不在界面上",
      JSON.stringify(blocks.keys) === '["name","description"]' &&
        blocks.inline &&
        blocks.display &&
        blocks.img[0] === 120 &&
        blocks.img[1] === 80 &&
        blocks.mermaid &&
        !blocks.text.includes("---") &&
        !blocks.text.includes("graph TD"),
      JSON.stringify({ ...blocks, text: blocks.text.slice(0, 30) }),
    );
    await shot("wysiwyg-4-blocks");
    // 点进 mermaid：源码在图下面展开；图还是同一个 DOM、位置不动（不重新渲染）
    await page.evaluate(() => {
      const svg = document.querySelector(".ws-pv .cm-live .cm-mermaid svg");
      svg.dataset.same = "1";
      window.__svgTop = svg.getBoundingClientRect().top;
    });
    await page.locator(".ws-pv .cm-live .cm-mermaid").click();
    await sleep(700);
    const inMermaid = await page.evaluate(() => {
      const svg = document.querySelector(".ws-pv .cm-live .cm-mermaid svg");
      return {
        src: document
          .querySelector(".ws-pv .cm-content")
          .textContent.includes("graph TD"),
        same: svg?.dataset.same === "1",
        moved: Math.round(svg.getBoundingClientRect().top - window.__svgTop),
      };
    });
    check(
      "点进 mermaid 图：源码在图下面展开，图还是同一个元素、位置不动",
      inMermaid.src && inMermaid.same && Math.abs(inMermaid.moved) <= 1,
      JSON.stringify(inMermaid),
    );
    // 点属性块：frontmatter 源码露出
    await page.locator(".ws-pv .cm-live .cm-props").click();
    await sleep(500);
    const inProps = await page.evaluate(() => ({
      props: document.querySelector(".ws-pv .cm-live .cm-props") !== null,
      src: document
        .querySelector(".ws-pv .cm-content")
        .textContent.includes("name: demo-skill"),
    }));
    check(
      "点属性块：frontmatter 的源码露出来，属性块收起",
      !inProps.props && inProps.src,
      JSON.stringify(inProps),
    );
    // 点公式：TeX 露出（整块公式的排版留在下面）
    // 按坐标点：CI 的 Chromium 里 Playwright 的 click() 会把落点误判成被 .cm-line 拦住而一直重试，真鼠标点同一处公式正常展开
    const formula = await page
      .locator(".ws-pv .cm-live .cm-math-inline")
      .boundingBox();
    await page.mouse.click(
      formula.x + formula.width / 2,
      formula.y + formula.height / 2,
    );
    await sleep(500);
    check(
      "点进行内公式：TeX 原文露出来",
      (await text()).includes("$a^2+b^2=c^2$"),
    );
    // 光标挪到图片所在的行再挪走：图片还是同一个元素、位置不动（源码紧接在它后面露出，放不下就折到下一行，下面的内容往下挪），不重新取内容
    const readsBefore = picReads.length;
    await page.locator(".ws-pv .cm-line", { hasText: "最后一段" }).click();
    await sleep(500);
    await page.evaluate(() => {
      const img = document.querySelector(".ws-pv .cm-live .cm-img .md-img img");
      img.dataset.same = "1";
      window.__imgTop = img.getBoundingClientRect().top;
    });
    for (let i = 0; i < 12; i++) {
      if ((await page.locator(".ws-pv .cm-live .cm-image-src").count()) > 0)
        break;
      await page.keyboard.press("ArrowUp");
      await sleep(150);
    }
    const srcShown =
      (await page.locator(".ws-pv .cm-live .cm-image-src").count()) > 0;
    await sleep(500);
    const imgState = () =>
      page.evaluate(() => {
        const img = document.querySelector(
          ".ws-pv .cm-live .cm-img .md-img img",
        );
        return {
          same: img?.dataset.same === "1",
          moved: Math.round(img.getBoundingClientRect().top - window.__imgTop),
        };
      });
    const entered = await imgState();
    await page.keyboard.press("Control+End");
    await sleep(500);
    const left = await imgState();
    check(
      "光标挪进图片所在行（源码紧接在图后面露出）再挪走：图片还是同一个元素、位置不动，内容没有重新请求",
      srcShown &&
        entered.same &&
        left.same &&
        Math.abs(entered.moved) <= 1 &&
        Math.abs(left.moved) <= 1 &&
        readsBefore === 1 &&
        picReads.length === 1,
      JSON.stringify({ srcShown, entered, left, picReads: picReads.length }),
    );
    // 点图片放大
    await page.locator(".ws-pv .cm-live .cm-img .md-img").first().click();
    await page.locator(".u-iv-modal").waitFor({ timeout: 5000 });
    check("点图片：打开图片查看器放大", true);
    await page.keyboard.press("Escape");
    await sleep(300);

    // 图片在各种位置：光标走进图片的源码里再走出来，图片是同一个元素、位置不动、滚动位置不变
    const jumpIn = async (name) => {
      await open(`ctx-${name}.md`);
      await page
        .locator(".ws-pv .cm-live .md-img img")
        .first()
        .waitFor({ timeout: 15000 });
      await sleep(600);
      await page
        .locator(".ws-pv .cm-content")
        .click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("Control+End");
      await sleep(300);
      await page.evaluate(() => {
        const sc = document.querySelector(".ws-pv .cm-scroller");
        const im = document.querySelector(".ws-pv .cm-live .md-img");
        const r = im.getBoundingClientRect();
        const v = sc.getBoundingClientRect();
        sc.scrollTop += r.top - (v.top + v.height / 2 - r.height / 2);
      });
      await sleep(500);
      await page.evaluate(() => {
        const sc = document.querySelector(".ws-pv .cm-scroller");
        document.querySelector(".ws-pv .cm-live .md-img img").dataset.same =
          "1";
        window.__trace = { top: [], st: [], srcSeen: false };
        window.__stop = false;
        const tick = () => {
          const cur = document.querySelector(".ws-pv .cm-live .md-img img");
          if (cur)
            window.__trace.top.push(
              Math.round(cur.getBoundingClientRect().top),
            );
          window.__trace.st.push(Math.round(sc.scrollTop));
          if (document.querySelector(".ws-pv .cm-live .cm-image-src"))
            window.__trace.srcSeen = true;
          if (!window.__stop) requestAnimationFrame(tick);
        };
        tick();
      });
      // 光标直接落进图片源码的中间，再回到文档开头（拿编辑器实例用的是 CodeMirror 挂在 DOM 上的 cmTile，升级 CodeMirror 后这里可能要跟着改）
      const place = (where) =>
        page.evaluate((where) => {
          const view = document.querySelector(".ws-pv .cm-content").cmTile.view;
          const doc = view.state.doc.toString();
          view.dispatch({
            selection: {
              anchor: where === "in" ? doc.indexOf("![配图]") + 4 : 0,
            },
          });
        }, where);
      await place("in");
      await sleep(500);
      await place("out");
      await sleep(500);
      return page.evaluate(() => {
        window.__stop = true;
        const t = window.__trace;
        const imgs = [
          ...document.querySelectorAll(".ws-pv .cm-live .md-img img"),
        ];
        const span = (a) => Math.max(...a) - Math.min(...a);
        return {
          same: imgs.length === 1 && imgs[0].dataset.same === "1",
          top: span(t.top),
          st: span(t.st),
          src: t.srcSeen,
        };
      });
    };
    const jumps = {};
    for (const name of Object.keys(CONTEXTS)) jumps[name] = await jumpIn(name);
    check(
      "图片在独占一行、列表、引用、夹在文字中间、链接里、行尾有字时：光标走进它的源码再走出来，图片是同一个元素、位置不动、滚动位置不变",
      Object.values(jumps).every(
        (j) => j.same && j.top <= 1 && j.st <= 1 && j.src,
      ),
      JSON.stringify(jumps),
    );

    // ---------- 5) 太长的 md ----------
    await open("big.md");
    await sleep(800);
    check(
      "超过 20 万字的 md：只有源码，没有「渲染」，工具条说明原因",
      (await page.locator(".ws-pv .cm-live").count()) === 0 &&
        (await mode("渲染").count()) === 0 &&
        (await page.getByText("仅源码（文件较大）").count()) === 1,
    );

    // ---------- 6) 画布卡片：编辑态与展示态对齐 ----------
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
    await page.getByRole("button", { name: "新建卡片" }).click();
    await page.waitForSelector(".cv-node[data-editing] .cm-content");
    await sleep(400);
    // 列表里回车会自己续上「- 」，所以第二项不再敲标记；空项上再回车是退出列表
    await page.keyboard.type(
      "# 卡片标题\n\n正文一段文字，有**加粗**。\n\n- 项一\n项二\n项三\n\n行内 $a^2$ 公式\n\n$$\nb\n$$\n\n结尾",
    );
    // 光标回到开头：编辑器不然会滚到光标处（卡片装不下这段文字），量的就不是同一个起点
    await page.keyboard.press("Control+Home");
    await sleep(400);
    // 各行文字的顶边相对卡片内容区顶边的距离
    const tops = (scope) =>
      page.evaluate((scope) => {
        const root = document.querySelector(scope);
        const body = root.closest(".cv-nbody");
        const base = body.getBoundingClientRect().top;
        const top = (needle) => {
          const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let n = w.nextNode(); n; n = w.nextNode()) {
            if (n.textContent?.includes(needle)) {
              const r = document.createRange();
              r.setStart(n, n.textContent.indexOf(needle));
              r.setEnd(n, n.textContent.indexOf(needle) + needle.length);
              return (
                Math.round((r.getBoundingClientRect().top - base) * 10) / 10
              );
            }
          }
          return null;
        };
        return {
          标题: top("卡片标题"),
          正文: top("正文一段"),
          项一: top("项一"),
          项二: top("项二"),
          项三: top("项三"),
          公式行: top("行内"),
          结尾: top("结尾"),
        };
      }, scope);
    const editing = await tops(".cv-node[data-editing] .cm-content");
    const katexIn = (scope) => page.locator(`${scope} .katex`).count();
    const editKatex = await katexIn(".cv-node[data-editing] .cm-content");
    await shot("wysiwyg-5-card-editing");
    await page.keyboard.press("Escape");
    await page.locator(".cv-node .cv-md").waitFor();
    await sleep(500);
    const shown = await tops(".cv-node .cv-md");
    const shownKatex = await katexIn(".cv-node .cv-md");
    check(
      "画布卡片里的公式（行内与整块）也排版：编辑态与展示态各 2 个",
      editKatex === 2 && shownKatex === 2,
      JSON.stringify({ editKatex, shownKatex }),
    );
    await shot("wysiwyg-6-card-shown");
    const diffs = Object.keys(editing).map((k) =>
      editing[k] === null || shown[k] === null
        ? Number.POSITIVE_INFINITY
        : Math.abs(editing[k] - shown[k]),
    );
    check(
      "画布卡片：编辑态与展示态里标题、正文、列表、结尾的纵向位置相差在 3 像素以内（编辑中就是排好版的样子，点出去文字不跳）",
      diffs.every((d) => d <= 3),
      JSON.stringify({ editing, shown }),
    );

    // ---------- 7) 滚动位置：切走再切回、刷新之后落在同一处（图片隔着几屏文字，高度没量完时也一样） ----------
    const anchor = () =>
      page.evaluate(() => {
        const sc = document.querySelector(".ws-pv .cm-scroller");
        if (!sc) return null;
        const top = sc.getBoundingClientRect().top;
        const line = [...document.querySelectorAll(".ws-pv .cm-line")].find(
          (l) =>
            l.getBoundingClientRect().top >= top + 30 &&
            /第 \d+ 段/.test(l.textContent),
        );
        return line
          ? {
              text: line.textContent.slice(0, 12),
              off: Math.round(line.getBoundingClientRect().top - top),
            }
          : null;
      });
    await open("scroll.md");
    await page
      .locator(".ws-pv .cm-live .md-img img")
      .first()
      .waitFor({ timeout: 15000 });
    await sleep(1200);
    await page.evaluate(() => {
      document.querySelector(".ws-pv .cm-scroller").scrollTop = 3000;
    });
    await sleep(1200);
    const anchored = await anchor();
    await page.locator(".ws-pn-tab[data-type='files']").first().click();
    await sleep(500);
    await page
      .locator(".ws-pn-tab[data-type='preview']", { hasText: "scroll.md" })
      .click();
    await sleep(1500);
    const switched = await anchor();
    check(
      "长文档切走再切回：视口顶端还是同一行文字，位置相差 40 像素以内",
      anchored !== null &&
        switched !== null &&
        switched.text === anchored.text &&
        Math.abs(switched.off - anchored.off) <= 40,
      JSON.stringify({ anchored, switched }),
    );
    // 刷新页面：内存里的图片缓存没了，图片又要重新量尺寸
    await page.reload();
    await page.waitForSelector(".sh-app");
    await page
      .locator(".rl-wh", { hasText: "渲染验" })
      .click()
      .catch(() => {});
    await page
      .locator(".ws-pv .cm-live .md-img img")
      .first()
      .waitFor({ timeout: 15000 });
    await sleep(2500);
    const reloaded = await anchor();
    check(
      "刷新页面之后：视口顶端还是同一行文字，位置相差 40 像素以内",
      anchored !== null &&
        reloaded !== null &&
        reloaded.text === anchored.text &&
        Math.abs(reloaded.off - anchored.off) <= 40,
      JSON.stringify({ anchored, reloaded }),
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

check(
  "全程没有控制台报错、没有失败的接口请求",
  problems.length === 0,
  [...new Set(problems)].slice(0, 5).join(" | "),
);
if (crashed)
  console.log(
    `脚本异常：${String(crashed.message).split("\n").slice(0, 6).join(" | ")}`,
  );
const bad = results.filter((r) => !r).length + (crashed ? 1 : 0);
console.log(
  bad
    ? `\n未通过：${bad} 项`
    : `\nMarkdown 渲染态：${results.length}/${results.length} 项通过`,
);
process.exit(bad ? 1 : 0);
