import { expect, test } from "vitest";
import { canvasFileLabel, wholeLines } from "./quote";

test("来源标签：主机名:绝对路径（落在 .canvas 里）:行号区间；单行不写区间；没有行号只写路径", () => {
  expect(
    canvasFileLabel("Server", "/p", "产品/访谈.md", { from: 3, to: 5 }),
  ).toBe("Server:/p/.canvas/产品/访谈.md:L3-L5");
  expect(canvasFileLabel("Server", "/p", "a.md", { from: 4, to: 4 })).toBe(
    "Server:/p/.canvas/a.md:L4",
  );
  expect(canvasFileLabel("GPU 机", "/srv/x/", "a.md", null)).toBe(
    "GPU 机:/srv/x/.canvas/a.md",
  );
});

test("整个文件的行数：末尾的换行不算一行", () => {
  expect(wholeLines("a\nb\nc\n")).toEqual({ from: 1, to: 3 });
  expect(wholeLines("a\nb\nc")).toEqual({ from: 1, to: 3 });
  expect(wholeLines("")).toEqual({ from: 1, to: 1 });
});
