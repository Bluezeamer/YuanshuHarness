// Server 本机上 ysHome 的真实路径保护（docs/model/ys-home.md §3「真实路径上的保护」）。
// ys 的闸门只管经 ys 的访问，而本机的 bash 与文件工具能直接碰 ysHome 的真实路径，绕开校验与授权，
// 所以这里按路径（不按名字）补一道：文件工具拒绝并指回 ys；命令碰到（skills/ 之外且不是只读命令）必须人工批准。
import { realpath } from "node:fs/promises";
import path from "node:path";
import { isInside } from "./paths.js";

export interface YsHomeGuard {
  /** p（已解析符号链接的真实路径）在 ysHome 里。 */
  inside(p: string): Promise<boolean>;
  /** 命令碰它要人工批准：在 ysHome 里、但不在 skills/ 里（技能脚本按普通命令跑，所以 skills/ 不算）。 */
  protects(p: string): Promise<boolean>;
  /** 给文件工具的拒绝原因：指回 ys 上对应的路径，没有对应的就说明只能在界面里管。 */
  redirect(p: string): Promise<string>;
}

// ysHome 里 ys 看得到的几处，对应的 ys 路径前缀
const VIEWED = [
  ["AGENTS.md", "/AGENTS.md"],
  ["skills", "/skills"],
  ["workflows", "/workflows"],
] as const;

export function ysHomeGuard(ysHome: string): YsHomeGuard {
  // 容器里 ~/.ys 可能是指向数据卷的链接：路径比较用真实路径，解析成功就缓存。
  // 全新安装时目录还没建出来（解析不了），那时退回字面路径、不缓存，建好后下一次再解析。
  let real: string | null = null;
  const home = async () => {
    if (real !== null) return real;
    try {
      real = await realpath(ysHome);
      return real;
    } catch {
      return path.resolve(ysHome);
    }
  };

  const inside = async (p: string) => isInside(await home(), p);
  return {
    inside,
    async protects(p) {
      const h = await home();
      return isInside(h, p) && !isInside(path.join(h, "skills"), p);
    },
    async redirect(p) {
      const h = await home();
      const rel = path.relative(h, p);
      for (const [name, view] of VIEWED) {
        if (rel === name || rel.startsWith(`${name}${path.sep}`))
          return `That path is part of Yuanshu's own configuration, which is managed through the ys host: use host="ys" with path="${path.posix.join(view, rel.slice(name.length).split(path.sep).join("/"))}".`;
      }
      return "That path is in Yuanshu's configuration directory, which agents cannot use directly; its other files are managed from the settings page.";
    },
  };
}

/**
 * 分析命令前先把已知的变量展开成它们的值（ys-home.md §3）：执行时 shell 展开的就是这个值，
 * 所以 `$YS_SKILLS/x/../../mcp.json` 会还原成 ysHome 里的真实路径而被抓住，`$YS_SKILLS/x/run.sh` 能当脚本路径解析。
 * 只认 `$NAME` 与 `${NAME}`；别的变量展开无法静态解析，仍按原样（解析不了的词按出界处理）。
 */
export function expandKnownVars(
  line: string,
  vars: Readonly<Record<string, string>>,
): string {
  return line.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (m, braced?: string, bare?: string) =>
      vars[(braced ?? bare) as string] ?? m,
  );
}
