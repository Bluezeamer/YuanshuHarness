// 在途的工具结果图片。并行的工具批次里，先结束的调用的结果消息要等整批结束才写进会话分支；
// 这段时间界面已经收到 tool.ended、可能要看图，字节只在这里。结果消息落地（或这一轮结束）就丢掉，
// 之后一律从会话分支取（store/history 的 toolImageOf）。

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { imageBlocks, type ToolImage } from "./events.js";

export class PendingToolImages {
  private readonly pending = new Map<string, ToolImage[]>();

  observe(e: AgentSessionEvent): void {
    if (e.type === "tool_execution_end") {
      // 嵌套调用没有自己的结果消息，图在父调用的结果里（与 mapEvent 同一条规矩）
      if (e.parentToolCallId !== undefined) return;
      const images = imageBlocks((e.result as { content?: unknown })?.content);
      if (images.length > 0) this.pending.set(e.toolCallId, images);
    } else if (e.type === "message_end") {
      const m = e.message as { role?: string; toolCallId?: string };
      if (m.role === "toolResult" && m.toolCallId)
        this.pending.delete(m.toolCallId);
    } else if (e.type === "agent_settled") {
      this.pending.clear();
    }
  }

  get(toolCallId: string, index: number): ToolImage | null {
    return this.pending.get(toolCallId)?.[index] ?? null;
  }
}
