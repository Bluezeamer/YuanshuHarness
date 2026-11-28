// 新会话默认值的拼装：工作区默认稀疏覆盖全局默认，over 里的优先（workspace.md W3）。
import { expect, test } from "vitest";
import type { WorkspaceDefaults } from "../store/workspaces.js";
import { newSessionStart } from "./new-session.js";

type Choice = { agentPresetId?: string | null };

/** 记录 choosePresets 收到的选择，返回固定的能力。 */
const poolOf = (capabilities: string[] | null = null) => {
  const seen: Choice[] = [];
  return {
    seen,
    pool: {
      choosePresets: (choice: Choice) => {
        seen.push(choice);
        return { capabilities };
      },
    } as never,
  };
};

test("没有工作区默认：模型跟随默认、能力取全局预设、不带权限档", () => {
  const { seen, pool } = poolOf();
  expect(newSessionStart(pool, null)).toEqual({
    promptPresetId: undefined,
    modePresetIds: undefined,
    base: {
      model: { mode: "follow-default" },
      capabilities: null,
      permissionTier: null,
    },
  });
  expect(seen).toEqual([{ agentPresetId: null }]);
});

test("有工作区默认：模型是 explicit、权限档来自工作区、能力按预设查", () => {
  const { seen, pool } = poolOf(["tool:read"]);
  const defaults: WorkspaceDefaults = {
    agentPresetId: "p-reviewer",
    modePresetIds: ["p-mode"],
    model: { provider: "m1", model: "one", reasoning: "low" },
    permissionTier: "full",
  };
  expect(newSessionStart(pool, defaults)).toEqual({
    promptPresetId: "p-reviewer",
    modePresetIds: ["p-mode"],
    base: {
      model: {
        mode: "explicit",
        provider: "m1",
        model: "one",
        reasoning: "low",
      },
      capabilities: ["tool:read"],
      permissionTier: "full",
    },
  });
  expect(seen).toEqual([{ agentPresetId: "p-reviewer" }]);
});

test("over 里给了的优先于工作区默认；模型与权限档仍取工作区", () => {
  const { seen, pool } = poolOf();
  const defaults: WorkspaceDefaults = {
    agentPresetId: "p-reviewer",
    modePresetIds: ["p-mode-a"],
    permissionTier: "rules",
  };
  expect(
    newSessionStart(pool, defaults, {
      promptPresetId: "p-coder",
      modePresetIds: ["p-mode-b"],
    }),
  ).toEqual({
    promptPresetId: "p-coder",
    modePresetIds: ["p-mode-b"],
    base: {
      model: { mode: "follow-default" },
      capabilities: null,
      permissionTier: "rules",
    },
  });
  expect(seen).toEqual([{ agentPresetId: "p-coder" }]);
});

test("over 只给一个也各算各的：没给的字段仍用工作区默认", () => {
  const { pool } = poolOf();
  const defaults: WorkspaceDefaults = {
    agentPresetId: "p-reviewer",
    modePresetIds: ["p-mode"],
  };
  expect(
    newSessionStart(pool, defaults, { modePresetIds: ["p-mode-2"] }),
  ).toMatchObject({
    promptPresetId: "p-reviewer",
    modePresetIds: ["p-mode-2"],
  });
  expect(
    newSessionStart(pool, defaults, { promptPresetId: "p-coder" }),
  ).toMatchObject({
    promptPresetId: "p-coder",
    modePresetIds: ["p-mode"],
  });
});

test("空数组的 modePresetIds 也算给了：不被工作区默认盖掉", () => {
  const { pool } = poolOf();
  expect(
    newSessionStart(pool, { modePresetIds: ["p-mode"] }, { modePresetIds: [] })
      .modePresetIds,
  ).toEqual([]);
});

test("工作区默认里的模型是整段透传（explicit 不漏字段）", () => {
  const { pool } = poolOf();
  const base = newSessionStart(pool, {
    model: { provider: "p", model: "m", reasoning: "high" },
  }).base;
  expect(base.model).toEqual({
    mode: "explicit",
    provider: "p",
    model: "m",
    reasoning: "high",
  });
});
