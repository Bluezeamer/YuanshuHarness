# Markdown 所见即所得

Author: bluezeamer
Status: 现行（2026-11-24 用户拍板并实施完，W0–W4 已做；没人手点过的见 §10；实现要点看 §9）
Date: 2026-11-24

Typora 式（所见即所得）的 Markdown 编辑，界面上的分段叫「渲染 / 源码」：文件预览里的 md、画布笔记、画布卡片的编辑态，默认看到的是排好版的文字，光标所在处才露出标记，同时保留源码模式。文档永远是 md 原文，agent 读写、进 git 的文件不会被我们改写。

## 1. 用户已定的口径

| 问题 | 决定 |
|---|---|
| 要不要单独的只读「预览」 | 不要。md 只有「渲染 / 源码」两态，默认渲染；html、svg 仍是「预览 / 编辑」（渲染态是别的东西，不是编辑器） |
| 表格 | 第一版保持源码行、给表格样式，不做格内编辑 |
| 提示词卡片编辑弹窗（文本框 + 预览） | 这一轮不换，外观与新编辑器同源（共用 `prose.css`） |
| 格式快捷键 / 粘贴网页转 md / 查找 | 只做格式快捷键（Ctrl+B / Ctrl+I / Ctrl+Shift+K 插链接；Ctrl+K 是全局命令面板）；粘贴转 md、查找不做 |

范围：文件预览标签里的 `.md`、`.canvas/` 里的笔记、画布卡片的原地编辑。对话回复、用户气泡、卡片的展示态、应用概览里的 APP.md 仍是只读渲染（`MarkdownView` / `Markdown`），不改成编辑器，只保证外观同源。手机端 `/m/` 没有文件编辑，不在范围内。

## 2. 路线与不做什么

- **留在 CodeMirror 6，单缓冲**：`state.doc` 永远是 md 原文，装饰（隐藏标记、行样式、块替换）纯视觉。所以未动过的文本逐字节不变，复制、撤销、保存、冲突合并、草稿暂存全部沿用现状。
- **不用 ProseMirror / Lexical 系**（Milkdown、Tiptap、MDXEditor、BlockNote）：它们存语义树、保存时重新序列化，`-` 会变 `*`、表格对齐丢失，与「agent 也读写、进 git」冲突。
- **不装现成的 Live Preview 库**（atomic-editor 0.x 单作者、live-markdown 是 alpha、rich-markdoc 停更、Zettlr 是 GPL）；自己写一层薄的，参考 atomic-editor 与 SilverBullet 的做法（MIT）。
- **模式切换不重建编辑器**：「渲染 / 源码」只是切换装饰与外观的 Compartment。光标、滚动位置、撤销栈、未保存草稿、选区在两种模式间原样保留；因为两态是同一份文档，`PreviewView` 里存的光标偏移也通用。

## 3. 解析层：与渲染端对齐

渲染端（`markdown/remark.ts`）的语法比 CommonMark 多几处，编辑器的解析必须一致，否则渲染态里看到的与对话、卡片展示态里的不一样。`lang-markdown` 默认只带 GFM，所以在 `features/markdown/live/` 里补一组 lezer 扩展：

| 渲染端 | 编辑器解析里要补的 |
|---|---|
| `remark-cjk-friendly`：`**注意：**正文`、`**「你好」**世界`、`*「强调」*字` 能加粗 | 替换 lezer 的 `Emphasis` 解析：按 `micromark-extension-cjk-friendly` 的规则判断一串 `*` / `_` 能不能开启、结束强调（已用解析器实测：这几个写法在 lezer 里都识别不出） |
| `remarkCjkLinks`：自动链接遇中文标点收尾 | 自动链接的结束位置同规则 |
| `remark-math` + `texDelimiters`：`$..$`、`$$..$$`、`\(..\)`、`\[..\]` | 行内公式、块公式节点（含 `\(` `\[` 写法，围栏与行内代码里不算） |
| `[[wikilink]]`（`workspace/tabs/preview/wikilinks.ts`，笔记里才可点） | `WikiLink` 行内节点 |
| frontmatter（SKILL.md、APP.md 等开头的 YAML；渲染端目前没处理，会显示成一条横线加一个标题） | `Frontmatter` 块节点（仅文档开头的 `---` 区块） |

