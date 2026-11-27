import type { UpdateInfo } from "../../../api/apps";
import { ConfirmDialog, InlineNotice, relTime } from "../../../ui";
import { changeText } from "./model";

const SHOWN = 10;

export interface UpdateDialogProps {
  open: boolean;
  name: string;
  info: UpdateInfo;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

// 更新前的确认（apps.md §8）：上游来了什么、命令变没变、本机的修改会怎样。确认的是 info.to 这个提交号。
export function UpdateDialog({
  open,
  name,
  info,
  busy,
  error,
  onConfirm,
  onClose,
}: UpdateDialogProps) {
  const now = Date.now();
  const more = info.incoming.length - SHOWN;
  return (
    <ConfirmDialog
      open={open}
      title={`更新应用「${name}」`}
      confirmLabel="更新"
      tone="primary"
      busy={busy}
      error={error}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <p>
        上游有 {info.incoming.length} 个新提交，会改动 {info.files} 个文件。
      </p>
      <ul className="ap-commits">
        {info.incoming.slice(0, SHOWN).map((c) => (
          <li key={c.sha} className="t-plain">
            <span className="ap-commit-sub">{c.subject}</span>
            <span className="t-aux">
              {relTime(new Date(c.ts).toISOString(), now)}
            </span>
          </li>
        ))}
      </ul>
      {more > 0 && <p className="t-aux">还有 {more} 个更早的提交。</p>}
      {info.ahead > 0 && (
        <p>
          这台机器上有 {info.ahead} 个你或 agent
          做的修改，会与上游合并；两边改了同一处就会停在冲突上，交给 agent
          解决。
        </p>
      )}
      {info.upstreamProblem !== null && (
        <InlineNotice tone="danger" className="ap-note">
          上游的声明文件有问题，合并后会被回退：{info.upstreamProblem}
        </InlineNotice>
      )}
      {info.changes.length > 0 ? (
        <>
          <p>这次更新会改变要执行的命令：</p>
          <ul className="ap-commits">
            {info.changes.map((c) => (
              <li key={c.field} className="t-mono ap-change">
                {changeText(c)}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>构建与启动命令没有变化。</p>
      )}
      <p>
        命令会以 Server 的用户身份在这台机器上执行；合并后会自动构建并重启。
      </p>
    </ConfirmDialog>
  );
}
