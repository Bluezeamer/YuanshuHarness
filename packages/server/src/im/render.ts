// IM 的文本侧（设计见 docs/model/im.md §4、§7、§8）：切分、弹窗的文本形式与答复解析、助手回复里的 file: 引用、
// 发给用户的回复文案。全部无状态、不认识平台与会话池，网关只负责取数据与发出去。

import { parseCommand } from "./commands.js";

// ---- 切分 ----

/** max 小于它就当调用错误：再小的上限切出来没有可读性。 */
const CHUNK_MIN = 20;

// 围栏块的起止行：起行可以带语言标记；收行只能是围栏字符加空白。
const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})\s*$/;

interface Fence {
  ch: string; // 围栏的字符（` 或 ~）
  len: number; // 长度：收行要不少于起行
  marker: string; // 起行原文（含语言标记），重开时照抄
}

const fenceOf = (m: RegExpExecArray): Fence => ({
  ch: m[1]?.[0] ?? "`",
  len: m[1]?.length ?? 3,
  marker: m[0].trim(),
});

/** 这段文本结束时是否还在围栏里：在就返回那个围栏，否则 null。 */
function openFenceOf(text: string): Fence | null {
  let open: Fence | null = null;
  for (const line of text.split("\n")) {
    if (open) {
      const m = CLOSE_FENCE.exec(line);
      if (m && m[1]?.[0] === open.ch && (m[1]?.length ?? 0) >= open.len)
        open = null;
      continue;
    }
    const m = OPEN_FENCE.exec(line);
    if (m) open = fenceOf(m);
  }
  return open;
}

/** 从 limit 往前找断点：空行（段落）→ 换行 → 空白；都没有返回 -1（硬断）。 */
function breakAt(
  body: string,
  limit: number,
): { at: number; skip: number } | -1 {
  const para = body.lastIndexOf("\n\n", limit);
  if (para > 0) return { at: para, skip: 2 };
  const line = body.lastIndexOf("\n", limit);
  if (line > 0) return { at: line, skip: 1 };
  // 空白：从 limit 往回退，别把一个空串当成断点
  for (let i = Math.min(limit, body.length - 1); i > 0; i--)
    if (/\s/.test(body.charAt(i))) return { at: i, skip: 1 };
  return -1;
}

interface Cut {
  piece: string;
  next: string;
  fence: Fence | null; // 这一段结束在哪个围栏里（要补收尾、下一段要重开）
}

/** 补在本段末尾的收尾围栏：只有围栏字符，不带语言标记。 */
const closingOf = (f: Fence): string => `\n${f.ch.repeat(Math.max(3, f.len))}`;

/** 下一段重开同一道围栏：语言标记也占上限，留不够一半给正文就退化成纯围栏字符。 */
function reopenOf(f: Fence, max: number): Fence {
  const room = f.marker.length + closingOf(f).length;
  if (room <= max / 2) return f;
  return { ch: f.ch, len: f.len, marker: f.ch.repeat(Math.max(3, f.len)) };
}

/** 在 body（长度超过 max）上取一段：落在围栏里就为收尾围栏让出位置重切。 */
function cutOnce(body: string, max: number): Cut {
  const cutAt = (limit: number): Cut => {
    const brk = breakAt(body, limit);
    const piece = brk === -1 ? body.slice(0, limit) : body.slice(0, brk.at);
    const next = (
      brk === -1 ? body.slice(limit) : body.slice(brk.at + brk.skip)
    ).replace(/^\s+/, "");
    return { piece, next, fence: openFenceOf(piece) };
  };
  const first = cutAt(max);
  if (first.fence === null) return first;
  // 段末要补收尾围栏，它也算进上限
  const room = max - closingOf(first.fence).length;
  if (room < 1)
    return { piece: body.slice(0, max), next: body.slice(max), fence: null };
  const second = cutAt(room);
  // 只切到围栏起行（后面跟着一行很长）等于没进展，那就硬断到 room
  if (second.piece.trim() === first.fence.marker || second.piece.trim() === "")
    return {
      piece: body.slice(0, room),
      next: body.slice(room).replace(/^\s+/, ""),
      fence: first.fence,
    };
  return second;
}

/**
 * 把 text 切成每段不超过 max 的若干段。优先在空行（段落）处断，其次换行，再其次空白，实在不行硬断。
 * 不切断代码围栏：被迫在围栏内部断开时，前一段末尾补上收尾的 ```，下一段开头重开同样的围栏（含语言标记）。
 * 每段 trim；空文本返回 []。max 小于 20 视为调用错误，直接抛。
 */
