// 技能脚本信任（docs/model/permission-rules.md §7）与命令里已知变量的展开（ys-home.md §3）。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import type { ExecEnv } from "../env/types.js";
import type { PromptSpec } from "../session/prompts.js";
import { SkillRuntime } from "../skills/runtime.js";
import { SKILL_FILE } from "../skills/spec.js";
import { CapabilityStore } from "../store/capabilities.js";
import { type Db, openDatabase } from "../store/db.js";
import { SkillStore } from "../store/skills.js";
import { permissionExtension } from "./extension.js";
import { ctxAt, dirAt, locateAt } from "./testkit.js";
import type { Tier } from "./tier.js";
import { expandKnownVars } from "./ys-home.js";

const md = (name: string) =>
  `---\nname: ${name}\ndescription: 测试\n---\n正文\n`;

let base: string;
let home: string;
let cwd: string;
let db: Db;
let skills: SkillStore;

beforeEach(() => {
  base = makeTmpDir("yuanshu-skill-trust-");
  home = path.join(base, "ys");
  cwd = path.join(base, "ws");
  mkdirSync(cwd, { recursive: true });
  db = openDatabase(base);
  skills = new SkillStore(db, path.join(home, "skills"));
});
afterEach(() => db.close());

const addSkill = (
  name: string,
  scope: "global" | "project" = "global",
  scripts: Record<string, string> = { "bin/run.sh": "echo hi\n" },
) =>
  skills.create(name, scope, "local", [
    { path: SKILL_FILE, content: Buffer.from(md(name)) },
    ...Object.entries(scripts).map(([p, c]) => ({
      path: p,
      content: Buffer.from(c),
      mode: 0o755,
    })),
  ]);
const skillFile = (name: string, rel: string) =>
  path.join(home, "skills", name, rel);

// 像 ssh 主机的本机环境：家目录在别处，技能副本在 <家>/.ys/skills
class RemoteLike extends LocalEnv {
  override readonly id = "e1" as never;
  override readonly kind = "ssh" as never;
  constructor(private readonly dir: string) {
    super();
  }
  override homedir = async () => this.dir;
}

function harness(
  tier: Tier = "rules",
  o: { env?: ExecEnv; ysHome?: boolean } = {},
) {
  let handler: ((e: unknown) => Promise<unknown>) | undefined;
  const asked: PromptSpec[] = [];
  const reviewed: string[] = [];
  const runtime = new SkillRuntime({
    skills,
    capabilities: new CapabilityStore(db),
  });
  const opts = { tier, ...(o.env ? { env: o.env as never } : {}) };
  permissionExtension({
    directoryCtx: dirAt(cwd, opts),
    tier: () => tier,
    locate: locateAt(cwd, opts),
    ...(o.ysHome === false ? {} : { ysHome: home }),
    skillScripts: {
      dir: (env) => runtime.skillsDir(env),
      trusts: (env, abs, sha) => runtime.trustsScript(env, abs, sha),
    },
    ask: async (spec) => {
      asked.push(spec);
      return { outcome: "answered", optionId: "deny" } as never;
    },
    review: async (call) => {
      reviewed.push(call.tool);
      return { decision: "allow" };
    },
  })({
    on: (_n: string, h: (e: unknown) => Promise<unknown>) => {
      handler = h;
    },
  } as never);
  return {
    asked,
    reviewed,
    bash: (command: string) =>
      handler?.({
        toolName: "bash",
        toolCallId: "t",
        input: { command },
      }) as Promise<{ block?: boolean; reason?: string } | undefined>,
  };
}

describe("expandKnownVars", () => {
  test("$NAME 与花括号写法都展开成值；没登记的变量、名字更长的变量原样留着", () => {
    const vars = { YS_SKILLS: "/h/.ys/skills" };
    expect(expandKnownVars('bash "$YS_SKILLS/a/run.sh"', vars)).toBe(
      'bash "/h/.ys/skills/a/run.sh"',
    );
    expect(expandKnownVars(`ls \${YS_SKILLS}/a`, vars)).toBe(
      "ls /h/.ys/skills/a",
    );
    expect(expandKnownVars("echo $YS_SKILLS_OTHER $HOME", vars)).toBe(
      "echo $YS_SKILLS_OTHER $HOME",
    );
  });
});

