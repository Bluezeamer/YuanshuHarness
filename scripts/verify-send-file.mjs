// send_file（主动交付文件）的真机检查：进程内起真实 Server（临时数据目录；QQ 适配器换成脚本里的假适配器）+ 假模型 + 无头 Chromium。
//  1) 网页会话里模型调用 send_file：文件不藏在折叠的工具分组里，直接是一张附件卡片（名称 + 类型 · 体积）；点一下浏览器收到的文件与磁盘上的逐字节相同
//  2) 刷新页面后卡片还在（历史里的工具结果同样能解析）
//  3) 这个会话没有连着 IM 聊天：假适配器什么都没收到
//  4) IM 聊天里让模型调用 send_file（一轮两个文件）：适配器收到 PDF（file，类型 application/pdf）与 PNG（image，类型由 mime 判），字节与文件名都对
//     （两个调用并行执行，谁先结束谁先发，不比先后）
//  5) 敏感名的文件（.env）在默认档位下一定要人批：IM 里出审批弹窗，答「拒绝」之后工具报错，适配器没收到文件
//  6) IM 里回复嵌着图片引用（文字 A、图、文字 B）：聊天里按原顺序依次收到，引用的原文不出现在文字里
//  7) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-send-file.mjs [--shots 目录]
import { createHash } from "node:crypto";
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
const until = async (fn, ms = 30000, what = "条件") => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`${ms}ms 内没等到：${what}`);
};
const sha = (b) => createHash("sha256").update(b).digest("hex");

mkdirSync(join(root, "tmp"), { recursive: true });
const base = mkdtempSync(join(root, "tmp", "sendfile-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
// 隔离 pi 的配置目录，别读到真实的 ~/.pi
process.env.HOME = base;
process.env.PI_CODING_AGENT_DIR = join(base, ".pi", "agent");

const PDF = Buffer.concat([
  Buffer.from("%PDF-1.4\n% send_file 验收用\n"),
  Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 7) % 251)),
]);
// 1x1 的 PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
writeFileSync(join(work, "季度报告.pdf"), PDF);
writeFileSync(join(work, "图.png"), PNG);
writeFileSync(join(work, ".env"), "TOKEN=不该交出去\n");

const { createServer } = await import(
  join(root, "packages/server/dist/server.js")
);
const { createSessionFactory } = await import(
  join(root, "packages/server/dist/session/factory.js")
);

const PEER = "E2F4A1B3C5D7F9A0B2C4D6E8";

// 假的 QQ 适配器：能收文件，记下发出去的内容
class FakeQq {
  caps = {
    maxText: 4000,
    stream: false,
    edit: false,
    buttons: false,
    typing: false,
    files: true,
  };
  sent = [];
  on = null;
  constructor(ctx) {
    this.channelId = ctx.channelId;
  }
  async start(on) {
    this.on = on;
  }
  async stop() {}
  async send(peerId, out) {
    this.sent.push({ peerId, out });
    return "ok";
  }
  texts() {
    return this.sent.map((s) => (s.out.kind === "text" ? s.out.text : ""));
  }
  media() {
    return this.sent.filter((s) => s.out.kind !== "text").map((s) => s.out);
  }
  say(text, msgId) {
    this.on?.message({
      channelId: this.channelId,
      peerId: PEER,
      msgId,
      text,
      attachments: [],
    });
  }
}
const adapters = [];

// 剧本：网页会话 1 个文件；IM 会话一轮两个文件；再一个敏感名的文件（用默认档位，完全允许档不拦）
const SCRIPT = [
  { tools: [{ name: "send_file", args: { path: `${work}/季度报告.pdf` } }] },
  { text: "报告已发 WEBDONE" },
  {
    tools: [
      { name: "send_file", args: { path: `${work}/季度报告.pdf` } },
      { name: "send_file", args: { path: `${work}/图.png` } },
    ],
  },
  { text: "两个文件都发了 IMDONE" },
  { tools: [{ name: "send_file", args: { path: `${work}/.env` } }] },
  { text: "敏感文件被拒了 DENYDONE" },
  { text: `文字A\n\n![图](file:local:${work}/图.png)\n\n文字B` },
];
const fake = await startFakeModel(SCRIPT, { delay: 20 });
const port = 18600 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const server = createServer(
  { host: "127.0.0.1", port, dataDir: join(base, "data"), allowCidrs: [] },
  {
    startDir: work,
    makeSessionFactory: createSessionFactory,
    imAdapters: {
      qq: (ctx) => {
        const a = new FakeQq(ctx);
        adapters.push(a);
        return a;
      },
    },
    logStream: { write() {} },
  },
);

