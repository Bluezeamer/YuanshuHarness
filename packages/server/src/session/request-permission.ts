// request_permission（schedule.md §5）：定时运行里被拒的调用，agent 可以带着解释再申请一次。
// 形状与 call_tool 一样是包装器；内层调用经 ctx.executeTool 走同一个权限闸门，闸门据
// parentToolCallId 取出这里登记的申诉文字交给审核方。判定只有闸门这一个出口。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  APPEAL_INTENT_MAX,
  APPEAL_REASON_MAX,
  type RunAppeals,
} from "../permission/scheduled.js";
import { parseCall, validateCall } from "./call-tool.js";

export const REQUEST_PERMISSION = "request_permission";

// 解析与校验的报错沿用 call_tool 的文字：换成本工具的名字与参数名
const retarget = (s: string) =>
  s.replaceAll("call_tool", REQUEST_PERMISSION).replaceAll('"name"', '"tool"');

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  details: {},
  ...(isError ? { isError: true } : {}),
});

export function requestPermissionExtension(opts: {
  /** 此刻可调用的工具名（启用集合去掉框架工具）。 */
  callable: () => string[];
  /** 这个会话的申诉账；会话已转正（有人在场）时为 undefined。 */
  run: () => RunAppeals | undefined;
}): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: REQUEST_PERMISSION,
      label: REQUEST_PERMISSION,
      description: `Appeal a refused call in a scheduled run. Nobody is here to approve actions, so a call that was refused stays refused unless it is reviewed again with your explanation. Use it only when the task instructions really require exactly that action, or the first time when you expect a refusal. Pass { tool, arguments, intent, reason }: tool and arguments are the call you want to make, as in call_tool; intent (at most ${APPEAL_INTENT_MAX} characters) is one sentence saying which part of the task this step serves, quoting the task instructions; reason (at most ${APPEAL_REASON_MAX} characters) states the facts: why this exact action is needed, what you tried, why a lower-risk way does not work. Do not plead and do not repeat the refusal text. A reviewer decides against the task instructions; your statement alone does not authorize anything. Each exact call can be appealed once. Some refusals (sensitive paths, root shells, sudo that needs a password, interactive commands) cannot be appealed.`,
      parameters: {
        type: "object",
        properties: {
          tool: { type: "string", description: "Name of the tool to call" },
          arguments: {
            description: "Arguments object for that tool (omit for none)",
          },
          intent: {
            type: "string",
            description: `Which part of the task this serves (at most ${APPEAL_INTENT_MAX} characters)`,
          },
          reason: {
            type: "string",
            description: `Why this exact action is needed (at most ${APPEAL_REASON_MAX} characters)`,
          },
        },
        required: ["tool", "intent", "reason"],
      } as never,
      prepareArguments: (a: unknown) => a as never,
      async execute(toolCallId, params, signal, _update, ctx) {
        const run = opts.run();
        if (!run)
          return text(
            "request_permission is only for scheduled runs. The tool was NOT executed.",
            true,
          );
        const p = params as {
          tool?: unknown;
          arguments?: unknown;
          intent?: unknown;
          reason?: unknown;
        };
        const field = (v: unknown, name: string, max: number) =>
          typeof v === "string" && v.trim() !== "" && v.length <= max
            ? null
            : `"${name}" must be a non-empty string of at most ${max} characters. The tool was NOT executed.`;
        const bad =
          field(p.intent, "intent", APPEAL_INTENT_MAX) ??
          field(p.reason, "reason", APPEAL_REASON_MAX);
        if (bad) return text(bad, true);
        const parsed = parseCall(
          { name: p.tool, arguments: p.arguments },
          opts.callable(),
        );
        if (!parsed.ok) return text(retarget(parsed.error), true);
        const tool = ctx.tools.find((t) => t.name === parsed.name);
        if (tool) {
          const v = validateCall(tool as never, parsed.args);
          if (!v.ok) return text(retarget(v.error), true);
        }
        run.open(toolCallId, {
          intent: p.intent as string,
          reason: p.reason as string,
        });
        const out = await ctx.executeTool(parsed.name, parsed.args, {
          ...(signal ? { signal } : {}),
        });
        return out.isError
          ? ({ ...out.result, isError: true } as never)
          : (out.result as never);
      },
    });
  };
}
