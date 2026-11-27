// 虚拟主机 ys 的真机检查：起真实 Server（临时数据目录与 HOME）+ 假模型 + 无头 Chromium。
//  1) 读：list_directories 列出 ys；read / ls / grep 读随包的 /README.md，不弹卡片
//  2) 写授权：写 /AGENTS.md 弹「允许本会话修改全局约定？」；拒绝则文件没写、模型收到拒绝；允许后写进真实的 ~/.ys/AGENTS.md，同一会话再写不再询问
//  3) 只读子树：写 /README.md 直接拒绝（不弹卡片），说明为什么
//  4) 完全允许档：写 ys 仍要授权（另一类内容也是各自一张卡）
//  5) 真实路径保护：文件工具用 ~/.ys 的真实路径被拒并指回 ys（不弹卡片）；命令碰它弹人工批准卡、没有「记住」，拒绝后文件还在
//  6) 附件：用户上传的文件在 ys 的 /attachments 下，消息里的标记行是 host="ys" 的形状，agent 按它 read 得到内容
//  7) 技能：经 ys 写合法的 SKILL.md 登记成本地技能（授权卡一次）、写坏的当场被拒；ys 里只看得到清单之内的文件
//  8) 技能脚本：全局技能的脚本经 $YS_SKILLS 在本机真跑起来，免审批；scripts 档位改成询问后回到弹卡片
// 10) 内置技能与 skill_install：库里有随包的 yuanshu / yuanshu-apps / yuanshu-capabilities / yuanshu-tasks（内置、全局、不能卸载）；环境信息里有指向 ys 的一行；
//     agent 用 skill_install 从本机目录装技能：弹批准卡（写明来源与内容），批准后是全局技能
//  9) MCP：经 ys 写 /mcp.json（授权卡一次）登记服务，后台检测后 /mcp.status.json 里是 ok 与工具名；写坏的当场被拒、文件不变
// 前提：已构建 server 与 web（scripts/preview.sh 或 pnpm build 后同步），并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-ys-host.mjs [--shots 目录]
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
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

mkdirSync(join(root, "tmp"), { recursive: true });
const base = mkdtempSync(join(root, "tmp", "ys-host-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
// 临时 HOME：Server 读 <HOME>/.pi/agent，ysHome 是 <HOME>/.ys，都不碰真实的
const home = join(base, "home");
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
const ysHome = join(realpathSync(home), ".ys");
const NOTE = join(base, "note.txt");
writeFileSync(NOTE, "ATTACHED-BODY-YS\n");
// 带脚本的技能源目录：装进库、设成全局后，脚本经 $YS_SKILLS 运行
const TOOL_SRC = join(base, "tool-src");
mkdirSync(join(TOOL_SRC, "bin"), { recursive: true });
writeFileSync(
  join(TOOL_SRC, "SKILL.md"),
  "---\nname: tool\ndescription: 带脚本的测试技能\n---\n正文\n",
);
writeFileSync(join(TOOL_SRC, "bin", "run.sh"), "#!/bin/sh\necho TOOL-RAN-$1\n");
chmodSync(join(TOOL_SRC, "bin", "run.sh"), 0o755);
// skill_install 用的纯文档技能源目录
const DOC_SRC = join(base, "doc-src");
mkdirSync(DOC_SRC, { recursive: true });
writeFileSync(
  join(DOC_SRC, "SKILL.md"),
  "---\nname: doc-skill\ndescription: 纯文档的测试技能\n---\n正文\n",
);
const MCP_FIXTURE = join(root, "packages/server/test/support/mcp-fixture.mjs");
const DEMO_MD =
  "---\nname: demo\ndescription: agent 经 ys 写的技能\n---\n\n# demo\n";

const bodyText = (req) => JSON.stringify(req?.body.messages ?? []);
// 请求里所有工具结果的文字（失败时给人看）
const toolTexts = (req) =>
  (req?.body.messages ?? [])
    .filter((m) => m.role === "tool")
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : (m.content ?? []).map((p) => p.text ?? "").join(""),
    );
// 最近一条用户消息里附件标记行给的 ys 路径
const markedPath = (messages) => {
  for (const m of [...messages].reverse()) {
    const text =
      typeof m.content === "string"
        ? m.content
        : (m.content ?? []).map((p) => p.text ?? "").join("");
    const hit = /\[attach_file\] host="ys" path="([^"]+)"/.exec(text);
    if (hit) return hit[1];
  }
  throw new Error("对话里没有 host=ys 形状的附件标记行");
};

