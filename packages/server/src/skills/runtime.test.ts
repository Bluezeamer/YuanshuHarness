import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import type { ExecEnv } from "../env/types.js";
import { CapabilityStore } from "../store/capabilities.js";
import { type Db, openDatabase } from "../store/db.js";
import type { Directory } from "../store/directories.js";
import { SkillStore } from "../store/skills.js";
import { SkillRuntime, skillNotice } from "./runtime.js";
import { SKILL_FILE, type SkillFile } from "./spec.js";
import type { SyncItem } from "./sync.js";

const md = (name: string) =>
  `---\nname: ${name}\ndescription: 测试 ${name}\n---\n正文\n`;

// home 指到临时目录的本机环境；kind 可选 ssh（副本只落在 ssh 主机上）
const envOf = (home: string, kind: "local" | "ssh" | "virtual"): ExecEnv => {
  class E extends LocalEnv {
    override readonly kind = kind as never;
    override homedir = async () => home;
  }
  return new E();
};

const files = (name: string, script?: string): SkillFile[] => [
  { path: SKILL_FILE, content: Buffer.from(md(name)) },
  ...(script === undefined
    ? []
    : [
        {
          path: "bin/run.sh",
          content: Buffer.from(script),
          mode: 0o755,
        },
      ]),
];

let root: string;
let db: Db;
let skills: SkillStore;
let runtime: SkillRuntime;
let ws: Directory;
let home: string;

beforeEach(() => {
  root = makeTmpDir("yuanshu-skill-rt-");
  db = openDatabase(root);
  skills = new SkillStore(db, path.join(root, "ys", "skills"));
  runtime = new SkillRuntime({ skills, capabilities: new CapabilityStore(db) });
  home = path.join(root, "home");
  mkdirSync(path.join(root, "proj"), { recursive: true });
  mkdirSync(home, { recursive: true });
  ws = { id: "d1", path: path.join(root, "proj") } as Directory;
});
afterEach(() => db.close());

const add = (name: string, scope: "global" | "project", script?: string) =>
  skills.create(name, scope, "local", files(name, script));
const remoteCopy = (name: string, ...rest: string[]) =>
  path.join(home, ".ys/skills", name, ...rest);

describe("prepare：全局技能的位置在 ys 上", () => {
  test("本机：不拷任何东西，位置是 ys 路径；项目级仍写进项目目录", async () => {
    add("glob", "global", "echo hi\n");
    add("proj", "project");
    const r = await runtime.prepare(null, ws, envOf(home, "local"), ["proj"]);
    const by = new Map(r.skills.map((s) => [s.name, s]));
    expect(by.get("glob")).toMatchObject({
      scope: "global",
      filePath: "/skills/glob/SKILL.md",
      baseDir: "/skills/glob",
    });
    expect(by.get("proj")?.filePath).toBe(
      path.join(ws.path, ".agents/skills/yuanshu/proj/SKILL.md"),
    );
    expect(existsSync(path.join(home, ".ys"))).toBe(false);
  });

  test("ssh 主机：只有带脚本的全局技能拷副本，纯文档的不拷", async () => {
    add("with-script", "global", "echo hi\n");
    add("docs-only", "global");
    const r = await runtime.prepare(null, ws, envOf(home, "ssh"));
    expect(r.skills.map((s) => s.name).sort()).toEqual([
      "docs-only",
      "with-script",
    ]);
    expect(readFileSync(remoteCopy("with-script", "bin/run.sh"), "utf8")).toBe(
      "echo hi\n",
    );
    expect(existsSync(remoteCopy("docs-only"))).toBe(false);
    expect(r.report.items.map((i) => [i.name, i.status])).toEqual([
      ["docs-only", "unchanged"],
      ["with-script", "added"],
    ]);
  });

  test("副本没拷成：技能照常列出（位置在 ys 上），报告里是 failed", async () => {
    add("with-script", "global", "echo hi\n");
    // 同名目录不是同步产物：拷不进去
    mkdirSync(remoteCopy("with-script"), { recursive: true });
    const r = await runtime.prepare(null, ws, envOf(home, "ssh"));
    expect(r.skills.map((s) => s.name)).toEqual(["with-script"]);
    expect(r.report.items[0]?.status).toBe("conflict");
  });
});

