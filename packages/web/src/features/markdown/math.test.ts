import { expect, test } from "vitest";
import { hasMath, texDelimiters } from "./math";

test("hasMath：有 $、\\( 或 \\[ 才可能有公式", () => {
  expect(hasMath("普通的一句话")).toBe(false);
  expect(hasMath("面积是 $x^2$")).toBe(true);
  expect(hasMath("面积是 \\(x^2\\)")).toBe(true);
  expect(hasMath("\\[x\\]")).toBe(true);
});

test("\\( \\) 与 \\[ \\] 改写成 $ 形式，长度不变", () => {
  const cases: [string, string][] = [
    ["设 \\(x^2\\) 为面积", "设 $ x^2 $ 为面积"],
    ["\\[E=mc^2\\]", "$$E=mc^2$$"],
    ["前\n\\[\nE=mc^2\n\\]\n后", "前\n$$\nE=mc^2\n$$\n后"],
    ["\\(a\\) 和 \\(b\\)", "$ a $ 和 $ b $"],
  ];
  for (const [src, out] of cases) {
    expect(texDelimiters(src)).toBe(out);
    expect(texDelimiters(src)).toHaveLength(src.length);
  }
});

test("代码里的不动：围栏块（含没收尾的）、行内代码", () => {
  const fenced = "```tex\n\\(x\\) \\[y\\]\n```\n外面 \\(z\\)";
  expect(texDelimiters(fenced)).toBe(
    "```tex\n\\(x\\) \\[y\\]\n```\n外面 $ z $",
  );
  const open = "```\n\\(x\\)";
  expect(texDelimiters(open)).toBe(open);
  const tilde = "~~~\n\\(x\\)\n~~~\n\\(y\\)";
  expect(texDelimiters(tilde)).toBe("~~~\n\\(x\\)\n~~~\n$ y $");
  expect(texDelimiters("写作 `\\(x\\)` 即可，或 \\(y\\)")).toBe(
    "写作 `\\(x\\)` 即可，或 $ y $",
  );
  // 四个反引号的围栏里有三个反引号的行：不算收尾
  const nested = "````md\n```\n\\(x\\)\n```\n````\n\\(y\\)";
  expect(texDelimiters(nested)).toBe("````md\n```\n\\(x\\)\n```\n````\n$ y $");
});

test("不动的情况：没有配对、转义过的、跨空行的", () => {
  for (const s of [
    "只有开头 \\(x",
    "只有结尾 x\\)",
    "转义的 \\\\(x\\\\)",
    "跨段落 \\(x\n\ny\\)",
    "\\[ 没收尾\n\n后面 \\]",
    "没有公式",
  ])
    expect(texDelimiters(s)).toBe(s);
});

test("流式中途：公式写到一半不改，写完才改；含 emoji 时下标也对", () => {
  expect(texDelimiters("先 \\(x^")).toBe("先 \\(x^");
  expect(texDelimiters("先 \\(x^2\\)")).toBe("先 $ x^2 $");
  expect(texDelimiters("😀 \\(x\\) 😀 \\[y\\]")).toBe("😀 $ x $ 😀 $$y$$");
});
