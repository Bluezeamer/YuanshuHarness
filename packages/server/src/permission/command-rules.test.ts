// 前缀规则的匹配、存取与显示（docs/model/permission-rules.md §4）。
import { describe, expect, test } from "vitest";
import {
  type CommandRule,
  describeCommandRule,
  parseCommandRule,
  ruleMatches,
  serializeCommandRule,
} from "./command-rules.js";

const SHA = "a".repeat(64);

describe("ruleMatches：按词前缀", () => {
  test.each([
    ["相等", ["git", "commit"], ["git", "commit"], true],
    ["更长命中", ["git", "commit"], ["git", "commit", "-m", "x"], true],
    ["更短不命中", ["git", "commit"], ["git"], false],
    ["逐词而不是字符串前缀", ["git", "comm"], ["git", "commit"], false],
    ["首词只是字符串前缀", ["git"], ["github", "x"], false],
    ["完全不同", ["cargo", "build"], ["npm", "test"], false],
    ["首词之后不同", ["git", "commit"], ["git", "push"], false],
  ])("%s", (_n, prefix, words, hit) => {
    expect(ruleMatches({ prefix }, words, null)).toBe(hit);
  });

  test("规则不带 sha256 时不看 script", () => {
    const rule: CommandRule = { prefix: ["bash", "x.sh"] };
    expect(ruleMatches(rule, ["bash", "x.sh"], { sha256: SHA })).toBe(true);
    expect(ruleMatches(rule, ["bash", "x.sh"], null)).toBe(true);
  });
});

describe("ruleMatches：脚本哈希", () => {
  const rule: CommandRule = { prefix: ["bash", "/x/run.sh"], sha256: SHA };

  test("哈希相等才命中", () => {
    expect(ruleMatches(rule, ["bash", "/x/run.sh"], { sha256: SHA })).toBe(
      true,
    );
    expect(
      ruleMatches(rule, ["bash", "/x/run.sh"], { sha256: "b".repeat(64) }),
    ).toBe(false);
  });

  test("没有脚本（读不到 / 不是脚本命令）不命中", () => {
    expect(ruleMatches(rule, ["bash", "/x/run.sh"], null)).toBe(false);
  });

  test("词前缀也要命中", () => {
    expect(ruleMatches(rule, ["bash", "/x/other.sh"], { sha256: SHA })).toBe(
      false,
    );
  });
});

describe("parseCommandRule：宽容反序列化", () => {
  test.each([
    "not json",
    "",
    "null",
    "1",
    '"git commit"',
    "[]",
    '[""]',
    "[1]",
    '["git",1]',
    '["git",null]',
    "{}",
    '{"prefix":[]}',
    '{"prefix":["git"]}',
    `{"prefix":"git","sha256":"${SHA}"}`,
    '{"prefix":["git"],"sha256":"abc"}',
    `{"prefix":["git"],"sha256":"${"A".repeat(64)}"}`,
    `{"prefix":[""],"sha256":"${SHA}"}`,
  ])("垃圾输入返回 null 且不抛：%s", (value) => {
    expect(() => parseCommandRule(value)).not.toThrow();
    expect(parseCommandRule(value)).toBeNull();
  });

  test.each([
    ['["git","commit"]', { prefix: ["git", "commit"] }],
    ['["python3","/abs/x.py"]', { prefix: ["python3", "/abs/x.py"] }],
    [
      `{"prefix":["bash","/x/run.sh"],"sha256":"${SHA}"}`,
      { prefix: ["bash", "/x/run.sh"], sha256: SHA },
    ],
  ])("合法输入：%s", (value, want) => {
    expect(parseCommandRule(value)).toEqual(want);
  });
});

describe("序列化往返", () => {
  test.each([
    { prefix: ["git", "commit"] },
    { prefix: ["cargo"], sha256: SHA },
  ])("%o", (rule) => {
    expect(parseCommandRule(serializeCommandRule(rule))).toEqual(rule);
  });

  test("存库形状：普通规则是数组，脚本规则是对象", () => {
    expect(serializeCommandRule({ prefix: ["git", "commit"] })).toBe(
      '["git","commit"]',
    );
    expect(
      serializeCommandRule({ prefix: ["bash", "/x.sh"], sha256: SHA }),
    ).toBe(`{"prefix":["bash","/x.sh"],"sha256":"${SHA}"}`);
  });
});

describe("describeCommandRule：设置页的显示", () => {
  test.each([
    [{ prefix: ["git", "commit"] }, "git commit …"],
    [{ prefix: ["cargo"] }, "cargo …"],
    [
      { prefix: ["python3", "/abs/x.py"], sha256: SHA },
      "python3 /abs/x.py（内容已钉住）",
    ],
    [{ prefix: ["git", "commit", "-m", "a b"] }, "git commit -m 'a b' …"],
  ])("%o", (rule, want) => {
    expect(describeCommandRule(rule)).toBe(want);
  });
});
