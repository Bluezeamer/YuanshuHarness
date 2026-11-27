import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isIdentifier,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isPropertyAssignment,
  isStringLiteral,
  isTemplateExpression,
  type Node,
  type SourceFile,
} from "typescript/unstable/ast";
import { API, type Project } from "typescript/unstable/sync";
import { describe, expect, test } from "vitest";

// 模型可见文字守卫：工具 `description` 与 `new XxxError(...)` 的第一个参数（工具把 Error.message 原样回给模型）
// 不许出现汉字与全角标点。界面文案、注释、假页面夹具不归这里管。
// 用 TypeScript 编译器 API 解析（类型脚本 7 的 `typescript` 主入口只剩版本号，编译器 API 在 `unstable/sync`），
// 这样注释天然被忽略，字符串与模板字面量也拿得到解析后的值。
// 需要保持原样的条目写进 EXEMPT，每条写清为什么。

const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
const SERVER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const SRC = path.join(SERVER, "src");

interface Finding {
  /** 相对 packages/server/src 的路径 */
  file: string;
  line: number;
  /** description 或 new XxxError */
  where: string;
  snippet: string;
}

/**
 * 豁免清单：整份文件豁免，每条写清为什么。这些文件里的报错同时进界面（REST 的失败提示、舞台上的
 * 问题条、地址栏），按「同一个串给两边时先保持原样」处理；要不要拆成两份由维护者决定。
 * 只豁免 `new XxxError(...)`：这些文件里出现中文 `description` 仍然照拦。
 */
const EXEMPT: { file: string; why: string }[] = [
  {
    file: "browser/net/target.ts",
    why: "TargetError 既回给模型（browser_open / assets / request / route 的目标），也回给界面地址栏",
  },
  {
    file: "browser/pages/registry.ts",
    why: "PageError 既回给模型（工具经 registry.use），也回给 REST 的页面操作失败提示",
  },
  {
    file: "browser/engine/engine.ts",
    why: "引擎启动 / 运行问题只进 EngineState.problem（设置页与舞台提示条），不是工具结果",
  },
  {
    file: "browser/engine/install.ts",
    why: "下载浏览器的失败原因进同一个 problem，只给界面看",
  },
  {
    file: "browser/uploads/limits.ts",
    why: "合计超限的一句话同时是 agent 上传的报错与用户页上传的 413 提示（checkUploadTotal 两边共用）",
  },
  {
    file: "browser/engine/download.ts",
    why: "saveTo 的报错既进 agent 的下载结果行（Downloading … failed: …），也进用户页待处理下载的 502 提示条；两边共用，先保持原样",
  },
  {
    file: "browser/downloads/deliver.ts",
    why: "用户下载交付到目录的重名错误，只走 REST 回界面",
  },
  {
    file: "browser/agent/testkit.ts",
    why: "测试替身自己的断言错误，不进任何工具结果",
  },
];

/** 字面量的文字片段：字符串取解析后的值，模板字面量取每段固定文字（插值部分不是文字）。 */
function chunks(node: Node): string[] {
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
    return [node.text];
  if (isTemplateExpression(node))
    return [
      node.head.text,
      ...node.templateSpans.map((span) => span.literal.text),
    ];
  return [];
}

/** 属性名是 `description`（对象键或带引号的键都算）。 */
function isDescriptionKey(node: Node): boolean {
  return (
    (isIdentifier(node) && node.text === "description") ||
    (isStringLiteral(node) && node.text === "description")
  );
}

function scan(file: string, source: SourceFile): Finding[] {
  const out: Finding[] = [];
  const at = (node: Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart()).line + 1;

  const visit = (node: Node): void => {
    if (isPropertyAssignment(node) && isDescriptionKey(node.name)) {
      for (const text of chunks(node.initializer))
        if (CJK.test(text))
          out.push({
            file,
            line: at(node.initializer),
            where: "description",
            snippet: text.trim(),
          });
    }
    if (isNewExpression(node) && node.expression.getText().endsWith("Error")) {
      const first = node.arguments?.[0];
      const name = node.expression.getText();
      if (first !== undefined)
        for (const text of chunks(first))
          if (CJK.test(text))
            out.push({
              file,
              line: at(first),
              where: `new ${name}`,
              snippet: text.trim(),
            });
    }
    node.forEachChild(visit);
  };
  visit(source);
  return out;
}

/** browser/ 下所有非测试 .ts 的检查结果。 */
function collect(project: Project): Finding[] {
  return project.program
    .getSourceFileNames()
    .filter(
      (file) =>
        file.startsWith(path.join(SRC, "browser") + path.sep) &&
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts"),
    )
    .flatMap((file) => {
      const source = project.program.getSourceFile(file);
      if (source === undefined) return [];
      return scan(path.relative(SRC, file).split(path.sep).join("/"), source);
    });
}

// 一次解析，两组断言共用。
const api = new API({ cwd: SERVER });
const project = api
  .updateSnapshot({
    openProjects: [path.join(SERVER, "tsconfig.json")],
  })
  .getProjects()[0];
const findings = project === undefined ? [] : collect(project);
api.close();

// 豁免只覆盖这些文件里的报错；中文 description 一律照拦。
const exempt = (f: Finding): boolean =>
  f.where.startsWith("new ") && EXEMPT.some((e) => e.file === f.file);

const report = (list: Finding[]): string[] =>
  list.map((f) => `${f.file}:${f.line} ${f.where}: ${f.snippet.slice(0, 60)}`);

describe("模型可见文字守卫", () => {
  test("扫到了 browser/ 下的源码（解析没白跑）", () => {
    expect(findings.length).toBeGreaterThan(0);
  });

  test("工具 description 与 new XxxError 的第一个参数不含汉字与全角标点", () => {
    expect(report(findings.filter((f) => !exempt(f)))).toEqual([]);
  });

  test("豁免清单每一条都还有对应的条目（对不上就删掉它）", () => {
    for (const e of EXEMPT)
      expect(
        findings.some((f) => f.file === e.file),
        `${e.file} 已经没有要豁免的条目了，删掉这条豁免：${e.why}`,
      ).toBe(true);
  });
});
