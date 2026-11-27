import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { LocalEnv } from "../env/local.js";
import {
  analyzeCommand,
  commandSegments,
  isReadOnlyCommand,
  normalizeCommand,
  rememberable,
} from "./bash.js";
import type { CommandRule } from "./command-rules.js";
import { type Action, type Ctx, decide } from "./decide.js";
import { isInside, isSensitive, resolveTarget } from "./paths.js";

const root = mkdtempSync(path.join(tmpdir(), "yuanshu-perm-"));
const cwd = path.join(root, "proj");
const outside = path.join(root, "outside");
mkdirSync(cwd);
mkdirSync(outside);
writeFileSync(path.join(outside, "secret.txt"), "x");
symlinkSync(outside, path.join(cwd, "link"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ctx = (over: Partial<Ctx> = {}): Ctx => ({
  tier: "rules",
  cwd,
  pathRules: [],
  commandRules: [],
  ...over,
});
const target = async (p: string) => {
  const r = (await resolveTarget(p, cwd, new LocalEnv())) as string;
  return { path: r, dir: path.dirname(r) };
};
const pathAct = async (
  p: string,
  access: "read" | "write" = "read",
): Promise<Action> => ({
  kind: "path",
  access,
  targets: [await target(p)],
});
/** 前缀规则：`rule("git", "commit")`；脚本规则带第二个参数 sha256。 */
const rule = (...prefix: string[]): CommandRule => ({ prefix });
const cmdAct = async (
  line: string,
  resolved: string[] = [],
  extra: Partial<Extract<Action, { kind: "command" }>> = {},
): Promise<Extract<Action, { kind: "command" }>> => {
  const a = await analyzeCommand(line);
  const segs = await commandSegments(line);
  return {
    kind: "command",
    line,
    words: a.words,
    resolved,
    // 这里不查脚本文件：不带 -c 的 shell 一律当看不清
    opaque: a.opaque || a.bareShells.length > 0,
    segments:
      segs?.map((s) => ({ words: s.words, readOnly: s.readOnly })) ?? null,
    eligible: await rememberable(line),
    sudo: a.words.includes("sudo"),
    ...extra,
  };
};

describe("R3 路径判定", () => {
  test.each([
    ["cwd 内相对路径", "a/b.txt", "allow"],
    ["cwd 内尚不存在的深层路径", "x/y/z.txt", "allow"],
    ["cwd 外绝对路径", path.join(outside, "secret.txt"), "ask"],
    ["用 .. 逃出 cwd", "../outside/secret.txt", "ask"],
    ["符号链接逃出 cwd", "link/secret.txt", "ask"],
    ["符号链接下尚不存在的文件", "link/new.txt", "ask"],
  ])("%s", async (_n, p, want) => {
    expect(decide(await pathAct(p), ctx()).verdict).toBe(want);
  });

  test("full 放行一切，含敏感路径", async () => {
    const full = ctx({ tier: "full" });
    expect(decide(await pathAct("/etc/passwd"), full).verdict).toBe("allow");
    expect(decide(await pathAct(".env"), full).verdict).toBe("allow");
  });

  test("isInside 不把同前缀兄弟目录当作内部", () => {
    expect(isInside("/a/b", "/a/bc")).toBe(false);
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
  });
});

describe("R4 敏感路径", () => {
  test.each([
    ".env",
    ".env.local",
    "sub/.ssh/id",
    "a/.aws/credentials",
    "k/.kube/config",
    ".gnupg/x",
    ".npmrc",
    ".netrc",
    "id_rsa",
    "id_ed25519.pub",
    "c.pem",
    "c.key",
  ])("%s 在 cwd 内也要问且不可记住", async (p) => {
    const d = decide(await pathAct(p, "write"), ctx());
    expect(d).toEqual({ verdict: "ask", remember: null, reviewable: false });
  });

  test("已记住的目录规则不放行敏感路径", async () => {
    const d = decide(
      await pathAct(".env"),
      ctx({ pathRules: [{ access: "write", value: cwd }] }),
    );
    expect(d.verdict).toBe("ask");
  });

  test("普通文件名不误判", () => {
    expect(isSensitive("env.ts")).toBe(false);
    expect(isSensitive("monkey.txt")).toBe(false);
  });

  test("命令里的敏感词同样要问，即使整条是只读命令或已记住", async () => {
    const a = await cmdAct("cat .env");
    expect(a.segments?.every((s) => s.readOnly)).toBe(true);
    expect(decide(a, ctx()).verdict).toBe("ask");
    const b = await cmdAct("cp x ~/.ssh/id_rsa");
    expect(
      decide(b, ctx({ commandRules: [rule("cp", "x", "~/.ssh/id_rsa")] })),
    ).toEqual({
      verdict: "ask",
      remember: null,
      reviewable: false,
    });
  });
});

describe("R4 敏感命令变体", () => {
  test.each([
    "cat .env*",
    "bash -c 'cat .env'",
    'eval "cat .env"',
    "sh -c 'cat .ssh/id_rsa'",
  ])("%s：ask、不可记住、不交审核", async (c) => {
    expect(decide(await cmdAct(c), ctx())).toEqual({
      verdict: "ask",
      remember: null,
      reviewable: false,
    });
  });

  test("无法分析的 shell 包装：不放行、不可记住", async () => {
    expect(decide(await cmdAct("bash -c 'cat $F'"), ctx())).toEqual({
      verdict: "ask",
      remember: null,
      reviewable: false,
    });
  });
});

describe("R6 记住规则", () => {
  const f = path.join(outside, "secret.txt");
  test("读规则只放行读，写规则放行读写", async () => {
    const read = ctx({ pathRules: [{ access: "read", value: outside }] });
    const write = ctx({ pathRules: [{ access: "write", value: outside }] });
    expect(decide(await pathAct(f, "read"), read).verdict).toBe("allow");
    expect(decide(await pathAct(f, "write"), read).verdict).toBe("ask");
    expect(decide(await pathAct(f, "read"), write).verdict).toBe("allow");
    expect(decide(await pathAct(f, "write"), write).verdict).toBe("allow");
  });

  test("路径动作记住目标所在目录", async () => {
    const d = decide(await pathAct(f, "write"), ctx());
    expect(d).toMatchObject({
      verdict: "ask",
      remember: { kind: "path", access: "write", value: outside },
    });
  });

  test("命令规则按词前缀：后面的参数不限，词是逐个相等而不是字符串前缀，每一段都要被覆盖", async () => {
    const c = ctx({ commandRules: [rule("npm", "test")] });
    expect(decide(await cmdAct("npm test"), c).verdict).toBe("allow");
    expect(decide(await cmdAct("npm   test"), c).verdict).toBe("allow");
    expect(decide(await cmdAct("npm test -u"), c).verdict).toBe("allow");
    expect(decide(await cmdAct("npm testing"), c).verdict).toBe("ask");
    expect(decide(await cmdAct("npm"), c).verdict).toBe("ask");
    expect(decide(await cmdAct("npm test && rm -rf x"), c).verdict).toBe("ask");
    // 另一段是只读命令，或同样被规则覆盖：整条放行
    expect(decide(await cmdAct("npm test && ls"), c).verdict).toBe("allow");
    const two = ctx({
      commandRules: [rule("npm", "test"), rule("rm", "-rf", "x")],
    });
    expect(decide(await cmdAct("npm test && rm -rf x"), two).verdict).toBe(
      "allow",
    );
  });

  test("无法解析的命令（重定向等）不吃任何规则", async () => {
    const c = ctx({ commandRules: [rule("npm", "test")] });
    expect(decide(await cmdAct("npm test > out.log"), c).verdict).toBe("ask");
  });
});

describe("R5 只读白名单", () => {
  test.each([
    "ls -la",
    "cat a.txt | head -n 5",
    "git rev-parse HEAD && git ls-files",
    "git branch --show-current; pwd",
    "find . -name '*.ts'",
    "rg foo src",
    "sed -n 1,5p a.txt",
    'echo "hello world"',
  ])("放行 %s", async (c) => {
    expect(await isReadOnlyCommand(c)).toBe(true);
  });

  test.each([
    ["重定向", "echo x > f"],
    ["追加重定向", "echo x >> f"],
    ["命令替换", "echo $(whoami)"],
    ["反引号", "echo `whoami`"],
    ["变量展开", "echo $HOME"],
    ["双引号内展开", 'echo "$HOME"'],
    ["子 shell", "(ls)"],
    ["后台符", "ls &"],
    ["换行", "ls\nrm -rf x"],
    ["find -exec", "find . -exec rm {} ;"],
    ["find -delete", "find . -delete"],
    ["git --output", "git diff --output=x"],
    ["git -c", "git -c core.pager=sh log"],
    ["git branch 创建", "git branch newbranch"],
    ["git push", "git push"],
    ["sort -o", "sort -o out in"],
    ["sed -i", "sed -i s/a/b/ f"],
    ["rg --pre", "rg --pre=sh x"],
    ["未知命令", "rm -rf x"],
    ["语法错误", "ls &&"],
    ["空", ""],
    ["转义", "ls a\\ b"],
    ["管道接危险命令", "ls | sh"],
    ["here-doc", "cat <<EOF"],
  ])("不放行：%s", async (_n, c) => {
    expect(await isReadOnlyCommand(c)).toBe(false);
  });
});

describe("R7 不吃矩阵「放行」的写法", () => {
  test.each([
    "bash -c ls",
    "sh x.sh",
    "env FOO=1 ls",
    "sudo ls",
    "ls && sudo rm x",
    "eval x",
    "xargs rm",
    "nohup x",
    "echo $(x)",
    "ls &&",
  ])("%s", async (c) => {
    expect(await rememberable(c)).toBe(false);
  });
  test("普通命令可记住并规范化", async () => {
    expect(await rememberable("npm   test")).toBe(true);
    expect(await normalizeCommand("npm   test  &&  ls")).toBe("npm test && ls");
    expect(await normalizeCommand("echo 'a b'")).toBe("echo 'a b'");
    expect(await normalizeCommand("echo $x")).toBeNull();
  });
});

describe("decide 其余", () => {
  test("命令规则外：可记住时附前缀规则（整段词），sudo 不可审核", async () => {
    expect(decide(await cmdAct("npm test"), ctx())).toEqual({
      verdict: "ask",
      remember: { kind: "command", access: null, rule: rule("npm", "test") },
      reviewable: true,
    });
    expect(decide(await cmdAct("sudo ls"), ctx())).toEqual({
      verdict: "ask",
      remember: null,
      reviewable: false,
    });
  });
});

describe("评审 M1#1：命令操作数解析后的真实路径", () => {
  const sensitive = [path.join(cwd, ".env")];

  test("原词无害但解析到敏感文件：只读白名单也强制审批，不可记住", async () => {
    const a = await cmdAct("cat public", sensitive);
    expect(a.segments?.every((s) => s.readOnly)).toBe(true);
    expect(decide(a, ctx())).toEqual({
      verdict: "ask",
      remember: null,
      reviewable: false,
    });
  });

  test("已记住的命令在链接改指敏感文件后不再放行", async () => {
    const a = await cmdAct("rm public", sensitive);
    expect(
      decide(a, ctx({ commandRules: [rule("rm", "public")] })).verdict,
    ).toBe("ask");
    // 链接指向普通文件时记住规则照常生效
    const b = await cmdAct("rm public", [path.join(cwd, "a.txt")]);
    expect(
      decide(b, ctx({ commandRules: [rule("rm", "public")] })).verdict,
    ).toBe("allow");
  });

  test("full 档位不受影响", async () => {
    const a = await cmdAct("cat public", sensitive);
    expect(decide(a, ctx({ tier: "full" })).verdict).toBe("allow");
  });
});

describe("脚本段与前缀「记住」", () => {
  const SHA = "a".repeat(64);
  const OTHER = "b".repeat(64);
  // 脚本已由调用方查过（不是 opaque）：段里带脚本词的位置与哈希
  const script = (sha256 = SHA) => ({
    opaque: false,
    segments: [
      {
        words: ["bash", "/p/run.sh"],
        readOnly: false,
        script: { at: 1, sha256 },
      },
    ],
  });
  const pinned = (sha256 = SHA): CommandRule => ({
    prefix: ["bash", "/p/run.sh"],
    sha256,
  });

  test("脚本规则：内容哈希相等才放行，哈希不等回到询问", async () => {
    const act = await cmdAct("bash run.sh", [], script());
    expect(decide(act, ctx({ commandRules: [pinned()] })).verdict).toBe(
      "allow",
    );
    expect(
      decide(
        await cmdAct("bash run.sh", [], script(OTHER)),
        ctx({ commandRules: [pinned()] }),
      ).verdict,
    ).toBe("ask");
  });

  test("没有哈希的前缀规则不放行脚本段，除非前缀盖到了脚本词", async () => {
    const act = await cmdAct("bash run.sh", [], script());
    // ["bash"] 盖不到脚本词：放行了就等于放行任意脚本
    expect(decide(act, ctx({ commandRules: [rule("bash")] })).verdict).toBe(
      "ask",
    );
    expect(
      decide(act, ctx({ commandRules: [rule("bash", "/p/run.sh")] })).verdict,
    ).toBe("allow");
  });

  test("记住：要问的是脚本段，规则带哈希；其余是整段词的前缀", async () => {
    const d = decide(await cmdAct("bash run.sh", [], script()), ctx());
    expect(d).toMatchObject({
      verdict: "ask",
      remember: { kind: "command", rule: pinned() },
    });
    const e = decide(await cmdAct("npm run build"), ctx());
    expect(e).toMatchObject({
      remember: { rule: { prefix: ["npm", "run", "build"] } },
    });
    expect(e).not.toHaveProperty("remember.rule.sha256");
  });

  test("两段都要问：整段词兜底给不出一个前缀，不提供记住；已被规则覆盖的段不算", async () => {
    const two = await cmdAct("make build && make test");
    expect(decide(two, ctx())).toMatchObject({ remember: null });
    const c = ctx({ commandRules: [rule("make", "build")] });
    expect(decide(two, c)).toMatchObject({
      remember: { rule: { prefix: ["make", "test"] } },
    });
  });

  test("裸解释器等禁用前缀不记住；含 sudo、无法解析的命令也不记住", async () => {
    expect(decide(await cmdAct("python3"), ctx())).toMatchObject({
      remember: null,
    });
    expect(decide(await cmdAct("git"), ctx())).toMatchObject({
      remember: null,
    });
    expect(decide(await cmdAct("sudo ls"), ctx())).toMatchObject({
      remember: null,
    });
    expect(decide(await cmdAct("npm test > out.log"), ctx())).toMatchObject({
      remember: null,
    });
  });

  test("矩阵放行：有资格的命令直放，解释器前缀、sudo、无法解析的不吃放行", async () => {
    const allow = ctx({ policy: { inside: "allow", outside: "allow" } });
    expect(decide(await cmdAct("make build"), allow).verdict).toBe("allow");
    expect(decide(await cmdAct("env A=1 make"), allow).verdict).toBe("ask");
    expect(decide(await cmdAct("make > out"), allow).verdict).toBe("ask");
  });
});