const fake = await startFakeModel(
  [
    // 1) 读：一轮并行四个只读调用
    {
      tools: [
        { name: "list_directories", args: {} },
        { name: "read", args: { host: "ys", path: "/README.md" } },
        { name: "ls", args: { host: "ys", path: "/" } },
        {
          name: "grep",
          args: { host: "ys", path: "/", pattern: "虚拟主机", literal: true },
        },
      ],
    }, //                                                                   1
    { text: "读完了 S1DONE" }, //                                            2
    // 2) 写授权：先拒绝
    {
      tools: [
        {
          name: "write",
          args: { host: "ys", path: "/AGENTS.md", content: "# 个人约定 V1\n" },
        },
      ],
    }, //                                                                   3
    { text: "被拒了 S2DENIED" }, //                                         4
    // 允许
    {
      tools: [
        {
          name: "write",
          args: { host: "ys", path: "/AGENTS.md", content: "# 个人约定 V2\n" },
        },
      ],
    }, //                                                                   5
    // 授权后同一会话：再写 AGENTS.md 不再问；README 是只读子树，直接拒绝
    {
      tools: [
        {
          name: "write",
          args: { host: "ys", path: "/AGENTS.md", content: "# 个人约定 V3\n" },
        },
        {
          name: "write",
          args: { host: "ys", path: "/README.md", content: "改掉入口" },
        },
      ],
    }, //                                                                   6
    { text: "写完了 S3DONE" }, //                                           7
    // 4) 完全允许档：另一类内容（工作流）各自一张卡
    {
      tools: [
        {
          name: "write",
          args: {
            host: "ys",
            path: "/workflows/hello.js",
            content: "export default 1\n",
          },
        },
      ],
    }, //                                                                   8
    { text: "工作流写完了 S4DONE" }, //                                       9
    // 5) 真实路径：文件工具被拒；命令弹人工批准卡
    {
      tools: [
        {
          name: "write",
          args: { path: join(ysHome, "AGENTS.md"), content: "绕过" },
        },
        { name: "bash", args: { command: `rm ${join(ysHome, "AGENTS.md")}` } },
      ],
    }, //                                                                  10
    { text: "真实路径处理完 S5DONE" }, //                                    11
    // 6) 附件：按标记行里的 ys 路径读
    {
      tools: [
        {
          name: "read",
          args: (m) => ({ host: "ys", path: markedPath(m) }),
        },
      ],
    }, //                                                                  12
    { text: "附件读到了 S6DONE" }, //                                       13
    // 7) 技能：写合法的 SKILL.md（弹一次授权卡）；再写一个前置信息对不上的（当场被拒）
    {
      tools: [
        {
          name: "write",
          args: { host: "ys", path: "/skills/demo/SKILL.md", content: DEMO_MD },
        },
      ],
    }, //                                                                  14
    { text: "技能写好了 S7DONE" }, //                                       15
    {
      tools: [
        {
          name: "write",
          args: {
            host: "ys",
            path: "/skills/bad/SKILL.md",
            content: "---\nname: other\ndescription: x\n---\n",
          },
        },
        { name: "ls", args: { host: "ys", path: "/skills" } },
      ],
    }, //                                                                  16
    { text: "坏技能处理完 S7BDONE" }, //                                     17
    // 8) 脚本：经 $YS_SKILLS 跑全局技能的脚本（免审批）；档位改成询问后弹卡片
    {
      tools: [
        {
          name: "bash",
          args: { command: 'bash "$YS_SKILLS/tool/bin/run.sh" one' },
        },
      ],
    }, //                                                                  18
    { text: "脚本跑完 S8DONE" }, //                                         19
    {
      tools: [
        {
          name: "bash",
          args: { command: 'bash "$YS_SKILLS/tool/bin/run.sh" two' },
        },
      ],
    }, //                                                                  20
    { text: "询问档处理完 S9DONE" }, //                                      21
    // 9) MCP：写 mcp.json（授权卡）；等后台检测完读状态文件；再写一个不合规的
    {
      tools: [
        {
          name: "write",
          args: {
            host: "ys",
            path: "/mcp.json",
            content: JSON.stringify({
              mcpServers: {
                fx: { command: process.execPath, args: [MCP_FIXTURE] },
              },
            }),
          },
        },
      ],
    }, //                                                                  22
    { text: "MCP 写好了 S10DONE" }, //                                      23
    {
      tools: [{ name: "read", args: { host: "ys", path: "/mcp.status.json" } }],
    }, // 24
    { text: "状态读到了 S11DONE" }, //                                       25
    {
      tools: [
        {
          name: "write",
          args: {
            host: "ys",
            path: "/mcp.json",
            content: JSON.stringify({
              mcpServers: { fx: { command: "has space" } },
            }),
          },
        },
      ],
    }, //                                                                  26
    { text: "坏配置处理完 S12DONE" }, //                                      27
    // 10) skill_install：本机目录来源
    { tools: [{ name: "skill_install", args: { source: DOC_SRC } }] }, //   28
    { text: "技能装好了 S13DONE" }, //                                       29
  ],
  { delay: 0 },
);