export function chunkText(text: string, max: number): string[] {
  if (max < CHUNK_MIN) throw new Error(`chunkText 的上限不能小于 ${CHUNK_MIN}`);
  const out: string[] = [];
  let rest = text.replace(/^\s+/, "");
  // 上一段末尾补了收尾围栏：这一段开头要重开同样的围栏
  let reopened: Fence | null = null;
  while (rest !== "") {
    if (reopened) rest = `${reopened.marker}\n${rest}`;
    const open = openFenceOf(rest);
    // 围栏是我们断出来的才需要补收尾；原文自己没收的围栏不动
    const closing = reopened && open ? closingOf(open) : "";
    // 剩下的（含要补的收尾）都放得下：这就是最后一段
    if (rest.length + closing.length <= max) {
      out.push(`${rest.trim()}${closing}`);
      break;
    }
    const { piece, next, fence } = cutOnce(rest, max);
    const first = piece.trim();
    // 切出来的只有围栏起行（标记把上限吃光了）：这一截不当围栏，硬断保证内容前进
    if (fence !== null && first === fence.marker) {
      out.push(rest.slice(0, max).trim());
      rest = rest.slice(max).replace(/^\s+/, "");
      reopened = null;
      continue;
    }
    out.push(`${first}${fence ? closingOf(fence) : ""}`);
    // 切出来的正好是最后一行：收尾围栏已补上，收工（别再重开一个空围栏）
    if (next === "") break;
    rest = next;
    reopened = fence ? reopenOf(fence, max) : null;
  }
  return out;
}

// ---- 弹窗 ----

// PromptData 的子集（网关传 PromptData 进来即可）；只 import 类型，不碰会话。
export interface ImPrompt {
  promptId: string;
  source: "approval" | "question";
  title: string;
  body?: string;
  options: { id: string; label: string }[];
  detail?: Record<string, unknown>;
  input?: "text" | "rich";
}

export interface PromptView {
  text: string;
  choices: { value: string; label: string }[]; // 渠道 caps.buttons 为真时网关拿它画按钮
  shown: { id: string; label: string }[]; // 实际展示的选项，编号 = 下标 + 1
}

/** detail.summary 在 IM 里只展示这么多码点（它会经过第三方服务器）。 */
export const DETAIL_SHOWN_MAX = 200;

// 审批在 IM 里只答这两个；remember 会生成永久规则，不在聊天里做（docs/model/im.md §7）。
const APPROVAL_OPTIONS = ["allow", "deny"];

const cutCodePoints = (s: string, max: number): string => {
  const cps = Array.from(s);
  return cps.length <= max ? s : `${cps.slice(0, max).join("")}…`;
};

const hasInput = (p: ImPrompt): boolean =>
  p.input === "text" || p.input === "rich";

/** 末行操作提示：有选项、有输入框时的说法不一样。审批总是留着 /approve、/deny 这两个命令。 */
function hintOf(p: ImPrompt, hasChoices: boolean): string {
  if (!hasChoices) return hasInput(p) ? "直接回复文字作答" : "";
  if (p.source === "approval") return "回复编号作答，或 /approve、/deny [理由]";
  return hasInput(p) ? "回复编号，或直接回复文字" : "回复编号作答";
}

/** detail.summary 是字符串就截断后附在正文后面。 */
const summaryOf = (p: ImPrompt): string => {
  const summary = p.detail?.summary;
  return typeof summary === "string" && summary.trim() !== ""
    ? cutCodePoints(summary.trim(), DETAIL_SHOWN_MAX)
    : "";
};

/**
 * 弹窗的文本形式：标题 / 正文 / 摘要 / 编号选项 / 末行操作提示。
 * 审批只展示 allow 与 deny，去掉了 remember 时文末提示去 WebUI；提问的选项原样展示。
 */
export function renderPrompt(p: ImPrompt): PromptView {
  const shown =
    p.source === "approval"
      ? p.options.filter((o) => APPROVAL_OPTIONS.includes(o.id))
      : [...p.options];
  const droppedRemember =
    p.source === "approval" && p.options.some((o) => o.id === "remember");
  const lines = [p.title];
  if (p.body?.trim()) lines.push(p.body.trim());
  const summary = summaryOf(p);
  if (summary !== "") lines.push(summary);
  for (const [i, o] of shown.entries()) lines.push(`${i + 1}. ${o.label}`);
  const hint = hintOf(p, shown.length > 0);
  if (hint !== "") lines.push(hint);
  if (droppedRemember) lines.push("要「通过并记住」请在 WebUI 里处理");
  return {
    text: lines.join("\n"),
    choices: shown.map((o) => ({ value: o.id, label: o.label })),
    shown,
  };
}

