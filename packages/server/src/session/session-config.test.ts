// 会话配置的校验：「模型」档要先配审批模型；定时任务的会话配置放宽（审核方退回会话自己的模型）。
import { expect, test } from "vitest";
import { testData } from "../../test/support/stub.js";
import type { ModelResolver } from "../provider/resolve.js";
import { SessionConfigStore } from "../store/session-configs.js";
import { ConfigError, SessionConfigService } from "./session-config.js";

const setup = () => {
  const data = testData();
  const service = new SessionConfigService({
    store: new SessionConfigStore(data.db),
    defaults: data.defaults,
    resolver: { has: () => true } as unknown as ModelResolver,
  });
  const base = {
    model: { mode: "follow-default" as const },
    capabilities: null,
    permissionTier: null,
  };
  return { data, service, base };
};

test("普通会话选「模型」档要先配审批模型", () => {
  const { service, base } = setup();
  expect(() => service.parseNew(base, { permissionTier: "auto" })).toThrow(
    ConfigError,
  );
  try {
    service.parseNew(base, { permissionTier: "auto" });
  } catch (e) {
    expect((e as ConfigError).code).toBe("review_model_missing");
  }
});

test("定时任务的会话配置：没配审批模型也能选「模型」档", () => {
  const { service, base } = setup();
  expect(
    service.parseNew(base, { permissionTier: "auto" }, true).permissionTier,
  ).toBe("auto");
});

test("放宽只管这一项：别的非法值照样拒绝", () => {
  const { service, base } = setup();
  expect(() =>
    service.parseNew(base, { permissionTier: "bogus" }, true),
  ).toThrow(ConfigError);
});
