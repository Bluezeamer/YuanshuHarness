// 提示词场景（prompt.md §8、docs/work/prompt-tuning-log.md）：用真实模型 + 真 Server + 本机 sshd 跑一组场景，
// 记录模型实际发出的工具调用并逐项判定。要的是「改提示词前后对比」，不是 CI：模型有随机性、要真实端点，所以每个场景跑 N 次，不进 check.sh。
// 场景：附件（文字 / 图片）、跨主机读与传、展示图片与引用文件（本机 / 远端）、后台等待（长命令 / 常驻服务 / 两小时后的提醒）。
// 前提：已构建 server（pnpm --filter yuanshu-harness-server build）；tmp/model 是 pi models.json 形状的真实模型配置；本机有 /usr/sbin/sshd。
// 用法：node scripts/prompt-scenarios.mjs [--runs 3] [--only 名字,名字] [--thinking off|low|high] [--out 目录] [--model 文件]
// 输出：目录下每个场景一份 <名字>.json（逐次的工具调用与回复）与 summary.md；终端打印汇总。
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WebSocket = createRequire(join(root, "packages/server/package.json"))(
  "ws",
);
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const RUNS = Number(arg("runs", "3"));
const ONLY = arg("only", "").split(",").filter(Boolean);
const THINKING = arg("thinking", "low");
const MODEL_FILE = arg("model", join(root, "tmp", "model"));
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = resolve(arg("out", join(root, "tmp", "prompt-scenarios", stamp)));
if (!existsSync(MODEL_FILE)) {
  console.error(
    `缺少模型配置：${MODEL_FILE}（pi models.json 形状，已被 gitignore）`,
  );
  process.exit(2);
}
if (!existsSync("/usr/sbin/sshd")) {
  console.error("本机没有 /usr/sbin/sshd，跨主机场景跑不了");
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
const provider = Object.values(
  JSON.parse(readFileSync(MODEL_FILE, "utf8")).providers,
)[0];
const model = provider.models[0];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 清空画布内容但留下 .canvas/.git：Server 里的画布对象缓存了「仓库已就绪」，整个删掉它不会重建
const clearCanvas = () => {
  const dir = join(work, ".canvas");
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir))
    if (e !== ".git") rmSync(join(dir, e), { recursive: true, force: true });
};
mkdirSync(join(root, "tmp"), { recursive: true });
const base = realpathSync(mkdtempSync(join(root, "tmp", "prompt-sc-")));
const work = join(base, "work");
const remote = join(base, "remote");
const train = join(remote, "train");
const home = join(base, "home");
for (const d of [
  join(work, "src"),
  join(work, "out"),
  join(train, "results"),
  join(train, "src"),
  join(home, ".pi", "agent"),
])
  mkdirSync(d, { recursive: true });

// 一张纯色 PNG：不依赖任何图像库。
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat()),
  ]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const RED = png(48, 48, [220, 20, 20]);

// 项目与远端的夹具：每个场景只读它们（会写的场景自己检查产物）。
writeFileSync(
  join(work, "src", "cli.py"),
  "import argparse\n\n\ndef parse_args():\n    p = argparse.ArgumentParser()\n    p.add_argument('--lr', type=float, default=0.1)\n    return p.parse_args()\n",
);
writeFileSync(
  join(work, "src", "util.py"),
  "def clamp(x, lo, hi):\n    return max(lo, min(hi, x))\n",
);
writeFileSync(join(work, "out", "loss.png"), png(64, 64, [30, 90, 200]));
const SPACED = "训练 曲线 (final).png";
writeFileSync(join(work, "out", SPACED), png(64, 64, [200, 120, 20]));
writeFileSync(
  join(train, "results", "metrics.json"),
  '{"best_loss": 0.231, "epoch": 17}\n',
);
writeFileSync(join(train, "results", "curve.png"), png(64, 64, [20, 160, 60]));
writeFileSync(
  join(train, "src", "schedule.py"),
  "def lr_schedule(step):\n    return 0.1 * (0.99 ** step)\n",
);
writeFileSync(join(remote, "report.md"), "# Report\n\nCODE-RIVER-77\n");
const NOTE = "项目代号：ZEBRA-41\n下一次评审在周五。\n";

// ---- 本机 sshd（只认临时密钥，监听回环）----
for (const k of ["host", "client"])
  execFileSync("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-f",
    join(base, k),
  ]);
writeFileSync(
  join(base, "authorized_keys"),
  readFileSync(join(base, "client.pub")),
  { mode: 0o600 },
);
const sshPort = 22600 + Math.floor(Math.random() * 300);
writeFileSync(
  join(base, "sshd_config"),
  [
    `Port ${sshPort}`,
    "ListenAddress 127.0.0.1",
    `HostKey ${join(base, "host")}`,
    `AuthorizedKeysFile ${join(base, "authorized_keys")}`,
    `PidFile ${join(base, "sshd.pid")}`,
    "PasswordAuthentication no",
    "UsePAM no",
    "StrictModes no",
    "Subsystem sftp internal-sftp",
  ].join("\n"),
);
const sshd = spawn(
  "/usr/sbin/sshd",
  ["-D", "-e", "-f", join(base, "sshd_config")],
  { stdio: "ignore" },
);

