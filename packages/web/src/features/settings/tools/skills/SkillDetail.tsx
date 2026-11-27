import { useEffect, useState } from "react";
import {
  type DistItem,
  type SkillFile,
  type SkillView,
  shortVersion,
} from "../../../../api/skillLibrary";
import {
  Button,
  Chip,
  InlineNotice,
  Menu,
  type MenuItem,
  SettingRow,
  Switch,
} from "../../../../ui";
import { BlocksIcon } from "../../../../ui/icons";
import { DetailHead } from "../../frame/DetailHead";
import { FormColumn } from "../../frame/layout";
import { useBindDirty } from "../../frame/leave";
import { notify } from "../../frame/notify";
import { SaveBar } from "../../frame/SaveBar";
import { useDraft } from "../../frame/useDraft";
import { EnvRow } from "../common/parts";
import { fill, toggleEnabled } from "./actions";
import {
  DIST_TEXT,
  type Hosts,
  hostLabel,
  inSyncCount,
  isTracked,
  isUpdatable,
  originOf,
  pushTargets,
  type StatusKey,
  scripts,
  statusOf,
} from "./model";
import type { SkillsStore } from "./store";

export const TONE: Record<StatusKey, "live" | "warn" | "idle"> = {
  busy: "warn",
  missing: "warn",
  off: "idle",
  locked: "live",
  update: "warn",
  drift: "warn",
  pending: "idle",
  ok: "live",
};

// 环境行的状态；探测不到的环境单独标出原因。
function envState(s: SkillView, d: DistItem) {
  if (d.state === "missing" && d.error)
    return { tone: "danger", text: `探测不到：${d.error}` } as const;
  if (d.state === "behind")
    return {
      tone: "warn",
      text: `${DIST_TEXT.behind}（库里是 ${s.version === null ? "当前内容" : shortVersion(s.version)}）`,
    } as const;
  if (d.state === "missing")
    return { tone: "idle", text: DIST_TEXT.missing } as const;
  return { tone: "live", text: DIST_TEXT["in-sync"] } as const;
}

export interface SkillDetailProps {
  skill: SkillView;
  hosts: Hosts;
  store: SkillsStore;
  /** 正在跑的操作文案；有就置灰操作。 */
  busy: string | undefined;
  onFiles: () => void;
  onVersions: () => void;
  onRemove: () => void;
  /** 更新到最新版；内容被改过的由页面先确认，所以这里只管触发。 */
  onUpdate: () => void;
}

