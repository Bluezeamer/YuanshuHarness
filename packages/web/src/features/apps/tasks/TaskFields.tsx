import type { Tier } from "../../../api/defaults";
import type {
  CatchUp,
  DeliverMode,
  NotifyMode,
  TaskKind,
  TaskView,
} from "../../../api/tasks";
import {
  Button,
  Field,
  Input,
  Segmented,
  Select,
  SettingRow,
  Textarea,
} from "../../../ui";
import {
  CATCH_UP_HINT,
  CATCH_UP_LABEL,
  DELIVER_HINT,
  DELIVER_LABEL,
  DESC_MAX,
  type Editable,
  MAX_MINUTES_MAX,
  NAME_MAX,
  NOTIFY_HINT,
  NOTIFY_LABEL,
  TIER_HINT,
  TIER_LABEL,
  TIMEOUT_MAX,
  whenText,
} from "./model";
import type { Brief } from "./store";

const NOTIFY_MODES = Object.keys(NOTIFY_LABEL) as NotifyMode[];
const CATCH_UPS = Object.keys(CATCH_UP_LABEL) as CatchUp[];
const DELIVER_MODES = Object.keys(DELIVER_LABEL) as DeliverMode[];
const TIERS = Object.keys(TIER_LABEL) as Tier[];

export interface TaskFieldsProps {
  kind: TaskKind;
  d: Editable;
  patch: (change: Partial<Editable>) => void;
  hosts: readonly Brief[];
  workspaces: readonly Brief[];
  /** 脚本输出可以交付到的会话。 */
  sessions: readonly Brief[];
  /** 可以挂靠的应用（唤醒任务不显示这一项）。 */
  apps: readonly Brief[];
  /** 已存在的任务：触发下面补一行已保存的预览，唤醒类显示目标会话。新建时不传。 */
  task?: TaskView;
  /** 唤醒的会话在工作区里打开。 */
  onOpenTarget?: () => void;
}

const options = (list: readonly Brief[], keep: string, keepLabel: string) => {
  const rows = list.map((b) => ({ value: b.id, label: b.name }));
  return keep && !list.some((b) => b.id === keep)
    ? [...rows, { value: keep, label: keepLabel }]
    : rows;
};

/** 任务的全部设置，分四块：基本、触发、内容（随类型）、策略。设置页与新建弹窗共用。 */
export function TaskFields(p: TaskFieldsProps) {
  return (
    <>
      <BasicBlock {...p} />
      <TriggerBlock {...p} />
      <ContentBlock {...p} />
      <DeliverBlock {...p} />
      <PolicyBlock {...p} />
    </>
  );
}

