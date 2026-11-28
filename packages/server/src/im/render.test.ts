// IM 的文本侧：切分、弹窗文本与答复、file: 引用与分段、回复文案（docs/model/im.md §4、§7、§8）。
import { expect, test } from "vitest";
import {
  answerOf,
  chunkText,
  DETAIL_SHOWN_MAX,
  type FileRef,
  helpText,
  type ImPrompt,
  noticeLine,
  type ReplyPiece,
  renderPrompt,
  sessionListText,
  splitReply,
  streamablePrefix,
  taskNoticeLine,
  workspaceListText,
} from "./render.js";

// ---- chunkText ----

test("短文本不切，每段 trim", () => {
  expect(chunkText("你好", 20)).toEqual(["你好"]);
  expect(chunkText("  你好  ", 20)).toEqual(["你好"]);
  expect(chunkText("第一段\n\n第二段", 100)).toEqual(["第一段\n\n第二段"]);
});

test("空文本返回 []", () => {
  expect(chunkText("", 100)).toEqual([]);
  expect(chunkText("   \n\t\n ", 100)).toEqual([]);
});

test("max 小于 20 是调用错误", () => {
  expect(() => chunkText("你好", 19)).toThrow();
  expect(chunkText("你好", 20)).toEqual(["你好"]);
});

test("优先在空行（段落）处断", () => {
  const a = "甲".repeat(25);
  const b = "乙".repeat(25);
  expect(chunkText(`${a}\n\n${b}`, 30)).toEqual([a, b]);
});

test("其次在换行处断", () => {
  const l = "a".repeat(20);
  const pieces = chunkText([l, l, l].join("\n"), 30);
  expect(pieces).toEqual([l, l, l]);
});

test("再其次在空白处断", () => {
  const a = "a".repeat(25);
  const b = "b".repeat(25);
  expect(chunkText(`${a} ${b}`, 30)).toEqual([a, b]);
});

test("实在不行硬断：中文长串没有空白也能切在 max 以内", () => {
  const pieces = chunkText("汉".repeat(100), 30);
  expect(pieces.map((p) => p.length)).toEqual([30, 30, 30, 10]);
  expect(pieces.join("")).toBe("汉".repeat(100));
});

test("每段都不超过 max", () => {
  const text = Array.from(
    { length: 40 },
    (_, i) => `第 ${i} 行，${"内容".repeat(i % 7)}`,
  ).join("\n");
  for (const max of [20, 37, 80]) {
    const pieces = chunkText(text, max);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(max);
  }
});

test("围栏被迫断开：前段补上收尾围栏、后段重开且带语言标记", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `const v${i} = ${i};`);
  const pieces = chunkText(["```ts", ...lines, "```"].join("\n"), 60);
  expect(pieces.length).toBeGreaterThan(2);
  for (const p of pieces) {
    expect(p.length).toBeLessThanOrEqual(60);
    // 每段自己都是闭合的代码块
    expect(p.split("\n")[0]).toBe("```ts");
    expect(p.endsWith("```")).toBe(true);
    expect(p.endsWith("```ts")).toBe(false);
  }
});

test("收尾围栏不带语言标记", () => {
  const body = [
    "```python",
    ...Array.from({ length: 8 }, (_, i) => `print(${i})`),
  ].join("\n");
  const [first] = chunkText(body, 24);
  expect(first?.endsWith("\n```")).toBe(true);
  expect(first?.split("\n").at(-1)).toBe("```");
});

test("围栏完整时不加多余的围栏", () => {
  const fence = "```js\nconst a = 1;\n```";
  expect(chunkText(`${fence}\n\n${fence}`, 30)).toEqual([fence, fence]);
});

test("更长的围栏不被里面的三反引号收掉", () => {
  const code = "````md\n```ts\nx\n```\n````";
  expect(chunkText(code, 100)).toEqual([code]);
});

test("最后一段也从围栏里开始时照样补收尾（不能超过 max）", () => {
  const lines = Array.from({ length: 6 }, (_, i) => `line${i}: ${i}`);
  const [first, second] = chunkText(["```ts", ...lines].join("\n"), 24);
  expect(first?.length).toBeLessThanOrEqual(24);
  expect(second).toBeDefined();
  expect(second?.length).toBeLessThanOrEqual(24);
  expect(second?.endsWith("```")).toBe(true);
});