**一致性靠测试守**：同一批语料同时交给 react-markdown（静态渲染）与 lezer，比较「哪些文字被加粗 / 强调 / 成链接 / 成公式」，不一致就红（`live/parity.test.ts`）。语料专门含中文标点紧邻的强调、`$5 到 $6`、围栏里的 `$`、`\(..\)`。这是这一步的突变保护：撤掉中文强调规则，测试必须变红。

解析器本身放在 `live/` 下，源码模式也用它（高亮里的强调范围才对），不再用 `language-data` 里的默认 Markdown。围栏代码块内的语言高亮仍按需加载（`codeLanguages: languages`）。

## 4. 呈现层

### 4.1 显形规则

- **行内**（强调、行内码、删除线、链接、公式、wikilink）：选区碰到该节点的范围才露出标记，否则隐藏标记、只留内容。
- **块标记**（`#`、`>`、列表标记、任务框）：光标所在行露出，别的行隐藏或换成符号（列表标记换 `•` / 序号，任务框换成真复选框，点它改写 `[ ]` / `[x]`）。
- 隐藏的边界外扩一格（吃掉 `#` 后的空格），避免替换边界正落在光标上。

### 4.2 行样式与排版同源

- 行样式用 `Decoration.line`，**行高只由 class 决定、不随光标态变**（标题 / 引用 / 代码行的字号行高不因为露出标记而变），点击不会抖动。
- 排版与渲染端共用一套：`ui/type.css` 的 `.t-doc` 规则把选择器扩成 `:is(h1, .cm-h1)` 这类，字号、行高只写一处；编辑器根节点带 `md-prose t-doc`。**CodeMirror 不量 `.cm-line` 的 margin、会量 padding**，所以编辑器里的纵向间距用 padding，放在 `live/live.css`（列表项之间的 0.25em、第一项除外，也是这么补出来的：`cm-li-apart`）。
- 段落之间的空行给一个 `cm-gap` 行样式，高度取渲染端段间距，两边版面接近（不追求像素相等，卡片展示态与编辑态靠这套令牌把行漂压到几个像素内）。
- 渲染态时隐藏行号与折叠栏、用阅读字体（`--fs-read`、无衬线、版心宽度与现在预览一致）；源码模式回到现在的等宽字与行号。这组外观是一个 `appearance` Compartment。
- 样式一律走令牌，不新增颜色、字号（守卫照常拦）。

### 4.3 块级对象（`StateField` 提供，块 widget 不能来自 `ViewPlugin`）

| 对象 | 光标不在时 | 光标在时 |
|---|---|---|
| frontmatter | 折叠成一块属性清单（键 / 值，淡色） | 显示源码 |
| 图片 `![](…)` | 图（沿用 `ImageBlock`：带鉴权取回、点击放大、外链不加载；内容有内存缓存，光标挪来挪去不重新请求，见 `files.md` §1），源码隐藏 | **图原地不动**，源码紧接在图后面露出（放不下就折到下一行，下面的内容整体下移一截）；独占一行、列表、引用、夹在文字中间、链接里都一样 |
| 独占一块的公式 | KaTeX 排版（沿用按需加载的 KaTeX；加载前显示 TeX 原文） | 排版结果原地不动，源码展开在它下面 |
| ` ```mermaid ` | 渲染成图（沿用 `renderMermaid`） | 图原地不动，源码展开在它下面 |
| 其它围栏代码块 | 围栏行保留、淡色；内部语法高亮；整块有卡片外观 | 同左（不隐藏围栏行） |
| 分隔线 `---` | 一条线 | 源码 |
| 表格 | **源码行加表格样式**（竖线淡化、首行加粗、分隔行变淡、整体横向可滚） | 同左 |

块 widget 的 `eq` 按内容（源码字符串 + 影响显示的参数）判相等，渲染结果异步的给 `estimatedHeight` 占位，避免滚动位置跳动；React 组件（图片、mermaid）经一个小桥（`live/ReactWidget.ts`：`toDOM` 里 `createRoot`、`destroy` 里卸载）挂进 widget。

### 4.4 输入法与点击的保护（调研评为最高风险）

- **组合输入期间冻结装饰重建**：监听 `compositionstart / end`，期间只把已有装饰按改动映射，结束后重建一次；
- **指针按下（捕获阶段）冻结，抬起后约 100ms 解冻**：免得点标题时 `# ` 立刻露出、文字在鼠标下右移，被浏览器当成微拖选；
- 隐藏边界外扩（见 §4.1）；`atomicRanges` 只给链接的地址部分与折叠后的 wikilink，不给整行整段（否则上下方向键会跳）。
- 真浏览器脚本用 CDP 的 `Input.imeSetComposition` + `Input.insertText` 在 `**粗体**` 中间组词、上屏，核对文档与光标。

