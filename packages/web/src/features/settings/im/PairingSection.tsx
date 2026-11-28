import { useEffect, useState } from "react";
import type { ImChannelView } from "../../../api/im";
import type { Workspace } from "../../../api/workspaces";
import {
  Button,
  copyText,
  Field,
  InlineNotice,
  Select,
  toast,
} from "../../../ui";
import { fmtRemaining, remainingMs } from "../devices/model";
import type { Done } from "./useIm";

type Pairing = { code: string; expiresAt: string };

/**
 * 配对：选一个工作区，生成一次性配对码；在 IM 里给机器人发 `/pair 配对码`，那个聊天就绑定到它。
 * 父级用 key={channel.id} 挂载，切换渠道时码与选择自然重置。
 */
export function PairingSection({
  channel,
  workspaces,
  onPair,
}: {
  channel: ImChannelView;
  workspaces: readonly Workspace[];
  onPair: (workspaceId: string) => Promise<Done<Pairing>>;
}) {
  const [picked, setPicked] = useState("");
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // 选中的工作区被归档或删掉后，回落到第一个可选的
  const workspaceId = workspaces.some((w) => w.id === picked)
    ? picked
    : (workspaces[0]?.id ?? "");
  const live = pairing !== null && remainingMs(pairing.expiresAt, now) > 0;

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);

  const issue = async () => {
    setBusy(true);
    setError(null);
    const r = await onPair(workspaceId);
    setBusy(false);
    if (r.ok) {
      setNow(Date.now());
      setPairing(r.data);
    } else setError(r.message);
  };

  const offline = channel.status.state !== "running";
  const command = pairing ? `/pair ${pairing.code}` : "";

  return (
    <section className="st-block" aria-label="配对">
      <header className="st-block-h t-group">配对</header>
      <p className="st-im-note t-aux">
        在 IM
        里给机器人发送配对命令，这个聊天就绑定到所选工作区；没配对过的聊天机器人一概不回应。码
        1 小时内有效、只能用一次。
      </p>
      {workspaces.length === 0 ? (
        <InlineNotice tone="warn">先建一个工作区，才有地方可绑。</InlineNotice>
      ) : (
        <Field label="绑定到工作区">
          {(c) => (
            <div className="st-im-pair">
              <Select
                {...c}
                value={workspaceId}
                onChange={setPicked}
                options={workspaces.map((w) => ({
                  value: w.id,
                  label: w.name,
                }))}
              />
              <Button
                variant="primary"
                loading={busy}
                disabled={offline}
                title={offline ? "渠道连上之后才能配对" : undefined}
                onClick={() => void issue()}
              >
                生成配对码
              </Button>
            </div>
          )}
        </Field>
      )}
      {error && <InlineNotice tone="danger">{error}</InlineNotice>}
      {pairing && live && (
        <div className="st-im-code">
          <code className="t-code">{command}</code>
          <span className="t-aux">
            {fmtRemaining(remainingMs(pairing.expiresAt, now))}后失效
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void copyText(command).then((ok) =>
                toast(ok ? "已复制命令" : "无法写入剪贴板", {
                  tone: ok ? "ok" : "warn",
                }),
              )
            }
          >
            复制
          </Button>
        </div>
      )}
      {pairing && !live && (
        <InlineNotice tone="warn">配对码已失效，重新生成一个。</InlineNotice>
      )}
    </section>
  );
}
