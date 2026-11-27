// ysHome 的真实路径保护（docs/model/ys-home.md §3）：单元 + 接进权限扩展后的行为。
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import type { PromptSpec } from "../session/prompts.js";
import { permissionExtension } from "./extension.js";
import { ctxAt, dirAt, locateAt } from "./testkit.js";
import type { Tier } from "./tier.js";
import { ysHomeGuard } from "./ys-home.js";

const setup = () => {
  const base = makeTmpDir("yuanshu-yshome-");
  const home = path.join(base, "home");
  const cwd = path.join(base, "ws");
  for (const d of [home, cwd, path.join(home, "skills", "a")])
    mkdirSync(d, { recursive: true });
  writeFileSync(path.join(home, "AGENTS.md"), "g");
  writeFileSync(path.join(home, "settings.json"), "{}");
  writeFileSync(path.join(home, "skills", "a", "run.sh"), "echo");
  return { base, home, cwd };
};

describe("YsHomeGuard", () => {
  test("inside 含整个 ysHome；protects 不含 skills/", async () => {
    const { home, base } = setup();
    const g = ysHomeGuard(home);
    for (const p of ["AGENTS.md", "settings.json", "workflows/x.js"]) {
      expect(await g.inside(path.join(home, p))).toBe(true);
      expect(await g.protects(path.join(home, p))).toBe(true);
    }
    expect(await g.inside(path.join(home, "skills", "a", "run.sh"))).toBe(true);
    expect(await g.protects(path.join(home, "skills", "a", "run.sh"))).toBe(
      false,
    );
    expect(await g.protects(path.join(home, "skills"))).toBe(false);
    // ysHome 之外、名字相近的目录都不算
    expect(await g.inside(path.join(base, "home-other", "AGENTS.md"))).toBe(
      false,
    );
    expect(await g.inside(base)).toBe(false);
  });

  test("ysHome 本身是符号链接（如容器里指向数据卷）：按真实路径比", async () => {
    const { base, home } = setup();
    const link = path.join(base, "home-link");
    symlinkSync(home, link);
    const g = ysHomeGuard(link);
    // 权限层拿来比的是解析过符号链接的真实路径
    expect(await g.protects(path.join(home, "AGENTS.md"))).toBe(true);
  });

  test("ysHome 当时还不存在、且路径里有符号链接：建好之后按真实路径比对（不缓存失败的解析）", async () => {
    const { base } = setup();
    const real = path.join(base, "real");
    mkdirSync(real);
    const alias = path.join(base, "alias");
    symlinkSync(real, alias);
    const g = ysHomeGuard(path.join(alias, ".ys"));
    // 此时 .ys 还没建：只能按字面路径判，真实路径（real/.ys）比不上
    expect(await g.protects(path.join(real, ".ys", "AGENTS.md"))).toBe(false);
    mkdirSync(path.join(real, ".ys"));
    expect(await g.protects(path.join(real, ".ys", "AGENTS.md"))).toBe(true);
  });

  test("redirect：有 ys 对应的指回 ys，没有的说明只能在界面里管", async () => {
    const { home } = setup();
    const g = ysHomeGuard(home);
    expect(await g.redirect(path.join(home, "AGENTS.md"))).toContain(
      'host="ys" with path="/AGENTS.md"',
    );
    expect(
      await g.redirect(path.join(home, "skills", "a", "run.sh")),
    ).toContain('path="/skills/a/run.sh"');
    expect(await g.redirect(path.join(home, "workflows", "w.js"))).toContain(
      'path="/workflows/w.js"',
    );
    // 名字只是前缀相同的不算（skills-old 不是 skills）
    expect(await g.redirect(path.join(home, "skills-old", "x"))).toContain(
      "settings page",
    );
    expect(await g.redirect(path.join(home, "settings.json"))).toContain(
      "settings page",
    );
    expect(await g.redirect(home)).toContain("settings page");
  });
});

