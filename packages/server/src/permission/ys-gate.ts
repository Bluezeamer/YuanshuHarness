// ys 主机的权限判定（docs/model/ys-home.md §3）：不按档位，按子树。
// 读一律放行；写：只读的部分拒绝，可写的部分要「本会话授权」一次（按子树分别授权，全局生效，
// 所以卡片要写明影响所有会话）；没有人能答复的会话（子代理）一律拒绝。
import { type YsGrant, ysAccessOf } from "../env/ys-map.js";

export type YsWrite =
  | { verdict: "allow" }
  /** unattended：因为没有人能答复而拒绝（与「只读」区分，审计与提示不同）。 */
  | { verdict: "deny"; reason: string; unattended?: true }
  | { verdict: "ask"; grant: YsGrant };

export const YS_UNATTENDED =
  "Sessions without a user to approve cannot change ys: it holds global configuration shared by every session.";

/** 授权类型 `app:<名>` 里的应用名；不是应用授权返回 null。 */
const appOf = (g: YsGrant): string | null =>
  g.startsWith("app:") ? g.slice("app:".length) : null;

export function ysWriteVerdict(
  vpath: string,
  o: {
    granted: (g: YsGrant) => boolean;
    unattended: boolean;
    /** 应用是否已登记；缺省视为都存在（测试用）。 */
    appExists?: (name: string) => boolean;
  },
): YsWrite {
  const access = ysAccessOf(vpath);
  if (access.kind === "readonly")
    return { verdict: "deny", reason: access.why };
  const app = appOf(access.grant);
  if (app !== null && o.appExists?.(app) === false)
    return {
      verdict: "deny",
      reason: `There is no registered app named "${app}". Create one with app_create or app_register.`,
    };
  if (o.granted(access.grant)) return { verdict: "allow" };
  if (o.unattended)
    return { verdict: "deny", reason: YS_UNATTENDED, unattended: true };
  return { verdict: "ask", grant: access.grant };
}

const SUBJECT: Record<
  Exclude<YsGrant, `app:${string}`>,
  { title: string; what: string }
> = {
  skills: {
    title: "允许本会话修改全局技能？",
    what: "全局技能（含其中的脚本，之后会在你的主机上被 agent 执行）",
  },
  mcp: {
    title: "允许本会话修改全局 MCP 配置？",
    what: "MCP 服务登记 mcp.json（其中的命令之后会在你的主机上被启动）",
  },
  agents: { title: "允许本会话修改全局约定？", what: "全局约定 AGENTS.md" },
  workflows: {
    title: "允许本会话修改命名工作流？",
    what: "命名工作流",
  },
};

/** 授权卡片：沿用审批卡片的形状，选项是「本会话内通过」与「拒绝」。 */
export function ysGrantCard(grant: YsGrant, tool: string, shown: string) {
  const app = appOf(grant);
  const s =
    app === null
      ? SUBJECT[grant as keyof typeof SUBJECT]
      : { title: `允许本会话修改应用 ${app}？`, what: "" };
  return {
    source: "approval" as const,
    input: "text" as const,
    title: s.title,
    body:
      app === null
        ? `这会修改元枢的${s.what}：全局生效，影响所有会话（包括之后新建的）。通过后，本会话内对这一类内容的修改不再询问。`
        : `这会修改内部应用 ${app} 的文件（页面、数据与自述）：改动立即对访问它的人生效。app.yaml 里的构建与启动命令会在这台机器上以 Server 的用户身份执行，授权也包括修改它们。通过后，本会话内对这个应用的修改不再询问。`,
    options: [
      { id: "allow", label: "本会话内允许" },
      { id: "deny", label: "拒绝" },
    ],
    detail: { tool, summary: shown },
  };
}