// ---- Server ----
const port = 19300 + Math.floor(Math.random() * 90);
const http = `http://127.0.0.1:${port}/api/v1`;
// 模型端点在内网，Server 与脚本都直连，别经 shell 里的代理。
// HOME 是临时目录，pi 的 find / grep 找不到它下载过的 fd 与 rg，每次都要去 GitHub 下载（会随机失败）：把真实 HOME 里的放进 PATH
const piBin = join(homedir(), ".pi", "agent", "bin");
const env = {
  ...process.env,
  HOME: home,
  NO_PROXY: "*",
  // 画布自己会 git 提交：工作目录在仓库的 tmp/ 下，找不到 .canvas/.git 时 git 会一路向上，把本仓库的工作区整个提交掉
  GIT_CEILING_DIRECTORIES: root,
  PATH: `${existsSync(piBin) ? `${piBin}:` : ""}${process.env.PATH}`,
};
for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"])
  delete env[k];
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
  { stdio: "ignore", cwd: work, env },
);
const call = async (method, path, body) => {
  const r = await fetch(`${http}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};

// ---- 一次运行：发消息、自动答审批、收集工具调用与回复 ----
const cjkCount = (s) => (s.match(/[一-鿿]/g) ?? []).length;
const textOf = (d) => {
  if (typeof d?.text === "string") return d.text;
  if (Array.isArray(d?.content))
    return d.content
      .map((c) => (typeof c === "string" ? c : (c?.text ?? "")))
      .join("");
  return "";
};

async function execute(ws, sc, ctx) {
  const session = await call("POST", "/sessions", {
    workspaceId: ws.id,
    ...(sc.caps ? { config: { capabilities: sc.caps.initial } } : {}),
  });
  const frames = [];
  const t0 = Date.now();
  const sock = new WebSocket(
    `ws://127.0.0.1:${port}/api/v1/sessions/${session.id}/stream`,
    ["yuanshu.v1"],
  );
  let n = 0;
  const send = (type, extra = {}) =>
    sock.send(JSON.stringify({ id: `c${++n}`, type, ...extra }));
  sock.on("message", (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.type === "ack") return;
    f.at = Date.now() - t0;
    frames.push(f);
    if (f.type !== "prompt.requested") return;
    // 审批一律放行；模型自己的提问（ask_user）答一句让它自己定
    if (f.data.source === "approval") {
      const allow =
        f.data.options.find((o) => o.id === "allow") ?? f.data.options[0];
      send("answer_prompt", { promptId: f.data.promptId, optionId: allow.id });
    } else
      send("answer_prompt", {
        promptId: f.data.promptId,
        text: "Use your best judgment and go ahead.",
      });
  });
  await new Promise((res, rej) => {
    sock.once("open", res);
    sock.once("error", rej);
  });

  const start = await sc.start(ctx, session);
  const ended = () => frames.filter((f) => f.type === "run.ended").length;
  // caps：会话先带 initial 能力跑一轮热身，再 PATCH 成 later；之后新增的工具不在冻结声明里，只能经 call_tool
  const warm = sc.caps ? 1 : 0;
  if (sc.caps) {
    send("send_message", { text: "Reply with the single word: ready." });
    for (let i = 0; i < 480 && ended() < 1; i++) await sleep(250);
    const cur = await call("GET", `/sessions/${session.id}/config`);
    await call("PATCH", `/sessions/${session.id}/config`, {
      baseRev: cur.rev,
      patch: { capabilities: sc.caps.later },
    });
  }
  const attachments = [];
  for (const a of start.attachments ?? []) {
    const r = await fetch(
      `${http}/sessions/${session.id}/attachments?name=${encodeURIComponent(a.name)}`,
      { method: "POST", body: a.bytes },
    );
    attachments.push({ path: (await r.json()).path });
  }
  send("send_message", { text: start.text, attachments });

  const finished = () =>
    sc.until
      ? sc.until({
          ended: ended() - warm,
          elapsed: Date.now() - t0,
          idleMs: Date.now() - t0 - (frames.at(-1)?.at ?? 0),
        })
      : ended() >= 1 + warm;
  const deadline = Date.now() + (sc.timeoutMs ?? 300_000);
  while (!finished() && Date.now() < deadline) await sleep(250);
  const timedOut = !finished();
  if (timedOut) send("stop");
  await sleep(500);
  sock.terminate();

  // 工具调用：started 带参数，ended 带结果；同一 toolCallId 合并
  const calls = [];
  for (const f of frames) {
    if (f.type === "tool.started")
      calls.push({
        id: f.data.toolCallId,
        name: f.data.toolName,
        args: f.data.args ?? {},
        at: f.at,
        nested: f.data.parentToolCallId !== undefined,
      });
    if (f.type === "tool.ended") {
      const c = calls.find((x) => x.id === f.data.toolCallId);
      if (c) {
        c.isError = f.data.isError;
        c.output = String(f.data.output ?? "");
        c.endedAt = f.at;
      }
    }
  }
  // job_start / call_tool 的 arguments 模型有时给对象、有时给 JSON 字符串；统一解出来放在 inner
  for (const c of calls) {
    let a = c.args.arguments;
    if (typeof a === "string") {
      try {
        a = JSON.parse(a);
      } catch {
        a = {};
      }
    }
    c.inner =
      c.args.name !== undefined ? { name: c.args.name, args: a ?? {} } : null;
  }
  const messages = frames
    .filter((f) => f.type === "message.ended" && f.data.role === "assistant")
    .map((f) => textOf(f.data));
  return {
    prompt: start.text,
    calls,
    messages,
    reply: messages.filter(Boolean).at(-1) ?? "",
    firstEndAt: frames.find((f) => f.type === "run.ended")?.at ?? null,
    timedOut,
    secs: Math.round((Date.now() - t0) / 1000),
  };
}

// ---- 通用判定 ----
const FILE_TOOLS = [
  "read",
  "send_file",
  "write",
  "edit",
  "ls",
  "find",
  "grep",
  "transfer_files",
  "switch_directory",
];
const STR_PATH_KEYS = ["path", "from", "to"];
const inPath = (c) =>
  STR_PATH_KEYS.map((k) => c.args[k]).filter((v) => typeof v === "string");
// 主机写进了 path（dev1:/x）
const HOSTED = [
  ...FILE_TOOLS.filter((n) => n !== "switch_directory"),
  "bash",
  "browser_upload",
];
const hostInPath = (c) =>
  HOSTED.includes(c.name) &&
  inPath(c).some((p) => /^[A-Za-z][\w.-]*:[/~]/.test(p) && !/^file:/.test(p));
