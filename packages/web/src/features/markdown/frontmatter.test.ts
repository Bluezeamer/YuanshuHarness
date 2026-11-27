import { expect, test } from "vitest";
import { frontmatterOf, parseProperties } from "./frontmatter";

test("键值：引号去掉、行内值与多行文字、列表项用逗号连起来、注释与空行跳过", () => {
  const block = [
    "---",
    'name: "my-skill"',
    "description: >",
    "  第一行",
    "  第二行",
    "# 注释",
    "",
    "tags:",
    "  - a",
    "  - 'b c'",
    "empty:",
    "---",
  ].join("\n");
  expect(parseProperties(block)).toEqual([
    { key: "name", value: "my-skill" },
    { key: "description", value: "第一行 第二行" },
    { key: "tags", value: "a, b c" },
    { key: "empty", value: "" },
  ]);
});

test("值里带冒号（网址、时间）不被当成新的键", () => {
  expect(parseProperties("---\nurl: https://a.b/c\nat: 10:30\n---")).toEqual([
    { key: "url", value: "https://a.b/c" },
    { key: "at", value: "10:30" },
  ]);
});

test("文档开头才算；长度到收尾行末尾；只是分隔线或没有收尾的不算", () => {
  const text = "---\nname: x\n---\n# 标题\n";
  expect(frontmatterOf(text)?.length).toBe("---\nname: x\n---".length);
  expect(frontmatterOf("---\nname: x\n...\n正文")?.properties).toEqual([
    { key: "name", value: "x" },
  ]);
  expect(frontmatterOf("正文\n---\nname: x\n---\n")).toBeNull();
  expect(frontmatterOf("---\nname: x\n\n# 标题\n")).toBeNull();
  expect(frontmatterOf("---\n\n# 标题\n\n---\n")).toBeNull();
});
