// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 断言里要写源码中的模板字面量原文
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isIdentifier,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isStringLiteral,
  isTemplateExpression,
  isTrueLiteral,
  type Node,
  type SourceFile,
} from "typescript/unstable/ast";
import { API, type Project } from "typescript/unstable/sync";
import { describe, expect, test } from "vitest";

// 模型可见文字守卫（浏览器之外的服务端）：工具 `description`、`new XxxError(...)` 的参数
// （工具把 Error.message 原样回给模型；TransferError / PoolError 把 message 放在第二个）、
// `{ block: true, reason }` 的 reason，都不许出现汉字与全角标点。
// browser/ 那一份在 browser/model-text.guard.test.ts，这里只管它之外、已经译完的文件。
// 解析方式与浏览器那份一致（类型脚本 7 的编译器 API 在 `unstable/sync`），注释天然被忽略。

const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(SERVER, "src");

/** 已经译完、由本守卫看着的文件（相对 packages/server/src）。译完一个就加进来。 */
const FILES = [
  "env/tools.ts",
  "env/transfer.ts",
  "env/virtual.ts",
  "env/ys-env.ts",
  "hooks/extension.ts",
  "hooks/runtime.ts",
  "permission/extension.ts",
  "permission/interactive.ts",
  "permission/placeholders.ts",
  "permission/review.ts",
  "permission/script.ts",
  "permission/variables.ts",
  "session/extensions.ts",
  "session/pool.ts",
  "session/prompts.ts",
  "session/session-state.ts",
  "skills/runtime.ts",
  "skills/sync.ts",
  "subagent/runtime.ts",
];

interface Finding {
  /** 相对 packages/server/src 的路径 */
  file: string;
  line: number;
  /** description / new XxxError / block reason */
  where: string;
  snippet: string;
}

/**
 * 豁免清单：文件 + 理由。这些文件的报错同时进界面（REST 的失败提示、对话里的系统气泡），
 * 按「同一个串给两边时先保持原样」处理；要不要拆成两份由维护者决定。
 * 只豁免 `new XxxError(...)`：这些文件里的中文 `description` 与 block reason 仍然照拦。
 */
