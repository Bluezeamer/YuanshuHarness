// IM 命令解析（docs/model/im.md §6）。
import { expect, test } from "vitest";
import { IM_COMMANDS, parseCommand } from "./commands.js";

test("已知命令都解析得出来", () => {
  for (const name of IM_COMMANDS)
    expect(parseCommand(`/${name}`)).toEqual({ name, args: "" });
});

test("别名 s 是 switch", () => {
  expect(parseCommand("/s")).toEqual({ name: "switch", args: "" });
  expect(parseCommand("/s 42")).toEqual({ name: "switch", args: "42" });
});

test("大小写不敏感", () => {
  expect(parseCommand("/HELP")).toEqual({ name: "help", args: "" });
  expect(parseCommand("/Switch 42")).toEqual({ name: "switch", args: "42" });
});

test("全角斜杠也认", () => {
  expect(parseCommand("／help")).toEqual({ name: "help", args: "" });
  expect(parseCommand("／pair ABCD")).toEqual({ name: "pair", args: "ABCD" });
});

test("首词后面必须是空白或结尾：/newfoo 不是 /new", () => {
  expect(parseCommand("/newfoo")).toBeNull();
  expect(parseCommand("/switchx 1")).toBeNull();
  expect(parseCommand("/helpme")).toBeNull();
  // 反过来，空白之后的内容都算参数
  expect(parseCommand("/new foo")).toEqual({ name: "new", args: "foo" });
});

test("参数去首尾空白，可为空串", () => {
  expect(parseCommand("/deny 理由 是 这个")).toEqual({
    name: "deny",
    args: "理由 是 这个",
  });
  expect(parseCommand("/deny    ")).toEqual({ name: "deny", args: "" });
  expect(parseCommand("/deny\n 多行\n参数 ")).toEqual({
    name: "deny",
    args: "多行\n参数",
  });
});

test("前后空白不影响", () => {
  expect(parseCommand("   /help  ")).toEqual({ name: "help", args: "" });
  expect(parseCommand("\n/ws 2\n")).toEqual({ name: "ws", args: "2" });
});

test("未知的 /xxx 与普通文字都是 null（网关当普通文字发）", () => {
  expect(parseCommand("/xxx")).toBeNull();
  expect(parseCommand("/skill:foo")).toBeNull();
  expect(parseCommand("你好")).toBeNull();
  expect(parseCommand("")).toBeNull();
  expect(parseCommand("   ")).toBeNull();
  expect(parseCommand("/")).toBeNull();
  expect(parseCommand("/ 你好")).toBeNull();
  // 只认开头的斜杠：句子中间的不算
  expect(parseCommand("先 /help 一下")).toBeNull();
});
