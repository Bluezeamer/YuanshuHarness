// 一个应用的完整声明：APP.md（名字与描述）+ app.yaml（怎么运行）。两处的合并只写在这里。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { parseAppSpec, readAppSpec } from "./spec.js";

const MD = "---\nname: tech\ndescription: 每天汇总科技资讯\n---\n\n# tech\n";
const YAML = "type: static\n";

let dir: string;
beforeEach(() => {
  dir = makeTmpDir("yuanshu-app-spec-");
});

const write = (rel: string, text: string) =>
  writeFileSync(path.join(dir, rel), text);

test("两个文件合起来：名字与描述来自 APP.md，类型与运行方式来自 app.yaml", () => {
  expect(parseAppSpec(MD, YAML, "tech")).toEqual({
    spec: {
      name: "tech",
      description: "每天汇总科技资讯",
      manifest: { type: "static", output: "public", build: null },
    },
  });
});

test("名字与目录名不符：问题来自 APP.md", () => {
  const r = parseAppSpec(MD, YAML, "other");
  expect("problem" in r && r.problem).toContain(
    'must equal the app name "other"',
  );
});

test("APP.md 的问题优先于 app.yaml 的问题", () => {
  expect(parseAppSpec("broken", "type: docker")).toMatchObject({
    problem: expect.stringContaining("APP.md must start with"),
  });
  expect(parseAppSpec(MD, "type: docker")).toMatchObject({
    problem: expect.stringContaining("app.yaml type must be"),
  });
});

test("readAppSpec：本机同步读两个文件；缺 app.yaml 的提示指向 APP.md 旁边", () => {
  write("APP.md", MD);
  expect(readAppSpec(dir, "tech")).toMatchObject({
    problem: expect.stringContaining("app.yaml is missing"),
  });
  write("app.yaml", YAML);
  expect(readAppSpec(dir, "tech")).toMatchObject({
    spec: { name: "tech", manifest: { type: "static" } },
  });
  expect(readAppSpec(dir, "other")).toMatchObject({
    problem: expect.stringContaining("must equal"),
  });
});

test("readAppSpec：APP.md 读不了给一句话", () => {
  const r = readAppSpec(path.join(dir, "gone"));
  expect("problem" in r && r.problem).toContain("APP.md cannot be read");
});
