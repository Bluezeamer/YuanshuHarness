// 入站附件下载：只认 https 与 QQ 的 CDN 域名、不跟随跳转、边读边卡 50MB（docs/model/im.md §4、§11）。
import type { Readable } from "node:stream";
import { expect, test } from "vitest";
import { openQqAttachment, QQ_DOWNLOAD_MAX_BYTES } from "./download.js";

const OK_URL = "https://multimedia.nt.qq.com.cn/download?appid=1&fileid=x";

/** 记下调用参数的假 fetch。 */
const fetchOf = (res: Response | (() => Promise<Response>)) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return typeof res === "function" ? res() : res;
  };
  return { calls, fn };
};

const textOf = (body: Readable): Promise<string> =>
  new Promise((ok, bad) => {
    let out = "";
    body.on("data", (c: Buffer) => {
      out += c.toString();
    });
    body.on("end", () => ok(out));
    body.on("error", bad);
  });

test("以 // 开头的地址补 https 后能用", async () => {
  const { calls, fn } = fetchOf(new Response("ok"));
  const stream = await openQqAttachment(
    "//multimedia.nt.qq.com.cn/download?fileid=x",
    fn,
  );
  expect(calls[0]?.url).toBe(
    "https://multimedia.nt.qq.com.cn/download?fileid=x",
  );
  expect(await textOf(stream)).toBe("ok");
});

test("不带协议头的地址补 https；http: 升成 https 再连", async () => {
  for (const url of [
    "multimedia.nt.qq.com.cn/download?fileid=x",
    "http://multimedia.nt.qq.com.cn/download?fileid=x",
  ]) {
    const { calls, fn } = fetchOf(new Response("ok"));
    await openQqAttachment(url, fn);
    expect(calls[0]?.url).toBe(
      "https://multimedia.nt.qq.com.cn/download?fileid=x",
    );
  }
});

test("其他协议拒绝，错误里带主机名但不带路径与查询", async () => {
  const { calls, fn } = fetchOf(new Response("ok"));
  await expect(
    openQqAttachment("ftp://multimedia.nt.qq.com.cn/x?sig=secret", fn),
  ).rejects.toThrow(/^附件来源不在允许范围：multimedia\.nt\.qq\.com\.cn$/);
  await expect(openQqAttachment("https://", fn)).rejects.toThrow(
    "附件地址无法解析",
  );
  expect(calls).toEqual([]);
});

test("不在允许清单里的主机拒绝（后缀要按 . 分隔）", async () => {
  const { fn } = fetchOf(new Response("ok"));
  const bad = [
    "https://qq.com.evil.com/x",
    "https://evilqq.com/x",
    "https://127.0.0.1/x",
    "https://localhost/x",
    "https://other.ugcimg.cn/x",
  ];
  for (const url of bad)
    await expect(openQqAttachment(url, fn)).rejects.toThrow(
      "附件来源不在允许范围",
    );
});

test("允许的每个后缀都能用", async () => {
  const { fn } = fetchOf(() => Promise.resolve(new Response("ok")));
  const good = [
    "https://qq.com/x",
    "https://a.qq.com.cn/x",
    "https://gchat.qpic.cn/x",
    "https://gchat.qlogo.cn/x",
    "https://cos.ap-guangzhou.myqcloud.com/x",
    // 语音 wav 的主机：只放这一台，不放整个 ugcimg.cn
    "https://qqbot.ugcimg.cn/x.wav",
  ];
  for (const url of good) {
    const stream = await openQqAttachment(url, fn);
    expect(await textOf(stream)).toBe("ok");
  }
});

test("fetch 以 redirect: error 调用（不跟随跳转）", async () => {
  const { calls, fn } = fetchOf(new Response("ok"));
  await openQqAttachment(OK_URL, fn);
  expect(calls[0]?.init?.redirect).toBe("error");
  expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
});

test("非 2xx 报 HTTP 状态", async () => {
  const { fn } = fetchOf(new Response("nope", { status: 404 }));
  await expect(openQqAttachment(OK_URL, fn)).rejects.toThrow(
    "下载失败（HTTP 404）",
  );
});

test("没有 body 报「没有内容」", async () => {
  const { fn } = fetchOf(new Response(null));
  await expect(openQqAttachment(OK_URL, fn)).rejects.toThrow(
    "下载失败（没有内容）",
  );
});

test("content-length 超过上限直接拒绝，不读内容", async () => {
  const { fn } = fetchOf(
    new Response("x", {
      headers: { "content-length": String(QQ_DOWNLOAD_MAX_BYTES + 1) },
    }),
  );
  await expect(openQqAttachment(OK_URL, fn)).rejects.toThrow("附件超过 50MB");
});

test("没有 content-length 时边读边卡：超限报错并销毁流", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += chunk.length;
      // 一直给数据：超限之后不该再被读完
      if (sent > QQ_DOWNLOAD_MAX_BYTES * 2) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
  const { fn } = fetchOf(new Response(body));
  const stream = await openQqAttachment(OK_URL, fn);
  await expect(textOf(stream)).rejects.toThrow("附件超过 50MB");
});

test("正常下载的内容与源一致", async () => {
  const { fn } = fetchOf(new Response("二进制的样子"));
  const stream = await openQqAttachment(OK_URL, fn);
  expect(await textOf(stream)).toBe("二进制的样子");
});
