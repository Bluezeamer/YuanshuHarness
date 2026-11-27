import { ApiError } from "../../../api/http";

export interface ActionError {
  /** 给人看的一句话。 */
  message: string;
  code: string | null;
}

// 服务端错误码 → 可读提示
const CODE_TEXT: Record<string, string> = {
  name_exists: "已有同名任务（名称不分大小写），换一个名称",
  too_frequent: "触发太密：会话类任务至少间隔 5 分钟，脚本任务不限",
  task_running: "任务正在运行，等它结束再试",
  not_found: "任务不存在，可能已被删除，刷新后再试",
};

export function describeError(e: unknown): ActionError {
  if (!(e instanceof ApiError))
    return { message: "操作没有成功，请重试", code: null };
  const { status, code } = e;
  if (status === 0)
    return { message: "连不上元枢服务，检查网络后重试", code: null };
  if (status === 401) return { message: "登录已失效，请重新登录", code };
  if (status === 429) return { message: "请求太频繁，稍等片刻再试", code };
  if (code && CODE_TEXT[code]) return { message: CODE_TEXT[code], code };
  // 400 的具体原因（cron 写错、时间已过、主机或工作区不存在）服务端给的是英文原句，照给人看
  const reason = (e.body as { message?: unknown } | null)?.message;
  if (status === 400 && typeof reason === "string")
    return { message: `填写有误：${reason}`, code };
  return { message: `操作失败（HTTP ${status}）`, code };
}
