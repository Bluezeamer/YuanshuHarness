// 所有 Markdown 渲染共用的 remark 插件：GFM，外加「单个换行就是换行」（Typora 的习惯，不用空一行）、
// 中文友好的强调（`**注意：**正文` 这类标点紧挨汉字的写法）与中文标点处收尾的自动链接。
// 对话、文件预览、笔记、画布卡片都从这里取，别各自再列一份，也别再用 CSS 去补换行。
// 公式（`$..$`、`$$..$$`）的解析在 REMARK_PLUGINS 里，渲染（rehype-katex，按需加载）见 useMath.ts；
// 不渲染公式的地方（用户气泡、画布卡片）用 REMARK_PLAIN，`$` 保持原样。
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCjkLinks } from "./cjkLinks";

export const REMARK_PLAIN = [
  remarkGfm,
  remarkCjkFriendly,
  remarkCjkLinks,
  remarkBreaks,
];

export const REMARK_PLUGINS = [remarkMath, ...REMARK_PLAIN];
