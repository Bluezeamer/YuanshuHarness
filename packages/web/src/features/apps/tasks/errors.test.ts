import { expect, test } from "vitest";
import { ApiError } from "../../../api/http";
import { describeError } from "./errors";

test("已知错误码翻成可读提示", () => {
  expect(
    describeError(new ApiError(409, { error: "name_exists" })).message,
  ).toMatch("同名");
  expect(
    describeError(new ApiError(400, { error: "too_frequent" })).message,
  ).toMatch("5 分钟");
  expect(
    describeError(new ApiError(409, { error: "task_running" })).message,
  ).toMatch("正在运行");
  expect(
    describeError(new ApiError(404, { error: "not_found" })).message,
  ).toMatch("不存在");
});

test("400 的具体原因（服务端英文原句）接在「填写有误」后面", () => {
  expect(
    describeError(
      new ApiError(400, { error: "bad_request", message: "cron has 3 fields" }),
    ).message,
  ).toBe("填写有误：cron has 3 fields");
});

test("网络、登录、限流与未知状态", () => {
  expect(describeError(new ApiError(0, null)).message).toMatch("连不上");
  expect(describeError(new ApiError(401, null)).message).toMatch("登录");
  expect(describeError(new ApiError(429, null)).message).toMatch("频繁");
  expect(describeError(new ApiError(500, null)).message).toBe(
    "操作失败（HTTP 500）",
  );
  expect(describeError(new Error("x")).message).toMatch("没有成功");
});