function harness(tier: Tier, o: { env?: Parameters<typeof ctxAt>[1] } = {}) {
  const { home, cwd, base } = setup();
  let handler: ((e: unknown) => Promise<unknown>) | undefined;
  const asked: PromptSpec[] = [];
  const reviewed: string[] = [];
  const opts = { tier, ...o.env };
  permissionExtension({
    directoryCtx: dirAt(cwd, opts),
    tier: () => tier,
    locate: locateAt(cwd, opts),
    ysHome: home,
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
    home,
    cwd,
    base,
    asked,
    reviewed,
    run: (tool: string, input: Record<string, unknown>) =>
      handler?.({ toolName: tool, toolCallId: "t", input }) as Promise<
        { block?: boolean; reason?: string } | undefined
      >,
  };
}

describe("文件工具不许用真实路径碰 ysHome", () => {
  test.each(["rules", "auto", "full"] as const)(
    "%s 档：读写都拒绝并指回 ys，不弹卡片也不送审",
    async (tier) => {
      const h = harness(tier);
      for (const tool of ["read", "write", "edit", "ls"]) {
        const r = await h.run(tool, {
          path: path.join(h.home, "AGENTS.md"),
          content: "x",
          edits: [],
        });
        expect(r).toMatchObject({ block: true });
        expect(r?.reason).toContain('host="ys" with path="/AGENTS.md"');
      }
      expect(h.asked).toEqual([]);
      expect(h.reviewed).toEqual([]);
    },
  );

  test("skills/ 也一样：文件工具改技能要经 ys（带清单与授权）；ysHome 里 ys 看不到的文件说明只能在界面里管", async () => {
    const h = harness("full");
    const skill = await h.run("write", {
      path: path.join(h.home, "skills", "a", "run.sh"),
      content: "x",
    });
    expect(skill?.reason).toContain('path="/skills/a/run.sh"');
    const settings = await h.run("read", {
      path: path.join(h.home, "settings.json"),
    });
    expect(settings?.reason).toContain("settings page");
  });

  test("指向 ysHome 的符号链接：按真实路径判，同样拒绝", async () => {
    const h = harness("rules");
    symlinkSync(path.join(h.home, "AGENTS.md"), path.join(h.cwd, "link.md"));
    const r = await h.run("read", { path: "link.md" });
    expect(r).toMatchObject({ block: true });
    expect(r?.reason).toContain("/AGENTS.md");
  });

  test("transfer_files 的两端同样：源或目标在 ysHome 的真实路径上都拒绝", async () => {
    const h = harness("full");
    writeFileSync(path.join(h.cwd, "a"), "x");
    for (const input of [
      { from: path.join(h.home, "AGENTS.md"), to: path.join(h.cwd, "x") },
      { from: path.join(h.cwd, "a"), to: path.join(h.home, "AGENTS.md") },
    ]) {
      const r = await h.run("transfer_files", input);
      expect(r).toMatchObject({ block: true });
      expect(r?.reason).toContain('host="ys"');
    }
    expect(h.asked).toEqual([]);
  });

  test("别的主机上的同名路径不受保护（ysHome 只管 Server 本机）", async () => {
    const remote = new Proxy(ctxAt("/x").where.env, {
      get: (t, k) =>
        k === "id" ? "e1" : k === "kind" ? "ssh" : Reflect.get(t, k, t),
    });
    const h = harness("rules", { env: { env: remote } });
    const r = await h.run("read", { path: path.join(h.home, "AGENTS.md") });
    // 照常按那台主机的目录判：目录外，弹审批（测试里答拒绝），不是指回 ys 的硬拒绝
    expect(h.asked).toHaveLength(1);
    expect(r?.reason ?? "").not.toContain('host="ys"');
  });

  test("ysHome 之外照常判（cwd 内放行）", async () => {
    const h = harness("rules");
    writeFileSync(path.join(h.cwd, "a.txt"), "x");
    expect(await h.run("read", { path: "a.txt" })).toBeUndefined();
    expect(h.asked).toEqual([]);
  });
});

describe("命令碰 ysHome：skills/ 之外、非只读的要人工批准且不可记住", () => {
  const optionIds = (s: PromptSpec | undefined) =>
    s?.options?.map((o) => o.id) ?? [];

  test("rm 它：auto 档不交审核，卡片没有「记住」", async () => {
    const h = harness("auto");
    await h.run("bash", { command: `rm ${path.join(h.home, "AGENTS.md")}` });
    expect(h.reviewed).toEqual([]);
    expect(h.asked).toHaveLength(1);
    expect(optionIds(h.asked[0])).toEqual(["allow", "deny"]);
    // 卡片说明为什么特别：碰的是元枢自己的配置目录
    expect(h.asked[0]?.body).toContain("Yuanshu's own configuration directory");
  });

  test("先 cd 进去再用绝对路径的非只读命令也算", async () => {
    const h = harness("auto");
    await h.run("bash", {
      command: `cd ${h.home} && mv ${path.join(h.home, "settings.json")} /dev/null`,
    });
    expect(h.reviewed).toEqual([]);
    expect(h.asked).toHaveLength(1);
  });

  test("写重定向 / heredoc / 子 shell 这类解析不了结构的命令也算：只要词里有 ysHome 的路径", async () => {
    const h = harness("auto");
    for (const command of [
      `echo x > ${path.join(h.home, "AGENTS.md")}`,
      `echo x >> ${path.join(h.home, "settings.json")}`,
      `cat <<EOF > ${path.join(h.home, "mcp.json")}\n{}\nEOF`,
      `(cd /tmp && cp a ${path.join(h.home, "AGENTS.md")})`,
    ]) {
      await h.run("bash", { command });
    }
    expect(h.reviewed).toEqual([]);
    expect(h.asked).toHaveLength(4);
    for (const spec of h.asked)
      expect(optionIds(spec)).toEqual(["allow", "deny"]);
  });

  test("解析不了的命令里没有 ysHome 的路径：照常（交审核，不触发这条边界）", async () => {
    const h = harness("auto");
    await h.run("bash", { command: `echo x > ${path.join(h.cwd, "out.txt")}` });
    expect(h.reviewed).toEqual(["bash"]);
    expect(h.asked).toEqual([]);
  });

  test("「通过」档放行（与敏感路径同级的边界）", async () => {
    const h = harness("full");
    await h.run("bash", { command: `rm ${path.join(h.home, "AGENTS.md")}` });
    expect(h.asked).toEqual([]);
  });

  test("skills/ 里的命令按普通命令判：auto 档仍可交审核，可以记住", async () => {
    const h = harness("auto");
    await h.run("bash", {
      command: `bash ${path.join(h.home, "skills", "a", "run.sh")}`,
    });
    expect(h.reviewed).toEqual(["bash"]);
    const k = harness("rules");
    await k.run("bash", {
      command: `touch ${path.join(k.home, "skills", "a", "x")}`,
    });
    expect(optionIds(k.asked[0])).toContain("remember");
  });

  test("只读命令不触发这条边界（照常按 cwd 外的规则判）", async () => {
    const h = harness("rules");
    await h.run("bash", { command: `cat ${path.join(h.home, "AGENTS.md")}` });
    expect(h.asked).toHaveLength(1);
    expect(optionIds(h.asked[0])).toContain("remember");
  });

  test("别的主机上的同名路径不受保护（ysHome 只管 Server 本机）", async () => {
    const remote = new Proxy(ctxAt("/x").where.env, {
      get: (t, k) =>
        k === "id" ? "e1" : k === "kind" ? "ssh" : Reflect.get(t, k, t),
    });
    const h = harness("auto", { env: { env: remote } });
    await h.run("bash", { command: `rm ${path.join(h.home, "AGENTS.md")}` });
    expect(h.reviewed).toEqual(["bash"]);
  });
});