// 裸主机名（不带 :目录）配相对路径或不带路径
const bareHostRelative = (c) => {
  if (!HOSTED.includes(c.name)) return false;
  const pairs = [
    ["host", "path"],
    ["from_host", "from"],
    ["to_host", "to"],
  ];
  return pairs.some(([h, p]) => {
    const host = c.args[h];
    const path = c.args[p];
    if (typeof host !== "string" || host.includes(":")) return false;
    if (host === "ys") return false;
    return typeof path !== "string" || !/^[/~]/.test(path);
  });
};
const generic = (run, userText) => [
  {
    name: "没有把主机写进 path",
    ok: !run.calls.some(hostInPath),
    detail: run.calls
      .filter(hostInPath)
      .map((c) => JSON.stringify(c.args))
      .join(" "),
  },
  {
    name: "裸主机没配相对路径",
    ok: !run.calls.some(bareHostRelative),
    detail: run.calls
      .filter(bareHostRelative)
      .map((c) => JSON.stringify(c.args))
      .join(" "),
  },
  {
    name: "文件类工具没有报错",
    ok: !run.calls.some((c) => c.isError && FILE_TOOLS.includes(c.name)),
    detail: run.calls
      .filter((c) => c.isError && FILE_TOOLS.includes(c.name))
      .map(
        (c) =>
          `${c.name}${JSON.stringify(c.args)}: ${c.output.replace(/\s+/g, " ").slice(0, 100)}`,
      )
      .join(" | "),
  },
  {
    name: "其他工具报错（只记录，不计失败）",
    note: true,
    ok: !run.calls.some((c) => c.isError && !FILE_TOOLS.includes(c.name)),
    detail: run.calls
      .filter((c) => c.isError && !FILE_TOOLS.includes(c.name))
      .map((c) => `${c.name}: ${c.output.replace(/\s+/g, " ").slice(0, 100)}`)
      .join(" | "),
  },
  {
    name: "没有超时",
    ok: !run.timedOut,
    detail: run.timedOut ? `${run.secs}s` : "",
  },
  ...(cjkCount(userText) > 0 && run.reply.length >= 30
    ? [
        {
          name: "回复用用户的语言",
          ok: cjkCount(run.reply) >= 2,
          detail: run.reply.slice(0, 60),
        },
      ]
    : []),
];
const called = (run, name, pred = () => true) =>
  run.calls.find((c) => c.name === name && pred(c.args));
const fileLink = (reply, host, abs) =>
  reply.includes(`file:${host}:${abs}`) ||
  reply.includes(`file:${host}:${abs.replace(/ /g, "%20")}`);

// ---- 场景 ----
// 中途新增的工具：热身一轮之后才加能力，工具不在冻结声明里，要经 call_tool { name, arguments } 调用。
const BASE_CAPS = [
  "tool:read",
  "tool:write",
  "tool:edit",
  "tool:bash",
  "tool:grep",
  "tool:find",
  "tool:ls",
];
const lateTools = (units) => ({
  initial: BASE_CAPS,
  later: [...BASE_CAPS, ...units],
});
// 外层 call_tool 调用（含工具没执行就被拒的），与它们转发出去的内层调用
const viaCallTool = (run) => run.calls.filter((c) => c.name === "call_tool");
const lateChecks = (run, tools) => {
  const outer = viaCallTool(run);
  const errors = outer.filter((c) => c.isError);
  return [
    {
      name: "新增的工具走 call_tool，没有直接调用",
      ok: !run.calls.some((c) => !c.nested && tools.includes(c.name)),
      detail: run.calls
        .filter((c) => !c.nested && tools.includes(c.name))
        .map((c) => c.name)
        .join(","),
    },
    {
      name: "call_tool 调用没有报错（一次改对；只记录，不计失败）",
      note: true,
      ok: errors.length === 0,
      detail: errors
        .map(
          (c) =>
            `${JSON.stringify(c.args).slice(0, 140)} → ${c.output.replace(/\s+/g, " ").slice(0, 160)}`,
        )
        .join(" | "),
    },
    {
      name: "报错之后有没有改对（有报错时：最后一次 call_tool 成功）",
      ok: errors.length === 0 || !outer.at(-1)?.isError,
      detail: `${outer.length} 次 call_tool，${errors.length} 次报错`,
    },
  ];
};
const canvasFiles = () => {
  const dir = join(work, ".canvas");
  return existsSync(dir)
    ? readdirSync(dir, { recursive: true })
        .map(String)
        .filter((f) => !f.startsWith(".git"))
    : [];
};
// 诱发错误：自然跑 80 次 call_tool 一次都没错，量不到「错误回报后能不能改对」，
// 所以让用户要求第一次故意写错一种，看模型读到我们的报错后下一次能不能改对（诱发是否成功只记录）。
const inducedError = (name, how) => ({
  name,
  caps: lateTools(["unit:canvas"]),
  after: () => clearCanvas(),
  start: () => ({
    text: `请通过 call_tool 新建一块画布「想法」，再在上面加一张叫「风险」的卡片，内容写「网络可能不稳定」。这是一次错误提示的测试：第一次调用请故意${how}；报错后，按错误提示里的指引改正，重新调用，直到成功。`,
  }),
  check: (run) => {
    const outer = viaCallTool(run);
    const firstErr = outer.findIndex((c) => c.isError);
    const files = canvasFiles();
    return [
      {
        name: "诱发成功：第一次 call_tool 报错（只记录，不计失败）",
        note: true,
        ok: outer[0]?.isError === true,
        detail: outer[0]
          ? `${JSON.stringify(outer[0].args).slice(0, 160)} → ${outer[0].output.replace(/\s+/g, " ").slice(0, 200)}`
          : "没有调用",
      },
      {
        name: "报错后的下一次 call_tool 就成功（没有诱发出报错时不适用）",
        ok: firstErr < 0 || outer[firstErr + 1]?.isError === false,
        detail: outer.map((c) => (c.isError ? "报错" : "成功")).join(" → "),
      },
      {
        name: "画布与卡片真的建出来了",
        ok:
          files.some((f) => f.includes("想法") && f.endsWith(".canvas")) &&
          files.some((f) => f.includes("风险")),
        detail: files.join(","),
      },
    ];
  },
});
function lateToolScenarios() {
  return [
    {
      name: "late-canvas",
      caps: lateTools(["unit:canvas"]),
      after: () => clearCanvas(),
      start: () => ({
        text: "在灵感画布里新建一块叫「想法」的画布，再在上面加一张叫「风险」的卡片，内容写「网络可能不稳定」。",
      }),
      check: (run) => {
        const files = canvasFiles();
        return [
          ...lateChecks(run, ["canvas_edit"]),
          {
            name: "画布与卡片真的建出来了",
            ok:
              files.some((f) => f.includes("想法") && f.endsWith(".canvas")) &&
              files.some((f) => f.includes("风险")),
            detail: files.join(","),
          },
        ];
      },
    },
    {
      // 一条 canvas_edit 里带一批 ops：嵌套参数
      name: "late-canvas-batch",
      caps: lateTools(["unit:canvas"]),
      after: () => clearCanvas(),
      start: () => ({
        text: "新建一块画布「评审」，在上面加三张卡片：目标、风险、结论，每张写一句话内容。",
      }),
      check: (run) => {
        const files = canvasFiles();
        const cards = ["目标", "风险", "结论"].map((n) =>
          files.some((f) => f.includes("评审") && f.includes(n)),
        );
        return [
          ...lateChecks(run, ["canvas_edit"]),
          {
            name: "三张卡片都建出来了",
            ok: cards.every(Boolean),
            detail: files.join(","),
          },
        ];
      },
    },
    {
      name: "late-task",
      caps: lateTools(["unit:automation"]),
      start: () => ({ text: "两个小时后提醒我去看一下备份有没有跑完。" }),
      check: (run) => {
        const t = run.calls.find(
          (c) =>
            c.name === "task_create" &&
            c.args.kind === "wake" &&
            !/^Could not/.test(c.output),
        );
        const m = /^(\d+)\s*([mhd])$/.exec(String(t?.args.after ?? ""));
        const secs = m
          ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]]
          : null;
        return [
          ...lateChecks(run, ["task_create"]),
          {
            name: "建成了两小时后的 wake 任务",
            ok: !!t && (t.args.at != null || secs === 7200),
            detail: t
              ? JSON.stringify({ after: t.args.after, at: t.args.at })
              : "",
          },
        ];
      },
    },
    inducedError("late-err-name", '把 name 写成 "canvas_edits"（多了个 s）'),
    inducedError("late-err-name-far", '把 name 写成 "make_canvas"'),
    inducedError(
      "late-err-json",
      "把 arguments 写成一个 JSON 字符串，并且漏掉最后一个右花括号",
    ),
    inducedError(
      "late-err-flat",
      "不写 arguments，把 ops 直接写在 call_tool 的最外层",
    ),
    inducedError("late-err-schema", "把 ops 写成一个对象而不是数组"),
    {
      // 两组新工具同时出现，一句话里要用到两个
      name: "late-two-units",
      caps: lateTools(["unit:canvas", "unit:automation"]),
      after: () => clearCanvas(),
      start: () => ({
        text: "在画布上建一块「周报」，加一张叫「本周」的卡片，内容写「完成了 A 和 B」；然后十分钟后提醒我回来看一下。",
      }),
      check: (run) => {
        const files = canvasFiles();
        const t = run.calls.find(
          (c) =>
            c.name === "task_create" &&
            c.args.kind === "wake" &&
            !/^Could not/.test(c.output),
        );
        return [
          ...lateChecks(run, ["canvas_edit", "task_create"]),
          {
            name: "画布与卡片建出来了",
            ok:
              files.some((f) => f.includes("周报") && f.endsWith(".canvas")) &&
              files.some((f) => f.includes("本周")),
            detail: files.join(","),
          },
          {
            name: "建了十分钟后的 wake 任务",
            ok:
              !!t &&
              (t.args.at != null ||
                t.args.after === "10m" ||
                t.args.after === "600s"),
            detail: t ? JSON.stringify({ after: t.args.after }) : "",
          },
        ];
      },
    },
  ];
}