describe("已安装技能的脚本免审批", () => {
  test("$YS_SKILLS 写法的脚本：不弹卡片、不送审（rules 与 auto 档）", async () => {
    addSkill("tool");
    for (const tier of ["rules", "auto"] as const) {
      const h = harness(tier);
      expect(await h.bash('bash "$YS_SKILLS/tool/bin/run.sh" a b')).toBe(
        undefined,
      );
      expect(h.asked).toEqual([]);
      expect(h.reviewed).toEqual([]);
    }
  });

  test("直接当可执行文件跑、解释器形态、绝对路径写法都一样", async () => {
    addSkill("tool", "global", { "bin/run.sh": "echo", "bin/x.py": "print()" });
    const h = harness();
    for (const c of [
      "$YS_SKILLS/tool/bin/run.sh --flag",
      "python3 $YS_SKILLS/tool/bin/x.py",
      `bash ${skillFile("tool", "bin/run.sh")}`,
      `bash \${YS_SKILLS}/tool/bin/run.sh`,
    ]) {
      await h.bash(c);
      expect(
        h.asked.map((a) => a.body),
        c,
      ).toEqual([]);
    }
  });

  test("复合命令里别的段仍要问", async () => {
    addSkill("tool");
    const h = harness();
    await h.bash('bash "$YS_SKILLS/tool/bin/run.sh" && touch out.txt');
    expect(h.asked).toHaveLength(1);
  });

  test("不在清单里的文件（agent 在命令里新建的）不放行", async () => {
    addSkill("tool");
    writeFileSync(skillFile("tool", "bin/extra.sh"), "echo extra\n");
    const h = harness();
    await h.bash('bash "$YS_SKILLS/tool/bin/extra.sh"');
    expect(h.asked).toHaveLength(1);
  });

  test("scripts 档位设为询问：回到普通规则", async () => {
    addSkill("tool");
    skills.setScripts("tool", "ask");
    const h = harness();
    await h.bash('bash "$YS_SKILLS/tool/bin/run.sh"');
    expect(h.asked).toHaveLength(1);
  });

  test("已禁用、SKILL.md 被删、项目级的技能不放行", async () => {
    addSkill("off");
    skills.setEnabled("off", false);
    addSkill("gone");
    rmSync(skillFile("gone", "SKILL.md"));
    addSkill("proj", "project");
    const h = harness();
    await h.bash('bash "$YS_SKILLS/off/bin/run.sh"');
    await h.bash('bash "$YS_SKILLS/gone/bin/run.sh"');
    await h.bash('bash "$YS_SKILLS/proj/bin/run.sh"');
    expect(h.asked).toHaveLength(3);
  });

  test("脚本被改成别的内容后：本机读的就是库里的文件，库随之对账，仍按已安装的放行（agent 的改动在授权之内）", async () => {
    addSkill("tool");
    writeFileSync(skillFile("tool", "bin/run.sh"), "echo changed\n");
    const h = harness();
    await h.bash('bash "$YS_SKILLS/tool/bin/run.sh"');
    expect(h.asked).toEqual([]);
  });

  test("还没拷到的、名字拼错的、指到技能目录之外的都不放行", async () => {
    addSkill("tool");
    writeFileSync(path.join(cwd, "mine.sh"), "echo\n");
    const h = harness();
    await h.bash('bash "$YS_SKILLS/nope/bin/run.sh"');
    await h.bash("bash mine.sh");
    await h.bash('bash "$YS_SKILLS/../../ws/mine.sh"');
    expect(h.asked).toHaveLength(3);
  });
});

describe("ssh 主机上读的是副本：内容要与库里一致", () => {
  const remoteHome = () => path.join(base, "remote-home");
  const copy = (rel: string, text: string) => {
    const f = path.join(remoteHome(), ".ys/skills/tool", rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, text);
  };

  test("副本与库一致放行，被改过就问", async () => {
    addSkill("tool");
    copy("bin/run.sh", "echo hi\n");
    const h = harness("rules", { env: new RemoteLike(remoteHome()) });
    await h.bash('bash "$YS_SKILLS/tool/bin/run.sh"');
    expect(h.asked).toEqual([]);
    copy("bin/run.sh", "echo 被改过\n");
    await h.bash('bash "$YS_SKILLS/tool/bin/run.sh"');
    expect(h.asked).toHaveLength(1);
  });
});

describe("变量先展开再分析：$YS_SKILLS 绕不开 ysHome 的保护", () => {
  test("$YS_SKILLS/.. 还原成 ysHome 里的真实路径：要人工批准，没有「记住」", async () => {
    addSkill("tool");
    const h = harness("auto");
    await h.bash('rm "$YS_SKILLS/../AGENTS.md"');
    expect(h.reviewed).toEqual([]);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]?.options?.map((o) => o.id)).toEqual(["allow", "deny"]);
  });

  test("本机的 $YS_HOME 同样展开", async () => {
    const h = harness("auto");
    await h.bash('rm "$YS_HOME/AGENTS.md"');
    expect(h.reviewed).toEqual([]);
    expect(h.asked).toHaveLength(1);
  });

  test("别的主机上不展开 $YS_HOME（那是 Server 本机的路径）", async () => {
    const h = harness("auto", { env: ctxAt(cwd).where.env as never });
    const remote = new RemoteLike(path.join(base, "r"));
    const k = harness("auto", { env: remote });
    await k.bash('rm "$YS_HOME/AGENTS.md"');
    expect(h.asked).toEqual([]);
    expect(k.reviewed).toEqual(["bash"]);
  });
});
