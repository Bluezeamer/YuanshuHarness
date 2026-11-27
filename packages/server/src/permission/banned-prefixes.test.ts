// 禁用前缀清单（docs/model/permission-rules.md §5）：恰好等于才算禁用。
import { describe, expect, test } from "vitest";
import { BANNED_PREFIXES, isBannedPrefix } from "./banned-prefixes.js";

// 自加里 Codex 清单没有的项。
const LOCAL_ONLY = [["su"], ["doas"], ["eval"], ["exec"], ["xargs"], ["nohup"]];

describe("清单内容", () => {
  test("条数 = Codex 88 + 自加 6", () => {
    expect(BANNED_PREFIXES).toHaveLength(88 + LOCAL_ONLY.length);
  });

  test("自加的六项都在清单里", () => {
    for (const w of LOCAL_ONLY)
      expect(
        BANNED_PREFIXES.some((b) => b.length === 1 && b[0] === w[0]),
        String(w[0]),
      ).toBe(true);
  });

  test("逐条命中（每条与自己完全相等）", () => {
    for (const b of BANNED_PREFIXES)
      expect(isBannedPrefix([...b]), b.join(" ")).toBe(true);
  });

  test("清单里的项没有重复", () => {
    const keys = BANNED_PREFIXES.map((b) => JSON.stringify(b));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("精确相等才算", () => {
  test.each([
    ["python3", ["python3"]],
    ["bash", ["bash"]],
    ["bash -c", ["bash", "-c"]],
    ["git", ["git"]],
    ["npm run", ["npm", "run"]],
    ["su", ["su"]],
    ["nohup", ["nohup"]],
  ])("禁用：%s", (_n, words) => {
    expect(isBannedPrefix(words)).toBe(true);
  });

  test.each([
    ["带脚本的 python3", ["python3", "scripts/x.py"]],
    ["带 -c 内容的 python3", ["python3", "-c", "print(1)"]],
    ["git 子命令", ["git", "commit"]],
    ["npm 子命令", ["npm", "test"]],
    ["长于禁用项", ["bash", "-c", "ls"]],
    ["只是禁用项的前缀", ["bash", "-"]],
    ["空数组", []],
  ])("不禁用：%s", (_n, words) => {
    expect(isBannedPrefix(words)).toBe(false);
  });
});
