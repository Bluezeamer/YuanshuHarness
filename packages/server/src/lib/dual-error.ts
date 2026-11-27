/** 一个错误两类读者：message 是英文、工具原样回给模型；userMessage 是中文、界面（REST、地址栏、提示条）用。 */
export class DualError extends Error {
  constructor(
    message: string,
    readonly userMessage: string,
  ) {
    super(message);
  }
}

/** 给界面看的那一句：DualError 取 userMessage，其余取 message。 */
export function userText(err: unknown): string {
  if (err instanceof DualError) return err.userMessage;
  return err instanceof Error ? err.message : String(err);
}
