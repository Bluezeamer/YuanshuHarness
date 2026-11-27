import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { Markdown } from "../chat/tab/Markdown";
import { MarkdownView } from "../workspace/tabs/preview/MarkdownView";

afterEach(cleanup);

// 公式的渲染（对话与预览两套渲染共用 useMath）。KaTeX 是按需加载、全进程只加载一次，
// 所以「加载好之前」的断言必须放在本文件第一个用例里。
test("KaTeX 加载好之前先显示 TeX 原文，加载好后换成排版结果", async () => {
  const { container } = render(
    <Markdown text={"勾股：$a^2+b^2$ 与\n\n$$\nx\n$$"} />,
  );
  expect(container.querySelector(".katex")).toBeNull();
  expect(container.querySelector("code.math-inline")?.textContent).toBe(
    "a^2+b^2",
  );
  // 独占一块的公式在加载好之前是个普通的 pre，不套代码卡片
  expect(container.querySelector("pre")?.textContent?.trim()).toBe("x");
  expect(container.querySelector(".md-src")).toBeNull();

  await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
  expect(container.querySelectorAll(".katex").length).toBe(2);
  expect(container.querySelector(".katex-display")).not.toBeNull();
  expect(container.querySelector("code.math-inline")).toBeNull();
});

for (const [name, view] of [
  ["对话", (t: string) => <Markdown text={t} />],
  ["预览 / 笔记", (t: string) => <MarkdownView text={t} />],
] as const) {
  test(`${name}：四种写法都渲染，代码里的不动`, async () => {
    const text = [
      "行内 $a$、\\(b\\) 各一个。",
      "",
      "$$",
      "c",
      "$$",
      "",
      "\\[",
      "d",
      "\\]",
      "",
      "行内代码 `\\(e\\)` 与",
      "",
      "```",
      "\\(f\\) $g$",
      "```",
    ].join("\n");
    const { container } = render(view(text));
    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    expect(container.querySelectorAll(".katex-display").length).toBe(2);
    // 行内的两个 + 独占一块的两个；代码里的一个也没渲染
    expect(container.querySelectorAll(".katex").length).toBe(4);
    expect(container.querySelector("code:not(pre code)")?.textContent).toBe(
      "\\(e\\)",
    );
    expect(container.querySelector("pre")?.textContent).toContain(
      "\\(f\\) $g$",
    );
  });

  test(`${name}：写错的公式不抛，原文照显示，颜色走令牌`, async () => {
    const { container } = render(view("坏的 $\\notacommand{x}$ 公式"));
    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    // 不认识的命令：KaTeX 把它原样、用错误色排出来
    const bad = container.querySelector<HTMLElement>('[style*="--danger"]');
    expect(bad?.textContent).toBe("\\notacommand");
  });
}

test("独占一块的公式带着它在原文里的偏移：\\[..\\] 的偏移也落在原文上", async () => {
  const text = "前文\n\n\\[\nx^2\n\\]\n\n$$\ny\n$$\n\n后文";
  const { container } = render(<MarkdownView text={text} />);
  await waitFor(() =>
    expect(container.querySelector(".katex-display")).not.toBeNull(),
  );
  const blocks = [...container.querySelectorAll("[data-md-s]")].filter((e) =>
    e.querySelector(".katex-display"),
  );
  expect(
    blocks.map((e) =>
      text.slice(
        Number(e.getAttribute("data-md-s")),
        Number(e.getAttribute("data-md-e")),
      ),
    ),
  ).toEqual(["\\[\nx^2\n\\]", "$$\ny\n$$"]);
});

test("不渲染公式的地方：用户气泡与画布卡片里的 $ 保持原样，也不会去加载 KaTeX", () => {
  const text = "价格 $5 到 $6，\\(x\\)";
  for (const view of [
    <Markdown key="u" text={text} plain />,
    <MarkdownView key="c" text={text} light />,
  ]) {
    const { container } = render(view);
    // `\\(` 在普通 Markdown 里就是转义的括号
    expect(container.textContent).toBe("价格 $5 到 $6，(x)");
    expect(container.querySelector("code, .katex")).toBeNull();
    cleanup();
  }
});

test("流式输出期间公式保持 TeX 原文，定稿后才排版", async () => {
  const text = "先看 $a^2$ 再看\n\n$$\nb\n$$";
  const { container, rerender } = render(<Markdown text={text} streaming />);
  // KaTeX 已经加载好了（前面的用例），也不在流式期间排版
  await new Promise((r) => setTimeout(r, 50));
  expect(container.querySelector(".katex")).toBeNull();
  expect(container.querySelector("code.math-inline")?.textContent).toBe("a^2");
  rerender(<Markdown text={text} />);
  await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
  expect(container.querySelectorAll(".katex").length).toBe(2);
});
