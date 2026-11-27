// 应用与 ys 的接线：/apps 只列登记的；`/apps/<名>/.status.json` 的内容由应用服务现算，未知应用为 null；改文件的通知转给 touched。
import { expect, test } from "vitest";
import type { AppService } from "./service.js";
import { ysAppHooks } from "./ys-hooks.js";

const fake = (o: {
  names: string[];
  status?: (name: string) => string;
  touched?: string[];
}): AppService =>
  ({
    names: () => o.names,
    has: (name: string) => o.names.includes(name),
    statusJson: (name: string) => o.status?.(name) ?? `{"name":"${name}"}`,
    touched: (name: string) => o.touched?.push(name),
  }) as unknown as AppService;

test("应用列表与状态文件都来自应用服务；没登记的应用拿不到状态文件", () => {
  const hooks = ysAppHooks(() => fake({ names: ["tech"] }));
  expect(hooks.apps?.names()).toEqual(["tech"]);
  expect(hooks.appStatus?.("tech")).toBe('{"name":"tech"}');
  expect(hooks.appStatus?.("ghost")).toBeNull();
  // 服务还没建好：空列表、没有状态文件
  const late = ysAppHooks(() => null);
  expect(late.apps?.names()).toEqual([]);
  expect(late.appStatus?.("tech")).toBeNull();
});

test("应用里的改动转给 touched；状态文件的读取不算改动", () => {
  const touched: string[] = [];
  const hooks = ysAppHooks(() => fake({ names: ["tech"], touched }));
  hooks.onChange?.({ op: "write", path: "/apps/tech/public/a.html" });
  hooks.onChange?.({ op: "write", path: "/skills/x/SKILL.md" });
  expect(touched).toEqual(["tech"]);
});
