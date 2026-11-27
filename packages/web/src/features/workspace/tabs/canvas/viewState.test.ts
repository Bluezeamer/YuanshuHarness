import { expect, test } from "vitest";
import { parseCanvasView } from "./viewState";

test("完整的记录原样解出来", () => {
  const v = {
    board: { board: "想法", x: -120, y: 40.5, zoom: 0.8 },
    note: { note: "a.md", mode: "source" },
  };
  expect(parseCanvasView(v)).toEqual(v);
});

test("坏字段按项丢弃，不连累另一项", () => {
  expect(
    parseCanvasView({
      board: { board: "想法", x: Number.NaN, y: 0, zoom: 1 },
      note: { note: "a.md", mode: "rendered" },
    }),
  ).toEqual({ board: null, note: { note: "a.md", mode: "rendered" } });
  expect(
    parseCanvasView({
      board: { board: "想法", x: 0, y: 0, zoom: 0 },
      note: { note: "a.md", mode: "x" },
    }),
  ).toEqual({ board: null, note: null });
});

test("不是对象就没有记录", () => {
  expect(parseCanvasView(null)).toBeNull();
  expect(parseCanvasView("x")).toBeNull();
});
