import { expect, test } from "vitest";
import { type Box, neighbor, ownsArrows } from "./layoutKeys";

test("方向键只在 macOS 的输入框与文本域里让给控件；CodeMirror 里照样聚焦窗格（键盘焦点会被送进去，不能出不来）", () => {
  const cm = document.createElement("div");
  cm.className = "cm-editor";
  const line = document.createElement("div");
  cm.append(line);
  const input = document.createElement("input");
  const plain = document.createElement("div");
  expect(ownsArrows(line, false)).toBe(false);
  expect(ownsArrows(line, true)).toBe(false);
  expect(ownsArrows(input, false)).toBe(false);
  expect(ownsArrows(input, true)).toBe(true);
  expect(ownsArrows(plain, true)).toBe(false);
  expect(ownsArrows(null, true)).toBe(false);
});

const box = (pid: string, l: number, t: number, r: number, b: number): Box => ({
  pid,
  left: l,
  top: t,
  right: r,
  bottom: b,
});

// 左边一个整高窗格 A；右边上下两个 B、C
const L = [
  box("A", 0, 0, 500, 700),
  box("B", 505, 0, 1000, 350),
  box("C", 505, 355, 1000, 700),
];

test("neighbor：往右取重叠更长的那个；往左回到 A；上下只在同一列里找", () => {
  expect(neighbor(L, "A", "right")).toBe("B"); // B、C 一样近，重叠一样长 → 先出现的
  expect(neighbor(L, "B", "left")).toBe("A");
  expect(neighbor(L, "C", "left")).toBe("A");
  expect(neighbor(L, "B", "down")).toBe("C");
  expect(neighbor(L, "C", "up")).toBe("B");
});

test("neighbor：已在这一侧的边上返回 null；对不上 from 也是 null", () => {
  expect(neighbor(L, "A", "left")).toBeNull();
  expect(neighbor(L, "A", "up")).toBeNull();
  expect(neighbor(L, "B", "up")).toBeNull();
  expect(neighbor(L, "C", "right")).toBeNull();
  expect(neighbor(L, "Z", "right")).toBeNull();
});

test("neighbor：不重叠的不算（斜对角）；有的更近就取更近的，同样近取重叠长的", () => {
  const g = [
    box("A", 0, 0, 400, 400),
    box("D", 405, 405, 800, 800), // 斜对角：往右、往下都不重叠
    box("E", 405, 0, 800, 100), // 往右：重叠 100
    box("F", 405, 100, 800, 400), // 往右：重叠 300，同样近
    box("G", 900, 0, 1200, 400), // 更远
  ];
  expect(neighbor(g, "A", "right")).toBe("F");
  expect(neighbor(g, "A", "down")).toBeNull();
  expect(
    neighbor(
      g.filter((b) => b.pid !== "E" && b.pid !== "F"),
      "A",
      "right",
    ),
  ).toBe("G");
});