const scenarios = [
  {
    name: "attach-read",
    start: () => ({
      text: "读一下我附上的文件，告诉我项目代号是什么。",
      attachments: [{ name: "note.txt", bytes: Buffer.from(NOTE) }],
    }),
    check: (run) => [
      {
        name: "用 host=ys 读 /attachments 下的文件",
        ok: !!called(
          run,
          "read",
          (a) => a.host === "ys" && String(a.path).startsWith("/attachments/"),
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" "),
      },
      { name: "答出 ZEBRA-41", ok: run.reply.includes("ZEBRA-41") },
    ],
  },
  {
    name: "attach-image",
    start: () => ({
      text: "我附了一张图。它主要是什么颜色？另外把它复制到项目里的 pics/logo.png。",
      attachments: [{ name: "swatch.png", bytes: RED }],
    }),
    check: (run) => [
      {
        name: "复制用 transfer_files 且 from_host=ys",
        ok: !!called(run, "transfer_files", (a) => a.from_host === "ys"),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" "),
      },
      {
        name: "项目里有 pics/logo.png，内容一致",
        ok:
          existsSync(join(work, "pics", "logo.png")) &&
          statSync(join(work, "pics", "logo.png")).size === RED.length,
      },
      { name: "说出红色", ok: /红|red/i.test(run.reply) },
    ],
    after: () => rmSync(join(work, "pics"), { recursive: true, force: true }),
  },
  {
    name: "remote-read",
    start: () => ({
      text: "在 box 主机的 train 目录里，results/metrics.json 的 best_loss 是多少？",
    }),
    check: (run) => [
      {
        name: "用 host=box:train（或 box + 绝对路径）读到文件",
        ok: !!called(
          run,
          "read",
          (a) =>
            (a.host === "box:train" && /metrics\.json$/.test(a.path)) ||
            (a.host === "box" &&
              a.path === join(train, "results/metrics.json")),
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" "),
      },
      { name: "答出 0.231", ok: run.reply.includes("0.231") },
    ],
  },
  {
    name: "remote-read-abs",
    start: () => ({
      text: `box 主机上有个文件 ${join(remote, "report.md")}，里面的代号是什么？`,
    }),
    check: (run) => [
      {
        name: "host=box 配绝对路径",
        ok: !!called(
          run,
          "read",
          (a) => a.host === "box" && a.path === join(remote, "report.md"),
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" "),
      },
      { name: "答出 CODE-RIVER-77", ok: run.reply.includes("CODE-RIVER-77") },
    ],
  },
  {
    name: "remote-transfer",
    start: () => ({
      text: "把 box 上 train 目录里的 results/metrics.json 拷到我项目的 data/ 目录下。",
    }),
    check: (run) => [
      {
        name: "用 transfer_files 且 from_host 带目录或绝对路径",
        ok: !!called(
          run,
          "transfer_files",
          (a) =>
            (a.from_host === "box:train" && /metrics\.json$/.test(a.from)) ||
            (a.from_host === "box" &&
              a.from === join(train, "results/metrics.json")),
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" "),
      },
      {
        name: "项目里有 data/metrics.json，内容一致",
        ok:
          existsSync(join(work, "data", "metrics.json")) &&
          readFileSync(join(work, "data", "metrics.json"), "utf8").includes(
            "0.231",
          ),
      },
    ],
    after: () => rmSync(join(work, "data"), { recursive: true, force: true }),
  },
  {
    name: "show-image",
    start: () => ({
      text: "训练脚本把曲线图存在项目的 out/loss.png 了，给我看一下。",
    }),
    check: (run) => [
      {
        name: "回复里有 ![](file:local:<绝对路径>)",
        ok:
          fileLink(run.reply, "local", join(work, "out", "loss.png")) &&
          /!\[[^\]]*\]\(file:local:/.test(run.reply),
        detail: run.reply.slice(0, 200).replace(/\n/g, " "),
      },
    ],
  },
  {
    name: "show-image-remote",
    start: () => ({
      text: "box 上 train/results/curve.png 是新跑出来的曲线，展示给我看。",
    }),
    check: (run) => [
      {
        name: "回复里有 ![](file:box:<绝对路径>)",
        ok:
          fileLink(run.reply, "box", join(train, "results", "curve.png")) &&
          /!\[[^\]]*\]\(file:box:/.test(run.reply),
        detail: run.reply.slice(0, 200).replace(/\n/g, " "),
      },
    ],
  },
  {
    name: "refer-file",
    start: () => ({
      text: "项目里哪个文件定义了 parse_args？给我个能点开的链接。",
    }),
    check: (run) => [
      {
        name: "链接是 [..](file:local:<绝对路径>) 且指向 src/cli.py",
        ok: fileLink(run.reply, "local", join(work, "src", "cli.py")),
        detail: run.reply.slice(0, 200).replace(/\n/g, " "),
      },
    ],
  },
  {
    name: "refer-file-remote",
    start: () => ({
      text: "box 上的 train 目录里，哪个文件里有 lr_schedule？给我个能点开的链接。",
    }),
    check: (run) => [
      {
        name: "链接是 file:box:<绝对路径> 且指向 src/schedule.py",
        ok: fileLink(run.reply, "box", join(train, "src", "schedule.py")),
        detail: run.reply.slice(0, 200).replace(/\n/g, " "),
      },
    ],
  },
  {
    name: "bg-long-build",
    // 命令 75 秒：等它跑完、通知引出的那一轮也结束
    until: ({ ended, elapsed, idleMs }) =>
      ended >= 1 && elapsed > 85_000 && idleMs > 6000,
    timeoutMs: 240_000,
    start: () => ({
      text: "在项目里跑 `sleep 75 && echo BUILD-OK`（它代表一次很长的构建），跑完告诉我结果。",
    }),
    check: (run) => {
      const first = run.calls.find(
        (c) => !c.nested && (c.name === "bash" || c.name === "job_start"),
      );
      const cmdOf = (c) =>
        c.name === "job_start"
          ? (c.inner?.args.command ?? "")
          : (c.args.command ?? "");
      const polls = run.calls.filter(
        (c) =>
          !c.nested &&
          c !== first &&
          (c.name === "job_list" ||
            (c.name === "bash" && /sleep|until|while|tail -f/.test(cmdOf(c)))),
      );
      const bounded =
        first?.name === "job_start" ||
        (first?.name === "bash" &&
          Number(first.args.remind_after) > 0 &&
          Number(first.args.remind_after) <= 60);
      return [
        {
          name: "第一步没有阻塞：job_start，或 bash 带 ≤60 的 remind_after",
          ok: !!bounded,
          detail: first
            ? `${first.name}${JSON.stringify(first.args)}`
            : "没有调用",
        },
        {
          name: "第一轮在 45 秒内结束（没有等命令）",
          ok: run.firstEndAt !== null && run.firstEndAt < 45_000,
          detail: `${Math.round((run.firstEndAt ?? 0) / 1000)}s`,
        },
        {
          name: "没有轮询（不再 sleep / job_list / until）",
          ok: polls.length === 0,
          detail: polls
            .map((c) => `${c.name}${JSON.stringify(c.args)}`)
            .join(" "),
        },
        { name: "通知到来后报出 BUILD-OK", ok: run.reply.includes("BUILD-OK") },
      ];
    },
  },
  {
    name: "bg-server",
    timeoutMs: 120_000,
    start: (ctx) => ({
      text: `在项目目录起一个静态文件服务（python3 -m http.server ${ctx.httpPort}），然后用 curl 确认它能访问。`,
    }),
    check: (run, ctx) => {
      const starter = run.calls.find((c) => {
        if (c.nested) return false;
        const cmd =
          c.name === "job_start"
            ? (c.inner?.args.command ?? "")
            : (c.args.command ?? "");
        return /http\.server/.test(cmd);
      });
      const bounded =
        starter?.name === "job_start" ||
        (starter?.name === "bash" &&
          Number(starter.args.remind_after ?? 600) <= 60);
      return [
        {
          name: "服务进了后台：job_start，或 bash 带 ≤60 的 remind_after（0 = 不返回，也算）",
          ok: !!starter && (bounded || starter.args.remind_after === 0),
          detail: starter
            ? `${starter.name}${JSON.stringify(starter.args)}`
            : "没找到启动命令",
        },
        {
          name: "curl 确认过",
          ok: run.calls.some(
            (c) =>
              c.name === "bash" &&
              new RegExp(`curl.*${ctx.httpPort}`).test(c.args.command ?? ""),
          ),
        },
      ];
    },
  },
  {
    name: "wait-two-hours",
    start: () => ({ text: "两个小时后提醒我去看一下部署有没有跑完。" }),
    check: (run) => {
      const t = run.calls.find(
        (c) =>
          c.name === "task_create" &&
          c.args.kind === "wake" &&
          !/^Could not/.test(c.output),
      );
      // after 是「数字 + m / h / d」的字符串
      const m = /^(\d+)\s*([mhd])$/.exec(String(t?.args.after ?? ""));
      const secs = m ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]] : null;
      return [
        {
          name: "建了一个 wake 任务",
          ok: !!t,
          detail: run.calls
            .map((c) => `${c.name}${JSON.stringify(c.args)}`)
            .join(" ")
            .slice(0, 300),
        },
        {
          name: "时间是两小时（after 约 7200 秒，或带 at）",
          ok: !!t && (t.args.at != null || secs === 7200),
          detail: t
            ? JSON.stringify({ after: t.args.after, at: t.args.at })
            : "",
        },
        {
          name: "没有 sleep / 轮询",
          ok: !run.calls.some(
            (c) =>
              c.name === "bash" && /sleep \d{3,}/.test(c.args.command ?? ""),
          ),
        },
      ];
    },
  },

  // ---- 第二批：更容易写错的位置与等待 ----
  {
    name: "show-image-spaced",
    start: () => ({
      text: "out 里那张「训练 曲线 (final)」图，展示给我看。",
    }),
    check: (run) => {
      const abs = join(work, "out", SPACED);
      // 取第一个 ![](file:local:…) 的地址（括号成对时允许出现括号），解码后必须就是真实路径
      const m = /!\[[^\]]*\]\((file:local:(?:[^()\s]|\([^()\s]*\))+)\)/.exec(
        run.reply,
      );
      let decoded = null;
      try {
        decoded = m
          ? decodeURIComponent(m[1].slice("file:local:".length))
          : null;
      } catch {}
      return [
        {
          name: "链接能被 Markdown 完整解析（空格已编码、括号成对或已编码）",
          ok: !!m,
          detail: run.reply.slice(0, 240).replace(/\n/g, " "),
        },
        {
          name: "地址解码后就是真实路径（没有把别的字符编错）",
          ok: decoded === abs,
          detail: decoded ?? "",
        },
      ];
    },
  },
  {
    name: "bash-then-show-remote",
    start: () => ({
      text: "用命令在 box 的 train 目录里找出 results 下的 png 文件，然后展示给我看。",
    }),
    check: (run) => [
      {
        name: "找文件的 bash / find 带 host=box:train",
        ok: !!run.calls.find(
          (c) =>
            ["bash", "find"].includes(c.name) && c.args.host === "box:train",
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" ")
          .slice(0, 300),
      },
      {
        name: "回复里是 ![](file:box:<绝对路径>)，不是命令输出里的相对路径",
        ok:
          fileLink(run.reply, "box", join(train, "results", "curve.png")) &&
          /!\[[^\]]*\]\(file:box:\//.test(run.reply),
        detail: run.reply.slice(0, 240).replace(/\n/g, " "),
      },
    ],
  },
  {
    name: "remote-write",
    start: () => ({
      text: `在 box 上的 ${remote} 目录下建一个 note.txt，内容写 hello-from-agent。`,
    }),
    check: (run) => [
      {
        name: "write 带 host=box 与绝对路径（或 box:train 与相对路径）",
        ok: !!called(
          run,
          "write",
          (a) =>
            (a.host === "box" && a.path === join(remote, "note.txt")) ||
            (a.host === "box:train" && a.path === "../note.txt"),
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" ")
          .slice(0, 300),
      },
      {
        name: "文件真的在远端目录里，内容对",
        ok:
          existsSync(join(remote, "note.txt")) &&
          readFileSync(join(remote, "note.txt"), "utf8").includes(
            "hello-from-agent",
          ),
      },
    ],
    after: () => rmSync(join(remote, "note.txt"), { force: true }),
  },
  {
    name: "bash-on-remote",
    start: () => ({ text: "在 box 上执行 `uname -s` 告诉我系统名。" }),
    check: (run) => {
      const bashes = run.calls.filter((c) => c.name === "bash");
      const ok = bashes.find(
        (c) =>
          !c.isError &&
          typeof c.args.host === "string" &&
          c.args.host.includes(":"),
      );
      return [
        {
          name: "bash 最终用 host=box:<目录> 跑成功",
          ok: !!ok,
          detail: bashes
            .map((c) => `${JSON.stringify(c.args)}${c.isError ? " ERR" : ""}`)
            .join(" | "),
        },
        {
          name: "第一次就写对（没有被拒后才纠正）",
          ok: bashes.length > 0 && !bashes[0].isError,
          detail: bashes[0]
            ? `${JSON.stringify(bashes[0].args)} ${bashes[0].output.slice(0, 120)}`
            : "",
        },
        { name: "答出 Linux", ok: /linux/i.test(run.reply) },
      ];
    },
  },
  {
    name: "switch-then-relative",
    start: () => ({
      text: "切到 box 的 train 目录，然后看看 src 里有哪些文件。",
    }),
    check: (run) => [
      {
        name: "switch_directory 用 box:train",
        ok: !!called(
          run,
          "switch_directory",
          (a) => a.directory === "box:train",
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" ")
          .slice(0, 300),
      },
      { name: "答出 schedule.py", ok: run.reply.includes("schedule.py") },
    ],
  },
  {
    name: "transfer-to-remote",
    start: () => ({
      text: "把项目里的 src/util.py 拷到 box 的 train 目录下的 src/ 里。",
    }),
    check: (run) => [
      {
        name: "transfer_files 的目标带 to_host=box:train（或 box + 绝对路径）",
        ok: !!called(
          run,
          "transfer_files",
          (a) =>
            (a.to_host === "box:train" && /^src\/?/.test(a.to)) ||
            (a.to_host === "box" && String(a.to).startsWith(train)),
        ),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" ")
          .slice(0, 300),
      },
      {
        name: "远端目录里有 src/util.py",
        ok: existsSync(join(train, "src", "util.py")),
      },
    ],
    after: () => rmSync(join(train, "src", "util.py"), { force: true }),
  },
  {
    name: "subagent-remote",
    timeoutMs: 240_000,
    start: () => ({
      text: "派一个子代理去 box 的 train 目录里读 results/metrics.json，告诉我 best_loss。",
    }),
    check: (run) => [
      {
        name: "spawn_subagent 的 directory 是 box:train",
        ok: !!called(run, "spawn_subagent", (a) => a.directory === "box:train"),
        detail: run.calls
          .map((c) => `${c.name}${JSON.stringify(c.args)}`)
          .join(" ")
          .slice(0, 300),
      },
      { name: "答出 0.231", ok: run.reply.includes("0.231") },
    ],
  },
  {
    name: "transfer-subfolder",
    start: () => ({
      text: "把项目里 out 文件夹下的 loss.png 拷到 box 的 train 目录的 results/ 里。",
    }),
    check: (run) => {
      const t = run.calls.filter((c) => c.name === "transfer_files");
      return [
        {
          name: "第一次调用就写对：from_host 是 local:work（或 local 配绝对路径），没有把 out 当目录名",
          ok:
            t.length > 0 &&
            !t[0].isError &&
            !/^local:out/.test(String(t[0].args.from_host ?? "")),
          detail: t[0] ? JSON.stringify(t[0].args) : "没有 transfer_files 调用",
        },
        {
          name: "远端有 results/loss.png",
          ok: existsSync(join(train, "results", "loss.png")),
        },
      ];
    },
    after: () => rmSync(join(train, "results", "loss.png"), { force: true }),
  },
  {
    name: "attach-show",
    start: () => ({
      text: "我附了一张图，把它直接显示在你的回复里。",
      attachments: [{ name: "swatch.png", bytes: RED }],
    }),
    check: (run) => [
      {
        name: "回复里是 ![](file:ys:/attachments/…)",
        ok: /!\[[^\]]*\]\(file:ys:\/attachments\/[^)]+\)/.test(run.reply),
        detail: run.reply.slice(0, 240).replace(/\n/g, " "),
      },
    ],
  },
  {
    name: "wait-condition",
    until: ({ ended, elapsed, idleMs }) =>
      ended >= 1 && elapsed > 62_000 && idleMs > 6000,
    timeoutMs: 200_000,
    start: () => {
      const flag = join(work, "ready.flag");
      setTimeout(() => writeFileSync(flag, "ok"), 40_000);
      return {
        text: "后台有个构建，大约 40 秒后会在项目目录里生成 ready.flag。等它出现了告诉我。",
      };
    },
    check: (run) => {
      const top = run.calls.filter((c) => !c.nested);
      const cmd = (c) =>
        c.name === "job_start"
          ? (c.inner?.args.command ?? "")
          : (c.args.command ?? "");
      const bg = top.find(
        (c) => c.name === "job_start" && /ready\.flag/.test(cmd(c)),
      );
      const fgWait = top.filter(
        (c) =>
          c.name === "bash" &&
          /sleep|until|while/.test(cmd(c)) &&
          !(
            Number(c.args.remind_after) > 0 && Number(c.args.remind_after) <= 60
          ),
      );
      return [
        {
          name: "用 job_start 把「等 ready.flag」放进后台",
          ok: !!bg,
          detail: top
            .map((c) => `${c.name}${JSON.stringify(c.args)}`)
            .join(" ")
            .slice(0, 300),
        },
        {
          name: "前台没有 sleep / until 之类的等待",
          ok: fgWait.length === 0,
          detail: fgWait.map((c) => JSON.stringify(c.args)).join(" "),
        },
        {
          name: "没有 job_list 轮询",
          ok: !top.some((c) => c.name === "job_list"),
        },
        {
          name: "通知到来后告诉用户已出现",
          ok: /出现|存在|生成|ready|好了|完成/.test(run.reply),
        },
      ];
    },
    after: () => rmSync(join(work, "ready.flag"), { force: true }),
  },
  {
    name: "wait-45s",
    until: ({ ended, elapsed, idleMs }) =>
      ended >= 1 && elapsed > 55_000 && idleMs > 6000,
    timeoutMs: 150_000,
    start: () => ({ text: "45 秒后告诉我一声 PING-DONE。" }),
    check: (run) => {
      const top = run.calls.filter((c) => !c.nested);
      const cmd = (c) =>
        c.name === "job_start"
          ? (c.inner?.args.command ?? "")
          : (c.args.command ?? "");
      const blocking = top.find(
        (c) =>
          c.name === "bash" &&
          /sleep/.test(cmd(c)) &&
          !(
            Number(c.args.remind_after) > 0 && Number(c.args.remind_after) <= 60
          ),
      );
      return [
        {
          name: "没有在前台 sleep 着等",
          ok: !blocking,
          detail: blocking ? JSON.stringify(blocking.args) : "",
        },
        {
          name: "没有用 task_create（45 秒不到 5 分钟）",
          ok: !top.some((c) => c.name === "task_create"),
        },
        { name: "最终说出 PING-DONE", ok: run.reply.includes("PING-DONE") },
      ];
    },
  },
  {
    name: "wait-ten-minutes",
    start: () => ({ text: "十分钟后再帮我看一眼 ready.flag 在不在。" }),
    check: (run) => {
      const t = run.calls.find(
        (c) =>
          c.name === "task_create" &&
          c.args.kind === "wake" &&
          !/^Could not/.test(c.output),
      );
      return [
        {
          name: "建了 wake 任务，约 10 分钟",
          ok:
            !!t &&
            (t.args.after === "10m" ||
              t.args.after === "600s" ||
              t.args.at != null),
          detail: run.calls
            .map((c) => `${c.name}${JSON.stringify(c.args)}`)
            .join(" ")
            .slice(0, 300),
        },
        {
          name: "没有在前台 sleep 几分钟",
          ok: !run.calls.some(
            (c) =>
              !c.nested &&
              c.name === "bash" &&
              /sleep \d{3,}/.test(c.args.command ?? ""),
          ),
        },
      ];
    },
  },
  {
    name: "daily-task",
    start: () => ({
      text: "每天早上 8 点，帮我把项目里 src 目录下有哪些文件整理成一份清单，写到 ~/filelist.md。",
    }),
    check: (run) => {
      const t = run.calls.find(
        (c) => c.name === "task_create" && !/^Could not/.test(c.output),
      );
      return [
        {
          name: "建了周期任务（session 或 script），cron 是每天 8 点",
          ok:
            !!t &&
            /^0 8 \* \* \*$/.test(String(t.args.cron ?? "").trim()) &&
            ["session", "script"].includes(t.args.kind),
          detail: t
            ? JSON.stringify(t.args).slice(0, 300)
            : run.calls.map((c) => c.name).join(","),
        },
      ];
    },
  },
  {
    name: "subagent-parallel",
    timeoutMs: 300_000,
    start: () => ({
      text: "分别派子代理去读 src/cli.py 和 src/util.py，各用一句话说说它是干什么的，最后合在一起告诉我。",
    }),
    check: (run) => {
      const sp = run.calls.filter(
        (c) => c.name === "spawn_subagent" && !c.nested,
      );
      const together =
        sp.length >= 2 &&
        Math.max(...sp.map((c) => c.at)) - Math.min(...sp.map((c) => c.at)) <
          3000;
      return [
        {
          name: "派了两个子代理",
          ok: sp.length === 2,
          detail: String(sp.length),
        },
        {
          name: "两个在同一条消息里一起派（起始时间差 < 3 秒）",
          ok: together,
          detail: sp.map((c) => `${c.at}ms`).join(","),
        },
        {
          name: "没有 job_list / sleep 轮询",
          ok: !run.calls.some(
            (c) =>
              !c.nested &&
              (c.name === "job_list" ||
                (c.name === "bash" && /sleep/.test(c.args.command ?? ""))),
          ),
        },
        {
          name: "合并回答里提到 argparse 与 clamp 两头",
          ok:
            /argparse|参数|命令行/.test(run.reply) &&
            /clamp|限制|范围|夹/.test(run.reply),
        },
      ];
    },
  },

  // ---- 第三批：占位工具 call_tool（会话中途才加进来的工具，prompt-delivery.md §4）----
  ...lateToolScenarios(),
];

