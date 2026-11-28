// 平台清单与凭据整理：清单是 REST 与界面的唯一来源；凭据只按清单里的键取舍，不合格一律 null。
import { expect, test } from "vitest";
import { IM_PLATFORMS, parseCredentials } from "./platforms.js";

test("IM_PLATFORMS：目前只有 QQ，凭据键是 appId 与 appSecret（后者是密钥）", () => {
  expect(IM_PLATFORMS.map((p) => p.platform)).toEqual(["qq"]);
  const qq = IM_PLATFORMS[0];
  expect(qq?.label).toBe("QQ 机器人");
  expect(qq?.credentialFields).toEqual([
    { key: "appId", label: "AppID", secret: false },
    { key: "appSecret", label: "AppSecret", secret: true },
  ]);
});

test("parseCredentials：按清单取值、trim、丢掉多余的键", () => {
  expect(
    parseCredentials("qq", {
      appId: " 1020 ",
      appSecret: " s3cret ",
      extra: "x",
    }),
  ).toEqual({ appId: "1020", appSecret: "s3cret" });
});

test("parseCredentials：缺字段 / 非字符串 / 空串都返回 null", () => {
  expect(parseCredentials("qq", { appId: "1" })).toBeNull();
  expect(parseCredentials("qq", { appId: "1", appSecret: 2 })).toBeNull();
  expect(parseCredentials("qq", { appId: "1", appSecret: "   " })).toBeNull();
  expect(parseCredentials("qq", { appSecret: "x" })).toBeNull();
  // 不是对象
  expect(parseCredentials("qq", null)).toBeNull();
  expect(parseCredentials("qq", "appId=1")).toBeNull();
  expect(parseCredentials("qq", ["1", "2"])).toBeNull();
});
