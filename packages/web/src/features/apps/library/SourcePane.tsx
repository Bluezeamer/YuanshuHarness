import { useCallback, useEffect, useState } from "react";
import type { AppDetail, UpdateInfo } from "../../../api/apps";
import {
  Button,
  ConfirmButton,
  InlineNotice,
  SettingRow,
  toast,
} from "../../../ui";
import { RotateCwIcon } from "../../../ui/icons";
import { useAppsActions } from "../actions";
import { resolveDraft, sourceText, updateDraft } from "./model";
import type { AppsStore } from "./store";
import { UpdateDialog } from "./UpdateDialog";

// 来源与更新（apps.md §8）：从仓库装来的应用在概览顶上多一行；打开时静默检查一次（5 分钟内沿用上次的结论）。
// 更新两个渠道：这里确认后直接合并；或让 agent 去做。合并停在冲突上时只有 agent 能解决，这里给「让 agent 处理」与「放弃更新」。
export function SourcePane({
  app,
  store,
  onChanged,
}: {
  app: AppDetail;
  store: AppsStore;
  onChanged: () => void;
}) {
  const actions = useAppsActions();
  const source = app.source ?? null;
  const hasSource = source !== null && !source.pinned;
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(
    async (force: boolean) => {
      setChecking(true);
      setCheckError(null);
      const r = await store.checkUpdate(app.name, force);
      setChecking(false);
      if (r.ok) setInfo(r.data);
      else setCheckError(r.message);
    },
    [store, app.name],
  );
  useEffect(() => {
    if (hasSource) void check(false);
  }, [hasSource, check]);

  if (source === null) return null;

  const merging = app.merging === true || info?.merging === true;
  const behind = info !== null && !info.upToDate && !merging;
  const handOff = async (draft: string) => {
    const err = await actions.adjustApp(app, draft);
    if (err) toast(err, { tone: "danger" });
  };
  const closeConfirm = () => {
    setConfirming(false);
    setError(null);
  };
  const update = async () => {
    if (info?.to == null) return;
    setBusy(true);
    const r = await store.update(app.name, info.to);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    closeConfirm();
    if (r.data.status === "conflict")
      toast("合并停在冲突上，交给 agent 解决", { tone: "warn" });
    else
      toast(
        r.data.status === "updated" ? "已更新，正在构建并重启" : "已经是最新",
        { tone: "ok" },
      );
    onChanged();
    void check(true);
  };
  const abort = async () => {
    const r = await store.abortUpdate(app.name);
    if (!r.ok) return void toast(r.message, { tone: "danger" });
    toast("已放弃这次更新", { tone: "ok" });
    onChanged();
    void check(true);
  };

  const status = source.pinned
    ? "固定在这个版本，没有更新"
    : checking
      ? "正在检查更新…"
      : checkError !== null
        ? `检查更新失败：${checkError}`
        : merging
          ? "上次更新停在冲突上"
          : info === null
            ? null
            : info.upToDate
              ? "已是最新"
              : `上游有 ${info.incoming.length} 个新提交`;

  return (
    <>
      <SettingRow
        label="来源"
        description={[sourceText(source), status].filter(Boolean).join(" · ")}
      >
        {source.pinned ? null : merging ? (
          <div className="ap-acts">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handOff(resolveDraft(app))}
            >
              让 agent 处理
            </Button>
            <ConfirmButton
              size="sm"
              variant="outline"
              armedLabel="确认放弃"
              onConfirm={() => void abort()}
            >
              放弃更新
            </ConfirmButton>
          </div>
        ) : behind ? (
          <div className="ap-acts">
            <Button
              size="sm"
              variant="primary"
              onClick={() => setConfirming(true)}
            >
              更新…
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handOff(updateDraft(app))}
            >
              让 agent 更新
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            variant="outline"
            icon={<RotateCwIcon size={12} />}
            loading={checking}
            onClick={() => void check(true)}
          >
            检查更新
          </Button>
        )}
      </SettingRow>
      {merging && (
        <InlineNotice tone="warn" className="ap-note">
          合并停在冲突上
          {info !== null && info.conflicts.length > 0
            ? `（${info.conflicts.join("、")}）`
            : ""}
          ：让 agent
          解决后它会完成合并，也可以放弃这次更新。在此期间应用不会重新构建，正在运行的程序不受影响。
        </InlineNotice>
      )}
      {behind && info !== null && (
        <UpdateDialog
          open={confirming}
          name={app.name}
          info={info}
          busy={busy}
          error={error}
          onConfirm={() => void update()}
          onClose={closeConfirm}
        />
      )}
    </>
  );
}
