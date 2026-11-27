// 文档开头的 frontmatter（`---` 到 `---`，SKILL.md、APP.md 这类）。编辑器的解析（live/syntax.ts）、
// 渲染态里折叠成的属性块、只读渲染（MarkdownView）共用这一份：怎么认出来、里面的键值怎么拆。

/** 文档开头的 `---` … `---`（或 `...`）：`---` 后第一行必须有内容（`---` 加空行是分隔线，不是 frontmatter） */
export const FRONTMATTER =
  /^---[ \t]*\n(?!(?:---|\.\.\.)[ \t]*(?:\n|$))(?=\S)(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?=\n|$)/;
/** 只在文档开头这么长的范围里找收尾行 */
export const FRONTMATTER_SCAN = 16384;

export interface Property {
  key: string;
  value: string;
}

const KEY_LINE = /^([^\s#][^:]*?):(?:[ \t]+(.*))?$/;
const unquote = (s: string): string =>
  /^(["']).*\1$/.test(s) ? s.slice(1, -1) : s;

/**
 * 块里的 YAML 拆成「键 / 值」清单：只认顶层的 `key: value`；缩进的续行、多行文字并进上一项的值，
 * 列表项（`- a`）用逗号连起来。不是完整的 YAML 解析，只够把属性摆出来看。
 */
export function parseProperties(block: string): Property[] {
  const lines = block.split("\n").slice(1, -1);
  const out: Array<{
    key: string;
    head: string;
    rest: string[];
    list: boolean;
  }> = [];
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const m = KEY_LINE.exec(line);
    if (m && !/^\s/.test(line)) {
      const head = (m[2] ?? "").trim();
      // `>` `|` 只是多行文字的标记，内容在后面几行
      out.push({
        key: (m[1] ?? "").trim(),
        head: /^[>|][+-]?$/.test(head) ? "" : unquote(head),
        rest: [],
        list: false,
      });
      continue;
    }
    const last = out.at(-1);
    if (!last) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) last.list = true;
    last.rest.push(unquote((item?.[1] ?? line).trim()));
  }
  return out.map(({ key, head, rest, list }) => ({
    key,
    value: [...(head ? [head] : []), ...rest].join(list ? ", " : " "),
  }));
}

/** 文本开头的 frontmatter：`length` 是它占的字符数（到收尾行末尾，不含换行） */
export function frontmatterOf(
  text: string,
): { length: number; properties: Property[] } | null {
  const m = FRONTMATTER.exec(text.slice(0, FRONTMATTER_SCAN));
  if (!m) return null;
  const block = m[0].trimEnd();
  return { length: block.length, properties: parseProperties(block) };
}
