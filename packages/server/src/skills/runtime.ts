// 会话与 skill 库之间的胶水：解析应生效的 skill、同步到 directory 的环境、产出提示词条目与切换通知（ADR-0055）。
import { createHash } from "node:crypto";
import path from "node:path";
import {
  createSyntheticSourceInfo,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import type { ExecEnv } from "../env/types.js";
import { YS_SKILLS_VAR } from "../env/ys-map.js";
import { pathOf } from "../permission/paths.js";
import type { AuditLog } from "../store/audit.js";
import type { CapabilityStore } from "../store/capabilities.js";
import { auditSkipped } from "../store/capability-refs.js";
import type { Directory } from "../store/directories.js";
import type { SkillRecord, SkillScope, SkillStore } from "../store/skills.js";
import { resolveSkills } from "./resolve.js";
import { SKILL_FILE } from "./spec.js";
import {
  hostSkillsDir,
  needsCopy,
  type SyncInput,
  type SyncItem,
  syncGlobalCopies,
  syncSkills,
  ysDirOf,
} from "./sync.js";

export interface SessionSkill {
  name: string;
  description: string;
  scope: SkillScope;
  // SKILL.md 的路径：项目级技能是环境里的绝对路径；全局技能是 ys 上的路径（读时 host 写 ys）。
  filePath: string;
  baseDir: string;
}

export interface SyncReport {
  directoryId: string;
  at: string;
  items: SyncItem[];
}

export interface SkillRuntimeDeps {
  skills: SkillStore;
  capabilities: CapabilityStore;
  audit?: AuditLog;
  // 取某个 skill 要同步的内容；缺省读库目录。observed 的内容在环境里，由技能库按需读出。
  load?: (meta: SkillRecord) => Promise<SyncInput>;
}

export class SkillRuntime {
  private readonly reports = new Map<string, SyncReport>();
  // 环境 id → 技能名 → 已拷到该 ssh 主机的内容哈希；命令前据此判断副本是否过期，不必每条命令都问远端。
  private readonly copied = new Map<string, Map<string, string>>();

  constructor(private readonly deps: SkillRuntimeDeps) {}

  last(directoryId: string): SyncReport | undefined {
    return this.reports.get(directoryId);
  }

  // 会话应生效的技能集合的指纹：集合、内容、启用与作用域任一变了就不同。只读库，不碰环境。
  signature(
    agentNames: string[] = [],
    workspaceId: string | null = null,
  ): string {
    const { skills, capabilities } = this.deps;
    const wsNames =
      workspaceId === null ? [] : capabilities.list(workspaceId, "skill");
    const { skills: metas } = resolveSkills(
      skills.reconcileAll(),
      agentNames,
      wsNames,
    );
    return JSON.stringify(
      metas.map((m) => [m.name, m.hash, m.scope, m.version]),
    );
  }

  // 同步并返回可注入提示词的 skill（全局 ∪ agent 引用 ∪ workspace 分配）；
  // 任何失败都落在 report 里，不抛出、不阻断会话。库里不存在的引用跳过并记审计。
  async prepare(
    sessionId: string | null,
    ws: Directory,
    env: ExecEnv,
    agentNames: string[] = [],
    workspaceId: string | null = null,
  ): Promise<{ report: SyncReport; skills: SessionSkill[] }> {
    const { skills, capabilities, audit } = this.deps;
    const wsNames =
      workspaceId === null ? [] : capabilities.list(workspaceId, "skill");
    const { skills: metas, missing } = resolveSkills(
      skills.reconcileAll(),
      agentNames,
      wsNames,
    );
    auditSkipped(audit, sessionId, "skill", missing);
    const failed: SyncItem[] = missing.map((name) => ({
      name,
      scope: "project",
      description: "",
      status: "failed",
      dir: null,
      message: "库里已不存在",
    }));
    // 全局技能的内容在 ys 里：只有 ssh 主机上带脚本的要拷副本；项目级的写进项目目录。
    const items: SyncItem[] = [];
    const inputs: SyncInput[] = [];
    const copies: SyncInput[] = [];
    for (const meta of metas) {
      const global = meta.scope === "global";
      const copy = global && env.kind === "ssh" && needsCopy(meta.files);
      if (global && !copy) {
        items.push({
          name: meta.name,
          scope: meta.scope,
          description: meta.description,
          status: "unchanged",
          dir: ysDirOf(meta.name),
        });
        continue;
      }
      try {
        (copy ? copies : inputs).push(
          (await this.deps.load?.(meta)) ?? {
            meta,
            files: skills.files(meta.name),
          },
        );
      } catch (err) {
        failed.push({
          name: meta.name,
          scope: meta.scope,
          description: meta.description,
          status: "failed",
          dir: global ? ysDirOf(meta.name) : null,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const copied = await syncGlobalCopies(env, copies);
    this.noteCopies(env, copies, copied);
    items.push(
      ...copied,
      ...(await syncSkills(env, ws.path, inputs)),
      ...failed,
    );
    const report: SyncReport = {
      directoryId: ws.id,
      at: new Date().toISOString(),
      items,
    };
    this.reports.set(ws.id, report);
    const p = pathOf(env);
    return {
      report,
      skills: items.flatMap((i) =>
        i.dir !== null
          ? [
              {
                name: i.name,
                description: i.description,
                scope: i.scope,
                // 全局技能的目录是 ys 上的路径，不属于这台环境
                filePath:
                  i.scope === "global"
                    ? path.posix.join(i.dir, SKILL_FILE)
                    : p.join(i.dir, SKILL_FILE),
                baseDir: i.dir,
              },
            ]
          : [],
      ),
    };
  }

  // 记下哪些副本已经是最新的（命令前的检查靠它）；没拷成的清掉记录。
  private noteCopies(env: ExecEnv, inputs: SyncInput[], items: SyncItem[]) {
    const synced = this.copied.get(env.id) ?? new Map<string, string>();
    for (const i of items) {
      const hash = inputs.find((x) => x.meta.name === i.name)?.meta.hash;
      if (i.status === "failed" || hash === undefined) synced.delete(i.name);
      else synced.set(i.name, hash);
    }
    this.copied.set(env.id, synced);
  }

  // `$YS_SKILLS` 在这台主机上的值：全局技能脚本的位置（本机是库目录，ssh 主机是 ~/.ys/skills）；虚拟主机没有。
  async skillsDir(env: ExecEnv): Promise<string | null> {
    if (env.kind === "virtual") return null;
    return env.kind === "local"
      ? this.deps.skills.root
      : hostSkillsDir(env, await env.homedir());
  }

  // 命令的环境变量：带上 `$YS_SKILLS`；ssh 主机上过期的副本先补齐，
  // 失败不拦命令（脚本不可用时命令自己会报错）。
  async shellEnv(env: ExecEnv): Promise<Record<string, string>> {
    const dir = await this.skillsDir(env);
    if (dir === null) return {};
    if (env.kind === "ssh") await this.refreshCopies(env).catch(() => {});
    return { [YS_SKILLS_VAR]: dir };
  }

  // 技能脚本信任（permission-rules.md §7）：abs 是命令要运行的脚本（已解析符号链接的真实路径），
  // sha256 是它在这台主机上的内容哈希。放行的条件：在已启用、没有被删 SKILL.md、scripts 档位为 allow 的全局技能目录里，
  // 文件在该技能的清单里，且内容与库里一致（ssh 上读的是副本，被改过就对不上）。
  async trustsScript(
    env: ExecEnv,
    abs: string,
    sha256: string,
  ): Promise<boolean> {
    const dir = await this.skillsDir(env);
    if (dir === null) return false;
    const p = pathOf(env);
    const rel = p.relative((await env.realpath(dir)) ?? dir, abs);
    const [name, ...rest] = rel.split(p.sep);
    const rec = this.deps.skills.reconcile(name as string);
    if (
      rec?.scope !== "global" ||
      !rec.enabled ||
      rec.missing ||
      rec.scripts !== "allow"
    )
      return false;
    const content = this.deps.skills.readFile(rec.name, rest.join("/"));
    return (
      content !== null &&
      createHash("sha256").update(content).digest("hex") === sha256
    );
  }

  private async refreshCopies(env: ExecEnv): Promise<void> {
    const { skills } = this.deps;
    const synced = this.copied.get(env.id);
    const due: SyncInput[] = [];
    for (const r of skills.list()) {
      if (r.scope !== "global" || !r.enabled || !needsCopy(r.files)) continue;
      const rec = skills.reconcile(r.name) ?? r;
      if (rec.missing || synced?.get(rec.name) === rec.hash) continue;
      due.push({ meta: rec, files: skills.files(rec.name) });
    }
    if (due.length === 0) return;
    this.noteCopies(env, due, await syncGlobalCopies(env, due));
  }
}

const NS = /[\\/]\.agents[\\/]skills[\\/]yuanshu[\\/]/;
const DESC_SHORT = 80;

// 本机会话里 pi 会自己扫到命名空间下的同步产物，与会话分配无关；只保留本会话分配到的，再补上环境里的条目。
export function mergeSkills(base: Skill[], injected: SessionSkill[]): Skill[] {
  const names = new Set(injected.map((s) => s.name));
  const kept = base.filter((s) => !names.has(s.name) && !NS.test(s.filePath));
  return [
    ...kept,
    ...injected.map(
      (s): Skill => ({
        name: s.name,
        description: s.description,
        filePath: s.filePath,
        baseDir: s.baseDir,
        sourceInfo: createSyntheticSourceInfo(s.filePath, {
          source: "yuanshu",
          scope: s.scope === "global" ? "user" : "project",
          baseDir: s.baseDir,
        }),
        disableModelInvocation: false,
      }),
    ),
  ];
}

const short = (d: string) =>
  d.length > DESC_SHORT ? `${d.slice(0, DESC_SHORT)}…` : d;

// 切换 directory 后的尾部通知片段（ADR-0008）：只列提示词里还没有的 skill（按目录判，同名在另一环境也算新），以及同步中的问题。
export function skillNotice(items: SyncItem[], known: Set<string>): string {
  const fresh = items.filter(
    (i) =>
      i.dir !== null &&
      (i.status === "added" ||
        i.status === "updated" ||
        i.status === "unchanged") &&
      !known.has(i.dir),
  );
  const bad = items.filter(
    (i) => i.status === "conflict" || i.status === "failed",
  );
  const out: string[] = [];
  if (fresh.length > 0)
    out.push(
      `Skills available in this environment (read ${SKILL_FILE} in the folder with the read tool when you need it; a location under /skills/ is a global skill: pass host "ys" to read it):\n${fresh
        .map((i) => `- ${i.name}: ${short(i.description)} (folder: ${i.dir})`)
        .join("\n")}`,
    );
  if (bad.length > 0)
    out.push(
      `Skill sync did not finish:\n${bad
        .map((i) => `- ${i.name}: ${i.message ?? i.status}`)
        .join("\n")}`,
    );
  return out.join("\n");
}
