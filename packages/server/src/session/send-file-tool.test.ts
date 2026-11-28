import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import { YsEnv } from "../env/ys-env.js";
import type { Directory } from "../store/directories.js";
import { YS_ENV_ID } from "../store/environments.js";
import { makeAddressBook } from "./address-testkit.js";
import {
  AttachmentArea,
  attachmentNameOfPath,
  splitAttachmentMarkers,
} from "./attachments.js";
import { SEND_FILE_MAX_BYTES, sendFileExtension } from "./send-file-tool.js";

const SESSION = "sess-1";

// 「主目录在本机 + ys（附件区挂在那里）」的最小世界：与池里的接线同一套（附件区 + YsEnv + 地址簿）。
function world() {
  const root = makeTmpDir("yuanshu-send-file-");
  const work = path.join(root, "a");
  mkdirSync(work);
  writeFileSync(path.join(work, "report.md"), "# 报告\n");
  const dirs = new AttachmentArea(path.join(root, "data"));
  const ys = new YsEnv({
    packageDir: path.join(root, "pkg"),
    home: path.join(root, "home"),
    attachmentsDir: dirs.root,
  });
  const A: Directory = {
    id: "id-a",
    name: "A",
    path: work,
    environmentId: "local",
    createdAt: "t",
  };
  const YS: Directory = {
    id: YS_ENV_ID,
    name: "ys",
    path: "/",
    environmentId: YS_ENV_ID,
    createdAt: "t",
  };
  const local = new LocalEnv();
  const book = makeAddressBook({
    dirs: [A, YS],
    currentId: A.id,
    primaryId: A.id,
    envOf: (d) => (d.environmentId === YS_ENV_ID ? ys : local),
    attachmentOwner: SESSION,
  });
  return { root, work, dirs, book };
}

function tool(o: { dirs?: AttachmentArea | null } = {}) {
  const w = world();
  const dirs = o.dirs === undefined ? w.dirs : o.dirs;
  let execute:
    | ((id: string, p: unknown, s?: AbortSignal) => Promise<unknown>)
    | undefined;
  sendFileExtension({
    sessionId: SESSION,
    locate: (h, p) => w.book.locate(h, p),
    attachments: () => dirs ?? undefined,
  })({
    registerTool: (t: { name: string; execute: typeof execute }) => {
      expect(t.name).toBe("send_file");
      execute = t.execute;
    },
    on: () => {},
  } as never);
  // 附件区里的文件（相对属主目录的路径）
  const files = (area: AttachmentArea): string[] => {
    const base = area.pathOf(SESSION);
    const out: string[] = [];
    if (!existsSync(base)) return out;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(path.relative(base, p).split(path.sep).join("/"));
      }
    };
    walk(base);
    return out;
  };
  return {
    run: (p: Record<string, unknown>) =>
      (execute as NonNullable<typeof execute>)("c1", p) as Promise<{
        content: { text: string }[];
      }>,
    dirs: w.dirs,
    work: w.work,
    files,
  };
}

const textOf = (r: { content: { text: string }[] }): string =>
  r.content[0]?.text ?? "";

describe("send_file", () => {
  test("普通文件存进附件区，结果最后一行是对应的标记行", async () => {
    const t = tool();
    const r = await t.run({ path: "report.md" });
    const saved = t.files(t.dirs);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^.+[/\\][0-9a-f]{8}-report\.md$/);
    const [first] = textOf(r).split("\n");
    expect(first).toBe('Delivered "report.md" (9 B) to the user.');
    // 标记行是最后一行，能被契约的解析器剥出来
    const parsed = splitAttachmentMarkers(textOf(r));
    expect(parsed.text).toBe(first);
    expect(parsed.attachments).toEqual([
      {
        name: "report.md",
        mime: "text/markdown",
        sizeText: "9 B",
        path: `./${saved[0]}`,
      },
    ]);
    // 落盘内容与源文件一致
    expect(
      readFileSync(
        path.join(t.dirs.pathOf(SESSION), saved[0] as string),
        "utf8",
      ),
    ).toBe("# 报告\n");
  });

  test("已经在 ys 附件区里的文件不再复制，直接用原路径出标记", async () => {
    const t = tool();
    const first = await t.run({ path: "report.md" });
    const rel = splitAttachmentMarkers(textOf(first)).attachments?.[0]?.path;
    expect(rel).toBeDefined();
    const count = t.files(t.dirs).length;
    // IM 侧构造的地址就是 `ys` + `/attachments/` + 相对路径
    const again = await t.run({
      host: "ys",
      path: `/attachments/${String(rel).replace(/^\.\//, "")}`,
    });
    expect(t.files(t.dirs)).toHaveLength(count);
    expect(splitAttachmentMarkers(textOf(again)).attachments).toEqual(
      splitAttachmentMarkers(textOf(first)).attachments,
    );
    // 展示名是落盘名去掉随机前缀后的样子
    expect(attachmentNameOfPath(String(rel))).toBe("report.md");
  });

  test("不存在 / 目录 / 超过上限都报错，什么都不写", async () => {
    const t = tool();
    await expect(t.run({ path: "nope.txt" })).rejects.toThrow(
      "File not found:",
    );
    // 空路径 = 当前目录本身
    await expect(t.run({ path: "" })).rejects.toThrow("is not a regular file");
    writeFileSync(
      path.join(t.work, "big.bin"),
      Buffer.alloc(SEND_FILE_MAX_BYTES + 1),
    );
    await expect(t.run({ path: "big.bin" })).rejects.toThrow(
      "over the 25 MB limit",
    );
    expect(t.files(t.dirs)).toEqual([]);
  });

  test("没有附件区就报错", async () => {
    const t = tool({ dirs: null });
    await expect(t.run({ path: "report.md" })).rejects.toThrow(
      "The attachments area is not available.",
    );
  });

  test("参数声明：path 必填，host 用共用的描述", () => {
    const got: Record<string, { description: string }>[] = [];
    sendFileExtension({
      sessionId: "s",
      locate: async () => {
        throw new Error("unused");
      },
      attachments: () => undefined,
    })({
      registerTool: (t: { parameters: unknown }) =>
        got.push(
          (
            t.parameters as {
              properties: Record<string, { description: string }>;
              required: string[];
            }
          ).properties,
        ),
      on: () => {},
    } as never);
    expect(got[0]?.path?.description).toBe(
      "Path of the file to deliver: relative to the base set by host, or absolute",
    );
    expect(got[0]?.host?.description).toContain(
      "Omit to use the current directory",
    );
  });
});
