import { describe, expect, test } from "vitest";
import type { PromptResult, PromptSpec } from "../session/prompts.js";
import { installCard, skillInstallExtension } from "./install-tool.js";
import type { PreparedInstall } from "./library.js";
import { SkillError } from "./view.js";

const md = (name: string) =>
  Buffer.from(`---\nname: ${name}\ndescription: 做 ${name} 的事\n---\n正文\n`);
const docs = (name = "pdf-tools"): PreparedInstall => ({
  name,
  version: "1.2.0",
  files: [
    { path: "SKILL.md", content: md(name) },
    { path: "references/a.md", content: Buffer.from("x".repeat(2048)) },
  ],
  origin: { kind: "npm", pkg: "@acme/pdf-tools" },
});
const withScripts = (): PreparedInstall => ({
  ...docs(),
  version: "a".repeat(40),
  origin: {
    kind: "git",
    url: "https://github.com/acme/pdf",
    ref: "main",
  } as never,
  files: [
    ...docs().files,
    { path: "scripts/run.sh", content: Buffer.from("echo"), mode: 0o755 },
  ],
});

function setup(
  o: {
    prepare?: (raw?: unknown) => Promise<PreparedInstall>;
    answer?: PromptResult;
    auto?: boolean;
    commitError?: Error;
  } = {},
) {
  const asked: PromptSpec[] = [];
  const commits: [string, string][] = [];
  const audits: { summary: string; installed: boolean }[] = [];
  let run: (p: object) => Promise<{ content: { text: string }[] }> =
    async () => {
      throw new Error("tool not registered");
    };
  skillInstallExtension({
    library: {
      prepare: o.prepare ?? (async () => docs()),
      commit: (prep, scope) => {
        if (o.commitError) throw o.commitError;
        commits.push([prep.name, scope]);
        return { name: prep.name } as never;
      },
    },
    ask: async (spec) => {
      asked.push(spec);
      return o.answer ?? { outcome: "answered", optionId: "allow" };
    },
    auto: () => o.auto ?? false,
    audit: (r) => audits.push(r),
  })({
    registerTool: (def: { execute: typeof run }) => {
      run = (p) =>
        (def.execute as never as (...a: unknown[]) => never)("id", p);
    },
  } as never);
  const call = async (p: object) => (await run(p)).content[0]?.text ?? "";
  return { call, asked, commits, audits };
}

describe("批准卡片", () => {
  test("写明来源、版本、说明、文件数与大小；只有文档时说没有脚本", () => {
    const c = installCard(docs());
    expect(c).toMatchObject({
      source: "approval",
      title: "安装全局技能 pdf-tools？",
      detail: { tool: "skill_install" },
    });
    expect(c.body).toContain("来源：npm:@acme/pdf-tools");
    expect(c.body).toContain("版本：1.2.0");
    expect(c.body).toContain("说明：做 pdf-tools 的事");
    expect(c.body).toMatch(/2 个文件，共 2\.\d KiB/);
    expect(c.body).toContain("只有文档，没有脚本");
    expect(c.body).toContain("全局生效");
  });

  test("含脚本：点名文件、写明会在主机上被执行；提交号版本只显示前 7 位", () => {
    const c = installCard(withScripts());
    expect(c.body).toContain("scripts/run.sh");
    expect(c.body).toContain("会在你的主机上被 agent 执行");
    expect(c.body).toContain(`版本：${"a".repeat(7)}\n`);
  });
});

describe("skill_install 工具", () => {
  test("批准：入库为全局技能，结果给名字与读法，记审计", async () => {
    const t = setup();
    const out = await t.call({ source: "@acme/pdf-tools" });
    expect(t.asked).toHaveLength(1);
    expect(t.commits).toEqual([["pdf-tools", "global"]]);
    expect(out).toContain('Installed global skill "pdf-tools" (version 1.2.0)');
    expect(out).toContain("documents only");
    expect(out).toContain('read(host="ys", path="/skills/pdf-tools/SKILL.md")');
    expect(t.audits).toEqual([
      { summary: expect.stringContaining("pdf-tools"), installed: true },
    ]);
  });

  test("含脚本的结果提示用 $YS_SKILLS 跑", async () => {
    const t = setup({ prepare: async () => withScripts() });
    const out = await t.call({ source: "acme/pdf" });
    expect(out).toContain('"$YS_SKILLS/pdf-tools/');
  });

  test("拒绝、超时、取消：不入库，原因点明，拒绝与用户的话进结果", async () => {
    for (const [answer, text] of [
      [{ outcome: "answered", optionId: "deny", text: "不信任它" }, "declined"],
      [{ outcome: "timeout" }, "did not answer"],
      [{ outcome: "cancelled" }, "cancelled"],
    ] as const) {
      const t = setup({ answer: answer as PromptResult });
      const out = await t.call({ source: "x/y" });
      expect(out).toContain(text);
      expect(t.commits).toEqual([]);
      expect(t.audits[0]?.installed).toBe(false);
    }
    const t = setup({
      answer: { outcome: "answered", optionId: "deny", text: "不信任它" },
    });
    expect(await t.call({ source: "x/y" })).toContain("不信任它");
  });

  test("完全允许档或规则放行：不弹卡片直接装", async () => {
    const t = setup({ auto: true });
    await t.call({ source: "x/y" });
    expect(t.asked).toEqual([]);
    expect(t.commits).toEqual([["pdf-tools", "global"]]);
  });

  test("仓库里有多个技能：列出候选让它带 subdir 再来，不弹卡片", async () => {
    const t = setup({
      prepare: async () => {
        throw new SkillError("ambiguous_skills", "仓库里有多个技能", 409, {
          candidates: [
            { name: "a", path: "skills/a", description: "甲" },
            { name: "b", path: "skills/b", description: "乙" },
          ],
        });
      },
    });
    const out = await t.call({ source: "acme/many" });
    expect(out).toContain("subdir");
    expect(out).toContain("- skills/a (a): 甲");
    expect(out).toContain("- skills/b (b): 乙");
    expect(t.asked).toEqual([]);
  });

  test("subdir 原样交给取回；来源出错、名字被占用都是工具结果，不抛出", async () => {
    let got: unknown;
    const t = setup({
      prepare: async (raw?: unknown) => {
        got = raw;
        throw new SkillError("source_not_found", "来源不存在", 400);
      },
    });
    const out = await t.call({ source: "acme/many", subdir: "skills/a" });
    expect(out).toContain("Could not install: 来源不存在");
    expect(got).toEqual({
      kind: "auto",
      spec: "acme/many",
      subdir: "skills/a",
    });
    const taken = setup({
      commitError: new SkillError("invalid_skill", "同名 skill 已存在"),
    });
    expect(await taken.call({ source: "x/y" })).toContain(
      "Could not install: 同名 skill 已存在",
    );
  });

  test("不认识的错误照常抛出（别吞）：取回与入库两处都一样", async () => {
    const t = setup({
      prepare: async () => {
        throw new Error("boom");
      },
    });
    await expect(t.call({ source: "x/y" })).rejects.toThrow("boom");
    const u = setup({ commitError: new Error("disk full") });
    await expect(u.call({ source: "x/y" })).rejects.toThrow("disk full");
  });
});