## 5. 各处怎么接

- **`mountEditor`**（`preview/mountEditor.ts`）：新增 `markdown?: { profile: "doc" | "card"; imageBase?; onWikilink? }` 与 `EditorHandle.setRendered(on)`；`rendered` 打开 = 装饰 + 阅读外观，关闭 = 源码外观。`live/` 整块动态 import，不进入口包（同 KaTeX 的规矩）。
- **`profile`**：`doc`（预览标签、笔记）有全部块级对象；`card`（画布卡片）只有行内、行样式、代码与引用，外加公式（行内与整块）——卡片展示态不渲染图片、mermaid、frontmatter（几十张同屏太重），公式只有含公式的卡片才有成本，编辑态与展示态保持一致，不另造一套。
- **预览标签**（`PreviewTab` / `TextView` / `CodeEditor`）：md 不再传 `rendered`，改传「是 md」；`TextView` 的两段按文件类型标签：md 为「渲染 / 源码」，html、svg 仍为「预览 / 编辑」。模式值统一成 `rendered | source`（`viewState` 里 `mode` 改名；旧值不迁移，读不出就取默认）。md 默认 `rendered`，其余默认 `source`。
- **画布笔记**（`NoteView`）：同上，去掉 `MarkdownView` 与 `previewSelection` 分支；「添加到对话」两种模式都读编辑器选区。`[[链接]]` 与普通链接：**Ctrl+点击打开**，直接点击是放光标（渲染态里点链接要能改字）。
- **画布卡片**（`InlineEditor`）：`profile: "card"`；展示态仍是 `MarkdownView light`，不改。
- **只读渲染面**（对话、气泡、卡片展示态、应用概览、提示词卡片弹窗）：不动逻辑，外观继续走 `prose.css`；`MarkdownView` 另外认 frontmatter（`remark-frontmatter` 折叠成属性块），免得 SKILL.md 在展示面上变成一条横线加标题。

## 6. 编辑辅助

- `Ctrl+B` 加粗、`Ctrl+I` 强调、`Ctrl+Shift+K` 链接（选区变成 `[选区](地址)` 并选中地址；`Ctrl+K` 已是全局命令面板），选区已被同种标记包住时再按是取消；两种模式都有（`live/format.ts`，纯函数 `wrapTransaction` 带单测）。
- 沿用 `lang-markdown` 的回车续写列表、`Ctrl+S`、`Tab` 缩进；粘贴 / 拖入图片与 svg 照旧走 `mdImages.ts` / `noteImages.ts`。
- 复制：选区复制出来就是 md 原文（编辑器天然如此，`copyAsMarkdown` 只剩只读渲染面用）。

## 7. 降级

- 文档超过 `LIVE_MAX`（`markdown/liveLimit.ts`，先定 20 万字符，实测后调）：只给「源码」，分段控件里不出现「渲染」，工具条换成 `LiveOffHint`（「仅源码（文件较大）」，悬停写明原因）；文件预览与笔记视图都一样（笔记按载入时的长度定，免得敲字敲过阈值时显示方式突然变掉）；
- 现有的「超过 5MB 只读截断」「不可编辑」规则不变；只读文件也有渲染态（只是不能改）。

## 8. 验收

