# IM 接入：写代码时守着的规矩

本文的路径都相对 `packages/server/src/`。设计见 `docs/model/im.md`；设置页在 `packages/web/src/features/settings/im/`（写法见 skill `ys-ui-build`）。

## 分工

- **IM 是会话池的又一个客户端**，不另存对话：`im/link.ts` 的 `ChatLink`（每个聊天一个）进程内订阅 `SessionEntry`，与 WS 路由同一层，不过令牌认证，**配对是唯一的闸门**。`im/chat-ops.ts` 管聊天语义（命令、当前会话、弹窗答复、附件落盘），`im/gateway.ts` 管传输侧（渠道启停与重载、入站去重、同一聊天串行、配对、按钮应答、其他会话与定时任务的提示）；`im/ports.ts` 是网关要的全部外部依赖（窄接口，测试换假的），`server.ts` 是唯一构造 `ImGateway` 的地方。
- **适配器不认识会话与工作区**：`im/types.ts` 的 `ImAdapter` 是平台与网关之间唯一的窄口，能力位（`ImCaps`）静态声明，网关据此降级到纯文本底线。**每个平台用它的官方 SDK 管连接与协议，我们只写一层薄适配**，不引入多平台抽象框架（依据见设计文档 §10）。
- 平台清单（`IM_PLATFORMS`：平台名、凭据字段）在 `im/platforms.ts`，REST 与设置页读它，**它不能 import 平台 SDK**；真实适配器的工厂表在 `im/adapters.ts`（`DEFAULT_IM_ADAPTERS`）。工厂签名是 `({ channelId, credentials, log }) => ImAdapter`（适配器要知道自己的渠道 id 才能填 `ImInbound.channelId`）。**`ServerOptions.imAdapters` 给了就整张替换默认表**（不合并），所以测试永远不会起真连接；要测「没有对应工厂」就显式传 `{}`，别传 `undefined`。

## 红线

- **凭据**只进加密列（`store/im.ts` 封存），REST 只回「已设置哪些键」；不进日志、不进任何错误信息（`start` 失败的原因会显示在渠道状态里）。传给平台 SDK 的 logger 只转发 warn / error，**丢掉 info 与 debug**（SDK 每个请求都打 info，debug 里有请求体）。
- **没配对的对端一律不回、不进会话池**（`/pair` 除外），日志只记对端 id 的短摘要，不记正文。只做私聊：群里别人的话会被权限审核当可信证据（设计 §9）。
- **适配器的 `send`**：平台不允许（如 QQ 没开主动消息）返回 `"blocked"`，不抛；网络类错误才抛。会话订阅里的 `send` 抛错会被池静默摘除订阅，所以 `ChatLink` 里自己吞并记账。流式打不开 / 中途失败网关会降级成普通发送；「正在输入」失败被吞。
- **出站按原顺序分段**（设计 §8）：`im/render.ts` 的 `splitReply` 把整轮回复拆成「文字段 / 文件」序列（`![](file:…)` 就地拆开，`[label](file:…)` 的 label 留在文字里、文件排在所在段落末尾），`im/link.ts` 的 `deliverPieces` 照这个顺序发：文字段按 `caps.maxText` 切、文件段一条一个。**不要退回「文字全发完再发文件」**，一个文件一条消息是平台限制（QQ 一条消息只能带一个富媒体），不是实现细节。`caps.files` 为假时文件段换成一行「文件「名字」请在 WebUI 里查看」并与相邻文字合并成一条（`deliverPieces` 里那条 join，发之前 `chunkText`）。
- **流式只送前缀**：`streamablePrefix` 只给「第一个文件引用之前」的文字，末尾还没写完的引用（`![…](…` / `[…`）整行扣着——流只能追加，发出去收不回，引用的原文永远不能出现在聊天里；一轮写完（`deliver` 里传 `done`）后没闭合的引用不会再写完了，当普通文字放行，免得末行以 `]` 结尾时被拆成两条消息。流收尾后按 `splitReply` 的余量补发：第一段文字以 `t.streamed` 开头就剥掉已送的那截，不是就整份重发（宁可重复也不丢）。
- **出站文件**：**被动展示**是回复正文里的 `file:` 引用（`run.ended` 时按原顺序发）；**主动交付**是 `send_file` 工具，`ChatLink` 在 `tool.ended`（`toolName === "send_file"`、`isError !== true`）里用 `splitAttachmentMarkers` 剥出末尾的 `[attach_file]` 行，按 `ys` + `/attachments/…` 构造 `FileRef`（`relative: false`）。两条路共用 `deliverPieces` → `sendFile(ref)`：读 → 发。**发图片还是文件由 `file.mime` 决定（`image/*` → 图片）**，`FileRef` 不带「写法」字段，别再按 Markdown 语法判。**失败要让用户看见**：`sendNow` 返回错误（成功返回 null），`sendFile` 据此补一句「文件「名字」没能发出：原因，请在 WebUI 里查看」；读不到文件另有一句提示；`"blocked"` 不算失败（只交给 `onSendResult` 记账）。标记行格式是跨端契约（WebUI 的 `features/chat/tab/delivered.ts` 解析同一行），改动要三处一起改。`tool.ended` 只在实时帧里出现（快照不带），所以重新订阅不会重发历史文件。
- **平台错误翻成人话**：适配器的 `send` 把 `ApiError` 带 `bizMessage` 的翻成「平台拒绝了这次发送：原因（码）」，**不把请求路径带进消息**（里面有用户的 openid）；`blocked` 的两个码先判。QQ 单聊的图片只认 png / jpg（按字节魔数判），其余图片在 `mediaBodyOf` 里降级成 `MediaFileType.FILE`——这条限制留在适配器里，不要让网关去猜平台的格式。
- **下载与外联要能换镜像**：平台 API 基址可配的由 SDK 选项承担；适配器里写死的域名白名单（如附件 CDN）是不可信输入的闸门，不是镜像点。

