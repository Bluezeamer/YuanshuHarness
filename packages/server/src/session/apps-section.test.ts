// 「应用」段：没有应用不写；有就按名字排序列出名字与描述，并指向 APP.md、app_restart 与 .status.json。
import { expect, test } from "vitest";
import { appsSection } from "./apps-section.js";

test("没有应用不产出这一段", () => {
  expect(appsSection({})).toBeNull();
});

test("按名字排序列出名字与描述，指向 APP.md、app_restart、.status.json 与 yuanshu-apps", () => {
  const text = appsSection({ "b-app": "Second", "a-app": "First" }) as string;
  expect(text.indexOf("- a-app: First")).toBeLessThan(
    text.indexOf("- b-app: Second"),
  );
  expect(text).toContain('host="ys", path="/apps/<name>/APP.md"');
  expect(text).toContain("app_restart");
  expect(text).toContain('host="ys", path="/apps/<name>/.status.json"');
  expect(text).toContain("yuanshu-apps");
});
