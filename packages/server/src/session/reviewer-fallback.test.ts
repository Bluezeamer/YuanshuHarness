// 审核会话工厂：优先用全局审批模型；没配时定时运行退回会话自己的模型，两者都没有才报错。
import { expect, test } from "vitest";
import type { ModelResolver } from "../provider/resolve.js";
import type { ReviewModel } from "../store/defaults.js";
import { createReviewerFactory } from "./reviewer.js";

const factory = (reviewModel: ReviewModel | null) =>
  createReviewerFactory({
    // 模型登记里什么都没有：用到哪个模型就在报错里点名它
    resolver: { has: () => false } as unknown as ModelResolver,
    reviewModel: () => reviewModel,
  });

test("没配审批模型也没有退回模型：报错", async () => {
  await expect(factory(null)({ systemPrompt: "s" })).rejects.toThrow(
    "没有配置审批模型",
  );
  await expect(
    factory(null)({ systemPrompt: "s", fallbackModel: null }),
  ).rejects.toThrow("没有配置审批模型");
});

test("没配审批模型：用退回的会话模型", async () => {
  await expect(
    factory(null)({
      systemPrompt: "s",
      fallbackModel: { provider: "p1", model: "m1" },
    }),
  ).rejects.toThrow("审批模型不存在：p1/m1");
});

test("配了审批模型：优先用它，不看退回的", async () => {
  await expect(
    factory({ provider: "pr", model: "mr", thinking: null })({
      systemPrompt: "s",
      fallbackModel: { provider: "p1", model: "m1" },
    }),
  ).rejects.toThrow("审批模型不存在：pr/mr");
});