## QQ（`im/qq/`）

- `ReplyWindow` 管被动回复的账：每个对端一个锚点（最近一条入站消息，**所有 C2C 入站都锚定，包括还没配对的**——配对回复要靠它），4 个名额、30 分钟（平台写 60，取一半）、过期从入站到达起算、`msg_seq` 从 1 单调。名额用完或过期退到主动消息（计数器给 `msg_seq`）。SDK 的 `msg_seq` 默认随机数，**一律经 `bot.send({ extra: { msg_seq } })` 自己传**；上传媒体失败不占名额（先上传再取名额）。
- 按钮：`action.type: 1`（回调）才会推 `INTERACTION_CREATE`（SDK 文档示例里的 `type: 2` 是指令按钮），标签最多 10 个字符、最多 10 个按钮、每行 2 个；点击必须 `acknowledgeInteraction`，否则客户端一直转圈（网关在 `finally` 里应答）。
- 入站附件只认 QQ 的 CDN 域名后缀（以 `.` 分隔）、只要 https、不跟随重定向、边读边卡 50MB。主动消息被拒的业务码 `40054004` / `40054013` 返回 `blocked`。
- 语音（`content_type === "voice"`）在适配器里就归一成 `ImInboundAttachment.voice.transcript`（取 `asr_refer_text`，没有是空串），下载优先走 `voice_wav_url`、名字 `voice.wav`，没有就下 `url`、名字 `voice.silk`；`chat-ops.ts` 把转写拼成一行带英文标记的文字发给模型，转写为空就回一句不调模型。不要在这里接 ASR / TTS。
- **流式收尾帧**：结尾是引用块（最后一行以 `>` 开头）时 QQ 客户端整块不显示（真机对照确认是平台行为），`openStream` 的 `finish` 在收尾前多 `update(全文 + "\n\n\u200B")` 一帧；**只能加在收尾帧**，中间帧必须是上一帧的延伸（否则 `40007`）。别把它挪进网关：别的平台没这个问题。
- **没有代理 / 镜像代码**：API 与网关是国内直连，`fetch` 沿用进程已有的分发器，WebSocket 直连；要走代理另设计。
- 适配器只依赖 `QqBotLike`（`Pick<QQBot, …>`），测试给假 bot；**不要用假凭据去连真实 QQ**。

## 加一个平台

`IM_PLATFORMS` 加一项（凭据字段）→ `im/<平台>/adapter.ts`（只依赖 SDK 的一个窄 `Pick`，工厂导出）→ `im/adapters.ts` 注册 → 设计文档加一节 → 设置页不用动（读清单）。

## 测试

- 单测假件在 `test/support/im-gateway.ts`（`FakeAdapter`、`FakeEntry`、`kit`）；`im/world.test.ts` 用真会话池、真会话库、真附件区走完整链路。
- 起真 Server 验收用 `scripts/verify-im.mjs`：**进程内** `createServer`（工厂表注入脚本里的假适配器）+ 假模型 + 真 Chromium，走建渠道、配对、对话、改绑、解除、停用、删除与多聊天时的滚动；`bin` 起的 Server 没法注入假适配器，所以不能照 `verify-devices` 起子进程。
- 改了 `store/baseline.ts` 的 IM 表，已部署的库不会跟着变：预览数据目录清空重建，部署库走 `scripts/migrate-ys-home.mjs`。
