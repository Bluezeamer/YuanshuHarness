// send_file：把文件作为下载交给用户（WebUI 显示成可下载的卡片，已连接的 IM 聊天收到文件或图片）。
// 文件存进会话附件区（ys 的 /attachments），工具结果的最后一行是 `[attach_file]` 标记：WebUI 与 IM 都只认这一行，
// 所以不新增事件类型、不新增接口。位置解析与权限都沿用文件工具那一套（host + path，按 read 判）。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { pathOf } from "../permission/paths.js";
import type { Located } from "./address.js";
import {
  type AttachmentArea,
  attachmentLine,
  attachmentNameOfPath,
  attachmentRelOfShown,
  formatSize,
  mimeOfFile,
  readHead,
} from "./attachments.js";
import { hostProperty } from "./host-param.js";

export const SEND_FILE_TOOL = "send_file";

/** 与 IM 单条文件上限一致（im/file-read.ts 的 IM_FILE_MAX_BYTES）。 */
export const SEND_FILE_MAX_BYTES = 25 * 1024 * 1024;

export interface SendFileToolDeps {
  sessionId: string;
  /** 位置解析：session/address.ts 的 AddressBook.locate。 */
  locate: (
    host: string | undefined,
    path: string | undefined,
  ) => Promise<Located>;
  /** 会话附件区；没有就报错（与 saveAsset 的写法一致）。 */
  attachments: () => AttachmentArea | undefined;
}

interface Params {
  path: string;
  host?: string;
}

const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  details: {},
});

// 结果文本：一句英文说明 + 标记行。标记行必须是最后一行（splitAttachmentMarkers 只剥结尾的连续标记行）。
const delivered = (a: { path: string; mime: string; sizeText: string }) =>
  text(
    `Delivered "${attachmentNameOfPath(a.path)}" (${a.sizeText}) to the user.\n${attachmentLine(a)}`,
  );

export function sendFileExtension(deps: SendFileToolDeps): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: SEND_FILE_TOOL,
      label: "send file",
      description:
        "Give a file to the user as a download: the web interface shows it as a downloadable card, and each connected chat (IM) receives the file, or the image when it is one. Use it when the user asks for a file, or when something you produced should stay with them (a report, an export, an archive). To show an image inside your reply, use a file: reference instead. Reading the file is approved the same way as read. Limit: 25 MB.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description:
              "Path of the file to deliver: relative to the base set by host, or absolute",
          },
          host: hostProperty(),
        },
        required: ["path"],
      } as never,
      async execute(_id, params) {
        const p = params as Params;
        const at = await deps.locate(p.host, p.path);
        const stat = await at.env.stat(at.path);
        if (!stat) throw new Error(`File not found: ${at.shown}`);
        if (!stat.isFile) throw new Error(`${at.shown} is not a regular file.`);
        if (stat.size > SEND_FILE_MAX_BYTES)
          throw new Error(
            `${at.shown} is ${formatSize(stat.size)}, over the ${formatSize(SEND_FILE_MAX_BYTES)} limit.`,
          );
        // 已经在附件区里：原样用它的地址（读个头判 mime），不再复制。
        const rel = attachmentRelOfShown(at.shown);
        if (rel !== null) {
          const name = attachmentNameOfPath(rel);
          return delivered({
            path: rel,
            mime: mimeOfFile(await readHead(at.env, at.path, stat.size), name),
            sizeText: formatSize(stat.size),
          });
        }
        const dirs = deps.attachments();
        if (!dirs) throw new Error("The attachments area is not available.");
        const saved = await dirs.save(
          deps.sessionId,
          pathOf(at.env).basename(at.path),
          await at.env.readFile(at.path),
        );
        return delivered(saved);
      },
    });
  };
}