test("语言标记比上限还长时不死循环，每段仍不超长", () => {
  const pieces = chunkText(`\`\`\`typescript\n${"x".repeat(60)}`, 20);
  expect(pieces.length).toBeLessThan(60);
  for (const p of pieces) expect(p.length).toBeLessThanOrEqual(20);
});

test("一长串围栏字符行不死循环", () => {
  const text = `值0.abc   ${"`".repeat(11)}ts\`\`\`ts ~~~~~~`;
  const pieces = chunkText(text, 20);
  expect(pieces.length).toBeLessThan(60);
  for (const p of pieces) expect(p.length).toBeLessThanOrEqual(20);
});

test("围栏中途断开后内容不丢：还原成一个连续的代码块", () => {
  const lines = Array.from(
    { length: 10 },
    (_, i) => `line${i}: ${"值".repeat(4)}`,
  );
  const pieces = chunkText(["```yaml", ...lines, "```"].join("\n"), 40);
  const body = pieces
    .flatMap((p) => p.split("\n"))
    .filter((l) => l !== "```yaml" && l !== "```");
  expect(body).toEqual(lines);
});

// ---- renderPrompt / answerOf ----

const approval = (over: Partial<ImPrompt> = {}): ImPrompt => ({
  promptId: "p1",
  source: "approval",
  title: "允许执行 bash？",
  body: "rm -rf build",
  options: [
    { id: "allow", label: "仅此次通过" },
    { id: "deny", label: "拒绝" },
    { id: "remember", label: "通过并记住" },
  ],
  input: "text",
  ...over,
});

const question = (over: Partial<ImPrompt> = {}): ImPrompt => ({
  promptId: "p2",
  source: "question",
  title: "用哪个分支？",
  options: [
    { id: "main", label: "main" },
    { id: "dev", label: "dev" },
  ],
  ...over,
});

test("审批只展示 allow 与 deny，并提示 remember 去 WebUI", () => {
  const v = renderPrompt(approval());
  expect(v.shown).toEqual([
    { id: "allow", label: "仅此次通过" },
    { id: "deny", label: "拒绝" },
  ]);
  expect(v.choices).toEqual([
    { value: "allow", label: "仅此次通过" },
    { value: "deny", label: "拒绝" },
  ]);
  expect(v.text).toContain("1. 仅此次通过");
  expect(v.text).toContain("2. 拒绝");
  expect(v.text).not.toContain("3.");
  expect(v.text).not.toContain("通过并记住\n");
  expect(v.text.split("\n").at(-1)).toBe("要「通过并记住」请在 WebUI 里处理");
});

test("审批没有 remember 时不留那句提示", () => {
  const v = renderPrompt(
    approval({
      options: [
        { id: "allow", label: "仅此次通过" },
        { id: "deny", label: "拒绝" },
      ],
    }),
  );
  expect(v.text).not.toContain("WebUI");
});

test("提问的选项原样展示", () => {
  const v = renderPrompt(question());
  expect(v.shown.map((o) => o.id)).toEqual(["main", "dev"]);
  expect(v.text).toBe("用哪个分支？\n1. main\n2. dev\n回复编号作答");
});

test("有输入框时提示改成「回复编号，或直接回复文字」", () => {
  const withInput = renderPrompt(question({ input: "text" }));
  expect(withInput.text.split("\n").at(-1)).toBe("回复编号，或直接回复文字");
  const rich = renderPrompt(question({ input: "rich" }));
  expect(rich.text.split("\n").at(-1)).toBe("回复编号，或直接回复文字");
});

test("审批的提示里留着 /approve、/deny 的用法", () => {
  const v = renderPrompt(
    approval({
      input: undefined,
      options: [
        { id: "allow", label: "仅此次通过" },
        { id: "deny", label: "拒绝" },
      ],
    }),
  );
  expect(v.text.split("\n").at(-1)).toBe(
    "回复编号作答，或 /approve、/deny [理由]",
  );
  // 审批也有输入框（可以写理由）时仍要能看见这两个命令
  expect(renderPrompt(approval()).text).toContain("/approve");
});