- **单测**：解析一致性（§3）、装饰函数（给定文本与选区，哪些范围隐藏、哪些行带什么 class）、`ReactWidget` 卸载、格式快捷键的纯函数。
- **突变检查**：每项保护（中文强调规则、组合输入冻结、指针冻结、`eq` 判等、降级阈值）撤掉后对应测试必须变红。
- **真浏览器 `scripts/verify-wysiwyg.mjs`**（接进 `check.sh` 的 `ui-workspace` 阶段）：①渲染态里标记隐藏、光标进入后露出，源码模式全显；②两种模式往返，光标偏移、滚动、撤销栈、未保存标记不变；③中文输入法在 `**粗体**` 里组词不乱；④卡片编辑态与展示态的标题 / 段落纵向位置相差在容差内；⑤图片、公式、mermaid、frontmatter 的块 widget；⑥大文件降级；⑦现有的草稿恢复、冲突、热重载、粘贴图片路径照常（`verify-polish`、`verify-md`、`verify-canvas` 相关段落要跟着改并重跑）。
- 汇报要写清没人手点过的部分（真实输入法、真实长文档手感）。

## 9. 实现要点与进度

W0–W4 都已做并通过单测、突变检查与真浏览器脚本（`scripts/verify-wysiwyg.mjs`，接在 `check.sh` 的 `ui-workspace` 阶段；`verify-md` / `verify-math` / `verify-canvas` / `verify-state` / `verify-tab-keep` / `verify-versions` / `verify-note-bar` 里相关段落已跟着改）。

| 批 | 内容 |
|---|---|
| W0 | 本设计稿；直接依赖 `@lezer/common`、`@lezer/markdown`、`micromark-extension-cjk-friendly-util` |
| W1 | 解析层 `markdown/live/{language,syntax,cjkEmphasis}.ts` 与一致性测试 `parity.test.tsx`；源码模式也用它 |
| W2 | 行内与行样式装饰 `decorate.ts`、保护 `interact.ts`、格式快捷键 `format.ts`、外观 `appearance.ts` + `live.css` + `ui/type.css` 里 `.t-doc` 的 `.cm-*` 选择器；预览标签与笔记的显示方式（`rendered` / `source`） |
| W3 | 块级对象：属性块（`FrontmatterBlock`，`MarkdownView` 也用）、图片、mermaid、公式（`texRender.ts`）；小部件在 `live/widgets.ts`，React 组件经 `live/ReactWidget.ts` 挂进去 |
| W4 | 画布卡片编辑态（`profile: "card"`）、清掉旧分支（`MarkdownView` 在预览标签与笔记里的用法、`previewSelection`、`.cv-note-read`、`mountEditor` 的 `compact`）、验收脚本与文档 |

踩到的、以后改这块要记着的：

