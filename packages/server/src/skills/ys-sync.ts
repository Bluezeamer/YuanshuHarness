// 技能库与 ys 的接线（ys-home.md §4）：agent 经 ys 改 /skills 下的文件，库随之登记 / 对账；
// ys 里只看得到清单之内的文件；写 SKILL.md 之前先校验前置信息，不合规当场报错。
import type { YsChange, YsHooks } from "../env/ys-env.js";
import type { SkillStore } from "../store/skills.js";
import { checkSkillMd, SKILL_FILE } from "./spec.js";

const SKILL_PATH = /^\/skills\/([^/]+)(?:\/(.+))?$/;

const parse = (p: string): { name: string; rel: string | null } | null => {
  const m = SKILL_PATH.exec(p);
  return m ? { name: m[1] as string, rel: m[2] ?? null } : null;
};

// 在库里有内容文件的技能（observed 的内容在环境里，不在 ys 里）
const own = (store: SkillStore, name: string) => {
  const rec = store.get(name);
  return rec && rec.origin?.kind !== "observed" ? rec : undefined;
};

/** 一处路径被删 / 被挪走：整个技能目录没了就卸载（连各环境上的副本），里面的东西没了就重新对账。 */
function removed(store: SkillStore, p: string, uninstall: (n: string) => void) {
  const at = parse(p);
  if (!at || !own(store, at.name)) return;
  if (at.rel === null) uninstall(at.name);
  else store.reconcile(at.name, true);
}

/** 一处路径被写 / 被挪进来：登记过的技能把文件记进清单，没登记的 SKILL.md 合法就登记成本地技能。 */
function written(store: SkillStore, p: string) {
  const at = parse(p);
  if (!at) return;
  if (store.get(at.name)) {
    if (at.rel !== null) store.noteWritten(at.name, at.rel);
  } else if (at.rel === null || at.rel === SKILL_FILE)
    store.registerLocal(at.name);
}

export function applyYsChange(
  store: SkillStore,
  c: YsChange,
  uninstall: (name: string) => void,
): void {
  if (c.op === "write") written(store, c.path);
  else if (c.op === "remove") removed(store, c.path, uninstall);
  else {
    removed(store, c.path, uninstall);
    if (c.to) written(store, c.to);
  }
}

/** YsEnv 的钩子：视图、写前校验与改动登记都对着同一个技能库。 */
export function ysSkillHooks(
  store: SkillStore,
  uninstall: (name: string) => void,
): YsHooks {
  return {
    skills: {
      names: () =>
        store
          .list()
          .filter((r) => r.origin?.kind !== "observed")
          .map((r) => r.name),
      files: (name) => {
        const rec = own(store, name);
        return rec ? rec.files.map((f) => f.path) : null;
      },
    },
    checked: (p) => parse(p)?.rel === SKILL_FILE,
    check: (p, data) => {
      const at = parse(p);
      if (at?.rel !== SKILL_FILE) return null;
      const problems = checkSkillMd(at.name, data.toString()).errors;
      return problems.length > 0
        ? `Invalid ${SKILL_FILE} for skill "${at.name}": ${problems.join("; ")}`
        : null;
    },
    onChange: (c) => applyYsChange(store, c, uninstall),
  };
}
