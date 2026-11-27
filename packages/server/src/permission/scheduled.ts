// 定时运行的会话没有人批准（schedule.md §5）：被拒的动作怎么告诉模型、怎么记、能不能申诉。
// 申诉走 request_permission（session/request-permission.ts），判定仍只有权限闸门一个出口。

export const APPEAL_INTENT_MAX = 300;
export const APPEAL_REASON_MAX = 1000;
export const DENIALS_MAX = 50;

/** 本次运行里被拒绝的动作；appeal 是申诉结果。 */
export interface Denial {
  tool: string;
  summary: string;
  reason: string;
  appeal: "none" | "allowed" | "denied";
}

/** 模型在 request_permission 里写的陈述：不可信，只交给审核方对照任务提示词核实。 */
export interface Appeal {
  intent: string;
  reason: string;
}

// 键排序后再序列化：同一个调用不因参数顺序不同而被当成两个。
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, x]) => [k, canonical(x)]),
        )
      : v;

/** 同一个调用的识别串：工具名加规范化的参数。 */
export const callKey = (tool: string, input: unknown): string =>
  `${tool}\n${JSON.stringify(canonical(input))}`;

/** 权限闸门与 request_permission 看到的、属于一个定时会话的那份账。 */
export interface RunAppeals {
  /** 记一次被拒的动作；key 是可申诉的调用的识别串（不可申诉的不给）。 */
  refused(d: Omit<Denial, "appeal">, key?: string): void;
  /** 申诉有了结果：把先前那条被拒记录标上；没有先前的记录（模型预判会被拒）时，被拒才记一条。 */
  appealEnded(
    d: Omit<Denial, "appeal">,
    key: string,
    result: "allowed" | "denied",
  ): void;
  /** 这个嵌套调用是 request_permission 带来的申诉吗：是就返回申诉文字。 */
  appealOf(parentToolCallId: string | undefined): Appeal | undefined;
  /** 占用这个调用的申诉名额；已经申诉过返回 false（申诉只有一次）。 */
  useAppeal(key: string): boolean;
  /** request_permission 登记一次申诉，之后它包着的内层调用据 toolCallId 取回。 */
  open(toolCallId: string, appeal: Appeal): void;
}

class RunLog implements RunAppeals {
  readonly denials: Denial[] = [];
  private readonly byKey = new Map<string, Denial>();
  private readonly used = new Set<string>();
  private readonly appeals = new Map<string, Appeal>();

  private add(d: Denial, key?: string): void {
    if (this.denials.length >= DENIALS_MAX) return;
    this.denials.push(d);
    if (key !== undefined) this.byKey.set(key, d);
  }

  refused(d: Omit<Denial, "appeal">, key?: string): void {
    this.add({ ...d, appeal: "none" }, key);
  }

  appealEnded(
    d: Omit<Denial, "appeal">,
    key: string,
    result: "allowed" | "denied",
  ): void {
    const prior = this.byKey.get(key);
    if (prior) prior.appeal = result;
    else if (result === "denied") this.add({ ...d, appeal: "denied" }, key);
  }

  appealOf(parentToolCallId: string | undefined): Appeal | undefined {
    return parentToolCallId === undefined
      ? undefined
      : this.appeals.get(parentToolCallId);
  }

  useAppeal(key: string): boolean {
    if (this.used.has(key)) return false;
    this.used.add(key);
    return true;
  }

  open(toolCallId: string, appeal: Appeal): void {
    this.appeals.set(toolCallId, appeal);
  }
}

/** 各定时会话的账：运行期间累积，运行结束由运行器 take 走并清掉。 */
export class DenialLog {
  private readonly runs = new Map<string, RunLog>();

  forSession(sessionId: string): RunAppeals {
    let log = this.runs.get(sessionId);
    if (!log) {
      log = new RunLog();
      this.runs.set(sessionId, log);
    }
    return log;
  }

  take(sessionId: string): Denial[] {
    const log = this.runs.get(sessionId);
    this.runs.delete(sessionId);
    return log?.denials ?? [];
  }
}

export type RefusalKind =
  /** 可以申诉：审核方看过，agent 能带着理由再申请一次。 */
  | "appealable"
  /** 这个调用的申诉已经用过（被拒或重复），终局。 */
  | "appealed"
  /** 这类动作必须有人在场，不可申诉。 */
  | "final";

/** 给模型看的被拒消息（英文）：什么时候该用 request_permission，以及不能再试。 */
export function scheduledRefusal(why: string, kind: RefusalKind): string {
  const head = `This is a scheduled run: nobody is here to approve actions, so the action was refused (${why}).`;
  if (kind === "appealable")
    return `${head} If the task instructions really require exactly this action, call request_permission once with this tool and its arguments, an intent that quotes the part of the task it serves, and a reason that states the facts. Otherwise do not retry: carry on with what is allowed and list what was refused in your final reply.`;
  if (kind === "appealed")
    return `${head} An appeal for this exact call has already been used. Do not try again: say in your final reply which permission is missing.`;
  return `${head} This kind of action needs a person and cannot be appealed. Do not retry: say in your final reply which permission is missing.`;
}