function BasicBlock({ kind, d, patch, apps, hosts }: TaskFieldsProps) {
  return (
    <section className="st-block" aria-label="基本">
      <header className="st-block-h t-group">基本</header>
      <Field
        label="名称"
        hint="全部任务里唯一，不分大小写；agent 也按名称找任务。"
      >
        {(c) => (
          <Input
            {...c}
            maxLength={NAME_MAX}
            value={d.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        )}
      </Field>
      <Field label="描述" hint="给你自己的备注，不进模型的上下文。">
        {(c) => (
          <Textarea
            {...c}
            rows={2}
            maxLength={DESC_MAX}
            value={d.description}
            onChange={(e) => patch({ description: e.target.value })}
          />
        )}
      </Field>
      {kind !== "wake" && (
        <SettingRow
          label="所属应用"
          description="挂上之后，每次运行都可以修改这个应用的文件；脚本任务缺省在应用目录里跑，带上 APP_DATA（应用的 data/ 目录），并且只能跑在 Server 本机。"
        >
          {(c) => (
            <Select
              {...c}
              value={d.app}
              options={[
                { value: "", label: "不属于任何应用" },
                ...options(apps, d.app, `${d.app}（已不存在）`),
              ]}
              // 脚本挂上应用就只能在本机跑：顺手改过来，免得保存时才被拒
              onChange={(app) =>
                patch(
                  kind === "script" && app
                    ? { app, host: hosts[0]?.id ?? "local" }
                    : { app },
                )
              }
            />
          )}
        </SettingRow>
      )}
    </section>
  );
}

function TriggerBlock({ kind, d, patch, task }: TaskFieldsProps) {
  return (
    <section className="st-block" aria-label="触发">
      <header className="st-block-h t-group">触发</header>
      <SettingRow
        label="方式"
        description={d.when === "cron" ? "按 cron 周期重复。" : "只运行一次。"}
      >
        <Segmented
          size="sm"
          aria-label="触发方式"
          value={d.when}
          onChange={(when) => patch({ when })}
          options={[
            { value: "cron", label: "周期" },
            { value: "at", label: "一次性" },
          ]}
        />
      </SettingRow>
      {d.when === "cron" ? (
        <>
          <Field
            label="cron 表达式"
            hint="五段：分 时 日 月 周。例如 0 8 * * * 是每天 8 点，*/30 * * * * 是每 30 分钟。"
          >
            {(c) => (
              <Input
                {...c}
                mono
                value={d.cron}
                onChange={(e) => patch({ cron: e.target.value })}
              />
            )}
          </Field>
          <Field
            label="时区"
            hint="IANA 时区名，如 Asia/Shanghai；留空取 Server 所在时区。"
          >
            {(c) => (
              <Input
                {...c}
                mono
                value={d.timezone}
                onChange={(e) => patch({ timezone: e.target.value })}
              />
            )}
          </Field>
        </>
      ) : (
        <Field label="运行时间" hint="按你浏览器所在的时区。">
          {(c) => (
            <Input
              {...c}
              type="datetime-local"
              value={d.at}
              onChange={(e) => patch({ at: e.target.value })}
            />
          )}
        </Field>
      )}
      {kind !== "script" && (
        <p className="tk-note t-aux">
          会跑模型的任务，相邻两次触发至少隔 5 分钟；更短的等待请让 agent
          自己用后台任务等回调。
        </p>
      )}
      {task?.enabled && task.upcoming.length > 0 && (
        <p className="tk-note t-aux" data-testid="upcoming">
          已保存的设置：{task.scheduleText}。接下来{" "}
          {task.upcoming.map((iso) => whenText(task, iso)).join("、")}。
        </p>
      )}
    </section>
  );
}

function ContentBlock(p: TaskFieldsProps) {
  const { kind, d, patch, task } = p;
  if (kind === "script")
    return (
      <section className="st-block" aria-label="脚本">
        <header className="st-block-h t-group">脚本</header>
        <SettingRow label="主机" description="命令在哪台机器上跑。">
          {(c) => (
            <Select
              {...c}
              value={d.host}
              options={options(p.hosts, d.host, d.host)}
              onChange={(host) => patch({ host })}
            />
          )}
        </SettingRow>
        <Field label="命令" hint="一行 shell 命令，管道与重定向都可以。">
          {(c) => (
            <Textarea
              {...c}
              mono
              rows={3}
              spellCheck={false}
              value={d.command}
              onChange={(e) => patch({ command: e.target.value })}
            />
          )}
        </Field>
        <Field
          label="参数"
          hint="每行一个，逐个加引号接在命令后面；没有就留空。"
        >
          {(c) => (
            <Textarea
              {...c}
              mono
              rows={2}
              spellCheck={false}
              value={d.args}
              onChange={(e) => patch({ args: e.target.value })}
            />
          )}
        </Field>
        <Field label="工作目录" hint="留空：用任务自己的目录。">
          {(c) => (
            <Input
              {...c}
              mono
              value={d.cwd}
              onChange={(e) => patch({ cwd: e.target.value })}
            />
          )}
        </Field>
        <SettingRow
          label="超时"
          description={`超过就终止并记为超时，最长 ${TIMEOUT_MAX / 3600} 小时。`}
        >
          {(c) => (
            <span className="tk-inline">
              <Input
                {...c}
                type="number"
                min={1}
                max={TIMEOUT_MAX}
                className="tk-num"
                value={d.timeout}
                onChange={(e) => patch({ timeout: e.target.value })}
              />
              <span className="t-aux">秒</span>
            </span>
          )}
        </SettingRow>
      </section>
    );

  const prompt = (hint: string) => (
    <Field label="提示词" hint={hint}>
      {(c) => (
        <Textarea
          {...c}
          rows={kind === "session" ? 8 : 4}
          value={d.prompt}
          onChange={(e) => patch({ prompt: e.target.value })}
        />
      )}
    </Field>
  );

  if (kind === "wake")
    return (
      <section className="st-block" aria-label="唤醒">
        <header className="st-block-h t-group">唤醒</header>
        <SettingRow
          label="唤醒的会话"
          description="到点叫醒它，目标不能在这里换。"
        >
          <Button size="sm" variant="outline" onClick={p.onOpenTarget}>
            打开会话
          </Button>
        </SettingRow>
        {prompt("到点注入那个会话的消息。")}
      </section>
    );

  return (
    <section className="st-block" aria-label="会话">
      <header className="st-block-h t-group">会话</header>
      {prompt("每次运行的第一条消息；改完保存，下一次运行就用新的。")}
      <SettingRow label="工作区" description="运行出来的会话放进哪个工作区。">
        {(c) => (
          <Select
            {...c}
            value={d.workspaceId}
            placeholder="未指定"
            options={options(p.workspaces, d.workspaceId, "已不存在的工作区")}
            onChange={(workspaceId) => patch({ workspaceId })}
          />
        )}
      </SettingRow>
      <SettingRow label="权限档位" description={TIER_HINT[d.tier]}>
        <Segmented
          size="sm"
          aria-label="权限档位"
          value={d.tier}
          onChange={(tier) => patch({ tier })}
          options={TIERS.map((t) => ({ value: t, label: TIER_LABEL[t] }))}
        />
      </SettingRow>
      <SettingRow
        label="最长运行"
        description={`到点还没做完就中止，最长 ${MAX_MINUTES_MAX / 60} 小时。`}
      >
        {(c) => (
          <span className="tk-inline">
            <Input
              {...c}
              type="number"
              min={1}
              max={MAX_MINUTES_MAX}
              className="tk-num"
              value={d.maxMinutes}
              onChange={(e) => patch({ maxMinutes: e.target.value })}
            />
            <span className="t-aux">分钟</span>
          </span>
        )}
      </SettingRow>
      {task?.kind === "session" && (
        <SettingRow
          label="会话配置"
          description="创建任务时的快照；要换模型或能力，用「用会话调整」让 agent 改。"
        >
          <span className="t-plain">{configLine(task.spec.config)}</span>
        </SettingRow>
      )}
    </section>
  );
}

function configLine(c: {
  model: { mode: string; provider?: string; model?: string };
  capabilities: string[] | null;
}): string {
  const model =
    c.model.mode === "explicit"
      ? `${c.model.provider}/${c.model.model}`
      : "跟随默认模型";
  const caps =
    c.capabilities === null ? "能力不限制" : `${c.capabilities.length} 项能力`;
  return `${model} · ${caps}`;
}

/** 脚本成功后把输出交给一个会话（只有脚本任务有）：不用模型，结果直接落在对话里。 */
function DeliverBlock({ kind, d, patch, sessions }: TaskFieldsProps) {
  if (kind !== "script") return null;
  return (
    <section className="st-block" aria-label="交付">
      <header className="st-block-h t-group">交付</header>
      <SettingRow
        label="结果交给"
        description="脚本成功且有输出时，把输出放进这个会话；不选就只记在运行记录里。"
      >
        {(c) => (
          <Select
            {...c}
            value={d.deliverTo}
            options={[
              { value: "", label: "不交付" },
              ...options(sessions, d.deliverTo, "已不存在的会话"),
            ]}
            // 交付的目的就是让你看到：推送还停在「仅失败」就顺手改成「每次完成」
            onChange={(deliverTo) =>
              patch(
                deliverTo && d.notify === "failure"
                  ? { deliverTo, notify: "done" }
                  : { deliverTo },
              )
            }
          />
        )}
      </SettingRow>
      {d.deliverTo && (
        <>
          <SettingRow
            label="交付方式"
            description={DELIVER_HINT[d.deliverMode]}
          >
            <Segmented
              size="sm"
              aria-label="交付方式"
              value={d.deliverMode}
              onChange={(deliverMode) => patch({ deliverMode })}
              options={DELIVER_MODES.map((m) => ({
                value: m,
                label: DELIVER_LABEL[m],
              }))}
            />
          </SettingRow>
          {d.notify !== "done" && (
            <p className="tk-note t-aux">
              要在手机上收到输出，把下面的「推送」设成「每次完成」。
            </p>
          )}
        </>
      )}
    </section>
  );
}

function PolicyBlock({ d, patch }: TaskFieldsProps) {
  return (
    <section className="st-block" aria-label="策略">
      <header className="st-block-h t-group">策略</header>
      <SettingRow label="推送" description={NOTIFY_HINT[d.notify]}>
        <Segmented
          size="sm"
          aria-label="推送"
          value={d.notify}
          onChange={(notify) => patch({ notify })}
          options={NOTIFY_MODES.map((m) => ({
            value: m,
            label: NOTIFY_LABEL[m],
          }))}
        />
      </SettingRow>
      <SettingRow label="错过的触发" description={CATCH_UP_HINT[d.catchUp]}>
        <Segmented
          size="sm"
          aria-label="错过的触发"
          value={d.catchUp}
          onChange={(catchUp) => patch({ catchUp })}
          options={CATCH_UPS.map((m) => ({
            value: m,
            label: CATCH_UP_LABEL[m],
          }))}
        />
      </SettingRow>
    </section>
  );
}
