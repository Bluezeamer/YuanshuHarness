// ys 上的 find / grep：用 YsEnv 在临时目录上跑，覆盖 glob 的几种形态、grep 的开关与跳过规则。
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { virtualGlob, virtualGrep } from "./virtual-search.js";
import { YsEnv } from "./ys-env.js";

function setup() {
  const base = makeTmpDir("yuanshu-vsearch-");
  const home = path.join(base, "home");
  const files: Record<string, string | Buffer> = {
    "skills/a/SKILL.md": "# A\nHello World\nhello again\n",
    "skills/a/run.sh": "echo hello\r\n",
    "skills/a/sub/deep.md": "deep Hello\n",
    "skills/a/node_modules/x.md": "hello hidden\n",
    "skills/a/.git/config": "hello hidden\n",
    "skills/a/bin.dat": Buffer.from([104, 101, 108, 108, 111, 0, 1]),
    "workflows/w.js": "export default 1\n",
  };
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(home, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, data);
  }
  symlinkSync(
    path.join(home, "workflows"),
    path.join(home, "skills", "a", "wf"),
  );
  const env = new YsEnv({
    packageDir: path.join(base, "pkg"),
    home,
    attachmentsDir: path.join(base, "att"),
  });
  return { env, home };
}

describe("virtualGlob", () => {
  test("不含 / 的模式只比名字，含 / 的比相对路径", async () => {
    const { env } = setup();
    expect(await virtualGlob(env, "*.md", "/skills", 50)).toEqual([
      "/skills/a/SKILL.md",
      "/skills/a/sub/deep.md",
    ]);
    expect(await virtualGlob(env, "sub/*.md", "/skills/a", 50)).toEqual([
      "/skills/a/sub/deep.md",
    ]);
    // 含 / 又不以 / 或 **/ 开头：可以出现在任意深度
    expect(await virtualGlob(env, "sub/*.md", "/skills", 50)).toEqual([
      "/skills/a/sub/deep.md",
    ]);
    expect(await virtualGlob(env, "[!S]*.md", "/skills/a", 50)).toEqual([
      "/skills/a/sub/deep.md",
    ]);
    expect(await virtualGlob(env, "**/deep.md", "/skills", 50)).toEqual([
      "/skills/a/sub/deep.md",
    ]);
    expect(await virtualGlob(env, "*.{sh,js}", "/", 50)).toEqual([
      "/skills/a/run.sh",
      "/workflows/w.js",
    ]);
  });

  test("跳过 .git 与 node_modules、不进符号链接；limit 截断", async () => {
    const { env } = setup();
    const all = await virtualGlob(env, "*", "/skills/a", 50);
    expect(all.some((p) => /node_modules|\.git|\/wf\//.test(p))).toBe(false);
    expect(await virtualGlob(env, "*", "/skills/a", 2)).toHaveLength(2);
  });
});

describe("virtualGrep", () => {
  const key = (m: { file: string; line: number }) => `${m.file}:${m.line}`;

  test("正则、忽略大小写、literal", async () => {
    const { env } = setup();
    expect(
      (await virtualGrep(env, "/skills/a", { pattern: "Hello" }, 50)).map(key),
    ).toEqual(["/skills/a/SKILL.md:2", "/skills/a/sub/deep.md:1"]);
    expect(
      (
        await virtualGrep(
          env,
          "/skills/a",
          { pattern: "hello", ignoreCase: true },
          50,
        )
      ).map(key),
    ).toContain("/skills/a/SKILL.md:2");
    expect(
      await virtualGrep(
        env,
        "/skills/a",
        { pattern: "e.*o", literal: true },
        50,
      ),
    ).toEqual([]);
  });

  test("跳过 .git / node_modules / 二进制 / 符号链接；CRLF 去掉行尾回车", async () => {
    const { env } = setup();
    const found = await virtualGrep(
      env,
      "/skills/a",
      { pattern: "hello", ignoreCase: true },
      50,
    );
    expect(found.map((m) => m.file).sort()).toEqual([
      "/skills/a/SKILL.md",
      "/skills/a/SKILL.md",
      "/skills/a/run.sh",
      "/skills/a/sub/deep.md",
    ]);
    expect(found.find((m) => m.file.endsWith("run.sh"))?.text).toBe(
      "echo hello",
    );
  });

  test("glob 过滤、单文件搜索、limit、坏正则抛错", async () => {
    const { env } = setup();
    const only = await virtualGrep(
      env,
      "/skills/a",
      { pattern: "hello", ignoreCase: true, glob: "*.sh" },
      50,
    );
    expect(only.map(key)).toEqual(["/skills/a/run.sh:1"]);
    expect(
      (
        await virtualGrep(env, "/skills/a/SKILL.md", { pattern: "again" }, 50)
      ).map(key),
    ).toEqual(["/skills/a/SKILL.md:3"]);
    expect(
      await virtualGrep(
        env,
        "/skills/a",
        { pattern: "hello", ignoreCase: true },
        2,
      ),
    ).toHaveLength(2);
    await expect(
      virtualGrep(env, "/skills/a", { pattern: "(" }, 5),
    ).rejects.toThrow();
  });
});

test("起点读不了就如实抛错（子目录读不了才跳过）", async () => {
  const { env } = setup();
  await expect(virtualGlob(env, "*", "/skills/none", 5)).rejects.toThrow(
    /ENOENT/,
  );
});

describe("virtualGrep：读不了的与太大的文件", () => {
  test("遍历时读不了的文件跳过、太大的文件跳过；点名的那一个读不了就报错", async () => {
    const { env, home } = setup();
    const locked = path.join(home, "skills", "a", "locked.md");
    writeFileSync(locked, "hello locked\n");
    writeFileSync(
      path.join(home, "skills", "a", "huge.md"),
      `hello huge\n${"x".repeat(2 * 1024 * 1024)}`,
    );
    chmodSync(locked, 0o000);
    try {
      const found = await virtualGrep(
        env,
        "/skills/a",
        { pattern: "hello" },
        50,
      );
      expect(found.map((m) => m.file)).not.toContain("/skills/a/huge.md");
      // root 读得了 0o000 的文件，这一半只在普通用户下有意义
      if (process.getuid?.() !== 0) {
        expect(found.map((m) => m.file)).not.toContain("/skills/a/locked.md");
        await expect(
          virtualGrep(env, "/skills/a/locked.md", { pattern: "hello" }, 5),
        ).rejects.toThrow(/EACCES/);
      }
      expect(found.map((m) => m.file)).toContain("/skills/a/SKILL.md");
    } finally {
      chmodSync(locked, 0o644);
    }
  });
});