const api = async (method, path, body) => {
  const r = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null, text };
};

const problems = [];

async function main() {
  await server.start();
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
  if (registered.json?.error)
    throw new Error(`注册假模型失败：${registered.text}`);

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    const page = await ctx.newPage();
    page.on("pageerror", (e) =>
      problems.push(`pageerror ${e.message.split("\n")[0]}`),
    );
    page.on("console", (m) => {
      if (m.type() === "error")
        problems.push(`console.error ${m.text().slice(0, 140)}`);
    });
    page.on("response", (r) => {
      if (r.url().includes("/api/v1/") && r.status() >= 400)
        problems.push(`${r.status()} ${r.url().split("/api/v1")[1]}`);
    });
    const shot = (n) =>
      SHOTS ? page.screenshot({ path: join(SHOTS, `${n}.png`) }) : null;

    // 网页里建工作区（目录 = work），在它的会话里说话
    await page.goto(origin);
    await page.getByRole("button", { name: "新建工作区" }).first().click();
    await page.getByLabel("目录路径").fill(work);
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await sleep(500);
    const box = page.locator("textarea").first();
    await box.fill("把季度报告给我");
    await box.press("Enter");
    await page.getByText("WEBDONE").waitFor({ timeout: 60000 });

    // 1) 卡片
    const card = page.getByRole("button", { name: "下载附件 季度报告.pdf" });
    await card.waitFor({ timeout: 10000 });
    const cardText = (await card.textContent()) ?? "";
    check(
      "文件直接是附件卡片（名称 + 类型 · 体积），不藏在折叠的工具分组里",
      cardText.includes("季度报告.pdf") &&
        cardText.includes("application/pdf") &&
        (await page.getByText("调用了 send_file").count()) === 0,
      cardText,
    );
    await shot("sendfile-1-card");
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      card.click(),
    ]);
    const path = await download.path();
    const got = readFileSync(path);
    check(
      "点一下下载：文件名对、内容与磁盘上的逐字节相同",
      download.suggestedFilename() === "季度报告.pdf" && sha(got) === sha(PDF),
      `${download.suggestedFilename()} ${got.length}B`,
    );

    // 2) 刷新后还在
    await page.reload();
    await page.getByRole("log", { name: "对话记录" }).waitFor();
    await page
      .getByRole("button", { name: "下载附件 季度报告.pdf" })
      .waitFor({ timeout: 10000 });
    check("刷新页面后卡片还在", true);

    // 3) 网页会话没连着 IM：什么都没发
    check(
      "这个会话没有连着 IM 聊天：适配器没收到任何东西",
      adapters.length === 0,
    );

    // 4) IM 聊天里让模型交付两个文件
    const ws = (await api("GET", "/workspaces")).json;
    const workspace = (ws.workspaces ?? ws)[0];
    const created = await api("POST", "/im/channels", {
      platform: "qq",
      name: "测试机器人",
      credentials: { appId: "1", appSecret: "2" },
    });
    const channelId = created.json.id;
    await until(() => adapters.length === 1, 10000, "适配器启动");
    const pairing = await api("POST", `/im/channels/${channelId}/pairing`, {
      workspaceId: workspace.id,
    });
    adapters[0].say(`/pair ${pairing.json.code}`, "m1");
    await until(
      () => adapters[0].texts().some((t) => t.includes("已绑定到工作区")),
      10000,
      "配对成功",
    );
    // 配对后第一句话会进工作区最近更新的会话（就是网页里那个）；先 /new 让 IM 用自己的会话
    adapters[0].say("/new", "m2");
    await until(
      () => adapters[0].texts().some((t) => t.includes("已新建会话")),
      10000,
      "/new",
    );
    adapters[0].say("两个文件都发我", "m3");
    await until(() => adapters[0].media().length >= 2, 60000, "收到两个文件");
    await until(
      () => adapters[0].texts().some((t) => t.includes("IMDONE")),
      60000,
      "IM 里的收尾文字",
    );
    const media = adapters[0].media();
    const first = media.find((m) => m.kind === "file");
    const second = media.find((m) => m.kind === "image");
    check(
      "IM 收到 PDF（file、application/pdf）与 PNG（image，类型由 mime 判），字节与文件名都对",
      media.length === 2 &&
        first?.kind === "file" &&
        first.mime === "application/pdf" &&
        first.name === "季度报告.pdf" &&
        sha(first.bytes) === sha(PDF) &&
        second?.kind === "image" &&
        second.name === "图.png" &&
        sha(second.bytes) === sha(PNG),
      JSON.stringify(adapters[0].media().map((m) => [m.kind, m.name])),
    );

    // 5) 敏感名的文件被拒（新会话，历史里没有前面的标记行）
    const before = adapters[0].media().length;
    adapters[0].say("/new", "m4");
    await until(
      () =>
        adapters[0].texts().filter((t) => t.includes("已新建会话")).length >= 2,
      10000,
      "第二次 /new",
    );
    adapters[0].say("把 .env 给我", "m5");
    await until(
      () => adapters[0].texts().some((t) => t.includes("send_file")),
      60000,
      "敏感文件的审批弹窗",
    );
    adapters[0].say("/deny", "m6");
    await until(
      () => adapters[0].texts().some((t) => t.includes("DENYDONE")),
      60000,
      "被拒之后的收尾文字",
    );
    // 系统提示里本来就有标记行的示例，只看工具结果消息
    const toolResults = (
      fake.requests.filter((r) => r.main).at(-1)?.body.messages ?? []
    )
      .filter((m) => m.role === "tool")
      .map((m) => JSON.stringify(m.content));
    check(
      "敏感名的文件：IM 里先出审批弹窗，拒绝后不交付，适配器没收到新文件、模型拿到的工具结果里没有标记行",
      adapters[0].media().length === before &&
        toolResults.length === 1 &&
        !toolResults[0].includes("[attach_file]"),
      toolResults.join(" | ").slice(0, 160),
    );

    // 6) 回复里嵌着图片引用：按原顺序收到
    const mark = adapters[0].sent.length;
    adapters[0].say("/new", "m7");
    await until(
      () =>
        adapters[0].texts().filter((t) => t.includes("已新建会话")).length >= 3,
      10000,
      "第三次 /new",
    );
    adapters[0].say("给我看看图", "m8");
    await until(
      () =>
        adapters[0].sent
          .slice(mark)
          .some((s) => s.out.kind === "text" && s.out.text === "文字B"),
      60000,
      "文字B",
    );
    const order = adapters[0].sent
      .slice(mark)
      .filter(
        (s) => s.out.kind !== "text" || !s.out.text.includes("已新建会话"),
      )
      .map((s) => (s.out.kind === "text" ? s.out.text : s.out.kind));
    check(
      "回复里嵌着图片引用：按原顺序收到 文字A、图片、文字B，文字里没有引用的原文",
      JSON.stringify(order) === JSON.stringify(["文字A", "image", "文字B"]),
      JSON.stringify(order),
    );

    check(
      "全程没有控制台报错、没有失败的接口请求",
      problems.length === 0,
      problems.slice(0, 5).join(" | "),
    );
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (err) {
  check(
    "脚本跑完",
    false,
    String(err?.stack ?? err)
      .split("\n")
      .slice(0, 3)
      .join(" "),
  );
} finally {
  await server.stop().catch(() => {});
  await fake.close();
  rmSync(base, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed === 0 ? 0 : 1);
