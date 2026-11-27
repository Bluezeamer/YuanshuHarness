import { ApiError } from "../../../api/http";
import { type ActionError, describeError } from "../tasks/errors";

// 应用接口特有的错误码；其余（网络、登录失效、400 原句）沿用任务页的说法
const CODE_TEXT: Record<string, string> = {
  not_found: "应用不存在，可能已被删除，刷新后再试",
  app_has_tasks: "还有任务挂在这个应用上，先选择怎么处理它们",
  bad_request: "操作没有成功：这个应用不支持它",
};

export function describeAppError(e: unknown): ActionError {
  const code = e instanceof ApiError ? e.code : null;
  if (code && CODE_TEXT[code]) return { message: CODE_TEXT[code], code };
  return describeError(e);
}
