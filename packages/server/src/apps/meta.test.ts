// APP.md 的自述：只读前置信息里的名字与描述；「怎么运行」在 app.yaml（manifest.test.ts）。
import { expect, test } from "vitest";
import { nameProblem, parseAppMd } from "./meta.js";

const md = (front: string) => `---\n${front}\n---\n\n# body\n`;

const ok = (text: string, expected?: string) => {
  const r = parseAppMd(text, expected);
  if (!("meta" in r)) throw new Error(r.problem);
  return r.meta;
};
const problem = (text: string, expected?: string) => {
  const r = parseAppMd(text, expected);
  if (!("problem" in r)) throw new Error("expected a problem");
  return r.problem;
};

test("名字与描述：多余的键忽略", () => {
  expect(
    ok(
      md(
        "name: tech-digest\ndescription: 每天汇总科技资讯\nkind: whatever\nfoo: 1",
      ),
      "tech-digest",
    ),
  ).toEqual({ name: "tech-digest", description: "每天汇总科技资讯" });
});

test("名字：与目录名一致，写法与技能同一套", () => {
  expect(nameProblem("a")).toBeNull();
  expect(nameProblem("tech-digest-2")).toBeNull();
  for (const bad of ["", "Tech", "-a", "a-", "a--b", "a_b", "a".repeat(65)])
    expect(nameProblem(bad), bad).not.toBeNull();
  expect(problem(md("name: other\ndescription: x"), "tech")).toContain(
    'must equal the app name "tech"',
  );
});

test("缺项与非法值都给一句英文问题", () => {
  expect(problem("no front matter")).toContain("must start with");
  expect(problem(md("name: a"))).toContain("description");
  expect(problem(md("description: x"))).toContain("name");
  expect(problem(md(`name: a\ndescription: ${"x".repeat(501)}`))).toContain(
    "description",
  );
  expect(problem(md("name: a: b: c\n  bad"))).toContain("front matter");
});
