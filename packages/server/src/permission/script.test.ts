// 脚本文件识别与哈希（docs/model/permission-rules.md §6）。
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import {
  lookupScript,
  SCRIPT_INTERPRETERS,
  SCRIPT_MAX_BYTES,
  type ScriptEnv,
  type ScriptLookup,
} from "./script.js";

let dir = "";
let env: ScriptEnv;

beforeAll(() => {
  dir = makeTmpDir("yuanshu-script-");
  env = new LocalEnv();
});

const write = (name: string, content: string | Buffer) => {
  const p = path.join(dir, name);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
};

const script = (r: ScriptLookup) => {
  expect(r.kind, JSON.stringify(r)).toBe("script");
  return r.kind === "script" ? r.ref : (undefined as never);
};

describe("解释器形态", () => {
  test("bash x.sh", async () => {
    write("a.sh", "echo hi\n");
    const ref = script(await lookupScript(["bash", "a.sh"], dir, env));
    expect(ref.interpreter).toBe("bash");
    expect(ref.at).toBe(1);
    expect(ref.path).toBe(path.join(dir, "a.sh"));
    expect(ref.size).toBe(8);
    expect(ref.text).toBe("echo hi\n");
    expect(ref.truncated).toBe(false);
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("python3 -u x.py：选项之后的第一个非选项词", async () => {
    write("x.py", "print(1)\n");
    const ref = script(await lookupScript(["python3", "-u", "x.py"], dir, env));
    expect(ref.interpreter).toBe("python3");
    expect(ref.at).toBe(2);
    expect(ref.path).toBe(path.join(dir, "x.py"));
  });

  test("node x.js --port 3000：脚本是第一个非选项词", async () => {
    write("x.js", "console.log(1)\n");
    const ref = script(
      await lookupScript(["node", "x.js", "--port", "3000"], dir, env),
    );
    expect(ref.at).toBe(1);
    expect(ref.path).toBe(path.join(dir, "x.js"));
  });

  test("脚本之后的 -c / -p / - 是脚本自己的参数，不影响识别", async () => {
    write("x.py", "print(1)\n");
    for (const tail of [["-c", "a"], ["-p", "8080"], ["-"], ["-ec"]]) {
      const ref = script(
        await lookupScript(["python3", "x.py", ...tail], dir, env),
      );
      expect(ref.at).toBe(1);
    }
    // 脚本之前的内联选项仍然不是脚本
    expect(await lookupScript(["python3", "-c", "x.py"], dir, env)).toEqual({
      kind: "none",
    });
  });

  test("绝对路径的解释器与带版本后缀的 python", async () => {
    write("y.py", "print(2)\n");
    const ref = script(
      await lookupScript(["/usr/bin/python3.11", "y.py"], dir, env),
    );
    expect(ref.interpreter).toBe("python3.11");
    expect(ref.path).toBe(path.join(dir, "y.py"));
  });

  test.each([
    ["bash -c x", ["bash", "-c", "echo x"]],
    ["sh -lc x", ["sh", "-lc", "echo x"]],
    ["python3 -m pytest", ["python3", "-m", "pytest"]],
    ["node -e x", ["node", "-e", "console.log(1)"]],
    ["perl -e x", ["perl", "-e", "print 1"]],
    ["php -r x", ["php", "-r", "echo 1;"]],
    ["合并短选项 -ec", ["bash", "-ec", "echo x"]],
    ["标准输入 python3 -", ["python3", "-"]],
    ["裸解释器 bash", ["bash"]],
    ["只有选项 bash -x", ["bash", "-x"]],
    ["非解释器命令 ls", ["ls"]],
    ["未知解释器 cargo", ["cargo", "run"]],
  ])("不是脚本：%s", async (_n, words) => {
    expect(await lookupScript(words, dir, env)).toEqual({ kind: "none" });
  });

  test("候选不存在：unreadable", async () => {
    const r = await lookupScript(["bash", "missing.sh"], dir, env);
    expect(r.kind).toBe("unreadable");
  });

  test("候选路径无法可靠解析：unreadable", async () => {
    // SDK 会改写的 file:// 地址，resolveTarget 一律拒绝
    const r = await lookupScript(["bash", "file:///x.sh"], dir, env);
    expect(r.kind).toBe("unreadable");
  });

  test("候选是目录：unreadable", async () => {
    mkdirSync(path.join(dir, "sub"));
    const r = await lookupScript(["bash", "sub"], dir, env);
    expect(r.kind).toBe("unreadable");
  });

  test("超过 256 KiB：unreadable", async () => {
    write("big.sh", Buffer.alloc(SCRIPT_MAX_BYTES + 1, "a"));
    const r = await lookupScript(["bash", "big.sh"], dir, env);
    expect(r.kind).toBe("unreadable");
  });

  test("恰好 256 KiB 仍可读", async () => {
    write("limit.sh", Buffer.alloc(SCRIPT_MAX_BYTES, "a"));
    const ref = script(await lookupScript(["bash", "limit.sh"], dir, env));
    expect(ref.size).toBe(SCRIPT_MAX_BYTES);
    expect(ref.truncated).toBe(true);
  });

  test("符号链接解析成真实路径，哈希按内容", async () => {
    const real = write("real.sh", "echo real\n");
    symlinkSync(real, path.join(dir, "link.sh"));
    const ref = script(await lookupScript(["bash", "link.sh"], dir, env));
    expect(ref.path).toBe(real);
    const direct = script(await lookupScript(["bash", "real.sh"], dir, env));
    expect(ref.sha256).toBe(direct.sha256);
  });

  test("内容截断标记：超过 8000 字符", async () => {
    const body = "a".repeat(9000);
    write("long.sh", body);
    const ref = script(await lookupScript(["bash", "long.sh"], dir, env));
    expect(ref.text).toHaveLength(8000);
    expect(ref.truncated).toBe(true);
  });

  test("解释器清单与常量一致", () => {
    for (const name of [
      "bash",
      "sh",
      "zsh",
      "dash",
      "ksh",
      "python",
      "python3",
    ])
      expect(SCRIPT_INTERPRETERS.has(name), name).toBe(true);
    expect(SCRIPT_INTERPRETERS.has("ls")).toBe(false);
  });
});

describe("第一个词本身就是路径", () => {
  test("./run.sh", async () => {
    write("run.sh", "#!/bin/sh\necho run\n");
    const ref = script(await lookupScript(["./run.sh"], dir, env));
    expect(ref.interpreter).toBeNull();
    expect(ref.at).toBe(0);
    expect(ref.path).toBe(path.join(dir, "run.sh"));
    expect(ref.text).toBe("#!/bin/sh\necho run\n");
  });

  test("绝对路径与子目录路径", async () => {
    const p = write("scripts/run.sh", "echo x\n");
    expect(script(await lookupScript([p], dir, env)).path).toBe(p);
    expect(script(await lookupScript(["scripts/run.sh"], dir, env)).path).toBe(
      p,
    );
  });

  test("不是普通文件：none（交给普通命令规则）", async () => {
    expect(await lookupScript(["./missing.sh"], dir, env)).toEqual({
      kind: "none",
    });
    mkdirSync(path.join(dir, "adir"));
    expect(await lookupScript(["./adir"], dir, env)).toEqual({ kind: "none" });
  });

  test("超过 256 KiB：none", async () => {
    write("big-bin.sh", Buffer.alloc(SCRIPT_MAX_BYTES + 1, "a"));
    expect(await lookupScript(["./big-bin.sh"], dir, env)).toEqual({
      kind: "none",
    });
  });

  test("含 NUL 的二进制：none", async () => {
    write("bin", Buffer.from([0x23, 0x21, 0x00, 0x41]));
    expect(await lookupScript(["./bin"], dir, env)).toEqual({ kind: "none" });
  });

  test("路径无法可靠解析：none", async () => {
    expect(await lookupScript(["file:///x.sh"], dir, env)).toEqual({
      kind: "none",
    });
  });

  test("不含 / 的词不当脚本", async () => {
    expect(await lookupScript(["run.sh"], dir, env)).toEqual({ kind: "none" });
    write("ls-script", "x\n");
    expect(await lookupScript(["ls-script"], dir, env)).toEqual({
      kind: "none",
    });
  });

  test("符号链接解析成真实路径", async () => {
    const real = write("real2.sh", "echo y\n");
    symlinkSync(real, path.join(dir, "link2.sh"));
    expect(script(await lookupScript(["./link2.sh"], dir, env)).path).toBe(
      real,
    );
  });
});

describe("哈希跟着内容走", () => {
  test("同一份内容哈希相同", async () => {
    write("same1.sh", "echo same\n");
    write("same2.sh", "echo same\n");
    const a = script(await lookupScript(["bash", "same1.sh"], dir, env));
    const b = script(await lookupScript(["bash", "same2.sh"], dir, env));
    expect(a.sha256).toBe(b.sha256);
  });

  test("改一个字节哈希就变", async () => {
    write("edit.sh", "echo one\n");
    const before = script(await lookupScript(["bash", "edit.sh"], dir, env));
    write("edit.sh", "echo two\n");
    const after = script(await lookupScript(["bash", "edit.sh"], dir, env));
    expect(after.sha256).not.toBe(before.sha256);
  });
});
