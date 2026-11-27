// 格式快捷键：Ctrl+B 加粗、Ctrl+I 强调、Ctrl+Shift+K 链接（Ctrl+K 是全局的命令面板）。渲染态与源码模式都有。
import {
  EditorSelection,
  type EditorState,
  type SelectionRange,
} from "@codemirror/state";
import type { Command, KeyBinding } from "@codemirror/view";

/** 从 pos 起往一侧数连续的 ch */
const runLength = (
  state: EditorState,
  pos: number,
  dir: 1 | -1,
  ch: string,
) => {
  let n = 0;
  for (;;) {
    const at = dir === 1 ? pos + n : pos - n - 1;
    if (at < 0 || at >= state.doc.length) return n;
    if (state.doc.sliceString(at, at + 1) !== ch) return n;
    n++;
  }
};

/** 标记在这一侧已经「包着」了吗：`*` 是奇数个才算强调（两个是加粗），`**` 要两个以上 */
const wrapped = (mark: string, before: number, after: number) =>
  mark === "*"
    ? before % 2 === 1 && after % 2 === 1
    : before >= mark.length && after >= mark.length;

/** 同方向、新的起止（from、to 是新文档里的位置） */
const sameWay = (r: SelectionRange, from: number, to: number) =>
  r.anchor <= r.head
    ? EditorSelection.range(from, to)
    : EditorSelection.range(to, from);

function toggleRange(state: EditorState, range: SelectionRange, mark: string) {
  const ch = mark.charAt(0);
  const m = mark.length;
  const outer = [
    runLength(state, range.from, -1, ch),
    runLength(state, range.to, 1, ch),
  ] as const;
  if (wrapped(mark, ...outer))
    // 标记在选区外面：去掉
    return {
      changes: [
        { from: range.from - m, to: range.from },
        { from: range.to, to: range.to + m },
      ],
      range: sameWay(range, range.from - m, range.to - m),
    };
  const text = state.sliceDoc(range.from, range.to);
  const inner = [
    text.length - text.replaceAll(ch, "\0").replace(/^\0+/, "").length,
    text.length - text.replaceAll(ch, "\0").replace(/\0+$/, "").length,
  ] as const;
  if (text.length >= 2 * m && wrapped(mark, ...inner))
    // 标记就在选中的文字里：去掉
    return {
      changes: [
        { from: range.from, to: range.from + m },
        { from: range.to - m, to: range.to },
      ],
      range: sameWay(range, range.from, range.to - 2 * m),
    };
  // 包起来；选区仍是原来的文字（空选区落在两个标记中间）
  return {
    changes: [
      { from: range.from, insert: mark },
      { from: range.to, insert: mark },
    ],
    range: sameWay(range, range.from + m, range.to + m),
  };
}

/** 把选区用 mark 包起来 / 去掉的事务 */
export const wrapTransaction = (state: EditorState, mark: string) =>
  state.update(
    state.changeByRange((r) => toggleRange(state, r, mark)),
    {
      userEvent: "input",
    },
  );

export const toggleWrap =
  (mark: string): Command =>
  (view) => {
    view.dispatch(wrapTransaction(view.state, mark));
    return true;
  };

/** 选中的文字变成 `[文字]()`、光标落在括号里；选中的是网址就变成 `[](网址)`、光标落在方括号里；没选就插入 `[]()` */
export const insertLink: Command = (view) => {
  view.dispatch(
    view.state.changeByRange((r) => {
      const text = view.state.sliceDoc(r.from, r.to);
      if (/^https?:\/\/\S+$/.test(text))
        return {
          changes: { from: r.from, to: r.to, insert: `[](${text})` },
          range: EditorSelection.cursor(r.from + 1),
        };
      return {
        changes: { from: r.from, to: r.to, insert: `[${text}]()` },
        range: EditorSelection.cursor(
          text === "" ? r.from + 1 : r.from + text.length + 3,
        ),
      };
    }),
    { userEvent: "input" },
  );
  return true;
};

export const formatKeymap: readonly KeyBinding[] = [
  { key: "Mod-b", run: toggleWrap("**"), preventDefault: true },
  { key: "Mod-i", run: toggleWrap("*"), preventDefault: true },
  { key: "Mod-Shift-k", run: insertLink, preventDefault: true },
];
