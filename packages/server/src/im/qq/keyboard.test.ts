// 选项画成 QQ 内联键盘：最多 10 个、每行 2 个、label 按字符截 10、回调按钮（docs/model/im.md §7、§11）。
import { expect, test } from "vitest";
import { keyboardOf } from "./keyboard.js";

const choicesOf = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    value: `v${i + 1}`,
    label: `选项${i + 1}`,
  }));

const rowsOf = (kb: ReturnType<typeof keyboardOf>) => kb.content.rows;

test("每行 2 个按钮", () => {
  const rows = rowsOf(keyboardOf(choicesOf(4)));
  expect(rows.map((r) => r.buttons.length)).toEqual([2, 2]);
});

test("奇数个也照 2 个一行排，最后一行只有一个", () => {
  const rows = rowsOf(keyboardOf(choicesOf(3)));
  expect(rows.map((r) => r.buttons.length)).toEqual([2, 1]);
});

test("超过 10 个只画前 10 个", () => {
  const rows = rowsOf(keyboardOf(choicesOf(13)));
  expect(rows).toHaveLength(5);
  expect(rows.flatMap((r) => r.buttons)).toHaveLength(10);
  expect(rows.flatMap((r) => r.buttons).at(-1)?.action.data).toBe("v10");
});

test("id 是从 1 起的序号字符串", () => {
  const ids = rowsOf(keyboardOf(choicesOf(3))).flatMap((r) =>
    r.buttons.map((b) => b.id),
  );
  expect(ids).toEqual(["1", "2", "3"]);
});

test("label 按字符截 10，中文与 emoji 都不切坏", () => {
  const kb = keyboardOf([
    { value: "a", label: "一二三四五六七八九十甲乙" },
    { value: "b", label: "🤔👍🎉🚀🔥💡✅🎯🎨🧩🧪🎁" },
  ]);
  const buttons = rowsOf(kb).flatMap((r) => r.buttons);
  expect(buttons[0]?.render_data.label).toBe("一二三四五六七八九十");
  expect(buttons[1]?.render_data.label).toBe("🤔👍🎉🚀🔥💡✅🎯🎨🧩");
  expect([...(buttons[1]?.render_data.label ?? "")]).toHaveLength(10);
  expect(buttons[0]?.render_data.visited_label).toBe("一二三四五六七八九十");
});

test("action 是回调按钮（type 1），data 原样等于 value，所有人可点", () => {
  const kb = keyboardOf([{ value: "prompt-1:allow", label: "通过" }]);
  const button = rowsOf(kb)[0]?.buttons[0];
  expect(button?.action).toEqual({
    type: 1,
    permission: { type: 2 },
    data: "prompt-1:allow",
  });
  expect(button?.render_data.style).toBe(1);
});

test("没有选项时 rows 是空的（不出空键盘）", () => {
  expect(rowsOf(keyboardOf([]))).toEqual([]);
});
