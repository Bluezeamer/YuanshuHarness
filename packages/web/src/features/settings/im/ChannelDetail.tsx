import { useState } from "react";
import type {
  ImChannelView,
  ImChatView,
  ImPlatformInfo,
} from "../../../api/im";
import type { Workspace } from "../../../api/workspaces";
import {
  Button,
  ConfirmDialog,
  InlineNotice,
  Menu,
  SettingRow,
  toast,
} from "../../../ui";
import { ChatIcon } from "../../../ui/icons";
import { DetailHead } from "../frame/DetailHead";
import { FormColumn } from "../frame/layout";
import { ChatsSection } from "./ChatsSection";
import { CredentialsDialog } from "./CredentialsDialog";
import { channelState, openWorkspaces } from "./model";
import { PairingSection } from "./PairingSection";
import { RebindDialog } from "./RebindDialog";
import { RenameDialog } from "./RenameDialog";
import type { ImActions } from "./useIm";

/**
 * 渠道详情。父级用 key={channel.id} 挂载，切换渠道时本地状态自然重置。
 * 这一页没有要「保存」的设置：启停、更换凭据、重命名、配对、改绑、解除都是立即执行的动作（ys-ui-design 的 X06）。
 */
export function ChannelDetail({
  channel,
  platform,
  workspaces,
  actions,
  onRemove,
}: {
  channel: ImChannelView;
  platform: ImPlatformInfo | undefined;
  workspaces: readonly Workspace[];
  actions: ImActions;
  onRemove: (c: ImChannelView) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [changingCreds, setChangingCreds] = useState(false);
  const [rebinding, setRebinding] = useState<ImChatView | null>(null);
  const [unpairing, setUnpairing] = useState<ImChatView | null>(null);
  const [busy, setBusy] = useState(false);
  const [unpairError, setUnpairError] = useState<string | null>(null);

  const st = channelState(channel);
  const open = openWorkspaces(workspaces);
  const fields = platform?.credentialFields ?? [];
  const setNames = fields
    .filter((f) => channel.credentialsSet.includes(f.key))
    .map((f) => f.label);

  // 启停与重连：结果是渠道状态，界面上看得见；只有失败才弹提示
  const apply = async (patch: { enabled: boolean }) => {
    setBusy(true);
    const r = await actions.patch(channel.id, patch);
    setBusy(false);
    if (!r.ok) toast(r.message, { tone: "danger" });
  };

  const unpair = async (chat: ImChatView) => {
    setBusy(true);
    const r = await actions.unpair(chat.id);
    setBusy(false);
    if (!r.ok) return setUnpairError(r.message);
    setUnpairing(null);
    toast("已解除配对", { tone: "ok" });
  };

  return (
    <FormColumn>
      <article aria-label={`${channel.name} 详情`}>
        <DetailHead
          icon={<ChatIcon size={18} />}
          title={channel.name}
          sub={channel.platformLabel}
          status={{ text: st.label, tone: st.tone, motion: st.motion }}
          actions={
            <>
              <Button
                variant="outline"
                loading={busy}
                onClick={() => void apply({ enabled: !channel.enabled })}
              >
                {channel.enabled ? "停用" : "启用"}
              </Button>
              <Menu
                label="更多操作"
                items={[
                  {
                    id: "reconnect",
                    label: "重新连接",
                    disabled: !channel.enabled,
                    onSelect: () => void apply({ enabled: true }),
                  },
                  {
                    id: "rename",
                    label: "重命名…",
                    onSelect: () => setRenaming(true),
                  },
                  {
                    id: "remove",
                    label: "删除渠道…",
                    tone: "danger",
                    separatorBefore: true,
                    onSelect: () => onRemove(channel),
                  },
                ]}
              />
            </>
          }
        />

        {channel.enabled && channel.status.state === "error" && (
          <InlineNotice tone="danger" className="st-im-err">
            连接失败：{channel.status.error ?? "原因不明"}
            。检查凭据，或在菜单里点「重新连接」。
          </InlineNotice>
        )}

        <section className="st-block" aria-label="连接">
          <header className="st-block-h t-group">连接</header>
          <SettingRow
            className="st-im-row"
            label="凭据"
            description={
              setNames.length > 0
                ? `已设置 ${setNames.join("、")}；值不会再显示`
                : "还没有设置"
            }
          >
            <div className="st-im-ctl">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setChangingCreds(true)}
              >
                更换凭据
              </Button>
            </div>
          </SettingRow>
        </section>

        <PairingSection
          channel={channel}
          workspaces={open}
          onPair={(workspaceId) => actions.pair(channel.id, workspaceId)}
        />
        <ChatsSection
          chats={channel.chats}
          onRebind={setRebinding}
          onUnpair={(chat) => {
            setUnpairError(null);
            setUnpairing(chat);
          }}
        />
      </article>

      <RenameDialog
        open={renaming}
        name={channel.name}
        onClose={() => setRenaming(false)}
        onSave={async (name) => {
          const r = await actions.patch(channel.id, { name });
          if (r.ok) toast("已重命名", { tone: "ok" });
          return r;
        }}
      />
      <CredentialsDialog
        open={changingCreds}
        fields={fields}
        onClose={() => setChangingCreds(false)}
        onSave={async (credentials) => {
          const r = await actions.patch(channel.id, { credentials });
          if (r.ok) toast("凭据已更换，正在重新连接", { tone: "ok" });
          return r;
        }}
      />
      <RebindDialog
        chat={rebinding}
        workspaces={open}
        onClose={() => setRebinding(null)}
        onSave={async (chat, workspaceId) => {
          const r = await actions.rebind(chat.id, workspaceId);
          if (r.ok) toast("已改绑", { tone: "ok" });
          return r;
        }}
      />
      <ConfirmDialog
        open={unpairing !== null}
        title="解除配对"
        confirmLabel="解除"
        busy={busy}
        error={unpairError}
        onClose={() => setUnpairing(null)}
        onConfirm={() => unpairing && void unpair(unpairing)}
      >
        这个聊天之后发来的消息机器人不再回应，需要重新配对。工作区里的会话不受影响。
      </ConfirmDialog>
    </FormColumn>
  );
}
