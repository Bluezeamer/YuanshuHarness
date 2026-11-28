// 权限扩展：拦截 tool_call，按 decide 放行或弹审批（ADR-0030）。任何异常、拒绝、超时、撤销都 block。
import type {
  ExtensionFactory,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { CANVAS_DIR } from "../canvas/layout.js";
import type { ExecEnv } from "../env/types.js";
import { type YsGrant, ysAccessOf } from "../env/ys-map.js";
import {
  DETAIL_STRING_MAX,
  type PromptResult,
  type PromptSpec,
  withUserNote,
} from "../session/prompts.js";
import { TRANSFER_TOOL } from "../session/transfer-tool.js";
import {
  COLLAB_ENV_ID,
  LOCAL_ENV_ID,
  YS_ENV_ID,
} from "../store/environments.js";
import { expiresAt, isExpired, type VariableMeta } from "../store/secrets.js";
import type { NamedRun } from "../workflow/named.js";
import {
  analyzeCommand,
  commandSegments,
  isSudoWord,
  operandsInside,
  rememberable,
} from "./bash.js";
import type { CommandRule } from "./command-rules.js";
import {
  type Access,
  type Action,
  type CommandSegmentInfo,
  commandRemember,
  type Decision,
  decide,
  type RememberRule,
} from "./decide.js";
import { isInteractive } from "./interactive.js";
import {
  findSensitiveBelow,
  isInside,
  type PathEnv,
  pathOf,
  resolveTarget,
} from "./paths.js";
import { bracedNames } from "./placeholders.js";
import { INPUT_MAX as REVIEW_INPUT_MAX } from "./review.js";
import {
  type Appeal,
  callKey,
  type RunAppeals,
  scheduledRefusal,
} from "./scheduled.js";
import { lookupScript, type ScriptEnv, type ScriptRef } from "./script.js";
import {
  isRootShell,
  mentionsSudo,
  probeCommandLine,
  type SudoState,
} from "./sudo.js";
import type { Tier } from "./tier.js";
import {
  isFlatTool,
  matrixTool,
  type Policy,
  type ToolPolicy,
} from "./tool-matrix.js";
import { effectiveTier, variableUses } from "./variables.js";
import { ysGrantCard, ysWriteVerdict } from "./ys-gate.js";
import { expandKnownVars, type YsHomeGuard, ysHomeGuard } from "./ys-home.js";

// 按 path 落点判的文件工具；send_file 读源文件，与 read 同规则。
const READ_TOOLS = new Set(["read", "grep", "find", "ls", "send_file"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const COMMAND_TOOLS = new Set(["bash", "powershell"]);
// 自带校验的工具，不走审批：ask_user 是交互通道。job_* 是框架工具：job_start 的内层调用走自己的权限判定，
// 其余只动调用方自己名下的任务。todo_write 只写会话自己的任务清单。
// browser_open 自己审批：要不要问取决于目标是公网、本工作区文件还是自起的服务，只有工具解析完才知道。
// browser_upload 自己审批：卡片要写明文件与目标站点，目标站点取自页面此刻的真实地址，工具解析完才知道。
// skill_install 自己审批：卡片要写明来源、版本、大小与是否含可执行内容，取回之后才知道。
// app_register / app_create / app_delete / app_install / app_update 自己审批：登记的卡片要写明草稿位置、文件数与大小，新建的卡片要写明空壳与类型，删除的卡片要写明挂着的任务，安装的卡片要写明预览里真正会执行的命令，更新的卡片要写明上游新提交与命令变化，检查做完才知道。app_restart 不在这里：它不审批，只重跑创建时已批准的命令，前提是本会话已有该应用的写授权（工具里查）；app_update 的 finish / abort 同理（只收尾已批准的合并，工具里查授权）。
// task_create / task_update / task_delete / task_run 自己审批：卡片要写明触发与内容，一次性的自唤醒免批准，工具解析完才知道。
const SELF_GATED = new Set<string>([
  "ask_user",
  "todo_write",
  // 目标工具只写会话自己的目标状态。
  "get_goal",
  "create_goal",
  "update_goal",
  "browser_open",
  "browser_upload",
  "skill_install",
  "task_create",
  "task_update",
  "task_delete",
  "task_run",
  "app_register",
  "app_create",
  "app_delete",
  "app_install",
  "app_update",
  // 框架工具：自身放行，审批发生在 call_tool 包着的内层调用上。
  "call_tool",
  "request_permission",
  "job_start",
  "job_list",
  "job_stop",
  "job_remind",
  "deliver",
  "post",
]);
// 只改变工具落点的 directory 工具：无人值守时放行，可切换的范围由池限定在子会话的子集内。
const DIRECTORY_TOOLS = new Set(["list_directories", "switch_directory"]);
const SUMMARY_MAX = 300;
// ys 主机：读一律放行（不看档位、规则与敏感文件名），写按子树判（ys-gate.ts）。
// 指向 ys 之外的符号链接当不存在：越界的路径解析不出来。
const YS_OUTSIDE =
  "That path leaves ys (a symbolic link points outside it), so it cannot be used.";
// 其他虚拟主机一律只读（不应出现；出现了就拒，不放行）。
const VIRTUAL_READONLY = "This virtual host is read-only.";
// 协作区（虚拟主机 collab）：同一棵树的会话都能读，子代理只写自己的子目录。
const COLLAB_DENIED =
  "That path in the collab host is not yours to change. Subagents can write only under their own folder; everything in the tree can be read.";
// 画布文件夹由 canvas_edit 管：write / edit 写 .canvas/ 在任何档位下都被拦，读不拦（canvas.md §4）。
const CANVAS_GUARDED =
  ".canvas/ is managed by the canvas_edit tool. Use canvas_edit to change canvas files (reading them with read, grep, find or ls is fine). If canvas_edit is not available, tell the user.";

/** 自动审核结论；`ask` 表示降级给用户。 */
export type ReviewVerdict =
  | { decision: "allow" }
  /** prefix：审核方建议的「以后不再问」前缀（未经校验，由 prefix.ts 把关）。 */
  | { decision: "ask"; reason?: string; prefix?: string[] }
  | { decision: "deny"; reason: string };

/** 硬拦截：不进档位与规则判定，也没有审批出口（虚拟主机的路径护栏）。 */
export type Blocked = { verdict: "deny"; reason: string };

/** 会话此刻所在的环境与工作目录；每次工具调用即时读取，切换 directory 立刻生效。 */
export interface Where {
  env: PathEnv;
  cwd: string;
}

/** 某个 directory 的判定上下文：跨 directory 的工具对每一端各取各的，而不是会话当前的。 */
export interface DirectoryCtx {
  id: string;
  name: string;
  /** 目录的引用写法 `<host>:<name>`。 */
  ref: string;
  where: Where;
  /** 生效的档位（含会话配置与子会话上限）。 */
  tier: Tier;
  rules: {
    path: { access: Access; value: string }[];
    command: readonly CommandRule[];
  };
  /** 记住的规则落在这个 directory 上；子会话不产生新规则。 */
  addRule: (r: RememberRule) => void;
}

/**
 * 一个目标地址的判定上下文：`host:path` 的展示形式、该环境、真实路径与归属目录。
 * 结构与 session/address.ts 的 Located 对应，不互相引用（这是结构类型）。
 */
export interface Located {
  host: string;
  shown: string;
  env: PathEnv;
  path: string;
  ctx: DirectoryCtx;
}

export interface PermissionDeps {
  /** 每次调用即时读取，档位改动立刻生效。 */
  tier: () => Tier;
  /**
   * 命令类工具（bash）的判定上下文：host 是 `<host>:<name>` 或缺省（= 当前目录）；
   * 解析失败抛 Error，信息直接给模型看。
   */
  directoryCtx: (host: string | undefined) => Promise<DirectoryCtx>;
  /**
   * 解析目标（session/address.ts 的 AddressBook.locate）：六个文件工具与 transfer_files 的两端都经它。
   * host 与 path 各自可缺省；`ctx` 是归属目录的判定上下文。不可解析时抛 Error，信息直接给模型看。
   */
  locate: (
    host: string | undefined,
    path: string | undefined,
  ) => Promise<Located>;
  ask: (spec: PromptSpec) => Promise<PromptResult>;
  /** 已登记变量的元数据（不含值，含过期与策略）；缺省视为没有变量（ADR-0052）。 */
  variables?: () => readonly VariableMeta[];
  /** sudo 探测，绑定到命令实际执行的环境；缺省不探测（ADR-0054）。 */
  sudo?: {
    probe: (env: ExecEnv, cwd: string, args: string[]) => Promise<SudoState>;
    /** 批准了 sudo 命令之后调用：那个环境的 sudoers 可能被改了。 */
    invalidate: (envId: string) => void;
  };
  /** 二档审核；缺省（无审核方）时同一档。 */
  review?: (input: {
    tool: string;
    summary: string;
    input: Record<string, unknown>;
    /** 命令里要运行的脚本文件（审核方据内容判断，而不是只看命令行）。 */
    scripts?: ScriptRef[];
    /** 这个会话没有人能回答弹窗：`ask` 等于拒绝。 */
    unattended?: boolean;
    /** request_permission 带来的申诉文字（模型自己的陈述，不可信）。 */
    appeal?: Appeal;
  }) => Promise<ReviewVerdict>;
  /**
   * 无人值守（subagent 子会话，ADR-0060）：没有弹窗通道。需要人工的动作（root shell、
   * 要密码的 sudo、占终端的命令）和拿不准的调用一律拒绝，且不产生新的记住规则。
   */
  unattended?: boolean;
  /**
   * 定时运行（schedule.md §5）：无人值守的根会话。被拒的动作记进这份账，被拒消息说明能不能申诉。
   * 每次调用即时读取：用户在会话里发话（转正）之后为 undefined，恢复弹窗。
   */
  run?: RunAppeals;
  /**
   * 协作区（subagent.md §8）：同一棵树的会话都能读，子代理只写自己的子目录。
   * 只对虚拟主机 collab 上的目标生效，不看档位、不弹审批。
   */
  collab?: { allows: (access: "read" | "write", absPath: string) => boolean };
  /**
   * ys 主机的写授权（本会话内、按子树；ys-gate.ts）：granted 查是否已授权，grant 记下一次授权。
   * 缺省视为没有授权记录（每次写都要问；测试用）。
   */
  ys?: {
    granted: (grant: YsGrant) => boolean;
    grant: (grant: YsGrant) => void;
    /** 应用是否已登记（未登记的应用不弹授权卡片，直接拒绝）；缺省视为都存在。 */
    appExists?: (name: string) => boolean;
    /** 放行了对某个应用的写：服务据此记下是哪个会话在改，去抖后提交。 */
    appWritten?: (name: string) => void;
  };
  /** Server 本机上的 ysHome：文件工具不许直接碰它的真实路径，命令碰它（skills/ 之外、非只读）要人工批准。缺省不保护（测试用）。 */
  ysHome?: string;
  /**
   * 全局技能的脚本（permission-rules.md §7）：dir 是 `$YS_SKILLS` 在这台主机上的值（分析命令前先展开），
   * trusts 判断一个脚本是不是已安装、没被动过的技能脚本（是就免审批）。缺省没有技能脚本信任（测试用）。
   */
  skillScripts?: {
    dir: (env: ExecEnv) => Promise<string | null>;
    trusts: (env: ExecEnv, abs: string, sha256: string) => Promise<boolean>;
  };
  /**
   * 内置工具的出厂规则矩阵（当前生效值，cwd 内/外 × 放行/审批）；缺省按出厂默认。
   * 「放行」不越过敏感路径、解释器与包装器前缀不吃放行等不变式。
   */
  toolPolicy?: (tool: string) => ToolPolicy | null;
  /** MCP 工具的审批档（按服务一档，不分 cwd 内外）；tool 不是已注册的 MCP 工具时返回 null。 */
  mcpApproval?: (tool: string) => Policy | null;
  /**
   * 命名流程（workflow.md §6）：workflow_run 给了 name 时在审批前解析成脚本与填好默认值的 args，
   * 直接改写 event.input，让「批准的就是运行的」只读一次文件。缺省时只认 script。
   */
  namedWorkflows?: {
    resolveRun: (name: string, args: unknown) => Promise<NamedRun>;
  };
  /** 记录需要裁决的调用的结论（规则内自动放行不记）。 */
  audit?: (rec: {
    actor: "user" | "system";
    summary: string;
    /** 目标环境；缺省由接线补成会话当前环境。 */
    environmentId?: string;
    detail: Record<string, unknown>;
  }) => void;
  /** 隐私变量引用记录；目录、主机、run 由调用方补全。缺省不记录。 */
  references?: {
    record: (rec: {
      name: string;
      toolCallId: string;
      result: RefResult;
      /** 命令实际所在（或被访问的）目录与主机。 */
      directoryId: string;
      hostId: string;
      /** 整条命令原文；落库前由引用记录的 store 遮罩并截取。 */
      command?: string;
    }) => void;
  };
}

type RefResult = "ok" | "denied" | "expired" | "unknown" | "dropped";

const clip = (s: string) =>
  s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX)}…` : s;

/** 只取字符串，别的当缺省（模型的入参不保证对）。 */
const strOr = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

/** 「通过并记住」选项的文字：命令写明以后放行的范围，脚本写明内容被钉住。 */
function rememberLabel(r: RememberRule): string {
  if (r.kind !== "command") return "通过并记住";
  // 前缀最多 16 个词、词长不限：选项只写个大概，完整内容在上面的命令块里
  const joined = r.rule.prefix.join(" ");
  const words = joined.length > 100 ? `${joined.slice(0, 100)}…` : joined;
  return r.rule.sha256 === undefined
    ? `通过，并且以后以 ${words} 开头的命令不再询问`
    : `通过，并记住这个脚本（${words}；内容变了会重新询问）`;
}

/** 记住时的目录：目标是目录取自身，否则取父目录。 */
async function dirOf(p: string, env: PathEnv): Promise<string> {
  if ((await env.stat(p).catch(() => null))?.isDirectory) return p;
  return pathOf(env).dirname(p);
}

/** 命令类工具的动作：按这条命令实际所在目录判（bash 的 host 只选目录，不看 path）。 */
async function classifyCommand(
  input: Record<string, unknown>,
  { env, cwd }: Where,
  // 用了隐私变量的命令不走只读白名单：`echo @tok | rev` 之类会把编码后的值带进输出。
  extra: {
    usesVars: boolean;
    rootShell: boolean;
    /** 本机 ysHome 的保护；只在 Server 本机的环境上给。 */
    home: YsHomeGuard | null;
    /** 命令里已知变量的值（`$YS_SKILLS`、本机的 `$YS_HOME`）：分析前先展开。 */
    vars: Readonly<Record<string, string>>;
    /** 这个脚本是不是受信的技能脚本。 */
    skillScript: (abs: string, sha256: string) => Promise<boolean>;
  },
): Promise<{
  action: Extract<Action, { kind: "command" }>;
  summary: string;
  full: string;
  /** 命令里要运行的脚本文件（给审核方看）。 */
  scripts: ScriptRef[];
}> {
  const line = typeof input.command === "string" ? input.command : "";
  // 摘要、审计与卡片用原文；分析用展开了已知变量的文本（shell 执行时展开的就是这个值）
  const text = expandKnownVars(line, extra.vars);
  const { words, opaque, bareShells } = await analyzeCommand(text);
  const parsed = await commandSegments(text);
  const operands = await operandsInside(text, cwd, env);
  // 接线给的 env 是真的 ExecEnv（PathEnv 只是判定用的窄视图）；每一段各查一次脚本文件。
  const found = await Promise.all(
    (parsed ?? []).map((s) =>
      lookupScript(s.words, cwd, env as unknown as ScriptEnv),
    ),
  );
  // 读不到的脚本、以及不带 -c 又不是脚本文件的 shell（标准输入、裸解释器）只交人工。
  const unknownScript =
    found.some((f) => f.kind === "unreadable") ||
    bareShells.some((i) => found[i]?.kind !== "script");
  const scripts = found.flatMap((f) => (f.kind === "script" ? [f.ref] : []));
  // 非只读的命令碰到 ysHome 里受保护的路径：只交人工（ys-home.md §3）。
  // 含重定向（`echo x > ~/.ys/AGENTS.md`）、子 shell 等解析不了的命令没有结构化的操作数，
  // 把整行的词（与敏感名检查同一批）逐个当路径解析；解析不了的词（变量展开等）不处理。
  const touched =
    extra.home === null
      ? []
      : parsed !== null
        ? operands.resolved
        : (
            await Promise.all(
              [...new Set(words)].map((w) => resolveTarget(w, cwd, env)),
            )
          ).filter((p): p is string => p !== null);
  const protectedHit =
    extra.home !== null &&
    !(parsed?.every((s) => s.readOnly) ?? false) &&
    (await Promise.all(touched.map((p) => extra.home?.protects(p)))).some(
      Boolean,
    );
  // 脚本在已安装技能的清单里、内容与库里一致：这一段免审批
  const trusted = await Promise.all(
    found.map(async (f) =>
      f.kind === "script"
        ? await extra.skillScript(f.ref.path, f.ref.sha256)
        : false,
    ),
  );
  const segments: CommandSegmentInfo[] | null = parsed
    ? parsed.map((s, i) => {
        const f = found[i];
        // 只读白名单还要求这一段的路径操作数都在 cwd 内、没用隐私变量；出界的转规则外审批（可按规则记住）
        const readOnly =
          !extra.usesVars && s.readOnly && operands.segmentInside[i] === true;
        if (f?.kind !== "script") return { words: s.words, readOnly };
        return {
          words: s.words.map((w, k) => (k === f.ref.at ? f.ref.path : w)),
          readOnly,
          script: { at: f.ref.at, sha256: f.ref.sha256 },
          ...(trusted[i] ? { skillScript: true } : {}),
        };
      })
    : null;
  return {
    summary: clip(line),
    full: line,
    scripts,
    action: {
      kind: "command",
      line,
      words,
      resolved: operands.resolved,
      inside: operands.inside,
      opaque: opaque || unknownScript,
      ...(protectedHit ? { protectedHit } : {}),
      segments,
      eligible: await rememberable(text),
      sudo: parsed
        ? parsed.some((s) => s.words.some(isSudoWord))
        : words.some(isSudoWord),
      ...(extra.rootShell ? { rootShell: true } : {}),
    },
  };
}

/** 把 sudo 探测绑到这条命令实际所在的环境（probeCommandLine 的签名不动；接线给的是真的 ExecEnv）。 */
const probeOf =
  (sudo: NonNullable<PermissionDeps["sudo"]>, ctx: DirectoryCtx) =>
  (cwd: string, args: string[]) =>
    sudo.probe(ctx.where.env as ExecEnv, cwd, args);

/** 文件类工具的选择器：grep 的 glob、find 的 pattern 决定实际读哪些文件（grep 的 pattern 是内容正则，不是路径）。 */
function selectorsOf(tool: string, input: Record<string, unknown>): string[] {
  const sel =
    tool === "grep" ? input.glob : tool === "find" ? input.pattern : null;
  return typeof sel === "string" && sel !== "" ? [sel] : [];
}

const isDirectory = async (p: string, env: PathEnv): Promise<boolean> =>
  (await env.stat(p).catch(() => null))?.isDirectory === true;

/**
 * 一个目标地址的判定：源端按「读」、目标端按「写」，用归属目录自己的档位、规则与 cwd。
 * 单端的 read/write 与 transfer_files 的两端都走这里——同一个问题只一种解法。
 * 展示用路径取地址的 `host:path` 形式（解析符号链接后的真实位置）。
 */
async function judgeTarget(
  access: Access,
  located: Located,
  policy: ToolPolicy | undefined,
  o: {
    // 工具自己的文件选择器（grep 的 glob、find 的 pattern）：决定实际读哪些文件，同样要过敏感与边界。
    selectors?: string[];
    // 读目录会带走整棵树（不带选择器的 grep / find、传输的源端）：树里有敏感名条目就按敏感处理。
    scanTree?: boolean;
    // 协作区的读写判定：由调用方按会话所在的那棵树给（不是全局）。
    collabAllows?: (access: "read" | "write", absPath: string) => boolean;
  } = {},
): Promise<{ d: Decision | Blocked; shown: string }> {
  const ctx = located.ctx;
  const { env, cwd } = ctx.where;
  const pm = pathOf(env);
  const virtual = env.kind === "virtual";
  // 展示形式：`host:真实路径`；虚拟主机只给它内部的相对形式，不暴露 Server 的真实路径。
  const shownOf = (p: string) =>
    virtual
      ? `${located.host}:/${pm.relative(cwd, p)}`
      : `${located.host}:${p}`;
  const fallback = located.shown;
  // 虚拟主机的护栏都在 full 档放行之前判（不看档位）：协作区按会话所在的那棵树判读写，
  // ys 的读写与越界在 ysGate 里判过。
  if (virtual) {
    const real = await resolveTarget(located.path, cwd, env);
    const shown = real === null ? fallback : shownOf(real);
    if (env.id === COLLAB_ENV_ID) {
      const allowed =
        real !== null && (o.collabAllows?.(access, real) ?? false);
      return {
        shown,
        d: allowed
          ? { verdict: "allow" }
          : { verdict: "deny", reason: COLLAB_DENIED },
      };
    }
    // ys：越界与读写授权在 ysGate 里判过，到这里一律放行
    if (env.id === YS_ENV_ID)
      return { shown: fallback, d: { verdict: "allow" } };
    return {
      d: { verdict: "deny", reason: VIRTUAL_READONLY },
      shown: fallback,
    };
  }
  if (ctx.tier === "full") return { d: { verdict: "allow" }, shown: fallback };
  const real = await resolveTarget(located.path, cwd, env);
  // 悬空/循环链接等无法解析：按 cwd 外处理，只交人工、不可记住
  if (real === null)
    return {
      shown: fallback,
      d: { verdict: "ask", remember: null, reviewable: false },
    };
  const sensitive =
    o.scanTree && access === "read" && (await isDirectory(real, env))
      ? await findSensitiveBelow(real, env)
      : null;
  const all = [...(o.selectors ?? []), ...(sensitive ? [sensitive] : [])];
  return {
    shown: shownOf(real),
    d: decide(
      {
        kind: "path",
        access,
        targets: [{ path: real, dir: await dirOf(real, env) }],
        ...(all.length ? { selectors: all } : {}),
      },
      {
        tier: ctx.tier,
        cwd,
        pathRules: ctx.rules.path,
        commandRules: ctx.rules.command,
        pm,
        ...(policy ? { policy } : {}),
      },
    ),
  };
}

const sizeOf = (v: unknown): number =>
  typeof v === "string"
    ? v.length
    : Array.isArray(v)
      ? v.reduce((n: number, x) => n + sizeOf(x), 0)
      : v && typeof v === "object"
        ? Object.values(v).reduce((n: number, x) => n + sizeOf(x), 0)
        : 0;

/** 送审脱敏：写类工具只留路径与各内容字段的长度，write.content、edit 新旧文本等不出现在审核输入里。 */
function redact(
  tool: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!WRITE_TOOLS.has(tool)) return input;
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) =>
      k === "path" ? [k, v] : [`${k}Length`, sizeOf(v)],
    ),
  );
}

export function permissionExtension(deps: PermissionDeps): ExtensionFactory {
  // 本机 ysHome 的保护（缺省不保护）
  const home = deps.ysHome ? ysHomeGuard(deps.ysHome) : null;
  // 审计失败不能改变裁决：这里是 fail-closed 路径，审计抛错不得变成拒绝。
  const note = (
    actor: "user" | "system",
    decision: "allow" | "deny" | "remember",
    by:
      | "user"
      | "review"
      | "timeout"
      | "cancelled"
      | "error"
      | "unattended"
      | "rule",
    tool: string,
    summary: string,
    reason?: string,
    // 目标环境：命令与文件类调用记它们实际碰的那个环境，不记会话当前的。
    environmentId?: string,
  ) => {
    try {
      deps.audit?.({
        actor,
        summary: `${decision} ${tool}: ${summary}`,
        ...(environmentId ? { environmentId } : {}),
        detail: {
          op: tool,
          target: summary,
          result: decision,
          tool,
          decision,
          by,
          ...(reason ? { reason } : {}),
        },
      });
    } catch {}
  };
  // 无人值守的拒绝：记审计（拓扑上的被拒计数由此而来），并让模型把缺少的权限写进最终结果。
  // 定时运行里的拒绝（schedule.md §5）：记进这次运行的账，并按能不能申诉告诉模型怎么办。
  // review 有值表示审核方看过：能申诉（appealed 为真则这次本身就是申诉，终局）；没有值的是必须有人在场的动作。
  const refuseScheduled = (
    run: RunAppeals,
    tool: string,
    summary: string,
    why: string,
    review?: { key: string; appealed: boolean },
  ) => {
    const d = { tool, summary, reason: why };
    if (review?.appealed) run.appealEnded(d, review.key, "denied");
    else run.refused(d, review?.key);
    const kind =
      review === undefined
        ? "final"
        : review.appealed
          ? "appealed"
          : "appealable";
    return { block: true as const, reason: scheduledRefusal(why, kind) };
  };
  const denyUnattended = (
    tool: string,
    summary: string,
    why: string,
    environmentId?: string,
    review?: { key: string; appealed: boolean },
  ) => {
    note("system", "deny", "unattended", tool, summary, why, environmentId);
    const run = deps.run;
    if (run) return refuseScheduled(run, tool, summary, why, review);
    return {
      block: true,
      reason: `A subagent has no human approval channel, so the action was refused (${why}). Use an approach that stays within what is allowed; if this permission is really needed, do not retry: state in your final result what is missing, and let the session that dispatched you decide.`,
    };
  };
  // 本机 ysHome 的真实路径不给文件工具直接碰（读写都拒，任何档位）：指回 ys，不留绕过校验与授权的路
  // （docs/model/ys-home.md §3「真实路径上的保护」）。返回要 block 的结果；不相干时返回 null。
  const homeDenied = async (
    located: Located,
    tool: string,
  ): Promise<ToolCallEventResult | null> => {
    if (!home || located.env.id !== LOCAL_ENV_ID) return null;
    const at = await resolveTarget(
      located.path,
      located.ctx.where.cwd,
      located.env,
    );
    if (at === null || !(await home.inside(at))) return null;
    const why = await home.redirect(at);
    note("system", "deny", "rule", tool, clip(located.shown), why);
    return { block: true, reason: why };
  };
  // ys 主机的访问（docs/model/ys-home.md §3）：越界的路径拒绝；读放行；写则只读的部分拒绝、
  // 可写的部分按子树要本会话授权一次。不看档位：全局配置的改动影响所有会话。
  // 返回要 block 的结果；放行时返回 null。
  const ysGate = async (
    located: Located,
    tool: string,
    access: Access,
  ): Promise<ToolCallEventResult | null> => {
    if (located.env.id !== YS_ENV_ID) return null;
    const summary = clip(located.shown);
    const real = await resolveTarget(
      located.path,
      located.ctx.where.cwd,
      located.env,
    );
    const deny = (why: string) => {
      note("system", "deny", "rule", tool, summary, why);
      return { block: true as const, reason: why };
    };
    if (real === null) return deny(YS_OUTSIDE);
    if (access === "read") return null;
    const v = ysWriteVerdict(real, {
      granted: (g) => deps.ys?.granted(g) ?? false,
      unattended: deps.unattended === true,
      ...(deps.ys?.appExists ? { appExists: deps.ys.appExists } : {}),
    });
    const written = () => {
      const g = ysAccessOf(real);
      if (g.kind === "grant" && g.grant.startsWith("app:"))
        deps.ys?.appWritten?.(g.grant.slice("app:".length));
    };
    if (v.verdict === "allow") {
      written();
      return null;
    }
    if (v.verdict === "deny")
      return v.unattended
        ? denyUnattended(tool, summary, v.reason)
        : deny(v.reason);
    const r = await deps.ask(ysGrantCard(v.grant, tool, located.shown));
    if (r.outcome === "timeout") {
      note("system", "deny", "timeout", tool, summary);
      return {
        block: true,
        reason: "The approval timed out, so it was refused",
      };
    }
    if (r.outcome === "cancelled") {
      note("system", "deny", "cancelled", tool, summary);
      return {
        block: true,
        reason: "The approval was cancelled, so it was refused",
      };
    }
    if (r.optionId === "allow") {
      deps.ys?.grant(v.grant);
      note("user", "allow", "user", tool, summary);
      written();
      return null;
    }
    note("user", "deny", "user", tool, summary);
    return {
      block: true,
      reason: withUserNote("The user denied this action", r),
    };
  };
  // 虚拟主机的写护栏：协作区交给 collabAllows 判（同树可读、只写自己那份），其余（ys 除外）一律只读。
  // 返回要 block 的结果；放行时返回 null。
  const virtualWriteDenied = async (
    located: Located,
    tool: string,
  ): Promise<ToolCallEventResult | null> => {
    // ys 在这之前已经由 ysGate 判过
    if (located.env.id === YS_ENV_ID) return null;
    if (located.env.id !== COLLAB_ENV_ID) {
      note(
        "system",
        "deny",
        "rule",
        tool,
        clip(located.shown),
        VIRTUAL_READONLY,
      );
      return { block: true, reason: VIRTUAL_READONLY };
    }
    if (!deps.collab) return { block: true, reason: COLLAB_DENIED };
    const real = await resolveTarget(
      located.path,
      located.ctx.where.cwd,
      located.env,
    );
    if (real !== null && deps.collab.allows("write", real)) return null;
    note("system", "deny", "rule", tool, clip(located.shown), COLLAB_DENIED);
    return { block: true, reason: COLLAB_DENIED };
  };
  // 引用记录失败不能影响裁决。目录与主机是命令实际所在（或被访问）的那个，不取会话当前的。
  const recordRef = (
    toolCallId: string,
    name: string,
    result: RefResult,
    command: string,
    at: { directoryId: string; hostId: string },
  ) => {
    try {
      deps.references?.record({
        name,
        toolCallId,
        result,
        directoryId: at.directoryId,
        hostId: at.hostId,
        ...(command ? { command } : {}),
      });
    } catch {}
  };
  // transfer_files 同时碰两个地址，不能按会话当前 directory 一次判完：两端各按各自的归属目录
  // 判定（源端读、目标端写），任一端「禁止」就拒绝，任一端要审批就合并成一个弹窗，两端都放行才执行。
  // auto 档不送自动审核：审核方只看得到 path 类字段，地址会被抹成长度，没法据此判断；
  // 需要审批的一律交人工，无人值守的子会话照例拒绝。
  const transferGate = async (
    input: Record<string, unknown>,
  ): Promise<ToolCallEventResult | undefined> => {
    const { from, to, from_host: fromHost, to_host: toHost } = input;
    if (typeof from !== "string" || typeof to !== "string")
      return { block: true, reason: "Both from and to are required." };
    let src: Located;
    let dst: Located;
    try {
      src = await deps.locate(strOr(fromHost), from);
      dst = await deps.locate(strOr(toHost), to);
    } catch (err) {
      // 地址不合法、主机不可用：执行时也是同样的错，把原因直接给模型
      return {
        block: true,
        reason:
          err instanceof Error
            ? err.message
            : "Transfer endpoints could not be resolved.",
      };
    }
    // ysHome 的真实路径与 ys 的读写判定（授权卡片、拒绝）先于两端的常规判定；通过后 judgeTarget 对 ys 一律放行
    for (const [at, access] of [
      [src, "read"],
      [dst, "write"],
    ] as const) {
      const blocked =
        (await homeDenied(at, TRANSFER_TOOL)) ??
        (await ysGate(at, TRANSFER_TOOL, access));
      if (blocked) return blocked;
    }
    const side = async (
      label: string,
      verb: string,
      access: Access,
      at: Located,
      tool: "read" | "write",
    ) => ({
      label,
      verb,
      ctx: at.ctx,
      ...(await judgeTarget(access, at, deps.toolPolicy?.(tool) ?? undefined, {
        scanTree: access === "read",
        ...(deps.collab ? { collabAllows: deps.collab.allows } : {}),
      })),
    });
    const srcSide = await side("Source", "read", "read", src, "read");
    const dstSide = await side("Destination", "write", "write", dst, "write");
    const sides = [srcSide, dstSide];
    const at = (s: typeof srcSide) => s.shown;
    const full = `from ${at(srcSide)} to ${at(dstSide)}${input.overwrite === true ? " (overwrite allowed)" : ""}`;
    const summary = clip(full);
    for (const s of sides) {
      if (s.d.verdict !== "deny") continue;
      const why = `${s.label} (${s.ctx.name}): ${s.d.reason}`;
      note("system", "deny", "rule", TRANSFER_TOOL, summary, why);
      return { block: true, reason: why };
    }
    const asks = sides.flatMap((s) =>
      s.d.verdict === "ask" ? [{ s, remember: s.d.remember }] : [],
    );
    if (asks.length === 0) return;
    const notes = asks.map(
      ({ s }) => `${s.label} needs approval: ${s.verb} ${at(s)}`,
    );
    if (deps.unattended)
      return denyUnattended(TRANSFER_TOOL, summary, notes.join("; "));
    // 弹窗展示有上限：看不全的内容不让批准
    if (full.length > DETAIL_STRING_MAX) {
      note(
        "system",
        "deny",
        "error",
        TRANSFER_TOOL,
        summary,
        "输入过长，无法完整展示",
      );
      return {
        block: true,
        reason: `The path is longer than ${DETAIL_STRING_MAX} characters, so it cannot be shown to the user in full for approval. Use a shorter path.`,
      };
    }
    // 要审批的每一端都有可记住的规则才提供「记住」，各记到各自的 directory
    const canRemember = asks.every(({ remember }) => remember !== null);
    const r = await deps.ask({
      source: "approval",
      input: "text",
      title: `允许执行 ${TRANSFER_TOOL}？`,
      body: `${notes.join("\n")}\n\n${summary}`,
      options: [
        { id: "allow", label: "仅此次通过" },
        { id: "deny", label: "拒绝" },
        ...(canRemember ? [{ id: "remember", label: "通过并记住" }] : []),
      ],
      detail: { tool: TRANSFER_TOOL, summary: full },
    });
    if (r.outcome === "timeout") {
      note("system", "deny", "timeout", TRANSFER_TOOL, summary);
      return {
        block: true,
        reason: "The approval timed out, so it was refused",
      };
    }
    if (r.outcome === "cancelled") {
      note("system", "deny", "cancelled", TRANSFER_TOOL, summary);
      return {
        block: true,
        reason: "The approval was cancelled, so it was refused",
      };
    }
    if (r.optionId === "remember" && canRemember) {
      for (const { s, remember } of asks) if (remember) s.ctx.addRule(remember);
      note("user", "remember", "user", TRANSFER_TOOL, summary);
    } else if (r.optionId === "allow") {
      note("user", "allow", "user", TRANSFER_TOOL, summary);
    } else {
      note("user", "deny", "user", TRANSFER_TOOL, summary);
      return {
        block: true,
        reason: withUserNote("The user denied this action", r),
      };
    }
  };
  // 单开关工具的当前策略；非单开关工具返回 null。deps.toolPolicy 缺省（测试）时按出厂值。
  const flatPolicy = (tool: string): Policy | null =>
    isFlatTool(tool)
      ? ((deps.toolPolicy?.(tool) ?? matrixTool(tool)?.factory)?.inside ?? null)
      : null;
  // switch_mode：模式能「增加」基线外的工具，模型自己切进去等于自己加工具，所以真切换要人批（"list" 只是查看）。
  // 通过档不弹；自动审核档也不送审：给自己加工具不由审核模型代批。
  const switchModeGate = async (
    input: Record<string, unknown>,
  ): Promise<ToolCallEventResult | undefined> => {
    if (deps.tier() === "full") return;
    const want = String(input.mode ?? "").trim();
    if (want === "" || want.toLowerCase() === "list") return;
    if (flatPolicy("switch_mode") === "allow") return;
    const leaving = want.toLowerCase() === "none";
    const summary = clip(leaving ? "退出当前模式" : `切换到模式「${want}」`);
    const r = await deps.ask({
      source: "approval",
      input: "text",
      title: "允许切换工作模式？",
      body: `${summary}\n\n模式会改变提示词与可用工具${leaving ? "；退出后被该模式限制的工具会恢复" : ""}。`,
      options: [
        { id: "allow", label: "仅此次通过" },
        { id: "deny", label: "拒绝" },
      ],
      detail: { tool: "switch_mode", summary },
    });
    if (r.outcome === "timeout") {
      note("system", "deny", "timeout", "switch_mode", summary);
      return {
        block: true,
        reason: "The approval timed out, so it was refused",
      };
    }
    if (r.outcome === "cancelled") {
      note("system", "deny", "cancelled", "switch_mode", summary);
      return {
        block: true,
        reason: "The approval was cancelled, so it was refused",
      };
    }
    if (r.optionId === "allow") {
      note("user", "allow", "user", "switch_mode", summary);
      return;
    }
    note("user", "deny", "user", "switch_mode", summary);
    return {
      block: true,
      reason: withUserNote("The user denied the mode switch", r),
    };
  };
  // workflow_run：一次运行可能启动几十到上千个模型会话，数量由脚本决定、事前估不出来，
  // 所以每次运行前让人看到脚本再批。通过档不弹；自动审核档也不送审：开销大小不由审核模型代判。
  // 命名流程（workflow.md §6）在弹窗前就把 name 解析成脚本与填好默认值的 args，并把 event.input
  // 改写成等价形式：弹窗里的文本与 execute 拿到的文本是同一份（文件只读一次）。
  const workflowGate = async (
    input: Record<string, unknown>,
  ): Promise<ToolCallEventResult | undefined> => {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    let layer = "";
    if (name !== "") {
      if (input.script !== undefined) {
        const why =
          "workflow_run takes either name or script, not both. Pass name for a saved workflow, or script for a new one.";
        note("system", "deny", "error", "workflow_run", name, why);
        return { block: true, reason: why };
      }
      const resolved = deps.namedWorkflows
        ? await deps.namedWorkflows.resolveRun(name, input.args)
        : {
            ok: false as const,
            error: "Named workflows are not available in this session.",
          };
      if (!resolved.ok) {
        note("system", "deny", "error", "workflow_run", name, "解析失败");
        return { block: true, reason: resolved.error };
      }
      layer = resolved.layer;
      input.script = resolved.script;
      if (resolved.args === undefined) delete input.args;
      else input.args = resolved.args;
      // 标签缺省取名称：解析后 name 就没了，任务清单要靠它认出这次运行
      if (typeof input.label !== "string" || input.label.trim() === "")
        input.label = name;
      delete input.name;
    } else if (input.script === undefined) {
      const why =
        "workflow_run needs either name (a saved workflow: see workflow_list) or script.";
      note("system", "deny", "error", "workflow_run", "", why);
      return { block: true, reason: why };
    }
    if (deps.tier() === "full" || flatPolicy("workflow_run") === "allow")
      return;
    const script = String(input.script ?? "");
    const summary = clip(script);
    const args = input.args;
    const argsJson = args === undefined ? "" : (JSON.stringify(args) ?? "");
    // summary 是给用户看的完整内容：脚本后面接 args，两段都看不全就不让批。
    const full =
      argsJson === "" ? script : `${script}\n\n--- args ---\n${argsJson}`;
    if (deps.unattended)
      return denyUnattended(
        "workflow_run",
        summary,
        "running a workflow needs a human approval",
      );
    if (full.length > DETAIL_STRING_MAX) {
      note(
        "system",
        "deny",
        "error",
        "workflow_run",
        summary,
        "脚本过长，无法完整展示",
      );
      return {
        block: true,
        reason: `The script is too long to be shown for approval in full: a script only orchestrates, so write bulk data into files and pass their paths in args (the display limit is ${DETAIL_STRING_MAX} characters).`,
      };
    }
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const shownArgs =
      argsJson.length > SUMMARY_MAX
        ? `${argsJson.slice(0, SUMMARY_MAX)}… (truncated; the full content is below)`
        : argsJson;
    const facts = [
      ...(name === "" ? [] : [`Named workflow: ${name} (${layer})`]),
      ...(label === "" || label === name ? [] : [`Label: ${label}`]),
      ...(typeof input.concurrency === "number"
        ? [`Concurrency: ${input.concurrency}`]
        : []),
      ...(argsJson === "" ? [] : [`args: ${shownArgs}`]),
    ];
    const noteAbout =
      "Every agent() call is a full model session; how many there are is decided by the script.";
    const r = await deps.ask({
      source: "approval",
      input: "text",
      title: "允许运行工作流？",
      body:
        facts.length === 0 ? noteAbout : `${facts.join("\n")}\n\n${noteAbout}`,
      options: [
        { id: "allow", label: "仅此次通过" },
        { id: "deny", label: "拒绝" },
      ],
      detail: { tool: "workflow_run", summary: full },
    });
    if (r.outcome === "timeout") {
      note("system", "deny", "timeout", "workflow_run", summary);
      return {
        block: true,
        reason: "The approval timed out, so it was refused",
      };
    }
    if (r.outcome === "cancelled") {
      note("system", "deny", "cancelled", "workflow_run", summary);
      return {
        block: true,
        reason: "The approval was cancelled, so it was refused",
      };
    }
    if (r.optionId === "allow") {
      note("user", "allow", "user", "workflow_run", summary);
      return;
    }
    note("user", "deny", "user", "workflow_run", summary);
    return {
      block: true,
      reason: withUserNote(
        "The user denied this run. Do not retry it unchanged: first confirm the scope the user wants, or take another approach.",
        r,
      ),
    };
  };
  // 画布文件夹的写保护：write / edit 的目标落在它归属目录的 `.canvas/`（含目录本身）就拦，
  // 读不拦。任何档位都拦，所以不能放进 decide（full 档在那里直接放行）。
  const canvasGuard = async (
    e: ToolCallEvent,
    located: Located,
  ): Promise<ToolCallEventResult | undefined> => {
    const pm = pathOf(located.env);
    const target = pm.resolve(located.ctx.where.cwd, located.path);
    if (!isInside(pm.join(located.ctx.where.cwd, CANVAS_DIR), target, pm))
      return;
    note(
      "system",
      "deny",
      "rule",
      e.toolName,
      clip(located.shown),
      CANVAS_GUARDED,
    );
    return { block: true, reason: CANVAS_GUARDED };
  };
  return (pi) => {
    // 裁决本体。ref 收集本次调用用到的变量；done 表示 expired/denied 已经记过。
    const gate = async (
      e: ToolCallEvent,
      ref: {
        uses: { meta: VariableMeta }[];
        done: boolean;
        line: string;
        at: { directoryId: string; hostId: string } | null;
      },
    ): Promise<ToolCallEventResult | undefined> => {
      try {
        const input = e.input as Record<string, unknown>;
        const isCommand = COMMAND_TOOLS.has(e.toolName);
        const host = strOr(input.host);
        // 命令类工具的目标目录（bash 的 host 只选目录）：解析失败（裸主机、不在清单里的目录、
        // 环境不可用）与文件工具一样，把英文原因直接给模型，不弹审批。
        let cmd: { ctx: DirectoryCtx; line: string } | null = null;
        if (isCommand) {
          try {
            cmd = {
              ctx: await deps.directoryCtx(host),
              line: typeof input.command === "string" ? input.command : "",
            };
          } catch (err) {
            const why = err instanceof Error ? err.message : String(err);
            note(
              "system",
              "deny",
              "rule",
              e.toolName,
              clip(
                [host, strOr(input.command)]
                  .filter((x) => x !== undefined)
                  .join(" "),
              ),
              why,
            );
            return { block: true, reason: why };
          }
        }
        // 文件类工具的目标地址：六个文件工具按 path，传输工具的两端在 transferGate 里各自解析。
        // 解析失败（未知主机、裸绝对路径、主机不可用等）直接把英文原因给模型，不弹审批。
        let located: Located | null = null;
        if (READ_TOOLS.has(e.toolName) || WRITE_TOOLS.has(e.toolName)) {
          try {
            located = await deps.locate(
              host,
              typeof input.path === "string" ? input.path : undefined,
            );
          } catch (err) {
            const why = err instanceof Error ? err.message : String(err);
            note(
              "system",
              "deny",
              "rule",
              e.toolName,
              clip(
                [host, strOr(input.path)]
                  .filter((x) => x !== undefined)
                  .join(" "),
              ),
              why,
            );
            return { block: true, reason: why };
          }
        }
        // 隐私变量引用与审计都落在调用实际碰的目录与环境上，不取会话当前的。
        const refAt = cmd
          ? { directoryId: cmd.ctx.id, hostId: cmd.ctx.where.env.id }
          : located
            ? { directoryId: located.ctx.id, hostId: located.ctx.where.env.id }
            : null;
        ref.at = refAt;
        const envIdOf = refAt?.hostId;
        // ysHome 的真实路径与 ys 的读写判定都在 full 档放行之前（不看档位）
        if (located !== null) {
          const blocked =
            (await homeDenied(located, e.toolName)) ??
            (await ysGate(
              located,
              e.toolName,
              WRITE_TOOLS.has(e.toolName) ? "write" : "read",
            ));
          if (blocked) return blocked;
        }
        if (WRITE_TOOLS.has(e.toolName) && located !== null) {
          // 虚拟主机的写护栏：ys 按子树要授权、协作区按子树判，都是任何档位都拦，
          // 所以不能等 decide（full 档在下面直接放行）。
          if (located.env.kind === "virtual") {
            const reason = await virtualWriteDenied(located, e.toolName);
            if (reason !== null) return reason;
          }
          const blocked = await canvasGuard(e, located);
          if (blocked) return blocked;
        }
        if (e.toolName === "switch_mode") return await switchModeGate(input);
        if (e.toolName === "workflow_run") return await workflowGate(input);
        if (SELF_GATED.has(e.toolName)) return;
        if (deps.unattended && DIRECTORY_TOOLS.has(e.toolName)) return;
        // 传输两端各有自己的 directory，档位与规则都不取会话当前的，不走下面的单端流程。
        if (e.toolName === TRANSFER_TOOL) return await transferGate(input);
        // MCP 工具按服务一档，不分 cwd 内外；「放行」不再弹窗。
        const mcpTier = deps.mcpApproval?.(e.toolName) ?? null;
        if (mcpTier === "allow") return;
        // 单开关工具「放行」：不弹窗，不看 cwd。
        if (flatPolicy(e.toolName) === "allow") return;
        const line = cmd?.line ?? "";
        if (deps.unattended && cmd) {
          const state = deps.sudo
            ? await probeCommandLine(
                probeOf(deps.sudo, cmd.ctx),
                line,
                cmd.ctx.where.cwd,
              )
            : "unknown";
          const r = await isInteractive(line, state);
          if (r.interactive)
            return denyUnattended(
              e.toolName,
              clip(line),
              r.reason,
              cmd.ctx.where.env.id,
            );
        }
        // 引用分析（S4b）：过期与策略禁止在这里直接拦截；其余 ok/dropped 由外层按最终裁决落记录。
        const vars = deps.variables?.() ?? [];
        const uses = isCommand ? await variableUses(line, vars) : [];
        ref.uses = uses;
        ref.line = line;
        // 未登记的 `{{@x}}` 只留一条 unknown，命令照常走（Handlebars 等模板里的字面量不能被拦）。
        if (isCommand) {
          const known = new Set(vars.map((v) => v.name));
          for (const name of bracedNames(line))
            if (!known.has(name) && refAt)
              recordRef(e.toolCallId, name, "unknown", line, refAt);
        }
        const now = Date.now();
        const expiredUses = uses.filter((u) => isExpired(u.meta, now));
        if (expiredUses.length > 0) {
          for (const u of expiredUses)
            if (refAt)
              recordRef(e.toolCallId, u.meta.name, "expired", line, refAt);
          ref.done = true;
          const names = expiredUses.map((u) => {
            const at = expiresAt(u.meta);
            return `{{@${u.meta.name}}} (${at ? new Date(at).toISOString().split("T")[0] : ""})`;
          });
          return {
            block: true,
            reason: `These private variables have expired: ${names.join(", ")}`,
          };
        }
        const denied = uses.filter((u) => u.meta.policy === "deny");
        if (denied.length > 0) {
          for (const u of denied)
            if (refAt)
              recordRef(e.toolCallId, u.meta.name, "denied", line, refAt);
          ref.done = true;
          return {
            block: true,
            reason: `These private variables are disabled by policy: ${denied.map((u) => `{{@${u.meta.name}}}`).join(", ")}`,
          };
        }
        const rootShell = isCommand && (await isRootShell(line));
        const sudoUsed = isCommand && (await mentionsSudo(line));
        const policy = deps.toolPolicy?.(e.toolName) ?? undefined;
        // 目录的档位：命令类取命令实际所在目录的，文件类取目标地址归属目录的（与后面 decide 同一个）。
        const tierOf = cmd?.ctx.tier ?? located?.ctx.tier ?? deps.tier();
        // 完全允许档只在用了变量、开 root shell、用了 sudo（要探测密码）时才继续往下判（ADR-0007）。
        if (tierOf === "full" && uses.length === 0 && !rootShell && !sudoUsed)
          return;
        const problems = uses.filter((u) => u.problem);
        // 策略「自动放行」且用法在范围内的变量，不再额外加严：既不拉低档位，也不取消只读白名单。
        // 界面新建的变量档位固定是 rules，不这样的话「自动放行」在任何档位下都还是要弹审批。
        // 超出范围的用法不在这里管：后面 problems 会强制交人工。
        const gating = uses.filter((u) => u.meta.policy !== "allow");
        // 生效的档位：目录与仍有约束的变量取最严的一档。
        const tier = effectiveTier(tierOf, gating);
        let d: ReturnType<typeof decide>;
        let summary: string;
        let full: string;
        let sudoNote = "";
        let homeNote = "";
        // 命令类：审核方给出前缀建议后，按它重算「记住」的规则；脚本文件交给审核方看。
        let rememberWith: ((suggested: unknown) => RememberRule | null) | null =
          null;
        let scripts: ScriptRef[] = [];
        if (located) {
          // 文件类工具：按目标地址的归属目录判，规则与「记住」都落在那个目录上。
          const access: Access = WRITE_TOOLS.has(e.toolName) ? "write" : "read";
          const selectors = selectorsOf(e.toolName, input);
          summary = clip(located.shown);
          full = located.shown;
          const j = await judgeTarget(access, located, policy, {
            selectors,
            scanTree:
              (e.toolName === "grep" || e.toolName === "find") &&
              selectors.length === 0,
            ...(deps.collab ? { collabAllows: deps.collab.allows } : {}),
          });
          if (j.d.verdict === "deny") {
            note(
              "system",
              "deny",
              "rule",
              e.toolName,
              summary,
              j.d.reason,
              located.ctx.where.env.id,
            );
            return { block: true, reason: j.d.reason };
          }
          d = j.d;
        } else if (cmd) {
          // 命令类工具：按命令实际所在的目录判（bash 的 host 只选目录），规则与「记住」都落在那个目录上。
          const ctx = cmd.ctx;
          const wenv = ctx.where.env as ExecEnv;
          const skillsDir = (await deps.skillScripts?.dir(wenv)) ?? null;
          const r = await classifyCommand(input, ctx.where, {
            usesVars: gating.length > 0,
            rootShell,
            home: ctx.where.env.id === LOCAL_ENV_ID ? home : null,
            vars: {
              ...(skillsDir === null ? {} : { YS_SKILLS: skillsDir }),
              ...(wenv.id === LOCAL_ENV_ID && deps.ysHome
                ? { YS_HOME: deps.ysHome }
                : {}),
            },
            skillScript: async (abs, sha256) =>
              (await deps.skillScripts?.trusts(wenv, abs, sha256)) ?? false,
          });
          summary = r.summary;
          full = r.full;
          d = decide(r.action, {
            tier,
            cwd: ctx.where.cwd,
            pathRules: ctx.rules.path,
            commandRules: ctx.rules.command,
            pm: pathOf(ctx.where.env),
            ...(policy ? { policy } : {}),
          });
          scripts = r.scripts;
          if (r.action.protectedHit)
            homeNote =
              "This command changes Yuanshu's own configuration directory (outside the skills directory): only the user can approve it, it cannot be remembered, and it is not sent to the reviewer.";
          rememberWith = (suggested) =>
            commandRemember(r.action, ctx.rules.command, suggested);
        } else {
          // 未知工具（自定义/MCP）视为规则外，不可记住；无能力信息，auto 档也只交人工。
          summary = clip(JSON.stringify(input));
          full = JSON.stringify(input);
          d = { verdict: "ask", remember: null, reviewable: false };
        }
        // 超出适用范围的变量用法、以及策略为 ask 的变量，一律交人工，已记住的规则也不放行。
        if (problems.length > 0 || uses.some((u) => u.meta.policy === "ask"))
          d = { verdict: "ask", remember: null, reviewable: false };
        if (d.verdict === "allow" && !sudoUsed) return;

        // 需要密码却没按范围提供 sudo 变量：不弹窗，直接告诉模型怎么写（ADR-0054）。
        const supplied = uses.some(
          (u) => u.meta.scopeKind === "sudo" && !u.problem,
        );
        if (cmd && deps.sudo && !supplied && !rootShell) {
          const state = await probeCommandLine(
            probeOf(deps.sudo, cmd.ctx),
            line,
            cmd.ctx.where.cwd,
          );
          if (state === "password") {
            const names = (deps.variables?.() ?? [])
              .filter((v) => v.scopeKind === "sudo")
              .map((v) => `{{@${v.name}}}`);
            if (deps.unattended)
              note(
                "system",
                "deny",
                "unattended",
                e.toolName,
                clip(line),
                "sudo 需要密码",
                cmd.ctx.where.env.id,
              );
            return {
              block: true,
              reason: names.length
                ? `sudo needs a password and this command does not provide one. Available sudo password variables: ${names.join(", ")}. Write it as: printf '%s\\n' ${names[0]} | sudo -S -p '' <command>`
                : "sudo needs a password, but no private variable with sudo scope is registered. Ask the user to register the sudo password in the settings, or configure NOPASSWD for this command.",
            };
          }
          if (state === "nopasswd")
            sudoNote = "sudo works without a password (NOPASSWD).";
        }
        if (d.verdict === "allow") {
          if (cmd) deps.sudo?.invalidate(cmd.ctx.where.env.id);
          return;
        }

        let downgrade = "";
        // 定时运行：申诉（request_permission 包着的内层调用）带着申诉文字送审；只有审核方看过的才能申诉
        const run = deps.run;
        const key = callKey(e.toolName, input);
        const appeal = run?.appealOf(e.parentToolCallId);
        let reviewed = false;
        if (tier === "auto" && d.reviewable && deps.review) {
          const reviewInput = redact(e.toolName, input);
          // 审核方只看得到被截短的输入；命令超出就不让它凭前半段放行。
          if (
            isCommand &&
            JSON.stringify(reviewInput).length > REVIEW_INPUT_MAX
          ) {
            downgrade =
              "The command is too long for the reviewer to see in full, so the decision is yours";
          } else {
            // 同一个调用只能申诉一次
            if (run && appeal && !run.useAppeal(key))
              return {
                block: true,
                reason: scheduledRefusal(
                  "this exact call was already appealed",
                  "appealed",
                ),
              };
            reviewed = true;
            const v = await deps.review({
              tool: e.toolName,
              summary,
              input: reviewInput,
              ...(scripts.length > 0 ? { scripts } : {}),
              ...(deps.unattended ? { unattended: true } : {}),
              ...(appeal ? { appeal } : {}),
            });
            if (v.decision === "allow") {
              note(
                "system",
                "allow",
                "review",
                e.toolName,
                summary,
                undefined,
                envIdOf,
              );
              if (appeal)
                run?.appealEnded(
                  { tool: e.toolName, summary, reason: "" },
                  key,
                  "allowed",
                );
              return;
            }
            if (v.decision === "deny") {
              note(
                "system",
                "deny",
                "review",
                e.toolName,
                summary,
                v.reason,
                envIdOf,
              );
              if (run)
                return refuseScheduled(
                  run,
                  e.toolName,
                  summary,
                  `the reviewer refused: ${v.reason}`,
                  { key, appealed: appeal !== undefined },
                );
              return {
                block: true,
                reason: `The reviewer denied it: ${v.reason}`,
              };
            }
            downgrade = `The reviewer was unsure, so the decision is yours${v.reason ? ` (${v.reason})` : ""}`;
            // 审核方建议的前缀过了校验才用，没过就保留原来的（整段词）。
            if (v.prefix && rememberWith && d.verdict === "ask")
              d = { ...d, remember: rememberWith(v.prefix) ?? d.remember };
          }
        }

        // 弹窗只写变量名与用途类说明，值从不进入这一层。显式点名了目录才写明这次在哪运行。
        const notes = [
          ...(downgrade ? [downgrade] : []),
          ...(cmd && host !== undefined
            ? [`Runs in: ${cmd.ctx.ref} (${cmd.ctx.where.cwd})`]
            : []),
          ...uses.map((u) =>
            u.problem
              ? `Private variable @${u.meta.name} is used outside its allowed scope: ${u.problem}`
              : u.meta.scopeKind === "sudo"
                ? `The private variable @${u.meta.name} will be used as the sudo password, passed to this one command only.`
                : `The private variable @${u.meta.name} will be used, passed to this one command only.`,
          ),
          ...(rootShell
            ? [
                "Warning: this command opens a root shell; in every tier it needs a human approval.",
              ]
            : []),
          ...(sudoNote ? [sudoNote] : []),
          ...(homeNote ? [homeNote] : []),
        ];
        if (deps.unattended)
          return denyUnattended(
            e.toolName,
            summary,
            notes.length
              ? notes.join("; ")
              : "Outside the rules, a human approval is needed",
            envIdOf,
            reviewed ? { key, appealed: appeal !== undefined } : undefined,
          );
        const options = [
          { id: "allow", label: "仅此次通过" },
          { id: "deny", label: "拒绝" },
          ...(d.remember
            ? [{ id: "remember", label: rememberLabel(d.remember) }]
            : []),
        ];
        // 弹窗展示有上限：看不全的内容不让批准，免得用户批准了没看到的部分。
        if (full.length > DETAIL_STRING_MAX) {
          note(
            "system",
            "deny",
            "error",
            e.toolName,
            summary,
            "输入过长，无法完整展示",
            envIdOf,
          );
          return {
            block: true,
            reason: `The input is longer than ${DETAIL_STRING_MAX} characters, so it cannot be shown to the user in full for approval. Split it into several shorter calls, or write the content into a script file first and run that.`,
          };
        }
        const r = await deps.ask({
          source: "approval",
          input: "text",
          title: `允许执行 ${e.toolName}？`,
          body: notes.length ? `${notes.join("\n")}\n\n${summary}` : summary,
          options,
          detail: { tool: e.toolName, summary: full },
        });
        if (r.outcome === "timeout") {
          note(
            "system",
            "deny",
            "timeout",
            e.toolName,
            summary,
            undefined,
            envIdOf,
          );
          return {
            block: true,
            reason: "The approval timed out, so it was refused",
          };
        }
        if (r.outcome === "cancelled") {
          note(
            "system",
            "deny",
            "cancelled",
            e.toolName,
            summary,
            undefined,
            envIdOf,
          );
          return {
            block: true,
            reason: "The approval was cancelled, so it was refused",
          };
        }
        // 「记住」落在目标目录上：命令记在它执行的那个目录，文件记在归属目录。
        const ruleCtx = cmd?.ctx ?? located?.ctx ?? null;
        if (r.optionId === "remember" && d.remember && ruleCtx) {
          ruleCtx.addRule(d.remember);
          note(
            "user",
            "remember",
            "user",
            e.toolName,
            summary,
            undefined,
            envIdOf,
          );
        } else if (r.optionId === "allow") {
          note(
            "user",
            "allow",
            "user",
            e.toolName,
            summary,
            undefined,
            envIdOf,
          );
        } else {
          note("user", "deny", "user", e.toolName, summary, undefined, envIdOf);
          return {
            block: true,
            reason: withUserNote("The user denied this action", r),
          };
        }
        // 批准的 sudo 命令可能改了 sudoers：丢掉那个环境的探测缓存。
        if (cmd && deps.sudo && (await mentionsSudo(line)))
          deps.sudo.invalidate(cmd.ctx.where.env.id);
      } catch {
        note("system", "deny", "error", e.toolName, "");
        return {
          block: true,
          reason: "The permission check failed, so the action was refused",
        };
      }
    };
    pi.on("tool_call", async (e) => {
      const ref = {
        uses: [] as { meta: VariableMeta }[],
        done: false,
        line: "",
        at: null as { directoryId: string; hostId: string } | null,
      };
      const res = await gate(e, ref);
      // 放行 = ok；被拦（拒绝、超时、取消、审核否决等）= dropped。过期与策略禁止已在 gate 内记过。
      const at = ref.at;
      if (!ref.done && at)
        for (const u of ref.uses)
          recordRef(
            e.toolCallId,
            u.meta.name,
            res?.block ? "dropped" : "ok",
            ref.line,
            at,
          );
      return res;
    });
  };
}
