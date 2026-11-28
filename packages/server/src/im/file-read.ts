// 读 `file:` 引用（设计见 docs/model/im.md §8）：助手回复里指向图片 / 文件的路径，读成字节交给适配器发出去。
// 文件要交给第三方服务器，比 WebUI 取文件更敏感，所以闸门更紧：只读会话已登记目录之内的、非敏感名的普通文件。

import { isInside, isSensitive, pathOf } from "../permission/paths.js";
import type { AddressBook, Located } from "../session/address.js";
import {
  attachmentNameOfPath,
  attachmentRelOfShown,
  mimeOfFile,
} from "../session/attachments.js";
import type { FileRead } from "./link.js";
import type { FileRef } from "./render.js";

/** `file:` 引用的读取上限：再大就不适合塞进一条 IM 消息。 */
export const IM_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** 展示名取路径末段（虚拟主机与 SSH 上都是 POSIX 写法）。 */
const nameOf = (p: string): string =>
  p
    .split(/[\\/]/)
    .filter((s) => s !== "")
    .at(-1) ?? "file";

/**
 * 按会话解析 `file:` 引用并读成字节；读不到（主机不存在、越界、敏感名、不是普通文件、超限）返回 null。
 * 不记日志：null 的原因由网关统一回一句「没能读取文件」。
 */
export function createFileReader(deps: {
  // 只需解析一处；池里的 addressBookOf 返回完整地址簿，结构上满足
  addressBookOf(sessionId: string): Pick<AddressBook, "locate">;
}): (sessionId: string, ref: FileRef) => Promise<FileRead | null> {
  return async (sessionId, ref) => {
    const book = deps.addressBookOf(sessionId);
    let located: Located;
    try {
      // 相对引用按会话当前目录解析，其余按主机 + 路径；主机不存在等解析失败都当读不到。
      located = await book.locate(
        ref.relative ? undefined : ref.host,
        ref.path,
      );
    } catch {
      return null;
    }
    const { env } = located;
    const pm = pathOf(env);
    // Located.directory 总是有值（越界的路径也会挂到某个已登记目录上），所以「在目录内」只能靠 isInside 判。
    if (!isInside(located.directory.path, located.path, pm)) return null;
    if (isSensitive(located.path)) return null;
    // 读之前先解析符号链接：链接指向目录外时按越界处理（目录自己也可能是指向别处的链接）。
    const real = await env.realpath(located.path);
    if (real === null) return null;
    const root =
      (await env.realpath(located.directory.path)) ?? located.directory.path;
    if (!isInside(root, real, pm)) return null;
    // 链接名字无害、指向的可能是敏感文件：按真路径再判一次。
    if (isSensitive(real)) return null;
    const stat = await env.stat(real);
    if (!stat?.isFile || stat.size > IM_FILE_MAX_BYTES) return null;
    const bytes = await env.readFile(real);
    // 附件区里的文件名带 8 位随机前缀（防重名）：发给用户的名字去掉它，与 WebUI 卡片上一致。
    const rel = attachmentRelOfShown(located.shown);
    const name =
      rel === null ? nameOf(located.path) : attachmentNameOfPath(rel);
    return { bytes, name, mime: mimeOfFile(bytes.subarray(0, 16), name) };
  };
}
