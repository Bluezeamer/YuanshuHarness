// 中文友好的强调解析。渲染端用 remark-cjk-friendly（micromark-extension-cjk-friendly），lezer 默认按严格 CommonMark，
// `**注意：**正文`、`**「你好」**世界`、`*「强调」*字` 在编辑器里认不出来。这里把它判断「一串 * / _ 能不能开启、结束强调」的规则搬过来，
// 替换 lezer 自带的 Emphasis 解析；强调的配对与嵌套仍由 lezer 完成。规则出处：micromark-extension-cjk-friendly 的 attention.ts。
import { InlineContext, type MarkdownConfig } from "@lezer/markdown";
import {
  classifyCharacter,
  classifyPrecedingCharacter,
  isCjk,
  isCjkOrIvs,
  isNonCjkPunctuation,
  isSpaceOrPunctuation,
  isUnicodeWhitespace,
} from "micromark-extension-cjk-friendly-util";

const ASTERISK = 42;
const UNDERSCORE = 95;
const TILDE = 126; // 删除线也是 attention 标记

/** 一串标记前后的字符（码点；文档边界 / 换行外是 null） */
export interface Around {
  before: number | null;
  twoBefore: number | null;
  after: number | null;
}

/** 一串 `*` / `_` 能不能开启、结束强调（纯函数，便于单测） */
export function flanking(
  marker: number,
  { before, twoBefore, after }: Around,
): { open: boolean; close: boolean } {
  const beforeClass = classifyCharacter(before);
  const beforePrimary = classifyPrecedingCharacter(
    beforeClass,
    () => twoBefore,
    before,
  );
  const afterClass = classifyCharacter(after);
  const beforeNonCjkPunct = isNonCjkPunctuation(beforePrimary);
  const beforeCore = before === ASTERISK || before === UNDERSCORE;
  const beforeSpaceOrPunct =
    beforeNonCjkPunct || isUnicodeWhitespace(beforePrimary) || beforeCore;
  const afterNonCjkPunct = isNonCjkPunctuation(afterClass);
  const afterCore = after === ASTERISK || after === UNDERSCORE;
  const afterSpaceOrPunct =
    afterNonCjkPunct || isUnicodeWhitespace(afterClass) || afterCore;
  const open =
    !afterSpaceOrPunct ||
    (afterNonCjkPunct && (beforeSpaceOrPunct || isCjkOrIvs(beforePrimary))) ||
    after === TILDE;
  const close =
    !beforeSpaceOrPunct ||
    (beforeNonCjkPunct && (afterSpaceOrPunct || isCjk(afterClass))) ||
    before === TILDE;
  return marker === ASTERISK
    ? { open, close }
    : {
        open: open && (isSpaceOrPunctuation(beforePrimary) || !close),
        close: close && (isSpaceOrPunctuation(afterClass) || !open),
      };
}

const lastCodePoint = (s: string): number | null => {
  const cp = [...s].at(-1)?.codePointAt(0);
  return cp ?? null;
};

export const cjkEmphasis: MarkdownConfig = {
  remove: ["Emphasis"],
  parseInline: [
    {
      name: "Emphasis",
      parse(cx, next, start) {
        if (next !== ASTERISK && next !== UNDERSCORE) return -1;
        let end = start + 1;
        while (cx.char(end) === next) end++;
        // 取前两个字符时别越过这一段文本的开头（slice 的负下标会从尾部算）
        const lo = Math.max(start - 4, cx.offset);
        const prefix = cx.slice(lo, start);
        const before = lastCodePoint(prefix);
        const twoBefore = lastCodePoint(
          prefix.slice(0, prefix.length - (before && before > 0xffff ? 2 : 1)),
        );
        const after = cx.slice(end, end + 2).codePointAt(0) ?? null;
        const { open, close } = flanking(next, { before, twoBefore, after });
        return cx.addDelimiter(
          next === UNDERSCORE
            ? InlineContext.emphasisUnderscore
            : InlineContext.emphasisAsterisk,
          start,
          end,
          open,
          close,
        );
      },
    },
  ],
};
