// IM 的命令解析（设计见 docs/model/im.md §6）：无状态、不认识平台，网关拿到结果再决定做什么。

export const IM_COMMANDS = [
  "pair",
  "help",
  "new",
  "list",
  "switch",
  "ws",
  "stop",
  "approve",
  "deny",
] as const;

export type ImCommandName = (typeof IM_COMMANDS)[number];

export interface ParsedCommand {
  name: ImCommandName;
  args: string;
}

const KNOWN = new Set<string>(IM_COMMANDS);

// 别名：/s 就是 /switch
const ALIASES: Record<string, ImCommandName> = { s: "switch" };

// 半角斜杠与全角斜杠（中文输入法下常见）
const SLASHES = new Set(["/", "／"]);

/**
 * 以 / 开头（也接受全角 ／）且首词（大小写不敏感）是已知命令才算命令；`s` 是 `switch` 的别名。
 * 未知的 /xxx 返回 null（网关会把它当普通文字交给 agent）。首词后面必须是空白或结尾，`/newfoo` 不是 `/new`。
 */
export function parseCommand(text: string): ParsedCommand | null {
  const body = text.trim();
  const head = body.charAt(0);
  if (!SLASHES.has(head)) return null;
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(body.slice(head.length));
  const word = (m?.[1] ?? "").toLowerCase();
  const name = ALIASES[word] ?? word;
  if (!KNOWN.has(name)) return null;
  return { name: name as ImCommandName, args: (m?.[2] ?? "").trim() };
}
