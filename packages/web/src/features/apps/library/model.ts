import type {
  AppCommit,
  AppSource,
  AppView,
  BuildInfo,
  CommandChange,
  CommitSource,
  HealthView,
  ProcessStatus,
} from "../../../api/apps";
import { relTime } from "../../../ui";
import { appStatusOf } from "../../workspace";

export const KIND_LABEL: Record<AppView["kind"], string> = {
  static: "静态页面",
  dynamic: "常驻程序",
};

/** 进程状态的一句话：退避时写下次重试，放弃时写失败次数。 */
export function runText(run: ProcessStatus): string {
  switch (run.phase) {
    case "starting":
      return "启动中，等待就绪";
    case "running":
      return run.restarts > 0
        ? `运行中（已自动重启 ${run.restarts} 次）`
        : "运行中";
    case "backoff":
      return `等待重启，连续失败 ${run.failures} 次`;
    case "gave-up":
      return `连续失败 ${run.failures} 次，已停止重试；排查后点「启动」`;
    case "stopped":
      return "已停止";
  }
}

/** 构建状态的一句话；清单没有 build 时没有这一行。 */
export function buildText(b: BuildInfo, now: number): string | null {
  switch (b.state) {
    case "none":
      return null;
    case "idle":
      return "还没有构建过";
    case "building":
      return "正在构建…";
    case "ok":
      return b.at ? `上次构建成功，${relTime(b.at, now)}` : "上次构建成功";
    case "failed":
      return "最近一次构建失败";
  }
}

/** 健康检查的一句话；没有记录（刚启动或不在运行）时为 null。 */
export function healthText(h: HealthView | null): string | null {
  if (h === null || h.state === "unknown") return null;
  const where = h.path ?? "端口";
  return h.state === "ok"
    ? `健康检查通过（${where}）`
    : `健康检查没通过（${where}）`;
}

/** 左列表与详情头共用的一枚状态（与工作区里的应用标签是同一份）。 */
export const statusOf = appStatusOf;

// ---- 列表 ----

/** 名称与描述里含关键字才留下，按名字排。 */
export function filterApps(apps: readonly AppView[], query: string): AppView[] {
  const q = query.trim().toLowerCase();
  return [...apps]
    .filter(
      (a) =>
        q === "" ||
        a.name.includes(q) ||
        a.description.toLowerCase().includes(q),
    )
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export const originText = (a: Pick<AppView, "origin">): string =>
  a.origin.by === "user" ? "你登记的" : "agent 登记的";

export function peekFacts(a: AppView, now: number): [string, string][] {
  return [
    ["类型", KIND_LABEL[a.kind]],
    ["登记", `${relTime(a.createdAt, now)} · ${originText(a)}`],
  ];
}

// ---- APP.md ----

/** 去掉 APP.md 开头的前置信息块，只留给人读的正文。 */
export function bodyOf(readme: string): string {
  const m = /^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(readme);
  return (m ? readme.slice(m[0].length) : readme).trim();
}

// ---- 历史 ----

export function sourceLabel(src: CommitSource): string {
  switch (src.kind) {
    case "user":
      return "你";
    case "agent":
      return `agent 会话 ${src.session.slice(0, 8)}`;
    case "restore":
      return "回退";
    case "undo":
      return "撤销";
    case "external":
      return "外部改动";
  }
}

/** 一次提交写了什么：登记、创建与回退有固定说法，其余是服务端记下的原句，没有就是「修改了文件」。 */
export function summaryOf(c: Pick<AppCommit, "summary" | "source">): string {
  if (c.summary === "registered") return "登记应用";
  if (c.summary === "created") return "创建应用";
  if (c.source.kind === "restore")
    return c.summary ? `回退到 ${c.summary}` : "回退";
  return c.summary || "修改了文件";
}

// ---- 用会话调整 ----

// ---- 来源与更新 ----

/** 去掉协议的仓库地址：界面上读起来更短，原样地址在悬停与复制里。 */
export const shortUrl = (url: string): string =>
  url.replace(/^https?:\/\//, "").replace(/\.git$/, "");

/** 来源的一句话：仓库 · 分支（或「固定版本」）· 当前提交。 */
export const sourceText = (s: AppSource): string =>
  `${shortUrl(s.url)} · ${s.branch ?? "固定版本"} · ${s.commit}`;

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const CHANGE_LABEL: Record<CommandChange["field"], string> = {
  build: "构建命令",
  start: "启动命令",
  cwd: "启动目录",
  env: "环境变量",
  health: "健康检查",
};

/** 一项命令变化：「构建命令：旧 → 新」，没有的一边写「（无）」。 */
export const changeText = (c: CommandChange): string =>
  `${CHANGE_LABEL[c.field]}：${c.from ?? "（无）"} → ${c.to ?? "（无）"}`;

/** 「让 agent 更新」的开场草稿（给模型看，所以是英文）：用户发出去它就去拉新。 */
export function updateDraft(a: Pick<AppView, "name">): string {
  return `Update the internal app "${a.name}" from its upstream repository: call app_update (action pull); the user will see what is coming and approve it. If the merge stops on conflicts, resolve them under host="ys", path="/apps/${a.name}/" and finish with app_update (action finish) in a separate step.`;
}

/** 「让 agent 处理」冲突的开场草稿。 */
export function resolveDraft(a: Pick<AppView, "name">): string {
  return `The update of the internal app "${a.name}" stopped on merge conflicts. Read host="ys", path="/apps/${a.name}/.status.json", find the files under /apps/${a.name}/ that still hold <<<<<<< markers, and resolve them so that what both sides intended is kept. Then call app_update (action finish) in a separate step after the writes, or app_update (action abort) if we should give the update up.`;
}

/** 「用会话调整」的开场草稿：给模型看，所以是英文；用户接着写想改什么。 */
export function adjustDraft(a: Pick<AppView, "name">): string {
  return `I want to adjust the internal app "${a.name}". Read its APP.md first (host="ys", path="/apps/${a.name}/APP.md"), then change the files under /apps/${a.name}/ after we agree on what to change.\n\nWhat I want changed: `;
}
