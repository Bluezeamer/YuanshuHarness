import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { PendingToolImages } from "./tool-images.js";

const ev = (e: unknown) => e as AgentSessionEvent;
const image = { type: "image", data: "AAAA", mimeType: "image/png" };
const ended = (toolCallId: string, extra: object = {}) =>
  ev({
    type: "tool_execution_end",
    toolCallId,
    toolName: "read",
    result: { content: [image] },
    isError: false,
    ...extra,
  });

test("并行批次里先结束的调用：结果消息落地前图在这里，落地后就丢", () => {
  const p = new PendingToolImages();
  p.observe(ended("a"));
  expect(p.get("a", 0)).toEqual({ mime: "image/png", data: "AAAA" });
  expect(p.get("a", 1)).toBeNull();
  p.observe(
    ev({
      type: "message_end",
      message: { role: "toolResult", toolCallId: "a" },
    }),
  );
  expect(p.get("a", 0)).toBeNull();
});

test("这一轮结束时清掉没等到结果消息的（被中止）；嵌套调用不登记", () => {
  const p = new PendingToolImages();
  p.observe(ended("a"));
  p.observe(ended("b", { parentToolCallId: "a" }));
  expect(p.get("b", 0)).toBeNull();
  p.observe(ev({ type: "agent_settled", aborted: true }));
  expect(p.get("a", 0)).toBeNull();
});
