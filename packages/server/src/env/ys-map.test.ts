import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  isBuiltinSkill,
  resolveYs,
  type YsLayout,
  ysAccessOf,
} from "./ys-map.js";

const layout: YsLayout = {
  packageDir: "/pkg/ys",
  home: "/home/u/.ys",
  attachmentsDir: "/data/attachments",
};

describe("ysAccessOf：读写规则", () => {
  test.each([
    ["/README.md", "readonly"],
    ["/docs", "readonly"],
    ["/docs/model/x.md", "readonly"],
    ["/skills/yuanshu/SKILL.md", "readonly"],
    ["/skills/yuanshu-capabilities", "readonly"],
    ["/attachments/o1/2026-11-21/a.png", "readonly"],
    ["/attachments", "readonly"],
    ["/", "readonly"],
    ["/other.txt", "readonly"],
    ["/mcp.status.json", "readonly"],
    ["/apps", "readonly"],
    ["/apps/tech/../../README.md", "readonly"],
  ])("%s 只读", (p, kind) => {
    expect(ysAccessOf(p).kind).toBe(kind);
  });

  test.each([
    ["/AGENTS.md", "agents"],
    ["/mcp.json", "mcp"],
    ["/workflows", "workflows"],
    ["/workflows/a.js", "workflows"],
    ["/skills", "skills"],
    ["/skills/pdf-tools/SKILL.md", "skills"],
    ["/skills/pdf-tools/scripts/x.py", "skills"],
    ["/apps/tech", "app:tech"],
    ["/apps/tech/APP.md", "app:tech"],
    ["/apps/tech/public/../data/x.json", "app:tech"],
  ])("%s 属于子树 %s", (p, g) => {
    expect(ysAccessOf(p)).toEqual({ kind: "grant", grant: g });
  });

  test("覆盖 /AGENTS.md 的临时文件（transfer 的同目录 .part）跟着它走；别的根下的名字照旧只读", () => {
    expect(ysAccessOf("/.AGENTS.md.1a2b3c4d.part")).toEqual({
      kind: "grant",
      grant: "agents",
    });
    for (const p of [
      "/.README.md.1a2b3c4d.part",
      "/.AGENTS.md.part",
      "/.AGENTS.md.1a2b3c4d.part.bak",
      "/x/.AGENTS.md.1a2b3c4d.part",
    ])
      expect(ysAccessOf(p).kind).toBe("readonly");
  });

  test("/mcp.json 的临时文件同样跟着它走，不借给别的名字", () => {
    expect(ysAccessOf("/.mcp.json.1a2b3c4d.part")).toEqual({
      kind: "grant",
      grant: "mcp",
    });
    expect(ysAccessOf("/.mcp.status.json.1a2b3c4d.part").kind).toBe("readonly");
  });

  test("保留名按前缀：yuanshu 开头的技能名都是内置", () => {
    expect(isBuiltinSkill("yuanshu")).toBe(true);
    expect(isBuiltinSkill("yuanshuX")).toBe(true);
    expect(isBuiltinSkill("my-yuanshu")).toBe(false);
    expect(ysAccessOf("/skills/yuanshuX/a").kind).toBe("readonly");
  });

  test("`..` 先规范化再判：不能从可写子树绕到只读处，也不能反过来", () => {
    expect(ysAccessOf("/skills/foo/../../docs/x.md").kind).toBe("readonly");
    expect(ysAccessOf("/docs/../AGENTS.md")).toEqual({
      kind: "grant",
      grant: "agents",
    });
    expect(ysAccessOf("/skills/../../../AGENTS.md")).toEqual({
      kind: "grant",
      grant: "agents",
    });
  });

  test("只读原因是写给模型看的英文，点名去哪改", () => {
    const a = ysAccessOf("/skills/yuanshu/x");
    expect(a.kind === "readonly" && a.why).toContain("read-only");
    const b = ysAccessOf("/nope");
    expect(b.kind === "readonly" && b.why).toContain("Writable: /skills");
    const c = ysAccessOf("/mcp.status.json");
    expect(c.kind === "readonly" && c.why).toContain("ys:/mcp.json");
  });
});

