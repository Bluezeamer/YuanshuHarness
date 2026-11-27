// 右栏「技能与 MCP」块要列的：模型真的读过 SKILL.md 的技能（用「读过的文件」表对路径），
// 与连接失败的 MCP；正常的 MCP 静默，不占位。
import type {
  ContextMcp,
  ContextSkill,
  SessionContext,
} from "../../../api/flows";

export function shownCaps(ctx: SessionContext): {
  skills: ContextSkill[];
  mcp: ContextMcp[];
} {
  const read = new Set(ctx.files.map((f) => f.path));
  return {
    skills: ctx.skills.filter((s) => s.path !== null && read.has(s.path)),
    mcp: ctx.mcp.filter((m) => m.state === "failed"),
  };
}
