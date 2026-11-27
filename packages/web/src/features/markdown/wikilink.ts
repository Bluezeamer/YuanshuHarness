// `[[目标]]`、`[[目标|别名]]`、`[[目标#标题|别名]]` 的写法（笔记里的 wikilink，见 canvas.md §10）。
// 渲染端（workspace/tabs/preview/wikilinks.ts 把它换成普通链接）与编辑器的解析（live/syntax.ts）共用这一份，别各写一条。
// 捕获组：1 目标，2 别名；`#标题` 部分不捕获。
export const WIKILINK_SOURCE = String.raw`\[\[([^[\]\n|#]+)(?:#[^[\]\n|]*)?(?:\|([^[\]\n]*))?\]\]`;