export type PromptAnswer =
  | { optionId: string; text?: string }
  | { text: string }
  | "invalid";

/**
 * 把用户的一条回复解析成弹窗答复（raw 是原始文本，网关不用先判命令）：
 * 纯正整数 n 且 1 ≤ n ≤ shown.length 选第 n 个；`/approve` 选 allow，`/deny [理由]` 选 deny 并带理由；
 * 提问有输入框时其余非空文字就是答复；都不是就 "invalid"。数字优先于输入框。
 * 审批不收自由文字（它的输入框只用来给拒绝写理由，纯文字会被当成拒绝），理由走 `/deny 理由`。
 */
export function answerOf(
  p: ImPrompt,
  shown: { id: string; label: string }[],
  raw: string,
): PromptAnswer {
  const text = raw.trim();
  if (/^[0-9]+$/.test(text)) {
    const n = Number(text);
    // 1 ≤ n ≤ 选项数才是编号；0、超范围、负数都往下走
    if (n >= 1 && n <= shown.length) {
      const pick = shown.at(n - 1);
      if (pick) return { optionId: pick.id };
    }
  }
  const cmd = parseCommand(text);
  if (cmd?.name === "approve")
    return shown.some((o) => o.id === "allow")
      ? { optionId: "allow" }
      : "invalid";
  if (cmd?.name === "deny") {
    if (!shown.some((o) => o.id === "deny")) return "invalid";
    return cmd.args === ""
      ? { optionId: "deny" }
      : { optionId: "deny", text: cmd.args };
  }
  if (p.source === "question" && hasInput(p))
    return text === "" ? "invalid" : { text };
  return "invalid";
}

// ---- 助手回复里的 file: 引用 ----

export interface FileRef {
  host?: string;
  path: string;
  relative: boolean;
  label: string;
}

// 与 web 的 features/markdown/imageRef.ts 的 parseImageRef 同语义：
// `file:<主机>:<绝对路径>`、`file://主机/路径`、`file:/路径`（无主机）、裸相对路径；百分号解码失败时原样。
const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

interface ParsedRef {
  host?: string;
  path: string;
  relative: boolean;
}

function parseFileRef(raw: string): ParsedRef | null {
  const src = raw.trim();
  if (src === "") return null;
  if (/^file:\/\//i.test(src)) {
    const rest = src.replace(/^file:\/\//i, "");
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    const host = decode(rest.slice(0, slash));
    return {
      ...(host === "" ? {} : { host }),
      path: decode(rest.slice(slash)),
      relative: false,
    };
  }
  if (/^file:/i.test(src)) {
    const rest = src.replace(/^file:/i, "");
    if (rest.startsWith("/")) return { path: decode(rest), relative: false };
    const colon = rest.indexOf(":");
    if (colon <= 0) return null;
    return {
      host: decode(rest.slice(0, colon)),
      path: decode(rest.slice(colon + 1)),
      relative: false,
    };
  }
  if (src.startsWith("/")) return { path: decode(src), relative: false };
  return { path: decode(src), relative: true };
}

// `![alt](目标)` / `[label](目标)`：目标里的括号按配对到最外层 ) 处理（允许一层嵌套）。
const IMAGE_LINK = /!\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g;
const TEXT_LINK = /(?<!!)\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g;

const isFileTarget = (target: string): boolean => /^file:/i.test(target.trim());

/** 行内代码换成等长空白。 */
function blankInline(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i];
      i++;
      continue;
    }
    let j = i;
    while (line[j] === "`") j++;
    const ticks = line.slice(i, j);
    const end = line.indexOf(ticks, j);
    if (end < 0) {
      out += ticks;
      i = j;
      continue;
    }
    out += " ".repeat(end + ticks.length - i);
    i = end + ticks.length;
  }
  return out;
}

/** 代码围栏块与行内代码换成等长空白：位置不变，里面的链接不会被当成引用。 */
function blankCode(src: string): string {
  const out: string[] = [];
  let fence: Fence | null = null;
  for (const line of src.split("\n")) {
    const blank = line.replace(/[^\s]/g, " ");
    if (fence) {
      out.push(blank);
      const m = CLOSE_FENCE.exec(line);
      if (m && m[1]?.[0] === fence.ch && (m[1]?.length ?? 0) >= fence.len)
        fence = null;
      continue;
    }
    const m = OPEN_FENCE.exec(line);
    if (m) {
      fence = fenceOf(m);
      out.push(blank);
      continue;
    }
    out.push(blankInline(line));
  }
  return out.join("\n");
}

