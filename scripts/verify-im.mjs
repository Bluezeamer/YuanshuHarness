// IM 接入的真机检查：进程内起真实 Server（临时数据目录；QQ 适配器换成脚本里的假适配器）+ 假模型 + 无头 Chromium。
//  1) 设置 → 即时通讯：还没有渠道时有说明；新建渠道（凭据没填完不能提交）后详情显示「已连接」，适配器收到的是解密后的凭据
//  2) 凭据只出不进：页面文字与 GET 响应里都找不到密钥的值
//  3) 配对：选工作区生成 `/pair 码`；没配对的对端发来的话一概不回、不建会话；`/pair 码` 之后聊天出现在页面里（页面自己刷新）
//  4) 对话：一句话进工作区的新会话，假模型的回复经适配器发回；`/new`、`/list` 能用
//  5) 改绑：页面里把聊天改绑到另一个工作区，当前会话指针清掉
//  6) 解除配对：之后这个对端再发话没有回应
//  7) 停用 / 启用：适配器停掉并换一个新的；删除渠道：回到空状态、适配器停掉
//  8) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-im.mjs [--shots 目录]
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
const until = async (fn, ms = 15000, what = "条件") => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`${ms}ms 内没等到：${what}`);
};

mkdirSync(join(root, "tmp"), { recursive: true });
const base = mkdtempSync(join(root, "tmp", "im-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(`${work}/paper`, { recursive: true });
mkdirSync(`${work}/lab`, { recursive: true });
// 隔离 pi 的配置目录，别读到真实的 ~/.pi
process.env.HOME = base;
process.env.PI_CODING_AGENT_DIR = join(base, ".pi", "agent");

const { createServer } = await import(
  join(root, "packages/server/dist/server.js")
);
const { createSessionFactory } = await import(
  join(root, "packages/server/dist/session/factory.js")
);

const SECRET = "s3cret-xyz-9f8e7d";
const PEER = "E2F4A1B3C5D7F9A0B2C4D6E8";

// 假的 QQ 适配器：不连任何平台，脚本自己推入站消息、记下发出去的内容
class FakeQq {
  caps = {
    maxText: 4000,
    stream: false,
    edit: false,
    buttons: false,
    typing: false,
    files: false,
  };
  sent = [];
  started = 0;
  stopped = 0;
  on = null;
  constructor(ctx) {
    this.channelId = ctx.channelId;
    this.credentials = ctx.credentials;
  }
  async start(on) {
    this.started++;
    this.on = on;
  }
  async stop() {
    this.stopped++;
  }
  async send(peerId, out) {
    this.sent.push({ peerId, out });
    return "ok";
  }
  texts() {
    return this.sent.map((s) => (s.out.kind === "text" ? s.out.text : ""));
  }
  say(text, msgId, peerId = PEER) {
    this.on?.message({
      channelId: this.channelId,
      peerId,
      msgId,
      text,
      attachments: [],
    });
  }
}
const adapters = [];

const fake = await startFakeModel([{ text: "收到，我是假模型。" }], {
  delay: 20,
});
const port = 18500 + Math.floor(Math.random() * 90);
const origin = `http://127.0.0.1:${port}`;
const server = createServer(
  {
    host: "127.0.0.1",
    port,
    dataDir: join(base, "data"),
    allowCidrs: [],
  },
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
  await api("PUT", "/defaults", { permissionTier: "full" });
  const paper = (
    await api("POST", "/workspaces", {
      name: "论文",
      directories: [{ path: `${work}/paper` }],
    })
  ).json;
  const lab = (
    await api("POST", "/workspaces", {
      name: "实验",
      directories: [{ path: `${work}/lab` }],
    })
  ).json;

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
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
        problems.push(`${r.status()} ${r.url().split("/api/v1")[1]}`);
    });
    const shot = (n) =>
      SHOTS ? page.screenshot({ path: join(SHOTS, `${n}.png`) }) : null;
    const text = () => page.evaluate(() => document.body.innerText);

    // 1) 空状态与新建
    await page.goto(`${origin}/settings/im`);
    await page.getByText("还没有渠道", { exact: true }).first().waitFor();
    check(
      "没有渠道时说明用途并给新建入口",
      (await text()).includes("每个聊天绑定一个工作区"),
    );
    await shot("im-1-empty");
    await page
      .locator(".u-empty")
      .getByRole("button", { name: "新建渠道" })
      .click();
    const dlg = page.getByRole("dialog", { name: "新建渠道" });
    const submit = dlg.getByRole("button", { name: "创建并连接" });
    check("凭据没填完，创建按钮是灰的", await submit.isDisabled());
    await dlg.getByLabel("AppID").fill("10001");
    await dlg.getByLabel("AppSecret").fill(SECRET);
    check(
      "AppSecret 是密码框",
      (await dlg.getByLabel("AppSecret").getAttribute("type")) === "password",
    );
    await shot("im-2-new-dialog");
    await submit.click();
    await page
      .getByRole("article", { name: "QQ 机器人 详情" })
      .waitFor({ timeout: 15000 });
    const detail = page.getByRole("article", { name: "QQ 机器人 详情" });
    await until(
      async () => (await detail.innerText()).includes("已连接"),
      10000,
      "状态变成已连接",
    );
    check(
      "新建后详情显示「已连接」，适配器收到解密后的凭据",
      adapters.length === 1 &&
        adapters[0].started === 1 &&
        adapters[0].credentials.appId === "10001" &&
        adapters[0].credentials.appSecret === SECRET,
    );
    const channelId = adapters[0]?.channelId;

    // 2) 凭据只出不进
    const listed = await api("GET", "/im/channels");
    check(
      "页面文字与 GET 响应里都没有密钥的值，详情写着已设置哪些键",
      !(await page.content()).includes(SECRET) &&
        !listed.text.includes(SECRET) &&
        (await detail.innerText()).includes("已设置 AppID、AppSecret"),
    );

    // 3) 配对
    const pickTrigger = page.getByLabel("绑定到工作区");
    check(
      "默认选第一个工作区",
      (await pickTrigger.getAttribute("data-value")) === paper.id,
    );
    await page.getByRole("button", { name: "生成配对码" }).click();
    const codeEl = page.locator(".st-im-code code");
    await codeEl.waitFor();
    const command = (await codeEl.innerText()).trim();
    const code = command.replace(/^\/pair\s+/, "");
    check(
      "生成 `/pair 码`（8 位）与剩余时间",
      /^\/pair [A-Z2-9]{8}$/.test(command) &&
        (await page.locator(".st-im-code").innerText()).includes("后失效"),
      command,
    );
    await shot("im-3-pairing");

    adapters[0].say("你好", "m0");
    await sleep(800);
    const noSession = (await api("GET", "/sessions")).json.sessions ?? [];
    check(
      "没配对的对端：不回复、不建会话",
      adapters[0].sent.length === 0 && noSession.length === 0,
    );
    adapters[0].say(`/pair ${code}`, "m1");
    await until(
      () =>
        adapters[0].texts().some((t) => t.includes("已绑定到工作区「论文」")),
      10000,
      "配对成功的回复",
    );
    check("配对成功：回复写明绑定到「论文」", true);
    await until(
      async () => (await page.locator(".st-im-row").count()) >= 2,
      12000,
      "页面自己刷新出新聊天",
    );
    check(
      "配对成功后聊天出现在页面里，绑定「论文」",
      (await page.getByRole("article").innerText()).includes("论文 ·") &&
        (await page.getByRole("article").innerText()).includes("已配对的聊天"),
    );
    await shot("im-4-chats");

    // 4) 对话
    adapters[0].say("你好", "m2");
    await until(
      () => adapters[0].texts().some((t) => t.includes("收到，我是假模型。")),
      30000,
      "假模型的回复经适配器发回",
    );
    const sessions1 = (await api("GET", "/sessions")).json.sessions;
    check(
      "一句话进「论文」的新会话，回复发回聊天",
      sessions1.length === 1 && sessions1[0].workspaceId === paper.id,
      JSON.stringify(sessions1.map((s) => s.workspaceId)),
    );
    adapters[0].say("/new", "m3");
    await until(
      () => adapters[0].texts().some((t) => t.includes("已新建会话")),
      10000,
      "/new 的回复",
    );
    adapters[0].say("/list", "m4");
    await until(
      () =>
        (adapters[0].texts().at(-1) ?? "").includes("▶ ") &&
        (adapters[0].texts().at(-1) ?? "").split("\n").length >= 2,
      10000,
      "/list 的回复",
    );
    const sessions2 = (await api("GET", "/sessions")).json.sessions;
    check("/new 之后工作区里有两个会话", sessions2.length === 2);

    // 5) 改绑
    await page.getByRole("button", { name: /^聊天 E2F4…D6E8 的操作$/ }).click();
    await page.getByRole("menuitem", { name: "改绑工作区…" }).click();
    const rebind = page.getByRole("dialog", { name: "改绑工作区" });
    await rebind.getByLabel("工作区").click();
    await page.getByRole("option", { name: "实验" }).click();
    await rebind.getByRole("button", { name: "确定" }).click();
    await until(
      async () => {
        const ch = (await api("GET", "/im/channels")).json.channels[0];
        return ch.chats[0]?.workspaceId === lab.id;
      },
      10000,
      "聊天改绑到「实验」",
    );
    const chat = (await api("GET", "/im/channels")).json.channels[0].chats[0];
    check(
      "改绑到「实验」，当前会话指针清掉",
      chat.workspaceId === lab.id && chat.sessionId === null,
      JSON.stringify(chat),
    );
    await until(
      async () =>
        (await page.getByRole("article").innerText()).includes("实验 ·"),
      8000,
      "页面显示新工作区",
    );
    await shot("im-5-rebound");

    // 6) 解除配对
    await page.getByRole("button", { name: /^聊天 E2F4…D6E8 的操作$/ }).click();
    await page.getByRole("menuitem", { name: "解除配对" }).click();
    await page
      .getByRole("dialog", { name: "解除配对" })
      .getByRole("button", { name: "解除" })
      .click();
    await until(
      async () =>
        (await api("GET", "/im/channels")).json.channels[0].chats.length === 0,
      10000,
      "聊天被解除",
    );
    const before = adapters[0].sent.length;
    adapters[0].say("还在吗", "m5");
    await sleep(800);
    check(
      "解除配对后这个对端再发话没有回应",
      adapters[0].sent.length === before,
    );

    // 聊天多了：详情列自己滚，最底下一行能滚进视口（滚动与版式只有真浏览器量得出）
    for (let i = 0; i < 14; i++) {
      const pairing = await api("POST", `/im/channels/${channelId}/pairing`, {
        workspaceId: paper.id,
      });
      adapters[0].say(
        `/pair ${pairing.json.code}`,
        `bulk-${i}`,
        `PEER-BULK-${i}-0123456789`,
      );
      await until(
        async () =>
          (await api("GET", "/im/channels")).json.channels[0].chats.length ===
          i + 1,
        8000,
        `第 ${i + 1} 个聊天`,
      );
    }
    await until(
      async () => (await page.locator(".st-im-row").count()) >= 15,
      12000,
      "页面刷出全部聊天",
    );
    const scroll = await page.evaluate(() => {
      const art = document.querySelector('article[aria-label$="详情"]');
      let el = art?.parentElement ?? null;
      while (
        el &&
        !(
          el.scrollHeight > el.clientHeight + 1 &&
          /auto|scroll/.test(getComputedStyle(el).overflowY)
        )
      )
        el = el.parentElement;
      if (!el) return null;
      const before = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      const rows = document.querySelectorAll(".st-im-row");
      const last = rows[rows.length - 1].getBoundingClientRect();
      return {
        before,
        after: el.scrollTop,
        lastBottom: last.bottom,
        vh: window.innerHeight,
      };
    });
    check(
      "聊天很多时详情列自己滚动，最底下一行滚得进视口",
      scroll !== null &&
        scroll.after > scroll.before &&
        scroll.lastBottom <= scroll.vh,
      JSON.stringify(scroll),
    );
    await shot("im-5b-many-chats");

    // 7) 停用 / 启用 / 删除
    await page.getByRole("button", { name: "停用" }).click();
    await until(
      async () => (await detail.innerText()).includes("已停用"),
      8000,
      "已停用",
    );
    check("停用：适配器停掉", adapters[0].stopped === 1);
    await shot("im-6-disabled");
    await page.getByRole("button", { name: "启用" }).click();
    await until(
      async () => (await detail.innerText()).includes("已连接"),
      10000,
      "重新已连接",
    );
    check(
      "启用：换了一个新适配器",
      adapters.length === 2 && adapters[1].started === 1,
    );
    await page.getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("menuitem", { name: /^删除渠道/ }).click();
    await page
      .getByRole("dialog", { name: /^删除「/ })
      .getByRole("button", { name: "删除" })
      .click();
    await page.getByText("还没有渠道", { exact: true }).first().waitFor();
    check(
      "删除渠道：回到空状态，适配器停掉，库里没有了",
      adapters[1].stopped === 1 &&
        (await api("GET", "/im/channels")).json.channels.length === 0 &&
        channelId !== undefined,
    );

    // 窄窗口下的版式：列表在上、详情在下
    await api("POST", "/im/channels", {
      platform: "qq",
      name: "窄屏用",
      credentials: { appId: "1", appSecret: "2" },
    });
    await page.setViewportSize({ width: 720, height: 900 });
    await page.reload();
    await page.getByRole("article", { name: "窄屏用 详情" }).waitFor();
    await shot("im-7-narrow");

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