const EXEMPT: { file: string; why: string }[] = [
  {
    file: "session/pool.ts",
    why: "PoolError 的 message 经 api/sessions.ts 的 ack 回给界面（会话不存在、排队消息、分叉失败等），与工具错误共用同一个串",
  },
  {
    file: "hooks/runtime.ts",
    why: "试跑（settings 的试跑接口）与 hook 自身故障的说明只经 REST 回界面（未知点位、退出码、超时），不进模型上下文；注入给模型的反馈 / 上下文前缀已单独断言",
  },
  {
    file: "session/session-state.ts",
    why: "StateError 的 message 经 api/sessions.ts 回给界面（目标状态与任务清单的非法请求）；模型侧由 goal-driver 的 modelFailure 换成 goal-messages 里的英文",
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

const isDescriptionKey = (node: Node): boolean =>
  (isIdentifier(node) && node.text === "description") ||
  (isStringLiteral(node) && node.text === "description");

const isReasonKey = (node: Node): boolean =>
  (isIdentifier(node) && node.text === "reason") ||
  (isStringLiteral(node) && node.text === "reason");

const isBlockTrue = (node: Node): boolean =>
  isPropertyAssignment(node) &&
  isIdentifier(node.name) &&
  node.name.text === "block" &&
  isTrueLiteral(node.initializer);

/** 对象字面量里同时带 `block: true` 与 `reason`：reason 就是拦截时给模型看的那句话。 */
function blockReasons(node: Node): Node[] {
  if (!isObjectLiteralExpression(node)) return [];
  const props = node.properties.filter(isPropertyAssignment);
  if (!props.some(isBlockTrue)) return [];
  return props.filter((p) => isReasonKey(p.name)).map((p) => p.initializer);
}

function scan(file: string, source: SourceFile): Finding[] {
  const out: Finding[] = [];
  const at = (node: Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const push = (node: Node, where: string, text: string): void => {
    out.push({ file, line: at(node), where, snippet: text.trim() });
  };

  const visit = (node: Node): void => {
    if (isPropertyAssignment(node) && isDescriptionKey(node.name))
      for (const text of chunks(node.initializer))
        if (CJK.test(text)) push(node.initializer, "description", text);

    if (isNewExpression(node) && node.expression.getText().endsWith("Error")) {
      // 不只第一个参数：TransferError / PoolError / StateError 这类把 message 放在第二个，
      // 而工具照样把 message 原样回给模型。错误码都是 ASCII，整个都查不会误报。
      const name = node.expression.getText();
      for (const arg of node.arguments ?? [])
        for (const text of chunks(arg))
          if (CJK.test(text)) push(arg, `new ${name}`, text);
    }

    for (const value of blockReasons(node))
      for (const text of chunks(value))
        if (CJK.test(text)) push(value, "block reason", text);

    node.forEachChild(visit);
  };
  visit(source);
  return out;
}

// 一次解析，四组断言共用。
const api = new API({ cwd: SERVER });
const project: Project | undefined = api
  .updateSnapshot({ openProjects: [path.join(SERVER, "tsconfig.json")] })
  .getProjects()[0];

const scanned: Finding[] = [];
const parsed = new Set<string>();
for (const file of project?.program.getSourceFileNames() ?? []) {
  if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
  const rel = path.relative(SRC, file).split(path.sep).join("/");
  if (!FILES.includes(rel)) continue;
  const source = project?.program.getSourceFile(file);
  if (source === undefined) continue;
  parsed.add(rel);
  scanned.push(...scan(rel, source));
}
const findings = scanned;
api.close();

const exempt = (f: Finding): boolean =>
  f.where.startsWith("new ") && EXEMPT.some((e) => e.file === f.file);

const report = (list: Finding[]): string[] =>
  list.map((f) => `${f.file}:${f.line} ${f.where}: ${f.snippet.slice(0, 60)}`);

const sourceOf = (rel: string): string =>
  readFileSync(path.join(SRC, rel), "utf8");

describe("模型可见文字守卫（浏览器之外）", () => {
  test("清单里的文件都解析到了（解析没白跑）", () => {
    expect([...parsed].sort()).toEqual([...FILES].sort());
  });

  test("工具 description、new XxxError 的参数与 block reason 不含汉字与全角标点", () => {
    expect(report(findings.filter((f) => !exempt(f)))).toEqual([]);
  });

  test("豁免清单每一条都还有对应的条目（对不上就删掉它）", () => {
    for (const e of EXEMPT)
      expect(
        findings.some((f) => f.file === e.file),
        `${e.file} 已经没有要豁免的条目了，删掉这条豁免：${e.why}`,
      ).toBe(true);
  });

  // 送审取证的三行标签与 hook 前缀会进模型上下文，但形状不是上面三类节点，单独盯住。
  test("送审取证的标签与 hook 注入的前缀是英文", () => {
    const pool = sourceOf("session/pool.ts");
    expect(pool).toContain("`User: ${m.text}`");
    expect(pool).toContain("`Assistant: ${m.text}`");
    expect(pool).toContain('`Prompt "${r.title}", the user answered: ${ans}`');
    const hooks = sourceOf("hooks/extension.ts");
    expect(hooks).toContain("`[hook feedback] ${f}`");
    expect(hooks).toContain("`[hook context] ${c}`");
    const runtime = sourceOf("hooks/runtime.ts");
    expect(runtime).toContain(
      '`Hook "${hook.name}" blocked the action: ${run.reason ?? ""}`',
    );
    expect(runtime).toContain("`${hook.name}: ${run.reason}`");
    expect(sourceOf("session/prompts.ts")).toContain(
      "`${reason}\\nUser note: ${r.text.trim()}`",
    );
  });
});