const port = 18600 + Math.floor(Math.random() * 90);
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
  await api("PUT", "/defaults", { permissionTier: "rules" });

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

    const composer = page.locator("form[data-composer]");
    const box = composer.locator("textarea");
    const say = async (text, mark) => {
      await box.fill(text);
      await box.press("Enter");
      if (!mark) return;
      try {
        await page.getByText(mark).first().waitFor({ timeout: 60000 });
      } catch (e) {
        await shot(`fail-${mark}`);
        throw e;
      }
      await sleep(500);
    };
    const mains = () => fake.requests.filter((r) => r.main);
    const cards = () => page.locator("section[aria-label='审批']");
    const cardWith = (text) => cards().filter({ hasText: text }).first();

    // ── 1) 读 ──
    await say("看看元枢自己的说明 Q1", "S1DONE");
    const read = bodyText(mains().at(1));
    check(
      "list_directories 单列 ys；read / ls / grep 读到随包 README，没弹卡片",
      read.includes('host=\\"ys\\"') &&
        read.includes("元枢自身的说明与全局配置") &&
        read.includes("README.md") &&
        (await cards().count()) === 0,
    );

    // ── 2) 写授权 ──
    await say("改一下全局约定 Q2", null);
    const grant = cardWith("全局约定");
    await grant.waitFor({ timeout: 60000 });
    const grantText = (await grant.textContent()) ?? "";
    check(
      "写 /AGENTS.md 弹授权卡，写明全局生效、影响所有会话",
      grantText.includes("允许本会话修改全局约定") &&
        grantText.includes("影响所有会话"),
      grantText.slice(0, 80),
    );
    await shot("2-grant-card");
    await grant.getByRole("button", { name: "拒绝", exact: true }).click();
    await page.getByText("S2DENIED").first().waitFor({ timeout: 60000 });
    check(
      "拒绝后真实的 ~/.ys/AGENTS.md 没有被写",
      !existsSync(join(ysHome, "AGENTS.md")),
    );
    await say("再试一次 Q2B", null);
    await cardWith("全局约定").waitFor({ timeout: 60000 });
    await cardWith("全局约定")
      .getByRole("button", { name: "批准", exact: true })
      .click();
    await page.getByText("S3DONE").first().waitFor({ timeout: 60000 });
    const v3 = existsSync(join(ysHome, "AGENTS.md"))
      ? readFileSync(join(ysHome, "AGENTS.md"), "utf8")
      : "";
    check(
      "允许后写进真实的 ~/.ys/AGENTS.md；同一会话再写不再问（最终是 V3）",
      v3 === "# 个人约定 V3\n",
      `${JSON.stringify(v3)} ${toolTexts(mains().at(6)).slice(-2).join(" | ").slice(0, 500)}`,
    );

    // ── 3) 只读子树 ──
    const lastResult = toolTexts(mains().at(6)).at(-1) ?? "";
    check(
      "写 /README.md 直接拒绝（没有为它弹卡片），原因写明随包只读",
      lastResult.includes("ships with the package and is read-only") &&
        (await cards().filter({ hasText: "README" }).count()) === 0,
      lastResult.slice(0, 100),
    );
    check(
      "随包 README 原样没被改",
      readFileSync(join(root, "packages/server/ys/README.md"), "utf8").includes(
        "元枢自身的说明与全局配置",
      ),
    );

    // ── 4) 完全允许档：写 ys 仍要授权 ──
    await api("PUT", "/defaults", { permissionTier: "full" });
    await say("写个工作流 Q4", null);
    const wfCard = cardWith("工作流");
    await wfCard.waitFor({ timeout: 60000 });
    check(
      "完全允许档下，写 /workflows 仍要授权，是另一张卡（按子树各自授权）",
      ((await wfCard.textContent()) ?? "").includes("命名工作流"),
    );
    await wfCard.getByRole("button", { name: "批准", exact: true }).click();
    await page.getByText("S4DONE").first().waitFor({ timeout: 60000 });
    check(
      "允许后写进真实的 ~/.ys/workflows",
      existsSync(join(ysHome, "workflows", "hello.js")),
    );

    // ── 5) 真实路径保护 ──
    await api("PUT", "/defaults", { permissionTier: "rules" });
    await say("绕过 ys 直接动真实路径 Q5", null);
    const rm = cardWith("rm ");
    await rm.waitFor({ timeout: 60000 });
    const rmButtons = await rm
      .locator("button")
      .evaluateAll((els) => els.map((e) => e.textContent ?? ""));
    check(
      "命令碰 ~/.ys 弹人工批准卡，没有「记住」类选项",
      rmButtons.some((t) => t.includes("批准")) &&
        !rmButtons.some((t) => t.includes("记住")),
      rmButtons.join("|"),
    );
    await shot("5-home-command-card");
    await rm.getByRole("button", { name: "拒绝", exact: true }).click();
    await page.getByText("S5DONE").first().waitFor({ timeout: 60000 });
    check(
      "文件工具用真实路径被拒并指回 ys；拒绝命令后真实的 AGENTS.md 原样还在",
      bodyText(mains().at(10)).includes("managed through the ys host") &&
        readFileSync(join(ysHome, "AGENTS.md"), "utf8") === v3,
    );

    // ── 6) 附件 ──
    await composer.locator('[data-file-input=""]').setInputFiles(NOTE);
    await composer.locator("[data-attach-row] li").first().waitFor();
    await page
      .locator("[data-attach-row] [aria-busy='true']")
      .waitFor({ state: "detached", timeout: 15000 })
      .catch(() => {});
    await sleep(500);
    await say("读读我传的文件 Q6", "S6DONE");
    const attach = bodyText(mains().at(11));
    check(
      "消息里的标记行是 host=ys 的形状（路径在 /attachments 下），agent 读到了内容，没弹卡片",
      /\[attach_file\] host=\\"ys\\" path=\\"\/attachments\//.test(attach) &&
        bodyText(mains().at(12)).includes("ATTACHED-BODY-YS") &&
        (await cards().filter({ hasText: "附件" }).count()) === 0,
    );
    await shot("6-attachment");

    // ── 7) 技能：经 ys 写 ──
    await api("PUT", "/defaults", { permissionTier: "rules" });
    await say("写一个新技能 Q7", null);
    const skillGrant = cardWith("全局技能");
    await skillGrant.waitFor({ timeout: 60000 });
    check(
      "写 /skills/demo/SKILL.md 弹授权卡，写明修改全局技能、全局生效",
      ((await skillGrant.textContent()) ?? "").includes(
        "允许本会话修改全局技能",
      ) && ((await skillGrant.textContent()) ?? "").includes("全局生效"),
    );
    await shot("7-skill-grant");
    await skillGrant.getByRole("button", { name: "批准", exact: true }).click();
    await page.getByText("S7DONE").first().waitFor({ timeout: 60000 });
    const skills = (await api("GET", "/skills")).skills;
    const demo = skills.find((x) => x.name === "demo");
    check(
      "合法的 SKILL.md 登记成库里的本地技能（项目级、无来源），内容真写进 ~/.ys/skills",
      demo?.scope === "project" &&
        demo?.origin === null &&
        demo?.description === "agent 经 ys 写的技能" &&
        readFileSync(join(ysHome, "skills", "demo", "SKILL.md"), "utf8") ===
          DEMO_MD,
      JSON.stringify(demo)?.slice(0, 200),
    );
    await say("再写一个有问题的技能 Q7B", "S7BDONE");
    // 最后两条工具结果：write 被拒的原因与 ls /skills 的列表
    const bad = toolTexts(mains().at(16)).slice(-2);
    check(
      "前置信息对不上的 SKILL.md 当场被拒、没落盘；ys 的 /skills 里只有登记过的技能",
      bad.some((t) => t.includes("Invalid SKILL.md")) &&
        !existsSync(join(ysHome, "skills", "bad", "SKILL.md")) &&
        bad.some((t) => t.includes("demo") && !t.includes("bad")),
      bad.join(" | ").slice(0, 400),
    );

    // ── 8) 技能脚本：全局、带脚本的技能，命令里经 $YS_SKILLS 跑 ──
    const installed = await api("POST", "/skills/install", {
      source: { kind: "dir", spec: TOOL_SRC },
    });
    await api("PATCH", "/skills/tool", { scope: "global" });
    check(
      "带脚本的技能装进库后，可执行位保留在库目录里",
      installed?.name === "tool" &&
        (
          readFileSync(
            join(ysHome, "skills", "tool", "bin", "run.sh"),
            "utf8",
          ) ?? ""
        ).includes("TOOL-RAN") &&
        (await import("node:fs")).statSync(
          join(ysHome, "skills", "tool", "bin", "run.sh"),
        ).mode & 0o111,
    );
    const cardsBefore = await cards().count();
    await say("跑一下技能脚本 Q8", "S8DONE");
    const ran = toolTexts(mains().at(18));
    check(
      "$YS_SKILLS 在命令里有值，已安装技能的脚本真跑起来了，且没有弹审批卡",
      ran.some((t) => t.includes("TOOL-RAN-one")) &&
        (await cards().count()) === cardsBefore,
      ran.join(" | ").slice(0, 200),
    );
    await api("PATCH", "/skills/tool", { scripts: "ask" });
    await say("再跑一次 Q8B", null);
    const ask = cardWith("run.sh");
    await ask.waitFor({ timeout: 60000 });
    check(
      "scripts 档位改成询问后，同样的命令回到弹卡片",
      (await ask.textContent())?.includes("YS_SKILLS") === true,
    );
    await shot("8-skill-script-ask");
    await ask.getByRole("button", { name: "拒绝", exact: true }).click();
    await page.getByText("S9DONE").first().waitFor({ timeout: 60000 });

    // ── 9) MCP：经 ys 写 mcp.json ──
    await say("装一个 MCP 服务 Q10", null);
    const mcpGrant = cardWith("MCP");
    await mcpGrant.waitFor({ timeout: 60000 });
    check(
      "写 /mcp.json 弹授权卡，写明修改全局 MCP 配置、命令会在主机上启动",
      ((await mcpGrant.textContent()) ?? "").includes(
        "允许本会话修改全局 MCP 配置",
      ) && ((await mcpGrant.textContent()) ?? "").includes("被启动"),
    );
    await shot("9-mcp-grant");
    await mcpGrant.getByRole("button", { name: "批准", exact: true }).click();
    await page.getByText("S10DONE").first().waitFor({ timeout: 60000 });
    const mcpDoc = existsSync(join(ysHome, "mcp.json"))
      ? JSON.parse(readFileSync(join(ysHome, "mcp.json"), "utf8"))
      : null;
    check(
      "真写进 ~/.ys/mcp.json；库里登记了这条服务，选项是默认值（不全局）",
      mcpDoc?.mcpServers?.fx?.command === process.execPath &&
        (await api("GET", "/mcp")).servers.some(
          (x) => x.name === "fx" && x.global === false && x.approval === "ask",
        ),
    );
    // 后台检测是异步的：等握手结果出来再读状态文件
    for (let i = 0; i < 100; i++) {
      const fx = (await api("GET", "/mcp")).servers.find(
        (x) => x.name === "fx",
      );
      if (fx?.handshake) break;
      await sleep(200);
    }
    await say("看看 MCP 装好没有 Q10B", "S11DONE");
    const statusText = toolTexts(mains().at(24)).at(-1) ?? "";
    check(
      "ys:/mcp.status.json 给出 fx 的 state=ok 与工具名（后台检测已跑完）",
      statusText.includes('"state": "ok"') && statusText.includes("echo"),
      statusText.slice(0, 300),
    );
    const before = readFileSync(join(ysHome, "mcp.json"), "utf8");
    await say("再写一个有问题的配置 Q10C", "S12DONE");
    const rejected = toolTexts(mains().at(26)).at(-1) ?? "";
    check(
      "不合规的 mcp.json 当场被拒（点名条目），文件原样不变，不再弹卡片",
      rejected.includes("Invalid mcp.json") &&
        rejected.includes("fx") &&
        readFileSync(join(ysHome, "mcp.json"), "utf8") === before,
      rejected.slice(0, 200),
    );

    // ── 10) 内置技能与 skill_install ──
    const lib = (await api("GET", "/skills")).skills;
    const builtinNames = lib
      .filter((x) => x.builtin)
      .map((x) => x.name)
      .sort();
    check(
      "库里有随包的四个内置技能：全局、启用、不能卸载（批量卸载报 builtin）",
      builtinNames.join() ===
        "yuanshu,yuanshu-apps,yuanshu-capabilities,yuanshu-tasks" &&
        lib
          .filter((x) => x.builtin)
          .every((x) => x.scope === "global" && x.enabled) &&
        (
          await api("POST", "/skills/batch", {
            action: "uninstall",
            names: ["yuanshu"],
          })
        ).results[0].error === "builtin",
    );
    const sys = JSON.stringify(mains().at(0)?.body.messages?.[0] ?? "");
    check(
      "环境信息里有指向 ys 的一行；技能清单里有内置技能，位置是 ys 路径",
      sys.includes("virtual host ys") &&
        sys.includes("/skills/yuanshu/SKILL.md") &&
        sys.includes("/skills/yuanshu-capabilities/SKILL.md"),
      sys.slice(0, 200),
    );
    await say("装一个技能 Q11", null);
    const installCard = cardWith("安装全局技能");
    await installCard.waitFor({ timeout: 60000 });
    const installText = (await installCard.textContent()) ?? "";
    check(
      "skill_install 弹批准卡，写明来源、版本、文件数与「只有文档」",
      installText.includes("doc-skill") &&
        installText.includes(`dir:${DOC_SRC}`) &&
        installText.includes("1 个文件") &&
        installText.includes("只有文档"),
      installText.slice(0, 200),
    );
    await shot("10-skill-install-card");
    await installCard
      .getByRole("button", { name: "批准", exact: true })
      .click();
    await page.getByText("S13DONE").first().waitFor({ timeout: 60000 });
    const doc = (await api("GET", "/skills")).skills.find(
      (x) => x.name === "doc-skill",
    );
    check(
      "批准后装成全局技能（来源是本机目录），内容在 ~/.ys/skills；结果里给了读法",
      doc?.scope === "global" &&
        doc?.origin?.kind === "dir" &&
        existsSync(join(ysHome, "skills", "doc-skill", "SKILL.md")) &&
        (toolTexts(mains().at(-1)).at(-1) ?? "").includes(
          "/skills/doc-skill/SKILL.md",
        ),
      `${doc?.scope} ${doc?.origin?.kind} ${existsSync(join(ysHome, "skills", "doc-skill", "SKILL.md"))} ${(toolTexts(mains().at(-1)).at(-1) ?? "").slice(0, 160)}`,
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
  await fake.close();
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
    : `\nPASS  ys 主机：${results.length}/${results.length} 项通过`,
);
process.exit(bad ? 1 : 0);
