import { useState } from "react";
import type { ImChannelView } from "../../../api/im";
import { Button, ConfirmDialog, Empty, Loading, toast } from "../../../ui";
import { PlusIcon } from "../../../ui/icons";
import { FormColumn, Page, SplitPane } from "../frame/layout";
import { ChannelDetail } from "./ChannelDetail";
import { ChannelList } from "./ChannelList";
import { NewChannelDialog } from "./NewChannelDialog";
import { useIm } from "./useIm";

/** 即时通讯：把 IM 里的一个机器人账号接成渠道，聊天配对后绑定到工作区，在那个工作区的会话里接着聊。 */
export function ImPage() {
  const im = useIm();
  const { state } = im;
  const [selId, setSelId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<ImChannelView | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  if (state.phase === "loading") return <Loading>正在读取渠道…</Loading>;
  if (state.phase === "error")
    return (
      <Empty
        tone="danger"
        title="读取渠道失败"
        description="请稍后重试。"
        action={<Button onClick={() => void im.load()}>重试</Button>}
      />
    );

  const { channels, platforms, workspaces } = state;
  const selected = channels.find((c) => c.id === selId) ?? channels[0] ?? null;
  // 把隐含的默认选中固化下来：否则前面的渠道被删后详情会悄悄跳到别的渠道
  if (selected && selected.id !== selId) setSelId(selected.id);

  const closeRemove = () => {
    setRemoving(null);
    setRemoveError(null);
  };
  const remove = async (c: ImChannelView) => {
    setBusy(true);
    const r = await im.remove(c.id);
    setBusy(false);
    if (!r.ok) return setRemoveError(r.message);
    closeRemove();
    setSelId(null);
    toast(`已删除「${c.name}」`, { tone: "ok" });
  };

  return (
    <Page>
      <SplitPane
        rail={
          <ChannelList
            channels={channels}
            selectedId={selected?.id ?? null}
            onSelect={setSelId}
            onAdd={() => setCreating(true)}
          />
        }
      >
        {selected ? (
          <ChannelDetail
            key={selected.id}
            channel={selected}
            platform={platforms.find((p) => p.platform === selected.platform)}
            workspaces={workspaces}
            actions={im}
            onRemove={setRemoving}
          />
        ) : (
          <FormColumn>
            <Empty
              title="还没有渠道"
              description="渠道让你在 IM（目前支持 QQ 机器人）里和元枢对话：每个聊天绑定一个工作区，在那个工作区的会话里接着聊。"
              action={
                <Button
                  variant="primary"
                  icon={<PlusIcon size={12} />}
                  onClick={() => setCreating(true)}
                >
                  新建渠道
                </Button>
              }
            />
          </FormColumn>
        )}
      </SplitPane>

      <NewChannelDialog
        open={creating}
        platforms={platforms}
        onClose={() => setCreating(false)}
        onCreate={async (platform, name, credentials) => {
          const r = await im.create(platform, name, credentials);
          if (r.ok) setSelId(r.data.id);
          return r;
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        title={removing ? `删除「${removing.name}」` : ""}
        confirmLabel="删除"
        busy={busy}
        error={removeError}
        onClose={closeRemove}
        onConfirm={() => removing && void remove(removing)}
      >
        机器人会停止回应，已配对的聊天一并解除，凭据一并清掉。工作区里的会话不受影响。
      </ConfirmDialog>
    </Page>
  );
}
