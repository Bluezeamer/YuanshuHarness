// 前缀推导与四道闸（docs/model/permission-rules.md §5）。
import { describe, expect, test } from "vitest";
import {
  derivePrefix,
  type PrefixInput,
  type PrefixSegment,
} from "./prefix.js";

const seg = (words: string[], scriptAt?: number): PrefixSegment =>
  scriptAt === undefined ? { words } : { words, scriptAt };

/** 所有段都要问。 */
const all = (): PrefixInput["allowed"] => () => false;
/** 只有 index 0 放行。 */
const exceptFirst = (): PrefixInput["allowed"] => (_seg, i) => i === 0;

describe("要走规则的那几段", () => {
  test("没有段要问时返回 null", () => {
    expect(
      derivePrefix({
        segments: [seg(["ls"])],
        allowed: () => true,
      }),
    ).toBeNull();
    expect(derivePrefix({ segments: [], allowed: all() })).toBeNull();
  });

  test("allowed 回调拿到段与下标", () => {
    const seen: [readonly string[], number][] = [];
    derivePrefix({
      segments: [seg(["ls"]), seg(["npm", "test"])],
      allowed: (s, i) => {
        seen.push([s.words, i]);
        return true;
      },
    });
    expect(seen).toEqual([
      [["ls"], 0],
      [["npm", "test"], 1],
    ]);
  });
});

describe("兜底：整段词当前缀", () => {
  test("一段要问时用整段词", () => {
    expect(
      derivePrefix({ segments: [seg(["npm", "test"])], allowed: all() }),
    ).toEqual(["npm", "test"]);
  });

  test("不能原样返回输入数组", () => {
    const words = ["npm", "test"];
    const out = derivePrefix({ segments: [seg(words)], allowed: all() });
    expect(out).toEqual(words);
    expect(out).not.toBe(words);
    out?.push("x");
    expect(words).toEqual(["npm", "test"]);
  });

  test("放行的段不用被前缀覆盖", () => {
    expect(
      derivePrefix({
        segments: [seg(["ls"]), seg(["npm", "test"])],
        allowed: exceptFirst(),
      }),
    ).toEqual(["npm", "test"]);
  });
});

describe("建议前缀：合格与不合格", () => {
  test("合格的建议优先于兜底", () => {
    expect(
      derivePrefix({
        segments: [seg(["npm", "test", "--", "--watch"])],
        suggested: ["npm", "test"],
        allowed: all(),
      }),
    ).toEqual(["npm", "test"]);
  });

  test.each([
    ["不是数组", "npm run"],
    ["元素不是字符串", ["npm", 1]],
    ["空数组", []],
    ["null", null],
    ["对象", { prefix: ["npm"] }],
  ])("不合格的建议静默落到兜底：%s", (_n, suggested) => {
    expect(() =>
      derivePrefix({
        segments: [seg(["npm", "test", "--watch"])],
        suggested,
        allowed: all(),
      }),
    ).not.toThrow();
    expect(
      derivePrefix({
        segments: [seg(["npm", "test", "--watch"])],
        suggested,
        allowed: all(),
      }),
    ).toEqual(["npm", "test", "--watch"]);
  });

  test("建议不是所有待问段的前缀时不用它", () => {
    expect(
      derivePrefix({
        segments: [seg(["npm", "test", "--watch"]), seg(["cargo", "build"])],
        suggested: ["npm", "test"],
        allowed: all(),
      }),
    ).toBeNull();
  });

  test("建议同时盖住所有待问段才通过", () => {
    expect(
      derivePrefix({
        segments: [
          seg(["cargo", "build", "--release"]),
          seg(["cargo", "test"]),
        ],
        suggested: ["cargo"],
        allowed: all(),
      }),
    ).toEqual(["cargo"]);
  });

  test("两段要问的段词相同也不兜底（兜底只给单段）", () => {
    expect(
      derivePrefix({
        segments: [seg(["npm", "test"]), seg(["npm", "test"])],
        allowed: all(),
      }),
    ).toBeNull();
  });

  test("多段都要问时没有兜底", () => {
    expect(
      derivePrefix({
        segments: [seg(["npm", "test"]), seg(["cargo", "build"])],
        allowed: all(),
      }),
    ).toBeNull();
  });
});