describe("shellEnv：命令里的 $YS_SKILLS", () => {
  test("本机指向库目录；虚拟主机不带", async () => {
    expect(await runtime.shellEnv(envOf(home, "local"))).toEqual({
      YS_SKILLS: skills.root,
    });
    expect(await runtime.shellEnv(envOf(home, "virtual"))).toEqual({});
  });

  test("ssh 主机指向 ~/.ys/skills，并把没拷或过期的副本补齐", async () => {
    add("tool", "global", "echo v1\n");
    const env = envOf(home, "ssh");
    expect(await runtime.shellEnv(env)).toEqual({
      YS_SKILLS: path.join(home, ".ys/skills"),
    });
    expect(readFileSync(remoteCopy("tool", "bin/run.sh"), "utf8")).toBe(
      "echo v1\n",
    );
    // 库里的脚本改了（比如 agent 经 ys 改的）：下一条命令前副本跟上
    skills.writeFile("tool", "bin/run.sh", Buffer.from("echo v2\n"));
    await runtime.shellEnv(env);
    expect(readFileSync(remoteCopy("tool", "bin/run.sh"), "utf8")).toBe(
      "echo v2\n",
    );
  });

  test("没变化就不再问远端：已记下的哈希与库一致时不去核对副本", async () => {
    add("tool", "global", "echo v1\n");
    const env = envOf(home, "ssh");
    await runtime.shellEnv(env);
    rmSync(remoteCopy("tool"), { recursive: true });
    await runtime.shellEnv(env);
    expect(existsSync(remoteCopy("tool"))).toBe(false);
    // 会话启动的同步（prepare）才会真正核对远端并补回来
    await runtime.prepare(null, ws, env);
    expect(readFileSync(remoteCopy("tool", "bin/run.sh"), "utf8")).toBe(
      "echo v1\n",
    );
  });

  test("禁用的、纯文档的全局技能不拷", async () => {
    add("off", "global", "echo off\n");
    skills.setEnabled("off", false);
    add("docs-only", "global");
    await runtime.shellEnv(envOf(home, "ssh"));
    expect(existsSync(remoteCopy("off"))).toBe(false);
    expect(existsSync(remoteCopy("docs-only"))).toBe(false);
  });
});

describe("skillNotice：切换目录后的尾部通知", () => {
  const item = (
    name: string,
    dir: string,
    status: SyncItem["status"] = "unchanged",
  ): SyncItem => ({
    name,
    scope: dir.startsWith("/skills/") ? "global" : "project",
    description: `测试 ${name}`,
    status,
    dir,
  });

  test("只列提示词里还没有的；全局技能的目录是 ys 路径，说明读时 host 写 ys", () => {
    const text = skillNotice(
      [
        item("known", "/skills/known"),
        item("fresh", "/skills/fresh"),
        item("p", "/w/p"),
      ],
      new Set(["/skills/known"]),
    );
    expect(text).toContain("- fresh: 测试 fresh (folder: /skills/fresh)");
    expect(text).toContain("- p: 测试 p (folder: /w/p)");
    expect(text).not.toContain("known");
    expect(text).toContain('pass host "ys"');
  });

  test("副本没拷成的全局技能进同步问题，不进可用清单", () => {
    const failed = { ...item("x", "/skills/x", "failed"), message: "连接失败" };
    const text = skillNotice([failed], new Set());
    expect(text).toContain("Skill sync did not finish");
    expect(text).toContain("- x: 连接失败");
    expect(text).not.toContain("Skills available in this environment");
  });
});