interface RefHit {
  image: boolean; // `![](…)` 还是 `[label](…)`
  start: number; // 原文里的位置（蒙版与原文等长，位置直接可用）
  end: number;
  ref: FileRef;
}

/** 扫出所有 `file:` 引用，按出现位置排序；代码围栏与行内代码里的不算。 */
function scanFileRefs(markdown: string): RefHit[] {
  const masked = blankCode(markdown);
  const hits: RefHit[] = [];
  for (const m of masked.matchAll(IMAGE_LINK)) {
    const target = m[2];
    if (target === undefined || !isFileTarget(target)) continue;
    const parsed = parseFileRef(target);
    if (!parsed) continue;
    hits.push({
      image: true,
      start: m.index,
      end: m.index + m[0].length,
      ref: { ...parsed, label: m[1] ?? "" },
    });
  }
  for (const m of masked.matchAll(TEXT_LINK)) {
    const target = m[2];
    if (target === undefined || !isFileTarget(target)) continue;
    const parsed = parseFileRef(target);
    if (!parsed) continue;
    hits.push({
      image: false,
      start: m.index,
      end: m.index + m[0].length,
      ref: { ...parsed, label: m[1] ?? "" },
    });
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** 文字段的清理：连续 3 个以上换行折成 2 个，去首尾空白。 */
const tidy = (text: string): string => text.replace(/\n{3,}/g, "\n\n").trim();

export type ReplyPiece =
  | { kind: "text"; text: string }
  | { kind: "file"; ref: FileRef };

/**
 * 回复按原顺序拆成「文字段 / 文件」：`![](file:…)` 在它出现的位置拆开；`[label](file:…)` 的 label 留在文字里，
 * 文件放在它所在段落（到下一个空行为止）的末尾。文字段做清理（连续 3 个以上换行折成 2 个、去首尾空白），
 * 清理后为空的文字段丢掉。
 */
export function splitReply(markdown: string): ReplyPiece[] {
  const hits = scanFileRefs(markdown);
  const pieces: ReplyPiece[] = [];
  /** 还没发出去的文字；at 是它在原文里接下去的位置（引用占掉的部分直接跳过）。 */
  let text = "";
  let at = 0;
  /** 攒着等段落结束的 link 文件。 */
  let pending: FileRef[] = [];
  const flush = (body: string): void => {
    const piece = tidy(body);
    if (piece !== "") pieces.push({ kind: "text", text: piece });
    for (const ref of pending) pieces.push({ kind: "file", ref });
    pending = [];
    text = "";
  };
  for (const [i, hit] of hits.entries()) {
    text += markdown.slice(at, hit.start) + (hit.image ? "" : hit.ref.label);
    at = hit.end;
    // image 就地拆开，攒着的 link 文件排在它前面。
    if (hit.image) {
      flush(text);
      pieces.push({ kind: "file", ref: hit.ref });
      continue;
    }
    pending.push(hit.ref);
    const next = hits[i + 1];
    const para = markdown.indexOf("\n\n", at);
    const stop = para < 0 ? markdown.length : para;
    // 这一段还没完（后面还有引用）：等下一处，免得把引用的原文带进文字里。
    if (next !== undefined && next.start < stop) continue;
    text += markdown.slice(at, stop);
    at = stop;
    flush(text);
  }
  const tail = tidy(`${text}${markdown.slice(at)}`);
  if (tail !== "") pieces.push({ kind: "text", text: tail });
  return pieces;
}

/** 末尾这一行里还没写完的引用从哪开始：没有就 -1（写完了的普通链接不扣）。 */
function pendingRefAt(line: string): number {
  // 落单的 `!`（图片标记的前半截）也要扣着，不然它先发出去、引用出现后就会被裁掉。
  const bang = line.endsWith("!") ? line.length - 1 : -1;
  const open = line.lastIndexOf("[");
  if (open < 0) return bang;
  const start = line[open - 1] === "!" ? open - 1 : open;
  const close = line.indexOf("]", open);
  // `]` 是行末也算没写完：后面还可能接 `(`。
  if (close < 0 || line[close + 1] === undefined) return start;
  if (line[close + 1] !== "(") return bang;
  return line.indexOf(")", close + 1) < 0 ? start : bang;
}

/**
 * 流式只能追加，所以流里只送「第一个文件引用之前」的文字，并且引用还没写完（最后一行有未闭合的 `![…](…` / `[…`）
 * 时先把这一截扣着：流里永远不出现引用的原文。
 * 保证：对任意前缀 p，streamablePrefix(p) 是 streamablePrefix(markdown) 的前缀；
 * 并且是 splitReply(markdown) 第一段文字的前缀（第一段是文字时）。
 * done 为真表示这一轮已经写完：没闭合的引用不会再写完了，就是普通文字，不扣（否则它会被当余量拆成下一条消息）。
 */
export function streamablePrefix(markdown: string, done = false): string {
  const first = scanFileRefs(markdown)[0];
  const head = first ? markdown.slice(0, first.start) : markdown;
  if (done) return tidy(head);
  const line = head.lastIndexOf("\n") + 1;
  const pending = pendingRefAt(head.slice(line));
  return tidy(pending < 0 ? head : head.slice(0, line + pending));
}

// ---- 回复文案（中文，面向用户） ----

export function helpText(): string {
  return [
    "可用命令：",
    "/pair <码>  把聊天绑定到一个工作区",
    "/new  在当前工作区新建会话",
    "/list  列出本工作区的会话",
    "/switch <编号>（/s）  切换当前会话",
    "/ws [名字或序号]  列出 / 切换工作区",
    "/stop  停止当前会话的这一轮",
    "/approve [n]、/deny [理由]  作答审批",
    "/help  看这一份说明",
    "直接发消息就是和当前会话对话。",
  ].join("\n");
}

export interface SessionLine {
  no: string | null;
  title: string;
  status: string;
  unreadResult: boolean;
  unreadError: boolean;
}

// 会话列表里的状态写法；idle / archived 之类不写。
const STATUS_TEXT: Record<string, string> = {
  running: "运行中",
  blocked: "等你处理",
};

/** 命令里用的编号：去掉 `#` 与前导 0（`#0042` → `42`）。 */
const commandNo = (no: string): string =>
  no.replace(/^#/, "").replace(/^0+(?=\d)/, "");

export function sessionListText(
  lines: (SessionLine & { current: boolean })[],
): string {
  if (lines.length === 0) return "这个工作区还没有会话，直接发消息就会新建一个";
  return lines
    .map((l) => {
      const marks = [STATUS_TEXT[l.status] ?? ""];
      if (l.unreadResult) marks.push("新结果");
      if (l.unreadError) marks.push("出错");
      const tail = marks.filter((s) => s !== "").join("，");
      const no = l.no === null ? "-" : commandNo(l.no);
      return `${l.current ? "▶ " : ""}${no}  ${l.title}${tail === "" ? "" : `  · ${tail}`}`;
    })
    .join("\n");
}

export interface WorkspaceLine {
  name: string;
  current: boolean;
}

export function workspaceListText(lines: WorkspaceLine[]): string {
  const body = lines.map(
    (l, i) => `${l.current ? "▶ " : ""}${i + 1}. ${l.name}`,
  );
  return [...body, "/ws <序号> 切换"].join("\n");
}

export function noticeLine(
  kind: "blocked" | "done" | "error",
  title: string,
  no: string | null,
): string {
  const what =
    kind === "blocked" ? "在等你处理" : kind === "done" ? "完成了" : "出错了";
  const head = `「${title}」${what}`;
  return no === null ? head : `${head}  →  /switch ${commandNo(no)}`;
}

// 定时任务结果的开头；task_denied / task_paused 的正文就是全部信息，不追加 body。
const TASK_STATE: Record<
  "task_done" | "task_failed" | "task_denied" | "task_paused",
  string
> = {
  task_done: "完成了",
  task_failed: "失败了",
  task_denied: "运行时有操作被拒绝",
  task_paused: "连续失败，已暂停",
};

/**
 * 定时任务结果的一行提示。task_done / task_failed 有 body 时追加「：body」；
 * task_denied / task_paused 的正文已经是完整的一句话，不追加。
 */
export function taskNoticeLine(
  kind: "task_done" | "task_failed" | "task_denied" | "task_paused",
  name: string,
  body: string,
): string {
  const head = `任务「${name}」${TASK_STATE[kind]}`;
  const tail = kind === "task_denied" || kind === "task_paused" ? "" : body;
  return tail.trim() === "" ? head : `${head}：${tail.trim()}`;
}