describe("闸一：字面量与词数", () => {
  test.each([
    ["变量展开", ["npm", "$HOME"]],
    ["命令替换", ["npm", "`id`"]],
    ["通配符星号", ["npm", "*.ts"]],
    ["通配符问号", ["npm", "a?"]],
    ["方括号", ["npm", "[ab]"]],
    ["花括号左", ["npm", "{a,b"]],
    ["花括号右", ["npm", "a,b}"]],
    ["波浪线", ["~/x"]],
    ["井号", ["npm", "#x"]],
    ["换行", ["npm", "run\nrm"]],
    ["空词", ["npm", ""]],
  ])("拒：%s", (_n, words) => {
    expect(
      derivePrefix({
        segments: [seg(words)],
        suggested: words,
        allowed: all(),
      }),
    ).toBeNull();
  });

  test("词数上限 16", () => {
    const ok = Array.from({ length: 16 }, (_, i) => `a${i}`);
    expect(
      derivePrefix({ segments: [seg(ok)], suggested: ok, allowed: all() }),
    ).toEqual(ok);
    const tooMany = Array.from({ length: 17 }, (_, i) => `a${i}`);
    expect(
      derivePrefix({
        segments: [seg(tooMany)],
        suggested: tooMany,
        allowed: all(),
      }),
    ).toBeNull();
  });
});

describe("闸二：禁用清单（精确相等）", () => {
  test("裸解释器被拒，带脚本的写法可以", () => {
    // 建议是裸 python3：被拒，落到兜底的整段词
    expect(
      derivePrefix({
        segments: [seg(["python3", "scripts/x.py"])],
        suggested: ["python3"],
        allowed: all(),
      }),
    ).toEqual(["python3", "scripts/x.py"]);
    // 整段词本身恰好是禁用项：连兜底也过不了
    expect(
      derivePrefix({
        segments: [seg(["python3"])],
        suggested: ["python3"],
        allowed: all(),
      }),
    ).toBeNull();
  });

  test("多段都要问时，禁用项的建议没有兜底可退", () => {
    expect(
      derivePrefix({
        segments: [seg(["npm", "run", "build"]), seg(["npm", "run", "test"])],
        suggested: ["npm", "run"],
        allowed: all(),
      }),
    ).toBeNull();
  });
});

describe("闸三：必须覆盖到脚本词", () => {
  test("建议只到解释器时被拒，兜底覆盖整段", () => {
    expect(
      derivePrefix({
        segments: [seg(["python3", "/abs/x.py"], 1)],
        suggested: ["python3"],
        allowed: all(),
      }),
    ).toEqual(["python3", "/abs/x.py"]);
  });

  test("含选项的脚本段：前缀要越过 scriptAt", () => {
    const s = seg(["python3", "-u", "/abs/x.py"], 2);
    expect(
      derivePrefix({
        segments: [s],
        suggested: ["python3", "-u"],
        allowed: all(),
      }),
    ).toEqual(["python3", "-u", "/abs/x.py"]);
    expect(
      derivePrefix({
        segments: [s],
        suggested: ["python3", "-u", "/abs/x.py"],
        allowed: all(),
      }),
    ).toEqual(["python3", "-u", "/abs/x.py"]);
  });

  test("没有脚本的段不受此闸影响", () => {
    expect(
      derivePrefix({
        segments: [seg(["python3", "scripts/x.py"])],
        suggested: ["python3"],
        allowed: all(),
      }),
    ).toEqual(["python3", "scripts/x.py"]);
  });
});

describe("闸四：待问段的词前缀", () => {
  test.each([
    ["逐词相等才算", ["git", "comm"], ["git", "commit"]],
    ["比段更长", ["git", "commit", "-m"], ["git", "commit"]],
    ["首词不同", ["cargo", "build"], ["npm", "build"]],
  ])("建议 %s 时被拒", (_n, suggested, words) => {
    expect(
      derivePrefix({ segments: [seg(words)], suggested, allowed: all() }),
    ).toEqual(words);
  });
});
