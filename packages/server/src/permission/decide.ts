// 权限判定：纯函数（ADR-0030 判定顺序）。路径已解析、命令已解析、规则与档位由调用方传入。
import type { PlatformPath } from "node:path";
import { type CommandRule, ruleMatches } from "./command-rules.js";
import {
  isInside,
  isSensitive,
  isSensitiveSelector,
  selectorEscapes,
} from "./paths.js";
import { derivePrefix } from "./prefix.js";
import type { Tier } from "./tier.js";
import {
  DEFAULT_COMMAND_POLICY,
  DEFAULT_PATH_POLICY,
  type ToolPolicy,
} from "./tool-matrix.js";

export type Access = "read" | "write";

/** 命令的一段（&& || ; | 切开）：规则按段匹配，全部段都放行才放行。 */
export interface CommandSegmentInfo {
  /** 这一段的词；脚本词已换成解析后的绝对路径。 */
  words: string[];
  /** 这一段免审批：属于只读白名单，路径操作数都在 cwd 内，且没用隐私变量。 */
  readOnly: boolean;
  /** 这一段运行一个脚本文件：脚本词的下标与内容哈希（规则钉住它）。 */
  script?: { at: number; sha256: string };
  /** 这个脚本是已安装的全局技能自带的（在清单里、内容与库里一致、技能的 scripts 档位是放行）：免审批（permission-rules.md §7）。 */
  skillScript?: boolean;
}

export type Action =
  // dir：记住时用的目录（文件取父目录，目录取自身），由调用方按文件系统算好。
  | {
      kind: "path";
      access: Access;
      targets: { path: string; dir: string }[];
      /** grep 的 glob、find 的 pattern：决定实际读哪些文件，同样要过敏感与 cwd 边界。 */
      selectors?: string[];
    }
  | {
      kind: "command";
      /** 原命令行（用于摘要）。 */
      line: string;
      /** 命令里所有词，用于敏感词检测。 */
      words: string[];
      /** 路径操作数解析符号链接后的真实路径：原词看不出 `public -> .env` 这类链接。 */
      resolved: string[];
      /** 含无法分析的 shell 包装（嵌套、标准输入、读不到的脚本等）：只交人工、不可记住。 */
      opaque: boolean;
      /** 命令的各段；无法解析（重定向、子 shell、替换等）为 null，此时规则都不适用。 */
      segments: CommandSegmentInfo[] | null;
      /** 有资格吃工具矩阵的「放行」（可解析、每段首词不在 NO_REMEMBER_FIRST、不含 sudo）。 */
      eligible: boolean;
      /** 含 sudo（不交审核模型）。 */
      sudo: boolean;
      /** 直接开 root shell（su、sudo -s、sudo bash）：任何档位都人工审批、不可记住（ADR-0007）。 */
      rootShell?: boolean;
      /** 路径操作数都在 cwd 内（决定走矩阵的哪一列）；缺省按 cwd 内。 */
      inside?: boolean;
      /** 非只读的命令碰到了本机 ysHome 里受保护的路径（skills/ 之外）：只交人工、不可记住（ys-home.md §3）。 */
      protectedHit?: boolean;
    };

export interface Ctx {
  tier: Tier;
  cwd: string;
  pathRules: { access: Access; value: string }[];
  commandRules: readonly CommandRule[];
  /** 路径方言：ssh 环境为 posix；缺省按本机平台。 */
  pm?: PlatformPath;
  /** 该工具的出厂规则矩阵（当前生效值）；缺省文件类内放行外审批、命令类内外审批。 */
  policy?: ToolPolicy;
}

export type RememberRule =
  | { kind: "path"; access: Access; value: string }
  | { kind: "command"; access: null; rule: CommandRule };

export type Decision =
  | { verdict: "allow" }
  | {
      verdict: "ask";
      /** 可记住时给出要写入的规则。 */
      remember: RememberRule | null;
      /** 可交审核模型（敏感路径、sudo 类不可）。 */
      reviewable: boolean;
    };

/** 目标已有的规则目录是否覆盖它：读规则只放行读，写规则放行读写。 */
function covered(ctx: Ctx, access: Access, t: string): boolean {
  return ctx.pathRules.some(
    (r) =>
      (r.access === "write" || access === "read") &&
      isInside(r.value, t, ctx.pm),
  );
}

