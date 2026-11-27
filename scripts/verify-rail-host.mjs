// 工作区按主机分组的真机检查：起真实 Server（临时数据目录与临时 HOME）+ 无头 Chromium（桌面左轨与手机列表各一个）。
// 第二台主机是直接写进库里的（登记一条环境、几个主目录在它上面的工作区），不需要真连 ssh，也不需要模型。
// 它的连接 id 与显示名不同、而且一直没激活：主机名要靠登记的名字认，不能退回显示 id；改名后不刷新页面也要跟上。
//  1) 桌面左轨：两台主机各有一个主机头，工作区与分组归在自己主机下；一台主机时不画主机头
//  2) 没激活的连接照样显示登记的名字（工作区路径前缀、主机头都是名字不是 id）；在设置页之外改了名，页面回到前台后不刷新就跟上
//  3) 点主机头折起 / 展开这台主机下的工作区，刷新后折叠状态还在（存浏览器本地）
//  3) 右键菜单只列本主机的分组；在远端工作区上「新建分组并移入」，建出来的分组属于那台主机
//  4) 拖工作区：放进本主机的分组生效，拖到别的主机的分组头上什么都不发生
//  5) 服务端：把工作区放进别的主机的分组被拒（400），也不能给不存在的主机建分组
//  6) 手机列表：同样按主机分块、有主机小标题
//  7) 全程没有控制台报错、没有失败的接口请求
// 前提：已构建 server 与 web（pnpm build），把 packages/web/dist 同步到 packages/server/web，并装好 Chromium（装法见 scripts/lib/playwright.mjs）。
// 用法：node scripts/verify-rail-host.mjs [--shots 目录]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
const base = mkdtempSync(join(repo, "tmp", "railhost-"));
const work = `${realpathSync(base)}/work`;
mkdirSync(work, { recursive: true });
const data = join(base, "data");
mkdirSync(data);

// ---------- 先把库造好：登记第二台主机 dev1，四个工作区交错摆放，各有一个分组 ----------
const dist = (p) =>
  import(pathToFileURL(join(repo, "packages/server/dist", p)).href);
const { openDatabase } = await dist("store/db.js");
const { WorkspaceStore } = await dist("store/workspaces.js");
const { WorkspaceGroupStore } = await dist("store/workspace-groups.js");
const ENV = "env-0a1b2c3d";
const seed = openDatabase(data);
const now = new Date().toISOString();
seed
  .prepare(
    "INSERT INTO environments (id, name, host, port, username, os, secret_id, created_at) VALUES ('env-0a1b2c3d', 'dev1', '127.0.0.1', 1, 'u', 'posix', NULL, ?)",
  )
  .run(now);
