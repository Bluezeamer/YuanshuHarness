import { expect, test } from "vitest";
import type {
  ContextFile,
  ContextMcp,
  ContextSkill,
  SessionContext,
} from "../../../api/flows";
import { shownCaps } from "./caps";

const skill = (name: string, path: string | null): ContextSkill => ({
  name,
  source: "library",
  path,
  loadedAt: "t",
});
const file = (path: string): ContextFile => ({
  path,
  hostId: "local",
  tokens: 10,
  reads: 1,
  modified: false,
  lastAt: "t",
});
const mcp = (name: string, state: ContextMcp["state"]): ContextMcp => ({
  name,
  state,
  tools: 1,
  global: true,
  transport: "http",
});
const ctx = (over: Partial<SessionContext>): SessionContext => ({
  files: [],
  skills: [],
  mcp: [],
  ...over,
});

test("技能：只列读过 SKILL.md 的；没读过、没有来源路径的不列", () => {
  const { skills } = shownCaps(
    ctx({
      skills: [
        skill("review", "/s/review/SKILL.md"),
        skill("deploy", "/s/deploy/SKILL.md"),
        skill("anon", null),
      ],
      files: [file("/s/review/SKILL.md"), file("/src/a.ts")],
    }),
  );
  expect(skills.map((s) => s.name)).toEqual(["review"]);
});

test("MCP：静默，只有连接失败的才列", () => {
  const { mcp: shown } = shownCaps(
    ctx({
      mcp: [
        mcp("a", "ready"),
        mcp("b", "failed"),
        mcp("c", "connecting"),
        mcp("d", "pending"),
        mcp("e", "disabled"),
      ],
    }),
  );
  expect(shown.map((m) => m.name)).toEqual(["b"]);
});
