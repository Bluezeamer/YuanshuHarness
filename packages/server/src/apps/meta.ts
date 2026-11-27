// APP.md 的自述（docs/model/apps.md §2）：Server 只读前置信息里的名字与描述，正文是给人和后来的会话读的。
// 每次按文件重读，库里不另存一份；问题都是英文一句话，直接给 agent 看。「怎么运行」在 app.yaml（apps/manifest.ts）。
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { str } from "../lib/validate.js";

export const APP_FILE = "APP.md";
export const NAME_MAX = 64;
export const DESC_MAX = 500;

export interface AppMeta {
  name: string;
  description: string;
}

/** 名字与技能同一套写法（小写字母、数字、连字符，不以连字符开头或结尾、不连续），1–64 个字符。 */
export function nameProblem(name: string): string | null {
  if (!/^[a-z0-9]([a-z0-9]|-(?=[a-z0-9])){0,63}$/.test(name))
    return `name must be 1-${NAME_MAX} characters: lowercase letters, digits and single hyphens, not starting or ending with a hyphen`;
  return null;
}

/** 解析 APP.md；expected 给了就要求 name 与它一致（目录名）。返回问题或自述。 */
export function parseAppMd(
  text: string,
  expected?: string,
): { meta: AppMeta } | { problem: string } {
  let fm: Record<string, unknown>;
  try {
    if (!/^\uFEFF?---/.test(text))
      return { problem: "APP.md must start with a --- front matter block" };
    fm = parseFrontmatter(text).frontmatter;
  } catch (err) {
    return {
      problem: `APP.md front matter cannot be parsed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const name = typeof fm.name === "string" ? fm.name : "";
  const bad = nameProblem(name);
  if (bad) return { problem: `APP.md ${bad}` };
  if (expected !== undefined && name !== expected)
    return {
      problem: `APP.md name "${name}" must equal the app name "${expected}"`,
    };
  const description = str(fm.description, DESC_MAX);
  if (description === null)
    return {
      problem: `APP.md description is required (one sentence, at most ${DESC_MAX} characters)`,
    };
  return { meta: { name, description } };
}