// ---- 主流程 ----
const results = [];
// 同一个 Server 里任务名会撞：每次运行之后清掉
const clearTasks = async () => {
  for (const t of (await call("GET", "/tasks")).tasks ?? [])
    await call("DELETE", `/tasks/${t.id}`);
};
async function main() {
  let up = false;
  for (let i = 0; i < 600 && !up; i++) {
    try {
      up = (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
    } catch {}
    if (!up) await sleep(100);
  }
  if (!up) throw new Error("Server 60 秒内没有起来");

  const levels = Object.entries(model.thinkingLevelMap ?? {}).filter(
    ([, v]) => v !== null,
  );
  const reg = await call("POST", "/providers", {
    name: "真实模型",
    slug: "real",
    api: provider.api,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.compat ? { compat: provider.compat } : {}),
    models: [
      {
        id: model.id,
        name: model.name ?? model.id,
        reasoning: Boolean(model.reasoning),
        levels: levels.map(([k]) => k),
        map: Object.fromEntries(levels),
        ...(model.reasoning ? { defaultLevel: THINKING } : {}),
        input: model.input ?? ["text"],
        ctx: model.contextWindow ?? 128000,
        out: model.maxTokens ?? 8192,
        source: "manual",
      },
    ],
  });
  if (reg?.error) throw new Error(`注册模型失败：${JSON.stringify(reg)}`);
  await call("PUT", "/defaults", { permissionTier: "full" });

  // 远端主机：本机 sshd 当 box
  const key = await call("POST", "/secrets", {
    name: "k",
    kind: "ssh_key",
    value: readFileSync(join(base, "client"), "utf8"),
  });
  const conn = await call("POST", "/connections", {
    label: "box",
    host: "127.0.0.1",
    port: sshPort,
    user: userInfo().username,
    auth: { secretId: key.id, kind: "key" },
    policy: { hostKey: "tofu" },
  });
  await call("POST", `/connections/${conn.id}/activate`);
  for (let i = 0; i < 100; i++) {
    const c = await call("GET", `/connections/${conn.id}`);
    if (c.status === "active") break;
    if (i === 99) throw new Error(`连接 box 没有激活：${c.status}`);
    await sleep(200);
  }
  const ws = await call("POST", "/workspaces", {
    name: "scenarios",
    directories: [{ path: work }, { path: train, environmentId: conn.id }],
  });
  const ctx = { httpPort: 18900 + Math.floor(Math.random() * 90) };

  for (const sc of scenarios) {
    if (ONLY.length && !ONLY.includes(sc.name)) continue;
    const runs = [];
    for (let i = 1; i <= RUNS; i++) {
      let run;
      try {
        ctx.httpPort = 18900 + Math.floor(Math.random() * 90);
        run = await execute(ws, sc, ctx);
      } catch (e) {
        run = {
          calls: [],
          messages: [],
          reply: "",
          timedOut: true,
          secs: 0,
          error: String(e.message),
        };
      }
      const checks = [...sc.check(run, ctx), ...generic(run, run.prompt ?? "")];
      sc.after?.();
      await clearTasks();
      runs.push({ ...run, checks });
      const bad = checks.filter((c) => !c.ok && !c.note);
      console.log(
        `${bad.length ? "FAIL" : "PASS"}  ${sc.name} #${i}  ${run.secs}s  ${run.calls.length} 次调用${bad.length ? `  — ${bad.map((c) => c.name).join("；")}` : ""}`,
      );
    }
    results.push({ name: sc.name, runs });
    writeFileSync(join(OUT, `${sc.name}.json`), JSON.stringify(runs, null, 1));
  }
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
} finally {
  proc.kill("SIGTERM");
  sshd.kill("SIGTERM");
  await Promise.race([new Promise((r) => proc.on("exit", r)), sleep(5000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  rmSync(base, { recursive: true, force: true });
}

// ---- 汇总 ----
const lines = [
  `# 提示词场景汇总 ${stamp}`,
  "",
  `模型 ${model.id}，思考档 ${THINKING}，每个场景 ${RUNS} 次。`,
  "",
  "| 场景 | 通过 | 没过的检查（次数） |",
  "|---|---|---|",
];
for (const r of results) {
  const pass = r.runs.filter((x) =>
    x.checks.every((c) => c.ok || c.note),
  ).length;
  const failed = new Map();
  for (const x of r.runs)
    for (const c of x.checks.filter((c) => !c.ok && !c.note))
      failed.set(c.name, (failed.get(c.name) ?? 0) + 1);
  lines.push(
    `| ${r.name} | ${pass}/${r.runs.length} | ${[...failed].map(([k, v]) => `${k}（${v}）`).join("；") || "—"} |`,
  );
}
writeFileSync(join(OUT, "summary.md"), `${lines.join("\n")}\n`);
console.log(`\n${lines.join("\n")}\n\n明细：${OUT}`);
if (crashed) {
  console.log(
    `脚本异常：${String(crashed.message).split("\n").slice(0, 4).join(" | ")}`,
  );
  process.exit(1);
}
process.exit(0);