export function SkillDetail({
  skill: s,
  hosts,
  store,
  busy,
  onFiles,
  onVersions,
  onRemove,
  onUpdate,
}: SkillDetailProps) {
  const st = statusOf(s, busy ?? null);
  const o = originOf(s, hosts);
  const targets = pushTargets(s);
  const dist = s.dist ?? [];
  const [files, setFiles] = useState<SkillFile[] | null>(null);
  // 设置：是否全局、脚本是否自动放行（只保存改了的）
  const d = useDraft(
    { global: s.scope === "global", trust: s.scripts === "allow" },
    async (draft) => {
      const r = await store.saveSettings(s.name, {
        ...(draft.global !== (s.scope === "global")
          ? { scope: draft.global ? ("global" as const) : ("project" as const) }
          : {}),
        ...(draft.trust !== (s.scripts === "allow")
          ? { scripts: draft.trust ? ("allow" as const) : ("ask" as const) }
          : {}),
      });
      return r.ok ? null : r.message;
    },
  );
  // 原地登记的技能内容在环境里不能是全局；内置技能固定是全局
  const observed = s.origin?.kind === "observed";
  const fixedScope = observed || s.builtin;
  useBindDirty({ dirty: d.dirty, save: d.save, discard: d.discard });

  // hash 变了说明内容换了（更新之后），要重取文件清单
  // biome-ignore lint/correctness/useExhaustiveDependencies: 见上
  useEffect(() => {
    let live = true;
    void store.files(s.name).then((r) => {
      if (live && r.ok) setFiles(r.data);
    });
    return () => {
      live = false;
    };
  }, [store, s.name, s.hash]);

  const run = async (job: Promise<string | null>, done: string) =>
    notify(await job, done);

  const menu: MenuItem[] = [
    { id: "files", label: "查看文件", onSelect: onFiles },
    ...(isTracked(s)
      ? [{ id: "pick", label: "选择版本", onSelect: onVersions }]
      : []),
    ...(isTracked(s) && s.lockedVersion !== null
      ? [
          {
            id: "unlock",
            label: "解除锁定",
            onSelect: () =>
              void run(
                store.unlock(s.name).then((r) => (r.ok ? null : r.message)),
                "已解除锁定",
              ),
          },
        ]
      : []),
    {
      id: "toggle",
      label: s.enabled ? "禁用" : "启用",
      separatorBefore: true,
      onSelect: () =>
        void run(toggleEnabled(store, s), s.enabled ? "已禁用" : "已启用"),
    },
    // 内置技能随包发布，不能卸载
    ...(s.builtin
      ? []
      : [
          {
            id: "remove",
            label: "卸载",
            tone: "danger" as const,
            onSelect: onRemove,
          },
        ]),
  ];

  const primary = isUpdatable(s) ? (
    <Button variant="primary" disabled={busy !== undefined} onClick={onUpdate}>
      更新到 {s.latestVersion}
    </Button>
  ) : s.enabled && targets.length > 0 ? (
    <Button
      variant="primary"
      disabled={busy !== undefined}
      onClick={() => void run(fill(store, hosts, s), "已补齐")}
    >
      补齐 {targets.length} 个环境
    </Button>
  ) : null;

  return (
    <>
      <FormColumn>
        <article aria-label={`${s.name} 详情`}>
          <DetailHead
            icon={<BlocksIcon size={18} />}
            title={s.name}
            sub={s.description}
            status={{ text: st.text, tone: TONE[st.key] }}
            actions={
              <>
                {primary}
                <Menu label="更多操作" items={menu} />
              </>
            }
          />

          {s.missing && (
            <InlineNotice tone="warn" role="alert">
              SKILL.md 不见了，这个技能已经退出会话。把文件放回
              <span className="t-mono"> /skills/{s.name}/</span>
              （经 ys 或在这里的文件里），或者卸载它。
            </InlineNotice>
          )}
          {s.modified && (
            <InlineNotice tone="info">
              内容与从来源安装 / 更新时不同了（可能是你或 agent
              改过）。只是提醒，不影响使用；更新会用来源的内容覆盖这些改动。
            </InlineNotice>
          )}

          <section className="st-block" aria-label="生效范围">
            <header className="st-block-h t-group">生效范围</header>
            <SettingRow
              label="对所有会话生效"
              description={
                s.builtin
                  ? "内置技能随包发布，对所有会话生效；不想要可以禁用。"
                  : observed
                    ? "原地登记的技能内容在环境里，只能在勾选了它的工作区里生效。"
                    : d.draft.global
                      ? "每个会话都带上，不用再勾选。内容经 ys 读取，脚本在命令里用 $YS_SKILLS 引用。"
                      : "只在勾选了它的工作区里生效（工作区设置 · 技能与 MCP），同步进该工作区目录的项目技能目录。"
              }
            >
              <Switch
                aria-label={`${s.name} 全局`}
                checked={d.draft.global}
                disabled={fixedScope}
                onChange={(global) => d.setDraft({ ...d.draft, global })}
              />
            </SettingRow>
            {s.hasScripts && d.draft.global && (
              <SettingRow
                label="脚本不再逐次询问"
                description="技能自带的脚本（清单里的文件、内容与库里一致）运行时直接放行；关闭后按普通命令的规则处理。"
              >
                <Switch
                  aria-label={`${s.name} 脚本放行`}
                  checked={d.draft.trust}
                  onChange={(trust) => d.setDraft({ ...d.draft, trust })}
                />
              </SettingRow>
            )}
          </section>

          <section className="st-block" aria-label="来源与版本">
            <header className="st-block-h t-group">来源与版本</header>
            <SettingRow label="来源">
              <span className="tp-inline">
                <Chip>{o.kind}</Chip>
                <span className="t-mono">
                  {s.origin?.kind === "git" && s.origin.ref
                    ? `${o.name}@${s.origin.ref}`
                    : o.name}
                </span>
              </span>
            </SettingRow>
            <SettingRow
              label="版本"
              description={
                s.lockedVersion !== null
                  ? "已锁定：补齐与更新都停在这一版"
                  : s.version === null
                    ? "目录与环境纳入的技能不跟踪版本"
                    : undefined
              }
            >
              <span className="tp-inline">
                <span className="t-mono">
                  {s.version === null ? "不跟踪版本" : shortVersion(s.version)}
                </span>
                {s.lockedVersion !== null && <Chip>已锁定</Chip>}
                {s.latestVersion !== null && s.latestVersion !== s.version && (
                  <Chip {...(isUpdatable(s) ? { tone: "warn" as const } : {})}>
                    最新 {shortVersion(s.latestVersion)}
                  </Chip>
                )}
              </span>
            </SettingRow>
          </section>

          {s.scope === "global" && dist.length > 0 ? (
            <section className="st-block" aria-label="分发">
              <header className="st-block-h t-group">
                <span>分发</span>
                <span className="t-mono">
                  {inSyncCount(s)}/{dist.length}
                </span>
              </header>
              <p className="tp-note t-aux">
                内容存放在 Server 的<span className="t-mono"> ys </span>
                里，本机直接使用。带脚本的技能在 ssh
                主机上留一份副本（~/.ys/skills）：会话创建与执行命令前会自动补齐，这里可以提前备好。
              </p>
              <ul className="tp-envs" aria-label="各环境的分发情况">
                {dist.map((d) => {
                  const e = envState(s, d);
                  const pushable = s.enabled && targets.includes(d);
                  return (
                    <EnvRow
                      key={d.hostId}
                      host={hostLabel(hosts, d.hostId)}
                      version={
                        d.version === null ? null : shortVersion(d.version)
                      }
                      tone={e.tone}
                      state={e.text}
                      {...(pushable
                        ? {
                            action: {
                              label: d.state === "behind" ? "补齐" : "分发",
                              disabled: busy !== undefined,
                              onClick: () =>
                                void run(
                                  fill(store, hosts, s, [d.hostId]),
                                  `已${d.state === "behind" ? "补齐" : "分发到"} ${hostLabel(hosts, d.hostId)}`,
                                ),
                            },
                          }
                        : {})}
                    />
                  );
                })}
              </ul>
            </section>
          ) : (
            <section className="st-block" aria-label="分发">
              <header className="st-block-h t-group">分发</header>
              <p className="tp-note t-aux">
                {s.scope === "global"
                  ? s.hasScripts
                    ? "内容经 ys 读取，本机直接使用库里的脚本；没有 ssh 主机，所以没有副本要分发。"
                    : "纯文档技能，内容经 ys 读取，不需要分发到主机。"
                  : "项目级技能不按环境分发：会话创建与切换目录时，同步进被勾选工作区的目录。打开上面的「对所有会话生效」后，内容经 ys 读取，脚本放在 ssh 主机的 ~/.ys/skills。"}
              </p>
            </section>
          )}

          <section className="st-block" aria-label="内容">
            <header className="st-block-h t-group">
              <span>内容</span>
              {files && <span className="t-mono">{files.length} 个文件</span>}
              <span className="tp-grow" />
              <Button size="sm" variant="ghost" onClick={onFiles}>
                查看文件
              </Button>
            </header>
            {files && scripts(files).length > 0 && (
              <p className="tp-note t-aux">
                含脚本：{scripts(files).slice(0, 4).join("、")}
                {scripts(files).length > 4 ? " 等" : ""}
                。运行需要所在主机有对应的运行时，缺了由 agent
                在使用时按需处理。
              </p>
            )}
            {files && (
              <ul className="tp-files">
                {files.map((f) => (
                  <li key={f.path} className="t-mono">
                    {f.path}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </article>
      </FormColumn>
      <SaveBar
        dirty={d.dirty}
        saving={d.saving}
        onSave={() => void d.save()}
        onDiscard={d.discard}
      />
    </>
  );
}