const workspaces = new WorkspaceStore(seed);
const groups = new WorkspaceGroupStore(seed);
const ids = {};
// 主目录在 env 上的工作区；本机的目录真的建出来
const mount = (name, env) => {
  const id = workspaces.create({ name }).id;
  const path = env === "local" ? join(work, name) : `/srv/${name}`;
  if (env === "local") mkdirSync(path, { recursive: true });
  seed
    .prepare(
      "INSERT INTO directories (id, name, path, environment_id, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(`d-${name}`, name, path, env, now);
  seed
    .prepare(
      "INSERT INTO workspace_directories (workspace_id, position, directory_id) VALUES (?, 0, ?)",
    )
    .run(id, `d-${name}`);
  ids[name] = id;
};
mount("本机甲", "local");
mount("远端甲", ENV);
mount("本机乙", "local");
mount("远端乙", ENV);
const gLocal = groups.create({ name: "本机组", environmentId: "local" });
const gRemote = groups.create({ name: "远端组", environmentId: ENV });
workspaces.setGroup(ids["本机乙"], gLocal.id);
workspaces.setGroup(ids["远端乙"], gRemote.id);
seed.close();

const TOKEN = "h".repeat(40);
const port = 18800 + Math.floor(Math.random() * 90);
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
    data,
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
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const groupOf = async (name) =>
  (await api("GET", `/workspaces/${ids[name]}`)).body.groupId;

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

  const browser = await chromium.launch({ channel: "chromium" });
  try {
    // ---------- 桌面左轨 ----------
    const ctx = await browser.newContext({
      viewport: { width: 1600, height: 960 },
    });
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
    const heads = page.locator(".rl-hhead");
    const names = async () =>
      (await page.locator(".rl-wname").allTextContents()).map((t) => t.trim());
    const wsHead = (n) =>
      page.locator(".rl-wh", {
        has: page.locator(".rl-wname", { hasText: new RegExp(`^${n}$`) }),
      });
    // 一台主机下的工作区名（主机块 = 主机头所在的 .rl-hblock）
    const under = (hostName) =>
      page
        .locator(".rl-hblock", {
          has: page.locator(".rl-hhead", { hasText: hostName }),
        })
        .locator(".rl-wname")
        .allTextContents();

    await page.goto(origin);
    await page.waitForSelector(".sh-app");
    await page.waitForSelector(".rl-ws");
    await sleep(800);

    // 1) 按主机分块
    const hostNames = (await heads.locator(".t-group").allTextContents()).map(
      (t) => t.trim(),
    );
    check(
      "两台主机：各一个主机头（Server 本机用它的名字，远端的叫 dev1）",
      (await heads.count()) === 2 && hostNames[1] === "dev1",
      JSON.stringify(hostNames),
    );
    const trimmed = async (host) =>
      (await under(host)).map((t) => t.trim()).sort();
    check(
      "工作区归在自己主机下，不按建立顺序混排",
      JSON.stringify(await trimmed("dev1")) ===
        JSON.stringify(["远端乙", "远端甲"].sort()) &&
        JSON.stringify(await trimmed("Server")) ===
          JSON.stringify(["本机乙", "本机甲"].sort()),
      JSON.stringify(await names()),
    );
    const groupsUnder = async (host) =>
      (
        await page
          .locator(".rl-hblock", {
            has: page.locator(".rl-hhead", { hasText: host }),
          })
          .locator(".rl-ghead")
          .allTextContents()
      ).join("|");
    check(
      "分组头只出现在自己的主机里：本机组在本机下、远端组在 dev1 下",
      (await groupsUnder("dev1")).includes("远端组") &&
        !(await groupsUnder("dev1")).includes("本机组") &&
        (await groupsUnder("Server")).includes("本机组"),
      JSON.stringify([await groupsUnder("Server"), await groupsUnder("dev1")]),
    );
    const pathLine = (await wsHead("远端甲").textContent()) ?? "";
    check(
      "没激活的连接：工作区路径前缀用登记的名字 dev1，不是连接 id",
      pathLine.includes("dev1:/srv/远端甲") && !pathLine.includes(ENV),
      pathLine.trim(),
    );
    await shot("host-1-two-hosts");

    // 2) 折叠主机、刷新后还在
    const dev1Head = heads.filter({ hasText: "dev1" });
    await dev1Head.click();
    await sleep(300);
    const closed = await names();
    check(
      "点 dev1 的主机头：它下面的工作区收起，本机的还在",
      closed.length === 2 && !closed.some((n) => n.startsWith("远端")),
      JSON.stringify(closed),
    );
    await shot("host-2-collapsed");
    await page.reload();
    await page.waitForSelector(".rl-ws");
    await sleep(800);
    check(
      "刷新页面：dev1 仍是折起的",
      !(await names()).some((n) => n.startsWith("远端")),
    );
    await heads.filter({ hasText: "dev1" }).click();
    await sleep(300);
    check(
      "再点一次：展开，四个工作区都在",
      (await names()).length === 4,
      JSON.stringify(await names()),
    );

    // 3) 右键菜单：只列本主机的分组
    await wsHead("本机甲").click({ button: "right" });
    await page.waitForSelector('[role="menuitem"]');
    const localMenu = await page.getByRole("menuitem").allTextContents();
    check(
      "本机工作区的菜单：能移入「本机组」，没有「远端组」",
      localMenu.some((t) => t.includes("移入分组「本机组」")) &&
        !localMenu.some((t) => t.includes("远端组")),
      JSON.stringify(localMenu),
    );
    await page.keyboard.press("Escape");
    await wsHead("远端甲").click({ button: "right" });
    await page.waitForSelector('[role="menuitem"]');
    const remoteMenu = await page.getByRole("menuitem").allTextContents();
    check(
      "远端工作区的菜单：能移入「远端组」，没有「本机组」",
      remoteMenu.some((t) => t.includes("移入分组「远端组」")) &&
        !remoteMenu.some((t) => t.includes("本机组")),
      JSON.stringify(remoteMenu),
    );
    await page.getByRole("menuitem", { name: /新建分组并移入/ }).click();
    await page.getByLabel("分组名称").fill("远端新组");
    await page.getByRole("button", { name: "创建并加入" }).click();
    await sleep(1200);
    const made = (await api("GET", "/workspace-groups")).body.groups.find(
      (g) => g.name === "远端新组",
    );
    check(
      "在远端工作区上「新建分组并移入」：新分组属于 dev1，工作区已在里面",
      made?.environmentId === ENV && (await groupOf("远端甲")) === made.id,
      JSON.stringify(made),
    );
    await shot("host-3-new-group");

    // 4) 拖拽：本主机的分组生效，别的主机的分组头不接受
    await wsHead("本机甲").dragTo(
      page.locator(".rl-ghead", { hasText: "远端组" }),
    );
    await sleep(800);
    check(
      "把本机工作区拖到 dev1 的分组头上：什么都没发生",
      (await groupOf("本机甲")) === null,
    );
    await wsHead("本机甲").dragTo(
      page.locator(".rl-ghead", { hasText: "本机组" }),
    );
    await sleep(800);
    check(
      "拖到本机的分组头上：放进去了",
      (await groupOf("本机甲")) === gLocal.id,
    );
    await shot("host-4-dragged");

    // 5) 服务端
    const mismatch = await api("PATCH", `/workspaces/${ids["本机乙"]}`, {
      groupId: gRemote.id,
    });
    check(
      "服务端：把本机工作区放进远端主机的分组被拒（400 group_host_mismatch）",
      mismatch.status === 400 && mismatch.body?.error === "group_host_mismatch",
      JSON.stringify(mismatch),
    );
    const noHost = await api("POST", "/workspace-groups", {
      name: "x",
      environmentId: "nowhere",
    });
    check("服务端：给不存在的主机建分组被拒", noHost.status === 400);

    // 改名发生在页面之外（设置页的操作会立刻通知；这里模拟别处改的）：页面回到前台就跟上，不用刷新
    await api("PATCH", `/connections/${ENV}`, { label: "dev1改名" });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll(".rl-hhead .t-group")].some((e) =>
          e.textContent?.includes("dev1改名"),
        ),
      null,
      { timeout: 5000 },
    );
    const renamed =
      (await page.locator(".rl-wh", { hasText: "远端甲" }).textContent()) ?? "";
    check(
      "别处把连接改名后页面回到前台：主机头与工作区路径前缀都换成新名字，没有刷新",
      renamed.includes("dev1改名:/srv/远端甲"),
      renamed.trim(),
    );
    hostNames[1] = "dev1改名";

    // ---------- 手机列表 ----------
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
      if (
        r.url().includes("/api/v1/") &&
        r.status() >= 400 &&
        !r.url().includes("/devices")
      )
        problems.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });
    const pairing = (await api("POST", "/devices/pairing", {})).body;
    await mp.goto(`${origin}/m/?pair=${pairing.code}`);
    await mp.waitForSelector(".sh-gate input");
    await mp.locator(".sh-gate input").fill("测试手机");
    await mp.getByRole("button", { name: "添加" }).click();
    await mp.waitForSelector(".m-ws");
    await mp.goto(`${origin}/m/`);
    await mp.waitForSelector(".m-ws");
    await sleep(600);
    const mHeads = (await mp.locator(".m-host-h").allTextContents()).map((t) =>
      t.trim(),
    );
    check(
      "手机列表：两台主机各一个小标题，叫法与桌面一致，四个工作区都在",
      JSON.stringify(mHeads) === JSON.stringify(hostNames) &&
        (await mp.locator(".m-ws").count()) === 4,
      JSON.stringify(mHeads),
    );
    if (SHOTS) await mp.screenshot({ path: join(SHOTS, "host-5-mobile.png") });

    // ---------- 收尾 ----------
    await sleep(300);
    const uniq = [...new Set(problems)];
    check(
      "全程没有控制台报错、没有失败的接口请求（故意触发的 400 在 Node 里发，不计）",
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
