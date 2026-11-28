# 对话流渲染

Author: bluezeamer
Status: 现行
Date: 2026-11-04
Verified: 2026-11-25（对着代码核对：`features/markdown/{imageRef,mermaidRuntime,mermaidTheme,codeHighlight,CodeBlock,MermaidBlock,DiagramCanvas,math,useMath,katexPlugin,remark,copySource}`、`features/chat/tab/Markdown.tsx`、服务端 `prompt/baseline.ts`）

对话流里**模型输出**的渲染层：围栏代码块卡片化、mermaid、内嵌图片、LaTeX 公式。用户消息不参与块渲染：代码围栏保持原样 `<pre>`，图片只显示 `[图片：说明]` 占位，`$` 保持原样不排公式。代码在 `packages/web/src/features/markdown/`（共用模块）与 `features/chat/tab/Markdown.tsx`；预览页复用同一个 mermaid 组件。

## 1. 稳定性规则

起因是 mermaid 在流式输出时反复闪烁并阻塞主线程。根因：`react-markdown` 10 把 `components[tag]` 直接当 React 元素类型，组件函数在渲染里创建就每次换身份，整棵 code / mermaid 子树被卸载重建；`Markdown` 又没有 `memo`，每个 token 都重解析全部历史消息。

- `components`、`remarkPlugins` 必须在**模块级**；`Markdown` 用 `memo`。现在的映射是 `pre`、`img`、`a`（`Markdown.tsx`）。
- 用 `pre` 覆写识别围栏块，避免 `<pre><div>` 的非法嵌套。
- **流式期间围栏只显示源码**，不渲染 mermaid、不做高亮；消息定稿后渲染一次（`streaming` 经上下文传给 `CodeBlock`、`MermaidBlock`）。

## 2. 代码块卡片

语言标签、一键复制、行号、自动换行切换（默认换行，关掉后卡片内横向滚动）。行号由逐行 DOM 承载，**复制走源码字符串，不带行号**。语法高亮用 highlight.js（`lib/core`，按语言动态加载，结果缓存），颜色用 `--syntax-*` 令牌（`ui/tokens.css`）；不为「技术栈统一」换成 CodeMirror，只读小片段用不到编辑器能力，体积与实例开销不划算。

## 3. mermaid

- **主题**：只有 `theme: "base"` 可定制，`themeVariables` 必须是具体色值（khroma 不认 oklch / `color-mix` / `var`），所以从 `tokens.css` 读 oklch 令牌，运行时换算成 hex（`oklch.ts`、`mermaidTheme.ts`）。风格：`look: "neo"`、无渐变、无阴影、`strokeWidth: 1`、`radius: 8`；`layout: "elk"`，代价是首次加载约 450KB gzip 的懒加载 chunk。
- **渲染**：离屏容器（`visibility:hidden`、移出视口、宽取卡片宽度，量不到时 720）里 `mermaid.render(id, code, container)`，成功后交给 React 挂进卡片；每次唯一 id，缓存 `(themeHash, code)`，同代码并发去重；缓存命中的 id 若仍在页面里要重渲染，否则重复 id 会让箭头 marker 错乱。初始化前 `await document.fonts.ready`，避免按回退字体量宽。
- **错误**：`securityLevel: "strict"` + `suppressErrorRendering: true`；**不先 `parse`**（`render` 内部会解析）；渲染失败且没有旧图时才显示错误提示，有旧图就继续显示旧图。
- **卡片与大画布**（`MermaidBlock.tsx`、`DiagramCanvas.tsx`）：卡片内预览（限高 + 渐隐）、预览 / 源码切换、复制、展开。展开进独立 overlay，**把同一个 `<svg>` 节点搬过去**，不重渲染也不 clone；弹层里有滚轮锚点缩放、拖拽平移、「适应」「1:1」、查看源码与复制源码；关闭时搬回。不与文件预览联动：聊天里的图没有磁盘文件身份。

## 4. 内嵌图片

- **引用写法**：`![说明](file:<主机>:<绝对路径>)`，也接受 `file://<主机>/<路径>`；主机名与服务端 `session/address.ts` 一致：`local`（会话主目录所在的主机）、`server`（Server 本机）、`ys`（只有 `/attachments/…` 的附件能在对话里引用，界面解析成附件区接口，路径换成相对附件区根），其余是连接名（也接受环境 id）。裸绝对路径报「缺少主机名」，裸相对路径按**会话的第一个目录**（主目录）解析（模型直接写 `![](chart.png)` 也能显示）。显式 `file:` 前缀唯一确定主机与路径，裸相对路径不跨目录猜测。解析在 `imageRef.ts`。
- 点击复用现有 `ImageViewer` 放大。服务端不需要新接口：复用 `/api/v1/environments/:envId/files/content`（带鉴权的 blob 读取）与会话的目录清单接口。
- **安全围栏**：这一阶段不做。读取接口本来就面向用户本人；路径解析限制为「主机 + 绝对路径」，**不做任意 URL 代理，外链图片不自动加载**。
- **模型侧说明**：告诉模型怎么写 `file:` 引用（含「引用非图片文件写成链接」「不要用 base64 与外链」），以及要把文件当下载交给用户时用 `send_file` 而不是引用。这段说明由基线卡 `k-showing`「向用户展示文件与图片」承载（`prompt/baseline.ts`），默认 Agent 的提示词带着它。
- 预览页 markdown 的图片规则与对话里不同（相对地址相对于文件所在目录，外链不加载），见 [`files.md`](files.md) §1。

