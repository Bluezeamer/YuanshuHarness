// 被动回复的名额与锚点（设计见 docs/model/im.md §11）：每条入站消息 4 个名额、30 分钟窗口、
// 过期从入站时刻算，peek 不占名额（「正在输入」用），对端表超上限丢最早的。
import { expect, test } from "vitest";
import { ReplyWindow } from "./reply-window.js";

const clockOf = () => {
  const clock = { t: 1_000_000 };
  return { clock, window: new ReplyWindow({ now: () => clock.t }) };
};

test("每个锚点恰好 4 个名额，第 5 次没有", () => {
  const { window } = clockOf();
  window.anchor("p", "m1");
  expect([1, 2, 3, 4].map(() => window.take("p")?.msgId)).toEqual([
    "m1",
    "m1",
    "m1",
    "m1",
  ]);
  expect(window.take("p")).toBeNull();
});

test("msg_seq 从 1 起、单调递增", () => {
  const { window } = clockOf();
  window.anchor("p", "m1");
  expect([1, 2, 3, 4].map(() => window.take("p")?.seq)).toEqual([1, 2, 3, 4]);
});

test("新的 anchor 重设锚点、名额与序号", () => {
  const { window } = clockOf();
  window.anchor("p", "m1");
  window.take("p");
  window.take("p");
  window.anchor("p", "m2");
  expect(window.take("p")).toEqual({ msgId: "m2", seq: 1 });
  expect(window.peek("p")).toBe("m2");
});

test("没有锚点：take 与 peek 都是 null", () => {
  const { window } = clockOf();
  expect(window.take("p")).toBeNull();
  expect(window.peek("p")).toBeNull();
});

test("超过 TTL 后 take 与 peek 都是 null", () => {
  const { clock, window } = clockOf();
  window.anchor("p", "m1");
  clock.t += 30 * 60_000;
  expect(window.take("p")).toBeNull();
  expect(window.peek("p")).toBeNull();
});

test("TTL 从 anchor 时刻算，不是从第一次回复算", () => {
  const { clock, window } = clockOf();
  window.anchor("p", "m1");
  clock.t += 20 * 60_000;
  // 第一次回复发生在 20 分钟时
  expect(window.take("p")?.seq).toBe(1);
  clock.t += 11 * 60_000;
  // 距 anchor 已 31 分钟（过期），距第一次回复才 11 分钟
  expect(window.peek("p")).toBeNull();
  expect(window.take("p")).toBeNull();
});

test("peek 不占名额", () => {
  const { window } = clockOf();
  window.anchor("p", "m1");
  for (let i = 0; i < 10; i++) expect(window.peek("p")).toBe("m1");
  expect([1, 2, 3, 4].map(() => window.take("p")?.seq)).toEqual([1, 2, 3, 4]);
  expect(window.take("p")).toBeNull();
});

test("对端数超过 maxPeers 时丢最早的", () => {
  const window = new ReplyWindow({ maxPeers: 2, now: () => 0 });
  window.anchor("a", "ma");
  window.anchor("b", "mb");
  window.anchor("c", "mc");
  expect(window.peek("a")).toBeNull();
  expect(window.peek("b")).toBe("mb");
  expect(window.peek("c")).toBe("mc");
});

test("对已有对端重新 anchor 会刷新它的新旧顺序", () => {
  const window = new ReplyWindow({ maxPeers: 2, now: () => 0 });
  window.anchor("a", "ma");
  window.anchor("b", "mb");
  window.anchor("a", "ma2");
  window.anchor("c", "mc");
  expect(window.peek("b")).toBeNull();
  expect(window.peek("a")).toBe("ma2");
  expect(window.peek("c")).toBe("mc");
});

test("名额上限可注入（网关以外的地方没有用，但省得写死）", () => {
  const window = new ReplyWindow({ limit: 1, now: () => 0 });
  window.anchor("p", "m1");
  expect(window.take("p")).toEqual({ msgId: "m1", seq: 1 });
  expect(window.take("p")).toBeNull();
});
