// task_* 工具的接线适配：主机名换环境 id、放行判断、审计、调用会话的快照（用假的 ExtensionHost）。
import { expect, test, vi } from "vitest";
import { COLLAB_ENV_ID, YS_ENV_ID } from "../store/environments.js";
import type { ExtensionHost } from "./extensions.js";
import { taskToolsDeps } from "./task-tools.js";

function host(over: Record<string, unknown> = {}) {
  const record = vi.fn();
  const h = {
    deps: {
      toolRules: { effective: () => null },
      audit: { record },
      configs: {
        stored: () => ({
          model: { mode: "follow-default" },
          capabilities: ["tool:read"],
          permissionTier: "full",
        }),
      },
      ...(over.deps as object),
    },
    entries: new Map([
      ["s1", { info: { promptPresetId: "p1", modePresetIds: ["m1"] } }],
    ]),
    sessionTier: () => "rules",
    workspaceIdOf: () => "w1",
    connectionName: (id: string) => (id === "env-a" ? "dev1" : undefined),
    addressBookOf: () => ({
      hosts: () => [
        { label: "local", envId: "env-a", directories: [] },
        { label: "dev2", envId: "env-b", directories: [] },
        { label: "ys", envId: YS_ENV_ID, directories: [] },
        { label: "collab", envId: COLLAB_ENV_ID, directories: [] },
      ],
    }),
  } as unknown as ExtensionHost;
  return { h, record };
}
const ask = async () => ({ outcome: "cancelled" as const });

test("主机：server 是本机；会话里看得到的连接名换成环境 id；虚拟主机与不认识的报错并列出可用的", () => {
  const d = taskToolsDeps(host().h, "s1", ask);
  expect(d.resolveHost("server")).toBe("local");
  expect(d.resolveHost("local")).toBe("env-a");
  expect(d.resolveHost("dev2")).toBe("env-b");
  expect(() => d.resolveHost("ys")).toThrow(
    /Unknown host "ys".*"server", "local", "dev2"/,
  );
  expect(() => d.resolveHost("nowhere")).toThrow(/Unknown host "nowhere"/);
  expect(d.names.host("local")).toBe("server");
  expect(d.names.host("env-a")).toBe("dev1");
  expect(d.names.host("env-z")).toBe("env-z");
  expect(d.names.session("s1")).toBe("本会话");
  expect(d.names.session("s2")).toBe("s2");
});

test("放行：完全允许档，或这个工具的规则是放行；否则每次问", () => {
  expect(taskToolsDeps(host().h, "s1", ask).auto("task_create")).toBe(false);
  const full = host();
  (full.h as unknown as { sessionTier: () => string }).sessionTier = () =>
    "full";
  expect(taskToolsDeps(full.h, "s1", ask).auto("task_create")).toBe(true);
  const rule = host({
    deps: {
      toolRules: {
        effective: (n: string) =>
          n === "task_run" ? { inside: "allow" } : null,
      },
    },
  });
  const d = taskToolsDeps(rule.h, "s1", ask);
  expect(d.auto("task_run")).toBe(true);
  expect(d.auto("task_delete")).toBe(false);
});

test("调用会话的快照：配置、预设、工作区；审计记在这个会话名下", () => {
  const x = host();
  const d = taskToolsDeps(x.h, "s1", ask);
  expect(d.caller()).toEqual({
    sessionId: "s1",
    workspaceId: "w1",
    config: {
      model: { mode: "follow-default" },
      capabilities: ["tool:read"],
      permissionTier: "full",
    },
    promptPresetId: "p1",
    modePresetIds: ["m1"],
  });
  d.audit({ op: "task_run", summary: "task_run: a", ok: true });
  d.audit({ op: "task_run", summary: "deny task_run", ok: false });
  expect(
    x.record.mock.calls.map(([r]) => [r.actor, r.sessionId, r.detail.result]),
  ).toEqual([
    ["agent", "s1", "ok"],
    ["user", "s1", "denied"],
  ]);
});

test("任务服务还没建好：工具调用时报错，不是启动时", () => {
  const d = taskToolsDeps(host({ deps: { tasks: () => null } }).h, "s1", ask);
  expect(() => d.service()).toThrow("not ready");
});