## 5. 公式（LaTeX）

- **公式是所有 md 渲染面共用的规则，不是对话的特例**：解析（`REMARK_PLUGINS`）、渲染（`useMath`）、复制（`copySource.ts` 的「原子」）各只有一份，对话、文件预览、画布笔记都从这三处取；以后出现新的显示环境，接上 `useMath(text, enabled, REHYPE_PLUGINS)` + 容器的 `onCopy`（`copyAsMarkdown` / `copyStreamAsMarkdown`）就自带全部行为，不要在环境里另写公式或复制的处理。看着是排版好的、复制出来是原文，是这条规则的一部分（见下面「复制」一条）。渲染态编辑器（CodeMirror，`wysiwyg.md`）的文档本身就是原文，复制天然是原文，只共用 `texRender.ts` 的单个公式排版。

- **范围**：对话里模型的回复、文件预览 / 笔记里的 md；**不含**用户气泡（`plain`，用户写的 `$` 不是公式）：它用 `REMARK_PLAIN`（不含 remark-math），`$` 保持原样；其余（含画布卡片，只有含公式的卡片才会加载并排版 KaTeX）用 `REMARK_PLUGINS`（`markdown/remark.ts`）。
- **写法**：`$..$`、`$$..$$`（remark-math 解析），以及模型常写的 `\(..\)`、`\[..\]`（remark-math 不认）。后两种由 `markdown/math.ts` 的 `texDelimiters` 在交给 react-markdown 之前改写成 `$ .. $` / `$$..$$`，**长度不变**（复制成 Markdown 靠原文偏移，见 `copySource.ts`，`sourceRef` 登记的仍是原文）；围栏与行内代码里的不动，没配对的、跨空行的、被转义的也不动。`hasMath` 先便宜地筛一遍，没有公式的文本不走这条路。```` ```math ```` 围栏 rehype-katex 也按块公式渲染。
- **按需加载**：`useMath.ts` 的 `useMath(text, enabled, baseRehype, streaming)` 返回 remark / rehype 插件与改写后的原文；文本里有公式才动态 `import("./katexPlugin")`（KaTeX、rehype-katex 与样式，约 270KB 的懒加载块，不进入口包；字体由样式表引用，随构建产出 woff2 / woff / ttf 三份，浏览器只取 woff2），全进程只加载一次。加载好之前公式显示 TeX 原文（行内是行内代码，块是普通 `pre`——`Pre` 对 `language-math` 不套代码卡片）；加载失败（离线、被拦）就一直是原文，页面不受影响，下一次有公式的渲染会重试。
- **流式期间只显示原文，定稿后排版一次**（同围栏代码块的规则）：半截公式不闪红字，也不用每个 token 重排所有公式；KaTeX 在流式期间就开始加载，定稿时已经就绪。
- **出错的公式**不抛：不认识的命令用错误色排出来，`errorColor` 取 `var(--danger)`（令牌；`tokens.test.ts` 不许写死色值）；`strict: "ignore"`，中文字符不告警。
- **复制的是原文，不是排出来的字**：公式是「原子」——渲染出来、整个替换了一段原文的东西，带 `data-md-atom` 与自己的起止偏移（`rehypeSourceRange` 登记：行内的 `code.math-inline` 外面包一层带偏移的 `span`，rehype-katex 只换里面的 `code`，包装留着；独占一块的 `pre > code.math-display` 直接带标记）。选区碰到它，不管是整块、半个段落、句子里一小截，还是只拖选了公式的一部分（端点落在公式里面时先扩到整个公式），复制出来的都是它在原文里的写法（`$a^2$`、`$$..$$`、`\(..\)`、`\[..\]` 照模型写的样子，因为 `texDelimiters` 的改写等长、偏移对得上）。**独占一块的公式**原本 rehype-katex 会把整个 `pre` 换掉、标注跟着丢，所以 `katexPlugin.ts` 的 `rehypeMathBlock` 先把它改成 `div`。以后再有这类渲染（行内的徽标、渲染成图的东西……）在 `rehypeSourceRange` 里登记成原子即可，各环境不用各自处理。
- **样式**：`prose.css` 里独占一块的公式（`.katex-display`）只给外边距并让它自己横向滚动（`overflow: auto hidden`），很宽的公式不撑破版心；KaTeX 自己的样式不分层，别去改它的字号与对齐。构建产物守卫（`tokens.test.ts`）对 `.woff2` / `.woff` / `.ttf` 不做文本扫描。
- **取舍**：带美元符号的普通文字（`$5 到 $6`）会被当成行内公式（remark-math 不按前后空白判断，与 GitHub 不同），要写货币符号让模型写成 `\$`；**没有**给提示词加「怎么写公式」的说明；验收 `scripts/verify-math.mjs`。

## 6. 未实现与未决

- 设想：同一个大画布组件给预览器复用（预览页的 mermaid 目前没有大画布）。
