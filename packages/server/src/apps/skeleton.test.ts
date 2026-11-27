import path from "node:path";
import { expect, test } from "vitest";
import { skeletonFiles } from "./skeleton.js";
import { parseAppSpec } from "./spec.js";

const declared = (type: "static" | "dynamic") => ({
  name: "tech-daily",
  description: "每天汇总科技资讯",
  type,
});

test("static 骨架：APP.md、app.yaml、.gitignore 与占位页都能被声明解析通过", () => {
  const files = skeletonFiles(declared("static"));
  expect(Object.keys(files).sort()).toEqual([
    ".gitignore",
    "APP.md",
    "app.yaml",
    "public/index.html",
  ]);
  const parsed = parseAppSpec(
    files["APP.md"] ?? "",
    files["app.yaml"] ?? "",
    "tech-daily",
  );
  expect(parsed).toEqual({
    spec: {
      name: "tech-daily",
      description: "每天汇总科技资讯",
      manifest: { type: "static", output: "public", build: null },
    },
  });
  expect(files["public/index.html"]).toContain("<h1>tech-daily</h1>");
  expect(files["public/index.html"]).toContain("Not written yet");
  expect(path.posix.dirname("public/index.html")).toBe("public");
});

test("dynamic 骨架：app.yaml 声明 start，没有占位页", () => {
  const files = skeletonFiles(declared("dynamic"));
  expect(Object.keys(files).sort()).toEqual([
    ".gitignore",
    "APP.md",
    "app.yaml",
  ]);
  const parsed = parseAppSpec(
    files["APP.md"] ?? "",
    files["app.yaml"] ?? "",
    "tech-daily",
  );
  expect("spec" in parsed && parsed.spec.manifest).toEqual({
    type: "dynamic",
    build: null,
    run: { start: "node server.js", cwd: null, env: [] },
    health: { path: null, timeoutMs: 30_000 },
  });
});

test(".gitignore 只有注释、没有规则，并点明 Server 的固定排除", () => {
  const text = skeletonFiles(declared("static"))[".gitignore"] ?? "";
  const rules = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  expect(rules).toEqual([]);
  for (const pattern of [
    "data/",
    "node_modules/",
    ".venv/",
    "__pycache__/",
    ".env",
  ])
    expect(text).toContain(pattern);
});

test("描述里有冒号、井号、引号、以 - 开头或换行时，APP.md 仍能解析且描述原样回来（换行变空格）", () => {
  for (const description of [
    "Markets: daily #1",
    '说 "hi" 的页面',
    "- dash first",
    "it's: ok",
    "{a: b}",
  ]) {
    const files = skeletonFiles({ name: "x", description, type: "static" });
    expect(
      parseAppSpec(files["APP.md"] ?? "", files["app.yaml"] ?? "", "x"),
    ).toMatchObject({ spec: { description } });
  }
  const multi = skeletonFiles({
    name: "x",
    description: "one\ntwo",
    type: "static",
  });
  expect(
    parseAppSpec(multi["APP.md"] ?? "", multi["app.yaml"] ?? "", "x"),
  ).toMatchObject({ spec: { description: "one two" } });
});