- **CodeMirror 自己注入的基础样式不分层，压过 `@layer components`**：`.cm-content` / `.cm-line` 的内边距、`.cm-scroller` 的字体都改不动。`live/live.css` 整份写在 `@layer` 之外，选择器前缀 `.cm-editor.cm-live`；要覆盖 CodeMirror 基础样式的放 `EditorView.theme`（`appearance.ts`，TS 里不过设计守卫）；**`live.css` 里别写 `.cm-content` / `.cm-line` 的内边距**：它的优先级比 theme 高，会盖掉卡片 profile 的零内边距（卡片里文字右移 16px，实测过）。字号字重行高只写 `ui/type.css`。
- **默认高亮样式会给 markdown 标题加下划线、给强调加粗斜体**：渲染态用滤掉这几类的 `HighlightStyle`（`renderedHighlight`），源码模式才用完整的默认样式。`highlightActiveLine` 只在源码模式。
- **块替换小部件只能来自 StateField**，所以装饰整个重建（`decorate.ts` 的 `buildDecorations`，纯函数、测试直接喂文本与光标）；输入法组词与鼠标按下期间只把已有装饰按改动映射，结束后重建一次。行样式只由节点类型决定，不随光标态变，点击不抖动。
- **`eq` 判相等时 CodeMirror 留旧 DOM、换新的小部件对象，销毁调的是新对象的 `destroy(dom)`**：React 根记在 DOM 上（`ReactWidget` 的 WeakMap），记在对象上会漏卸载；卸载放进微任务，避开「渲染期间卸载」。
- **块小部件只在文档顶层、行边界对齐时才出**（列表里的 mermaid 围栏、引用里的公式不出）。
- **小部件常驻，源码折叠 / 露出——光标进出不重排**：这是所有「渲染结果 + 源码」类小部件的通用规则，新增照此写。**mermaid 围栏、`$$` 公式块**（`decorate.ts` 的 `widgetAbove`）：小部件始终是行首的 `side: -1` 块小部件，没碰到光标时源码用 `Decoration.replace({ block: true })` 折叠，碰到时去掉折叠、源码展开在小部件下面。**图片**：行内小部件（`side: -1`，放在 `![` 前面），源码没碰到时 `hide`，碰到时标 `cm-image-src` 露出，哪种位置都是这一套（不分独占一行与否：早先按位置分「块 / 行内」两套，列表、引用、链接里的图仍会在光标进出时重建 DOM、位置跳 30 来像素）。小部件的 DOM 一直是同一个（`eq` 相等，CodeMirror 留旧 DOM），所以图片不重新加载、不位移，只有下面的内容往下挪一截（Typora、Obsidian 的做法）；`verify-wysiwyg` 用「同一个 DOM 节点、位置不动」检查六种位置。frontmatter 仍是整块替换。
- **图片留出 4em 宽**（`.cm-img` 的 `max-width: calc(100% - 4em)`）：图占满整行时，光标一碰到这一行露出来的标记（引用的 `>`、链接的 `[`、标题的 `#`）放不下，会把图挤到下一行；留出的宽度让它们能挨在图旁边。
- **滚动位置按行记，不按像素**：`mountEditor` 的 `EditorPos = { caret, anchor, off }`（视口顶端第一行文字的位置 + 它的顶边相对视口顶的偏移），还原用 `EditorView.scrollIntoView(anchor, { y: "start", yMargin: off })`。重建编辑器时图片等内容的高度还没量出来，按像素还原会落到别处（图多的长文档，切走再切回或刷新后差出一两屏）；锚点只取文字行，块小部件的位置不是文字位置。已知局限：刷新后（内存里没有图片尺寸）停在文档末尾附近、下面还有一堆没加载的图时，仍可能偏一段；`verify-wysiwyg` 量切走再切回与刷新两种情况。
- **折叠的源码是隐藏行，原生 ↑ / ↓ 会跳过它**：`interact.ts` 的 `enterSkippedBlock`（`Prec.high` 的 ArrowUp / ArrowDown）在相邻行是被折叠的块时把光标放进去（向上落在块尾、向下落在块头）。
- **块与行内小部件的 `ignoreEvent`**：属性块、mermaid、公式让编辑器处理点击；图片自己处理（点击放大）。**但 CodeMirror 对块级小部件的点击会把位置挪到相邻的文字行（实测有时直接落到文档末尾），源码露不出来**，所以 `live/interact.ts` 在 mousedown 里自己把光标放到小部件对应源码的开头（`posAtDOM`）；这个问题取决于当时的行高测量，jsdom 与偶尔的真机运行都看不出，`verify-wysiwyg` 不带 `--shots` 跑（没有截图那一下停顿）才稳定复现过。
- **卡片没有源码模式**，`proseTheme("card")` 把 `.cm-content` 的内边距清零，由卡片自己的内边距定位置，编辑态与展示态的文字才对得齐；`verify-wysiwyg` 量标题、正文、三个列表项、结尾的纵向位置，相差 3 像素以内。

## 10. 遗留与风险

- **中文输入法与装饰的交互**是最大风险，靠 §4.4 的保护与真浏览器脚本兜；真实输入法（拼音、五笔、手写）的手感只能用户手测。
- 表格格内编辑、粘贴网页转 md、查找替换、大纲都没做；做表格编辑时参照 Zettlr 的嵌套编辑器思路，且必须保证未动过的单元格字节不变。
- 嵌套标记（强调套链接套行内码）的显形边界、超长文档的装饰重建成本，等实测再调。
- `Ctrl+点击打开链接`、`Ctrl+Shift+K` 插链接是我定的默认，用户手测后可改。
- **没人手点过**：真实输入法（拼音、五笔、手写）的手感、长文档（接近 20 万字）的手感、Mac 上的快捷键与 ⌘+点击、触控笔与触屏；脚本里只用 CDP 模拟了组词与上屏。
- 双击文件管理器里的行打开预览时，在真浏览器脚本里看到过整片原生选中高亮（与块小部件无关，纯文本文档同样出现，是否本来就有未查）。
