import path from "node:path";
import { describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { YsEnv } from "../env/ys-env.js";
import type { VariableMeta } from "../store/secrets.js";
import { BOUNDARIES } from "./boundaries.js";
import { permissionExtension } from "./extension.js";
import { dirAt, locateAt } from "./testkit.js";
import type { Tier } from "./tier.js";

// 每条硬边界一个真实样例，驱动权限扩展本身：清单与行为对不上就会失败。
const tokenVar: VariableMeta = {
  id: "v1",
  name: "TOK",
  purpose: "",
  scopeKind: "domain",
  scopeTarget: "example.com",
  // auto 档的变量，唯一挡住它的就是适用范围
  tier: "auto",
  maskable: true,
  createdAt: "t",
  group: null,
};

const SAMPLES: Record<
  string,
  { tool: string; input: Record<string, unknown> }
> = {
  "root-shell": { tool: "bash", input: { command: "sudo -s" } },
  sensitive: { tool: "read", input: { path: "/tmp/ws/.env" } },
  sudo: { tool: "bash", input: { command: "sudo apt update" } },
  // 读不到的脚本文件：看不到要做什么
  opaque: { tool: "bash", input: { command: "bash run.sh" } },
  // file:// 前缀属于“无法可靠解析”的一类
  "unresolvable-path": { tool: "read", input: { path: "file:///etc/hosts" } },
  "unknown-tool": { tool: "mcp__x__y", input: { a: 1 } },
  "variable-scope": {
    tool: "bash",
    input: { command: "curl https://other.org -H @TOK" },
  },
  // 经 ys 写全局约定：任何档位都要授权
  "ys-write": {
    tool: "write",
    input: { host: "ys", path: "/AGENTS.md", content: "x" },
  },
  // 命令在 ysHome 的 skills/ 之外动手：auto 档不交审核
  "ys-home": { tool: "bash", input: { command: "rm /tmp/ysh/AGENTS.md" } },
};

function harness(tier: Tier) {
  let handler: ((e: unknown) => Promise<unknown>) | undefined;
  const reviewed: string[] = [];
  const asked: string[] = [];
  const base = makeTmpDir("yuanshu-bound-");
  const ysLocate = locateAt("/", {
    tier,
    env: new YsEnv({
      packageDir: path.join(base, "pkg"),
      home: path.join(base, "home"),
      attachmentsDir: path.join(base, "att"),
    }),
  });
  const local = locateAt("/tmp/ws", { tier });
  permissionExtension({
    directoryCtx: dirAt("/tmp/ws", { tier }),
    tier: () => tier,
    ysHome: "/tmp/ysh",
    locate: (host, p) => (host === "ys" ? ysLocate(host, p) : local(host, p)),
    ask: async (spec) => {
      asked.push(spec.title);
      return { outcome: "answered", optionId: "deny" } as never;
    },
    variables: () => [tokenVar],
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
    run: (s: { tool: string; input: Record<string, unknown> }) =>
      handler?.({ toolName: s.tool, input: s.input }),
    reviewed,
    asked,
  };
}

describe("硬性边界清单与权限扩展一致", () => {
  test("每条边界都有样例，样例也都在清单里", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(
      BOUNDARIES.map((b) => b.id).sort(),
    );
  });

  test.each(BOUNDARIES.map((b) => [b.id, b] as const))(
    "%s：auto 档不交审核模型，必弹人工",
    async (id) => {
      const h = harness("auto");
      await h.run(SAMPLES[id] as never);
      expect(h.reviewed).toEqual([]);
      expect(h.asked).toHaveLength(1);
    },
  );

  test.each(BOUNDARIES.map((b) => [b.id, b] as const))(
    "%s：完全允许档下的行为与 inFull 一致",
    async (id, b) => {
      const h = harness("full");
      await h.run(SAMPLES[id] as never);
      expect(h.asked).toHaveLength(b.inFull ? 1 : 0);
    },
  );
});

describe("送给审核模型的上下文", () => {
  // 子代理没有弹窗通道：审核方要被告知 ask 等于拒绝；有人值守的会话不带这条
  test.each([
    [true, true],
    [false, false],
  ])("unattended=%s 时送审带 unattended=%s", async (unattended, want) => {
    let handler: ((e: unknown) => Promise<unknown>) | undefined;
    const calls: { unattended?: boolean }[] = [];
    permissionExtension({
      directoryCtx: dirAt("/tmp/ws", { tier: "auto" }),
      tier: () => "auto",
      locate: locateAt("/tmp/ws", { tier: "auto" }),
      ask: async () => ({ outcome: "answered", optionId: "deny" }) as never,
      ...(unattended ? { unattended: true } : {}),
      review: async (call) => {
        calls.push(call);
        return { decision: "allow" };
      },
    })({
      on: (_n: string, h: (e: unknown) => Promise<unknown>) => {
        handler = h;
      },
    } as never);
    await handler?.({ toolName: "bash", input: { command: "make build" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.unattended === true).toBe(want);
  });
});