test("只有输入框的提问：直接回复文字作答", () => {
  const v = renderPrompt({
    promptId: "p3",
    source: "question",
    title: "说点什么",
    options: [],
    input: "text",
  });
  expect(v.shown).toEqual([]);
  expect(v.text).toBe("说点什么\n直接回复文字作答");
});

test("既没有选项也没有输入框：不写操作提示", () => {
  const v = renderPrompt({
    promptId: "p4",
    source: "question",
    title: "看看这个",
    options: [],
  });
  expect(v.text).toBe("看看这个");
});

test("正文为空时不留空行", () => {
  const v = renderPrompt(question({ body: "   " }));
  expect(v.text).toBe("用哪个分支？\n1. main\n2. dev\n回复编号作答");
});

test("detail.summary 附在正文后，超长按码点截到 200 加省略号", () => {
  const long = "细".repeat(300);
  const v = renderPrompt(question({ detail: { summary: long } }));
  const summaryLine = v.text.split("\n")[1] ?? "";
  expect(Array.from(summaryLine)).toHaveLength(DETAIL_SHOWN_MAX + 1);
  expect(summaryLine.endsWith("…")).toBe(true);
  expect(summaryLine.slice(0, -1)).toBe("细".repeat(DETAIL_SHOWN_MAX));
});

