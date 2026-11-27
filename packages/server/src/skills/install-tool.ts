// skill_install：agent 从一个来源（仓库网址、owner/repo、npm 包名、Server 本机目录）安装全局技能
// （docs/model/ys-home.md §8）。先取回内容，再把来源、版本、文件数与大小、是否含可执行内容写在批准卡片上，
// 用户批准了才入库；入库后停在「待分发」，由命令前同步把脚本带到用到它的主机。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PromptResult, PromptSpec } from "../session/prompts.js";
import type { PreparedInstall, SkillLibrary } from "./library.js";
import { sourceLabel } from "./source.js";
import { checkSkillMd, SKILL_FILE } from "./spec.js";
import { needsCopy } from "./sync.js";
import { SkillError } from "./view.js";

export interface SkillInstallDeps {
  library: Pick<SkillLibrary, "prepare" | "commit">;
  ask: (spec: PromptSpec, signal?: AbortSignal) => Promise<PromptResult>;
  /** 完全允许档或工具规则放行：不问。 */
  auto: () => boolean;
  /** 审计：装了或被拒了。 */
  audit: (rec: { summary: string; installed: boolean }) => void;
}

const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  details: {},
});

const shortVersion = (v: string) =>
  /^[0-9a-f]{40}$/.test(v) ? v.slice(0, 7) : v;
const kib = (n: number) =>
  n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`;

/** 批准卡片：写明装的是什么、从哪来、有多大、是否会在主机上被执行。 */
export function installCard(prep: PreparedInstall) {
  const total = prep.files.reduce((n, f) => n + f.content.length, 0);
  const entries = prep.files.map((f) => ({ path: f.path, mode: f.mode ?? 0 }));
  const runnable = needsCopy(entries);
  const md = prep.files.find((f) => f.path === SKILL_FILE);
  const description = md
    ? checkSkillMd(prep.name, md.content.toString("utf8"), false).description
    : null;
  const files = entries
    .map((e) => e.path)
    .filter((p) => !/\.md$/i.test(p))
    .slice(0, 6);
  const source = sourceLabel(prep.origin);
  const version =
    prep.version === null ? "不跟踪版本" : shortVersion(prep.version);
  return {
    source: "approval" as const,
    input: "text" as const,
    title: `安装全局技能 ${prep.name}？`,
    body: [
      `来源：${source}`,
      `版本：${version}`,
      ...(description ? [`说明：${description.slice(0, 200)}`] : []),
      `内容：${prep.files.length} 个文件，共 ${kib(total)}`,
      runnable
        ? `含可执行内容（${files.join("、")}${files.length < entries.filter((e) => !/\.md$/i.test(e.path)).length ? " 等" : ""}）：安装后会在你的主机上被 agent 执行。`
        : "只有文档，没有脚本。",
      "安装后全局生效：每个会话都能用它，包括之后新建的。",
    ].join("\n"),
    options: [
      { id: "allow", label: "安装" },
      { id: "deny", label: "拒绝" },
    ],
    detail: { tool: "skill_install", summary: `${prep.name} ← ${source}` },
  };
}

export function skillInstallExtension(
  deps: SkillInstallDeps,
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "skill_install",
      label: "安装技能",
      description:
        "Install a global skill from a source: a repository URL (a /tree/<branch>/<dir> link works), owner/repo, an npm package name, or a directory path on the Yuanshu server machine. The source is fetched, the user is asked to approve the install (the card shows the source, version, size and whether it has executable content), and the skill is then available in every session. Returns the skill name, version and whether it has executable content. If the source holds several skills the result lists them: call again with subdir. This changes global configuration shared by all sessions.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", minLength: 1, maxLength: 1000 },
          subdir: {
            type: "string",
            maxLength: 500,
            description:
              "Directory of the skill inside the source, when the source holds several skills",
          },
        },
        required: ["source"],
      } as never,
      async execute(_id, params, signal) {
        const { source, subdir } = params as {
          source: string;
          subdir?: string;
        };
        let prep: PreparedInstall;
        try {
          prep = await deps.library.prepare({
            kind: "auto",
            spec: source,
            ...(subdir ? { subdir } : {}),
          });
        } catch (e) {
          if (!(e instanceof SkillError)) throw e;
          const candidates = e.extra?.candidates as
            | { name: string; path: string; description: string }[]
            | undefined;
          return text(
            candidates?.length
              ? `${e.message}\nThe source holds several skills; call skill_install again with subdir set to one of:\n${candidates
                  .map((c) => `- ${c.path} (${c.name}): ${c.description}`)
                  .join("\n")}`
              : `Could not install: ${e.message}`,
          );
        }
        if (!deps.auto()) {
          const r = await deps.ask(installCard(prep), signal);
          if (r.outcome !== "answered" || r.optionId !== "allow") {
            deps.audit({
              summary: `deny skill_install: ${prep.name}`,
              installed: false,
            });
            return text(
              r.outcome === "timeout"
                ? "The user did not answer; nothing was installed."
                : r.outcome === "cancelled"
                  ? "The approval was cancelled; nothing was installed."
                  : `The user declined the install.${r.text?.trim() ? ` They wrote: ${r.text}` : ""}`,
            );
          }
        }
        let name: string;
        try {
          name = deps.library.commit(prep, "global").name;
        } catch (e) {
          if (!(e instanceof SkillError)) throw e;
          return text(`Could not install: ${e.message}`);
        }
        deps.audit({
          summary: `skill_install: ${name} ← ${sourceLabel(prep.origin)}`,
          installed: true,
        });
        const runnable = needsCopy(
          prep.files.map((f) => ({ path: f.path, mode: f.mode ?? 0 })),
        );
        return text(
          [
            `Installed global skill "${name}"${prep.version === null ? "" : ` (version ${shortVersion(prep.version)})`}.`,
            runnable
              ? `It has executable content: run its scripts with an interpreter through "$YS_SKILLS/${name}/…" (they are copied to a remote host the first time a command runs there).`
              : "It has documents only.",
            `Read it with read(host="ys", path="/skills/${name}/SKILL.md") and follow it.`,
          ].join("\n"),
        );
      },
    });
  };
}