describe("resolveYs：虚拟路径 → 真实位置", () => {
  const mountOf = (p: string) => {
    const r = resolveYs(layout, p);
    if (r.kind !== "mount" && r.kind !== "skills")
      throw new Error(`不是挂载：${r.kind}`);
    return r.mount;
  };

  test("目录挂载：real 是根加相对部分，fence 是根自己", () => {
    const m = mountOf("/workflows/a/b.js");
    expect(m).toMatchObject({
      prefix: "/workflows",
      root: path.join(layout.home, "workflows"),
      real: path.join(layout.home, "workflows", "a", "b.js"),
      fence: path.join(layout.home, "workflows"),
    });
    expect(mountOf("/docs/model/x.md").real).toBe(
      path.join(layout.packageDir, "docs", "model", "x.md"),
    );
  });

  test("应用：每个应用一个挂载（fence 是它自己的目录）；/apps 本身是只列登记的视图", () => {
    expect(mountOf("/apps/tech/public/index.html")).toMatchObject({
      prefix: "/apps/tech",
      root: path.join(layout.home, "apps", "tech"),
      real: path.join(layout.home, "apps", "tech", "public", "index.html"),
      fence: path.join(layout.home, "apps", "tech"),
      access: { kind: "grant", grant: "app:tech" },
    });
    expect(resolveYs(layout, "/apps")).toEqual({ kind: "apps" });
  });

  test("单文件挂载：fence 是它所在的目录", () => {
    expect(mountOf("/AGENTS.md")).toMatchObject({
      real: path.join(layout.home, "AGENTS.md"),
      fence: layout.home,
    });
    expect(mountOf("/README.md")).toMatchObject({
      real: path.join(layout.packageDir, "README.md"),
      fence: layout.packageDir,
    });
  });

  test("/mcp.json 是 ysHome 里的单文件挂载；/mcp.status.json 是合成的", () => {
    expect(mountOf("/mcp.json")).toMatchObject({
      real: path.join(layout.home, "mcp.json"),
      fence: layout.home,
    });
    expect(resolveYs(layout, "/mcp.status.json")).toEqual({
      kind: "synthetic",
      name: "mcp.status.json",
    });
  });

  test("技能：内置名落在随包目录，其余落在用户目录；/skills 本身写到用户目录", () => {
    expect(mountOf("/skills/yuanshu/SKILL.md").real).toBe(
      path.join(layout.packageDir, "skills", "yuanshu", "SKILL.md"),
    );
    expect(mountOf("/skills/pdf/SKILL.md").real).toBe(
      path.join(layout.home, "skills", "pdf", "SKILL.md"),
    );
    expect(mountOf("/skills").real).toBe(path.join(layout.home, "skills"));
  });

  test("附件：按属主分根，属主目录是栅栏", () => {
    expect(mountOf("/attachments/o1/2026-11-21/a.png")).toMatchObject({
      prefix: "/attachments/o1",
      fence: path.join(layout.attachmentsDir, "o1"),
      real: path.join(layout.attachmentsDir, "o1", "2026-11-21", "a.png"),
    });
  });

  test("合成目录与未知路径", () => {
    expect(resolveYs(layout, "/").kind).toBe("root");
    expect(resolveYs(layout, "/attachments").kind).toBe("attachments");
    expect(resolveYs(layout, "/nope").kind).toBe("none");
    expect(resolveYs(layout, "/nope/x").kind).toBe("none");
  });

  test("`..` 规范化后再解析，越不出挂载", () => {
    const m = mountOf("/skills/a/../../workflows/x.js");
    expect(m.prefix).toBe("/workflows");
  });
});

describe("应用的状态文件：合成的只读文件", () => {
  test("/apps/<名>/.status.json 只读，且优先于按应用授权（不会被当普通应用文件要求授权）", () => {
    const a = ysAccessOf("/apps/tech/.status.json");
    expect(a.kind).toBe("readonly");
    expect(a.kind === "readonly" && a.why).toContain("read-only");
    expect(a.kind === "readonly" && a.why).toContain("app_restart");
    // 应用里的别的文件照旧按应用授权
    expect(ysAccessOf("/apps/tech/app.yaml")).toEqual({
      kind: "grant",
      grant: "app:tech",
    });
    // 根上的 mcp.status.json 不变
    expect(ysAccessOf("/mcp.status.json").kind).toBe("readonly");
    // 只有应用目录正下方的 .status.json 是合成的；深一层与别的名字不是
    expect(ysAccessOf("/apps/tech/x/.status.json")).toEqual({
      kind: "grant",
      grant: "app:tech",
    });
    expect(ysAccessOf("/apps/tech/.status.json.bak")).toEqual({
      kind: "grant",
      grant: "app:tech",
    });
  });

  test("resolveYs 给合成的相对键（与根上的 mcp.status.json 区分开）", () => {
    expect(resolveYs(layout, "/apps/tech/.status.json")).toEqual({
      kind: "synthetic",
      name: "apps/tech/.status.json",
    });
    expect(resolveYs(layout, "/mcp.status.json")).toEqual({
      kind: "synthetic",
      name: "mcp.status.json",
    });
    // 别的应用文件仍是挂载
    expect(resolveYs(layout, "/apps/tech/app.yaml").kind).toBe("mount");
  });
});