test("截断不拆代理对（emoji 也不会切坏）", () => {
  const v = renderPrompt(question({ detail: { summary: "😀".repeat(250) } }));
  const summaryLine = v.text.split("\n")[1] ?? "";
  expect(summaryLine).toBe(`${"😀".repeat(DETAIL_SHOWN_MAX)}…`);
  expect(summaryLine).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test("detail.summary 不是字符串、或只有空白时不附", () => {
  expect(
    renderPrompt(question({ detail: { summary: 42 } })).text,
  ).not.toContain("42");
  expect(renderPrompt(question({ detail: { summary: "  " } })).text).toBe(
    "用哪个分支？\n1. main\n2. dev\n回复编号作答",
  );
  expect(renderPrompt(question({ detail: {} })).text).toBe(
    "用哪个分支？\n1. main\n2. dev\n回复编号作答",
  );
});

test("acceptFileRefs：纯正整数选第 n 个，编号就是下标 + 1", () => {
  const v = renderPrompt(question());
  expect(answerOf(question(), v.shown, "1")).toEqual({ optionId: "main" });
  expect(answerOf(question(), v.shown, "2")).toEqual({ optionId: "dev" });
  expect(answerOf(question(), v.shown, " 2 ")).toEqual({ optionId: "dev" });
});

test("answerOf：0 与超范围的编号都不算选项", () => {
  const v = renderPrompt(question());
  expect(answerOf(question(), v.shown, "0")).toBe("invalid");
  expect(answerOf(question(), v.shown, "-1")).toBe("invalid");
  // 没有输入框：超范围就是 invalid；有输入框：它就是用户的文字，而不是选项
  expect(answerOf(question(), v.shown, "3")).toBe("invalid");
  expect(answerOf(question({ input: "text" }), v.shown, "9")).toEqual({
    text: "9",
  });
  expect(answerOf(question({ input: "text" }), v.shown, "-1")).toEqual({
    text: "-1",
  });
  // 编号按展示的选项算：审批展示了两个，第三个不存在
  const p = approval();
  expect(answerOf(p, renderPrompt(p).shown, "3")).toBe("invalid");
  expect(answerOf(p, renderPrompt(p).shown, "2")).toEqual({ optionId: "deny" });
});

test("answerOf：有输入框时「1」仍然优先当选项", () => {
  const p = question({ input: "text" });
  const v = renderPrompt(p);
  expect(answerOf(p, v.shown, "1")).toEqual({ optionId: "main" });
  expect(answerOf(p, v.shown, "随便写点")).toEqual({ text: "随便写点" });
});

test("answerOf：/approve 要有 allow 选项", () => {
  const p = approval();
  const v = renderPrompt(p);
  expect(answerOf(p, v.shown, "/approve")).toEqual({ optionId: "allow" });
  expect(answerOf(p, v.shown, "/approve 随便")).toEqual({ optionId: "allow" });
  expect(answerOf(p, v.shown, "/APPROVE")).toEqual({ optionId: "allow" });
  // 展示的选项里没有 allow：不算数
  expect(
    answerOf(
      approval({ options: [{ id: "deny", label: "拒绝" }] }),
      [{ id: "deny", label: "拒绝" }],
      "/approve",
    ),
  ).toBe("invalid");
  // 提问不是审批，/approve 只是它自己的文字
  const q = question({ input: "text" });
  const qv = renderPrompt(q);
  expect(answerOf(q, qv.shown, "/approve")).toBe("invalid");
  const plain = question();
  expect(answerOf(plain, renderPrompt(plain).shown, "/approve")).toBe(
    "invalid",
  );
});

test("answerOf：/deny 带理由，空理由不带", () => {
  const p = approval();
  const v = renderPrompt(p);
  expect(answerOf(p, v.shown, "/deny")).toEqual({ optionId: "deny" });
  expect(answerOf(p, v.shown, "/deny   ")).toEqual({ optionId: "deny" });
  expect(answerOf(p, v.shown, "/deny 这个命令不安全")).toEqual({
    optionId: "deny",
    text: "这个命令不安全",
  });
  // 展示的选项里没有 deny：不算数
  const plain = question();
  expect(answerOf(plain, renderPrompt(plain).shown, "/deny 理由")).toBe(
    "invalid",
  );
});

test("answerOf：输入框的非空文字就是答复，空白不算", () => {
  const p = question({ input: "text" });
  const v = renderPrompt(p);
  expect(answerOf(p, v.shown, "用 release 分支")).toEqual({
    text: "用 release 分支",
  });
  expect(answerOf(p, v.shown, "  ")).toBe("invalid");
  expect(answerOf(p, v.shown, "")).toBe("invalid");
  const rich = question({ input: "rich" });
  expect(answerOf(rich, v.shown, "带张图")).toEqual({ text: "带张图" });
});

test("answerOf：审批不收自由文字（输入框只给拒绝写理由，纯文字会变成拒绝）", () => {
  const p = approval();
  const v = renderPrompt(p);
  expect(answerOf(p, v.shown, "好的，去做吧")).toBe("invalid");
  expect(answerOf(p, v.shown, "不要动 build 目录")).toBe("invalid");
});

test("answerOf：没有输入框的提问，非编号文字不算答复", () => {
  const p = question();
  expect(answerOf(p, renderPrompt(p).shown, "随便写点")).toBe("invalid");
  expect(answerOf(p, renderPrompt(p).shown, "/help")).toBe("invalid");
});

// ---- splitReply ----

const textsOf = (pieces: ReplyPiece[]): string[] =>
  pieces.flatMap((p) => (p.kind === "text" ? [p.text] : []));

const refsOf = (pieces: ReplyPiece[]): FileRef[] =>
  pieces.flatMap((p) => (p.kind === "file" ? [p.ref] : []));

test("image：在它出现的位置拆开", () => {
  const pieces = splitReply(
    "看图：\n\n![走势](file:server:/tmp/a.png)\n\nafter",
  );
  expect(pieces).toEqual([
    { kind: "text", text: "看图：" },
    {
      kind: "file",
      ref: {
        host: "server",
        path: "/tmp/a.png",
        relative: false,
        label: "走势",
      },
    },
    { kind: "text", text: "after" },
  ]);
});

test("link：label 留在文字里，文件放在段落末尾", () => {
  const pieces = splitReply("见 [报告](file:local:/home/u/r.pdf) 末尾");
  expect(textsOf(pieces)).toEqual(["见 报告 末尾"]);
  expect(refsOf(pieces)).toEqual([
    {
      host: "local",
      path: "/home/u/r.pdf",
      relative: false,
      label: "报告",
    },
  ]);
});

test("一段里两个 link 文件相邻发出，顺序不变", () => {
  const pieces = splitReply(
    "先 [甲](file:server:/a.pdf) 再 [乙](file:server:/b.pdf) 收尾",
  );
  expect(textsOf(pieces)).toEqual(["先 甲 再 乙 收尾"]);
  expect(refsOf(pieces).map((r) => r.path)).toEqual(["/a.pdf", "/b.pdf"]);
});

test("图文交替：文字与文件保持原顺序", () => {
  const pieces = splitReply("看看图\n\n![](file:/tmp/x.png)\n\n后面");
  expect(pieces.map((p) => p.kind)).toEqual(["text", "file", "text"]);
  expect(textsOf(pieces)).toEqual(["看看图", "后面"]);
  expect(refsOf(pieces)[0]).toMatchObject({
    path: "/tmp/x.png",
    relative: false,
  });
});

test("file://主机/路径 与 file:/路径（无主机）", () => {
  const pieces = splitReply(
    "![](file://dev1/data/a.png)\n\n[日志](file:/var/log/app.log)",
  );
  expect(refsOf(pieces)).toEqual([
    {
      host: "dev1",
      path: "/data/a.png",
      relative: false,
      label: "",
    },
    {
      path: "/var/log/app.log",
      relative: false,
      label: "日志",
    },
  ]);
  expect(textsOf(pieces)).toEqual(["日志"]);
});

test("主机后面的相对路径按前端的语义原样给出（relative 仍为 false）", () => {
  const pieces = splitReply("![x](file:dev1:a/b.png)");
  expect(refsOf(pieces)[0]).toMatchObject({
    host: "dev1",
    path: "a/b.png",
    relative: false,
  });
});

test("不是 file: 的相对图片与普通链接不动", () => {
  const md = "![](chart.png) 与 [文档](https://example.com/x)";
  const pieces = splitReply(md);
  expect(refsOf(pieces)).toEqual([]);
  expect(textsOf(pieces)).toEqual([md]);
});

test("百分号编码的空格与括号解码，嵌套括号按配对的 ) 取", () => {
  const pieces = splitReply(
    "![](file:server:/tmp/a%20b%28c%29.png) 和 ![x](file:server:/tmp/d(1).png)",
  );
  expect(refsOf(pieces).map((r) => r.path)).toEqual([
    "/tmp/a b(c).png",
    "/tmp/d(1).png",
  ]);
  expect(textsOf(pieces)).toEqual(["和"]);
});

test("解码失败时原样保留", () => {
  const pieces = splitReply("![](file:server:/tmp/100%.png)");
  expect(refsOf(pieces)[0]?.path).toBe("/tmp/100%.png");
});

test("代码围栏里的不算，且内容留在文字里", () => {
  const md = "例子：\n\n```md\n![](file:server:/tmp/a.png)\n```\n";
  const pieces = splitReply(md);
  expect(refsOf(pieces)).toEqual([]);
  expect(textsOf(pieces)).toEqual([md.trim()]);
});

test("行内代码里的不算", () => {
  const md = "写法是 `![x](file:server:/tmp/a.png)`，别忘括号";
  const pieces = splitReply(md);
  expect(refsOf(pieces)).toEqual([]);
  expect(textsOf(pieces)).toEqual([md]);
});

test("围栏之外、同一篇里的引用照常拆分", () => {
  const pieces = splitReply(
    "```ts\nconst x = 1;\n```\n\n![](file:server:/tmp/a.png)\n\n[日志](file:server:/tmp/b.log)",
  );
  expect(refsOf(pieces).map((r) => r.path)).toEqual([
    "/tmp/a.png",
    "/tmp/b.log",
  ]);
  expect(textsOf(pieces)).toEqual(["```ts\nconst x = 1;\n```", "日志"]);
});

test("image 去掉后多出来的空行折叠成一个", () => {
  const pieces = splitReply(
    "甲\n\n![](file:server:/a.png)\n\n![](file:server:/b.png)\n\n乙",
  );
  expect(refsOf(pieces)).toHaveLength(2);
  expect(textsOf(pieces)).toEqual(["甲", "乙"]);
});

test("一篇里混合 image 与 link，顺序按下标", () => {
  const pieces = splitReply(
    "开始 ![一张](file:server:/a.png) 中间 [两份](file:server:/b.pdf) 结束",
  );
  expect(refsOf(pieces).map((r) => r.label)).toEqual(["一张", "两份"]);
  expect(textsOf(pieces)).toEqual(["开始", "中间 两份 结束"]);
});

test("没有引用时原样返回，空串是空数组", () => {
  expect(splitReply("普通一段话")).toEqual([
    { kind: "text", text: "普通一段话" },
  ]);
  expect(splitReply("")).toEqual([]);
});

// ---- streamablePrefix ----

const streamDoc = [
  "# 结果",
  "",
  "先看这张：",
  "",
  "![](file:server:/tmp/a.png)",
  "",
  "然后是 [报告](file:local:/home/u/r.pdf) 与 [文档](https://example.com/x)。",
  "",
  "```md",
  "![](file:server:/tmp/in-fence.png)",
  "```",
  "",
  "最后一句。",
].join("\n");

test("streamablePrefix：只送第一个文件引用之前的文字", () => {
  expect(streamablePrefix(streamDoc)).toBe("# 结果\n\n先看这张：");
  expect(streamablePrefix("没有引用的一段")).toBe("没有引用的一段");
  expect(streamablePrefix("")).toBe("");
  // 引用在开头：没有可送的文字
  expect(streamablePrefix("![](file:/tmp/a.png)\n\n后面")).toBe("");
});

test("streamablePrefix：引用还没写完时把这一截扣着", () => {
  expect(streamablePrefix("先说一句\n\n![x](file:/tmp/a")).toBe("先说一句");
  expect(streamablePrefix("先说一句\n\n![x]")).toBe("先说一句");
  expect(streamablePrefix("先说一句\n\n[报告]")).toBe("先说一句");
  expect(streamablePrefix("先说一句\n\n[报告](file:/tmp/a.pdf)")).toBe(
    "先说一句",
  );
  // 写完了的普通 link 不扣（它还在后面，等后面出现 file: 再扣）
  expect(streamablePrefix("先说一句 [文档](https://e.com/x)")).toBe(
    "先说一句 [文档](https://e.com/x)",
  );
});

test("streamablePrefix：对每一个前缀都不含 file:、都是完整结果的前缀", () => {
  const whole = streamablePrefix(streamDoc);
  const first = splitReply(streamDoc)[0];
  expect(first?.kind).toBe("text");
  for (let i = 0; i <= streamDoc.length; i++) {
    const prefix = streamablePrefix(streamDoc.slice(0, i));
    expect(prefix.includes("file:")).toBe(false);
    expect(whole.startsWith(prefix)).toBe(true);
    if (first?.kind === "text")
      expect(first.text.startsWith(prefix)).toBe(true);
  }
});

test("streamablePrefix：这一轮写完（done）后，没闭合的引用就是普通文字，不再扣", () => {
  expect(streamablePrefix("正文\n\n> [注意]", true)).toBe("正文\n\n> [注意]");
  expect(streamablePrefix("说完了!", true)).toBe("说完了!");
  expect(streamablePrefix("先说\n\n![x](file:/tmp/a", true)).toBe(
    "先说\n\n![x](file:/tmp/a",
  );
  // 真正的引用照旧只送它之前的文字
  expect(streamablePrefix(streamDoc, true)).toBe(streamablePrefix(streamDoc));
  // 写的过程中仍然扣着
  expect(streamablePrefix("正文\n\n> [注意]")).toBe("正文\n\n>");
});

test("streamablePrefix：写的过程中的每个前缀，都是写完后（done）结果的前缀", () => {
  for (const doc of [streamDoc, "说了几句\n\n> 提示：见 [说明]"]) {
    const done = streamablePrefix(doc, true);
    for (let i = 0; i <= doc.length; i++)
      expect(done.startsWith(streamablePrefix(doc.slice(0, i)))).toBe(true);
  }
});

// ---- 回复文案 ----

test("helpText 列全命令", () => {
  const text = helpText();
  for (const c of [
    "/pair",
    "/new",
    "/list",
    "/switch",
    "/ws",
    "/stop",
    "/approve",
    "/deny",
    "/help",
  ])
    expect(text).toContain(c);
});

const line = (
  over: Partial<Parameters<typeof sessionListText>[0][number]>,
) => ({
  no: "#0042",
  title: "重构登录",
  status: "running",
  unreadResult: false,
  unreadError: false,
  current: false,
  ...over,
});

test("sessionListText：编号、标题、状态，当前的加标记", () => {
  expect(sessionListText([line({})])).toBe("42  重构登录  · 运行中");
  expect(sessionListText([line({ current: true })])).toBe(
    "▶ 42  重构登录  · 运行中",
  );
  // no 是 "#0042" 这种形状；没有编号（未进索引）用横线
  expect(sessionListText([line({ no: "#0007", title: "无状态" })])).toBe(
    "7  无状态  · 运行中",
  );
  expect(sessionListText([line({ no: null, status: "idle" })])).toBe(
    "-  重构登录",
  );
});

test("sessionListText：状态映射与叠加", () => {
  expect(sessionListText([line({ status: "blocked" })])).toBe(
    "42  重构登录  · 等你处理",
  );
  expect(sessionListText([line({ status: "idle" })])).toBe("42  重构登录");
  expect(sessionListText([line({ status: "archived" })])).toBe("42  重构登录");
  expect(
    sessionListText([line({ status: "running", unreadResult: true })]),
  ).toBe("42  重构登录  · 运行中，新结果");
  expect(sessionListText([line({ status: "idle", unreadError: true })])).toBe(
    "42  重构登录  · 出错",
  );
  expect(
    sessionListText([
      line({ status: "blocked", unreadResult: true, unreadError: true }),
    ]),
  ).toBe("42  重构登录  · 等你处理，新结果，出错");
});

test("sessionListText：多行与空列表", () => {
  expect(
    sessionListText([
      line({
        no: "#0003",
        title: "每日资讯",
        status: "idle",
        unreadResult: true,
      }),
      line({ no: "#0012", title: "重构登录", current: true }),
    ]),
  ).toBe("3  每日资讯  · 新结果\n▶ 12  重构登录  · 运行中");
  expect(sessionListText([])).toBe(
    "这个工作区还没有会话，直接发消息就会新建一个",
  );
});

test("workspaceListText：序号、当前标记与末行提示", () => {
  expect(
    workspaceListText([
      { name: "默认", current: true },
      { name: "实验", current: false },
    ]),
  ).toBe("▶ 1. 默认\n2. 实验\n/ws <序号> 切换");
});

test("noticeLine：三种动静与带不带编号", () => {
  expect(noticeLine("blocked", "重构登录", "#0042")).toBe(
    "「重构登录」在等你处理  →  /switch 42",
  );
  expect(noticeLine("done", "每日资讯", "#0057")).toBe(
    "「每日资讯」完成了  →  /switch 57",
  );
  expect(noticeLine("error", "每日资讯", "0057")).toBe(
    "「每日资讯」出错了  →  /switch 57",
  );
  expect(noticeLine("done", "每日资讯", null)).toBe("「每日资讯」完成了");
});

test("taskNoticeLine：四种状态；done / failed 追加 body，denied / paused 不追加", () => {
  expect(taskNoticeLine("task_done", "每日资讯", "")).toBe(
    "任务「每日资讯」完成了",
  );
  expect(taskNoticeLine("task_done", "每日资讯", "今天的资讯有三条")).toBe(
    "任务「每日资讯」完成了：今天的资讯有三条",
  );
  expect(taskNoticeLine("task_failed", "备份", "exit code 1")).toBe(
    "任务「备份」失败了：exit code 1",
  );
  expect(taskNoticeLine("task_failed", "备份", "  ")).toBe(
    "任务「备份」失败了",
  );
  expect(taskNoticeLine("task_denied", "备份", "exit code 0")).toBe(
    "任务「备份」运行时有操作被拒绝",
  );
  expect(taskNoticeLine("task_paused", "备份", "exit code 2")).toBe(
    "任务「备份」连续失败，已暂停",
  );
});
