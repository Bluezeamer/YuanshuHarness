// 工具结果里的图：历史块与 tool.ended 只带概况（Block.images），字节按（会话、调用 id、序号）在这里取。
import { enc, type RawFailure, raw } from "./http";

export type ToolImageResult =
  | { ok: true; data: Blob }
  | { ok: false; message: string };

const FAILURES: Record<RawFailure, string> = {
  unauthorized: "登录已失效，请重新登录",
  forbidden: "没有权限读取这张图",
  not_found: "这张图已不在会话里",
  conflict: "图片读取失败，请稍后重试",
  too_large: "图片太大，无法读取",
  network: "网络错误，图片读取失败",
  server: "图片读取失败，请稍后重试",
};

export async function toolImageBlob(
  token: string | null,
  sessionId: string,
  toolCallId: string,
  index: number,
): Promise<ToolImageResult> {
  const res = await raw(
    `/api/v1/sessions/${enc(sessionId)}/tool-images/${enc(toolCallId)}/${index}`,
    {},
    token,
    (r) => r.blob(),
  );
  return res.ok ? res : { ok: false, message: FAILURES[res.kind] };
}
