// 推送载荷：只有事件类型、会话 id 与标题；命令与整段输出不上通知（设了结果交付的脚本任务，正文才是它打印的那段输出）。
// 大小压在 2 KB 内（FCM 桥接给 Firefox 的上限约 2744 字节）。
// task_* 是定时任务的运行结果（schedule.md §8）：title 是任务名，sid 是那次运行出来的会话（脚本任务没有，为空），
// body 是会话任务的回复开头，或设了结果交付的脚本任务打印的输出（schedule.md §4）。
// app_stopped 是 dynamic 应用反复失败、监督器放弃了（apps.md §7）：title 是应用名，body 是最近一次失败的原因。
export type PushKind =
  | "blocked"
  | "error"
  | "done"
  | "resolved"
  | "test"
  | "task_done"
  | "task_failed"
  | "task_denied"
  | "task_paused"
  | "app_stopped";

export interface PushPayload {
  v: 1;
  kind: PushKind;
  sid: string;
  title: string;
  // 同一会话的通知共用一个 tag：新的替换旧的，不叠加。
  tag: string;
  body?: string;
}

const TITLE_MAX = 60;
const PAYLOAD_MAX = 2048;

// 按码点截断，别在代理对中间切开。
const trimTitle = (title: string): string => {
  const cps = Array.from(title);
  return cps.length <= TITLE_MAX
    ? title
    : `${cps.slice(0, TITLE_MAX).join("")}…`;
};

export function buildPayload(
  kind: PushKind,
  sid: string,
  title: string,
): PushPayload {
  return {
    v: 1,
    kind,
    sid,
    title: trimTitle(title),
    tag: kind === "test" ? "test" : `s:${sid}`,
  };
}

export function buildTaskPayload(
  kind: Extract<PushKind, `task_${string}`>,
  task: { id: string; name: string },
  sid: string | null,
  body: string,
): PushPayload {
  return {
    v: 1,
    kind,
    sid: sid ?? "",
    title: trimTitle(task.name),
    // 同一个任务的通知共用一个 tag：新的替换旧的
    tag: `t:${task.id}`,
    ...(body ? { body } : {}),
  };
}

export function buildAppPayload(name: string, body: string): PushPayload {
  return {
    v: 1,
    kind: "app_stopped",
    sid: "",
    title: trimTitle(name),
    tag: `a:${name}`,
    ...(body ? { body } : {}),
  };
}

export function encodePayload(p: PushPayload): string {
  let title = p.title;
  let json = JSON.stringify({ ...p, title });
  // 标题之外的部分不能缩，超预算就继续削标题。
  while (Buffer.byteLength(json) > PAYLOAD_MAX && title !== "") {
    title = Array.from(title).slice(0, -1).join("");
    json = JSON.stringify({ ...p, title });
  }
  return json;
}
