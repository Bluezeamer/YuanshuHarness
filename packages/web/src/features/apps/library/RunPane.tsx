import { useCallback, useEffect, useState } from "react";
import type { AppView } from "../../../api/apps";
import {
  Button,
  Empty,
  fmtDateTime,
  InlineNotice,
  Segmented,
  SettingRow,
  toast,
} from "../../../ui";
import { PauseIcon, PlayIcon, RotateCwIcon } from "../../../ui/icons";
import { buildText, healthText, runText } from "./model";
import type { AppsStore } from "./store";

const LOG_POLL_MS = 3000;

type LogSource = "run" | "build";

const LOG_OPTIONS = [
  { value: "run", label: "运行日志" },
  { value: "build", label: "构建日志" },
] as const;

// 运行：构建（清单里有 build 时）、程序的状态与失败原因（dynamic）、日志末尾，以及启动 / 停止 / 重启。
// 重启会先按需构建（源码变了才真的构建）；停止的应用 Server 重启后也不会自己拉起；Server 重启或升级时应用跟着重启，会中断几秒。
export function RunPane({ app, store }: { app: AppView; store: AppsStore }) {
  const run = app.run;
  const { build, health } = app.status;
  const hasBuild = build.state !== "none";
  const [source, setSource] = useState<LogSource>(run ? "run" : "build");
  const [log, setLog] = useState<string | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | "restart" | null>(null);

  const loadLog = useCallback(async () => {
    const r = await store.log(app.name, source);
    if (r.ok) setLog(r.data);
  }, [store, app.name, source]);
  useEffect(() => {
    setLog(null);
    void loadLog();
    const timer = setInterval(() => {
      if (!document.hidden) void loadLog();
    }, LOG_POLL_MS);
    return () => clearInterval(timer);
  }, [loadLog]);

  const act = async (action: "start" | "stop" | "restart") => {
    setBusy(action);
    const r = await store.control(app.name, action);
    setBusy(null);
    if (!r.ok) toast(r.message, { tone: "danger" });
    else void loadLog();
  };

  const now = Date.now();
  const alive =
    run !== null &&
    (run.phase === "running" ||
      run.phase === "starting" ||
      run.phase === "backoff");
  const healthLine = healthText(health);

  return (
    <section className="st-block" aria-label="运行">
      {app.status.pending && (
        <InlineNotice tone="warn" className="ap-note">
          源码或清单改过，还没有应用：点「重启」按需构建并重启（agent 也可以调用
          app_restart）。
        </InlineNotice>
      )}
      {hasBuild && (
        <SettingRow label="构建" description={buildText(build, now) ?? ""}>
          {run === null && (
            <Button
              size="sm"
              variant="outline"
              icon={<RotateCwIcon size={12} />}
              loading={busy === "restart" || build.state === "building"}
              onClick={() => void act("restart")}
            >
              构建
            </Button>
          )}
        </SettingRow>
      )}
      {build.state === "failed" && build.error && (
        <InlineNotice tone="danger" className="ap-note">
          <span className="ap-err">{build.error}</span>
        </InlineNotice>
      )}
      {run !== null && (
        <>
          <SettingRow
            label="状态"
            description={[runText(run), healthLine].filter(Boolean).join(" · ")}
          >
            {alive ? (
              <div className="ap-acts">
                <Button
                  size="sm"
                  variant="outline"
                  icon={<RotateCwIcon size={12} />}
                  loading={busy === "restart"}
                  onClick={() => void act("restart")}
                >
                  重启
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  icon={<PauseIcon size={12} />}
                  loading={busy === "stop"}
                  onClick={() => void act("stop")}
                >
                  停止
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="outline"
                icon={<PlayIcon size={12} />}
                loading={busy === "start"}
                onClick={() => void act("start")}
              >
                启动
              </Button>
            )}
          </SettingRow>
          {run.error && (
            <InlineNotice tone="danger" className="ap-note">
              <span className="ap-err">{run.error}</span>
            </InlineNotice>
          )}
          {run.lastExit && (
            <p className="t-aux ap-exit">
              上次退出：
              {run.lastExit.code !== null
                ? `退出码 ${run.lastExit.code}`
                : `信号 ${run.lastExit.signal ?? "未知"}`}
              ，{fmtDateTime(run.lastExit.at)}
            </p>
          )}
        </>
      )}
      {run === null && !hasBuild ? (
        <Empty
          compact
          title="这个应用没有后台程序，也没有构建"
          description="静态页面直接托管；在 app.yaml 里写 build 或改成 dynamic 之后，这里会有运行状态。"
        />
      ) : (
        <>
          <header className="st-block-h t-group">日志</header>
          {run !== null && hasBuild && (
            <Segmented
              size="sm"
              aria-label="日志来源"
              value={source}
              onChange={setSource}
              options={LOG_OPTIONS}
            />
          )}
          {log === null || log.trim() === "" ? (
            <p className="t-aux">
              {log === null ? "正在读取…" : "还没有输出。"}
            </p>
          ) : (
            <pre className="ap-log t-mono" data-testid="app-log">
              {log}
            </pre>
          )}
        </>
      )}
    </section>
  );
}
