import { ApiError } from "../../../api/http";
import { type ActionError, describeError } from "../tasks/errors";

// 应用接口特有的错误码；其余（网络、登录失效、400 原句）沿用任务页的说法
const CODE_TEXT: Record<string, string> = {
  not_found: "应用不存在，可能已被删除，刷新后再试",
  app_has_tasks: "还有任务挂在这个应用上，先选择怎么处理它们",
  bad_request: "操作没有成功：这个应用不支持它",
  app_exists: "已经有同名应用：先删掉它，或换一个仓库",
  app_merging: "有一次更新停在冲突上：先让 agent 处理，或放弃那次更新",
  not_merging: "现在没有停在冲突上的更新",
  not_updatable: "这个应用没有可以更新的来源（本机创建的，或固定在某个标签）",
  source_changed: "仓库在你确认之后又有了新提交：重新检查一次再确认",
  source_unreachable:
    "连不上仓库：检查网络；网络受限时给 Server 上的 git 配镜像（git config --global url.<镜像>.insteadOf <原地址>）",
  source_not_found: "仓库、分支或标签不存在",
  source_timeout: "连接仓库超时，稍后重试，或给 Server 上的 git 配镜像",
};

// 这几个码带 git 或合并的原话（英文），跟在中文说明后面方便排查
const WITH_REASON: Record<string, string> = {
  source_failed: "取回仓库没有成功",
  update_failed: "合并没有成功",
};

export function describeAppError(e: unknown): ActionError {
  const code = e instanceof ApiError ? e.code : null;
  if (code && CODE_TEXT[code]) return { message: CODE_TEXT[code], code };
  const reason = (e instanceof ApiError ? e.body : null) as {
    message?: unknown;
  } | null;
  if (code && WITH_REASON[code])
    return {
      message:
        typeof reason?.message === "string"
          ? `${WITH_REASON[code]}：${reason.message}`
          : WITH_REASON[code],
      code,
    };
  return describeError(e);
}