/** 这一段已经放行：只读白名单、受信的技能脚本，或某条规则覆盖它（脚本段要求规则覆盖到脚本词，脚本规则还要哈希相等）。 */
function segmentAllowed(
  seg: CommandSegmentInfo,
  rules: readonly CommandRule[],
): boolean {
  if (seg.readOnly || seg.skillScript) return true;
  const script = seg.script ?? null;
  return rules.some(
    (r) =>
      (r.sha256 !== undefined || !script || r.prefix.length > script.at) &&
      ruleMatches(r, seg.words, script),
  );
}

/**
 * 命令「通过并记住」要写的规则：前缀来自审核模型的建议或整段词（permission/prefix.ts 的四道闸），
 * 含 sudo、无法解析、推导不出安全前缀时为 null。要问的段里有脚本，规则同时钉住脚本内容哈希。
 */
export function commandRemember(
  action: Extract<Action, { kind: "command" }>,
  rules: readonly CommandRule[],
  suggested?: unknown,
): RememberRule | null {
  const segs = action.segments;
  if (action.sudo || segs === null) return null;
  const open = (i: number) =>
    !segmentAllowed(segs[i] as CommandSegmentInfo, rules);
  const prefix = derivePrefix({
    segments: segs.map((s) => ({
      words: s.words,
      ...(s.script ? { scriptAt: s.script.at } : {}),
    })),
    suggested,
    allowed: (_seg, i) => !open(i),
  });
  if (prefix === null) return null;
  // 前缀要覆盖到每个要问的脚本段的脚本词，所以这些段运行的是同一个文件、哈希相同。
  const sha256 = segs.find((s, i) => open(i) && s.script)?.script?.sha256;
  return {
    kind: "command",
    access: null,
    rule: { prefix, ...(sha256 === undefined ? {} : { sha256 }) },
  };
}

export function decide(action: Action, ctx: Ctx): Decision {
  const ask = (
    remember: RememberRule | null,
    reviewable: boolean,
  ): Decision => ({
    verdict: "ask",
    remember,
    reviewable,
  });
  const policy =
    ctx.policy ??
    (action.kind === "path" ? DEFAULT_PATH_POLICY : DEFAULT_COMMAND_POLICY);

  if (action.kind === "command" && action.rootShell) return ask(null, false);
  if (ctx.tier === "full") return { verdict: "allow" };

  if (action.kind === "path") {
    if (
      action.targets.some((t) => isSensitive(t.path)) ||
      action.selectors?.some(isSensitiveSelector)
    )
      return ask(null, false);
    // 选择器指向 cwd 外：无法落成一个目录，按规则外处理且不可记住
    if (action.selectors?.some(selectorEscapes) && policy.outside !== "allow")
      return ask(null, true);
    // 矩阵「放行」的一侧不需要规则；「审批」的一侧要靠记住的规则覆盖。
    const open = action.targets.filter((t) => {
      const side = isInside(ctx.cwd, t.path, ctx.pm) ? "inside" : "outside";
      return policy[side] === "ask" && !covered(ctx, action.access, t.path);
    });
    const first = open[0];
    if (!first) return { verdict: "allow" };
    return ask({ kind: "path", access: action.access, value: first.dir }, true);
  }

  // 命令：敏感词、受保护的路径与解析后的真实路径先于一切（含只读白名单与已记住规则）。
  if (
    action.opaque ||
    action.protectedHit ||
    action.words.some(isSensitive) ||
    action.resolved.some(isSensitive)
  )
    return ask(null, false);
  const segs = action.segments;
  if (segs?.every((s) => segmentAllowed(s, ctx.commandRules)))
    return { verdict: "allow" };
  // 矩阵「放行」等于永久放行，与「通过并记住」同级：解释器与包装器的前缀、sudo 不吃放行。
  const side = action.inside === false ? "outside" : "inside";
  if (policy[side] === "allow" && segs !== null && action.eligible)
    return { verdict: "allow" };
  return ask(commandRemember(action, ctx.commandRules), !action.sudo);
}
