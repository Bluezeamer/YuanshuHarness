import { useState } from "react";
import type { ImChatView } from "../../../api/im";
import type { Workspace } from "../../../api/workspaces";
import { Field, FormDialog, Select } from "../../../ui";
import { shortPeer } from "./model";
import type { Done } from "./useIm";

/** 把一个聊天改绑到另一个工作区：它的当前会话指针随之清掉，下一条消息从那个工作区的会话接着聊。 */
export function RebindDialog({
  chat,
  workspaces,
  onClose,
  onSave,
}: {
  chat: ImChatView | null;
  workspaces: readonly Workspace[];
  onClose: () => void;
  onSave: (chat: ImChatView, workspaceId: string) => Promise<Done<unknown>>;
}) {
  if (!chat) return null;
  return (
    <Form
      chat={chat}
      workspaces={workspaces}
      onClose={onClose}
      onSave={onSave}
    />
  );
}

function Form({
  chat,
  workspaces,
  onClose,
  onSave,
}: {
  chat: ImChatView;
  workspaces: readonly Workspace[];
  onClose: () => void;
  onSave: (chat: ImChatView, workspaceId: string) => Promise<Done<unknown>>;
}) {
  const [target, setTarget] = useState(chat.workspaceId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const r = await onSave(chat, target);
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.message);
  };

  return (
    <FormDialog
      open
      onClose={onClose}
      title="改绑工作区"
      description={`聊天 ${shortPeer(chat.peerId)} 之后在所选工作区里对话。`}
      canSubmit={target !== "" && target !== chat.workspaceId}
      busy={busy}
      error={error}
      onSubmit={() => void submit()}
    >
      <Field label="工作区">
        {(c) => (
          <Select
            {...c}
            value={target}
            onChange={setTarget}
            placeholder="选择工作区"
            options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
          />
        )}
      </Field>
    </FormDialog>
  );
}
