---
name: ys-server
description: 元枢 Harness 后端（packages/server：Fastify + better-sqlite3 + 内嵌的 pi SDK）的结构与约定。新增或修改 REST / WebSocket 路由、store 表、session / pool / extensions、env / ssh、MCP、技能、权限、目标（goal），写服务端测试时使用。改 `browser/`（agent 浏览器工具、引擎、代理）、`forward/`（服务转发）、`devices/` 与 `push/`（设备令牌、Web Push）、`im/`（IM 接入）下的代码，或写对应的 `scripts/verify-browser-*.mjs`、`verify-forward.mjs`、`verify-mobile-push.mjs`、`verify-im.mjs` 验收脚本时也加载。
---

# 元枢后端：结构与约定

## 原型期硬约束

原型期没有历史包袱：不做数据迁移、不做接口兼容、不双轨、不留死代码（硬约束与例外见仓库根 `AGENTS.md` 的「协作原则」）。

## 分层（方向不能倒）

`api/` → `session/` `env/` `skills/` `mcp/` `permission/` … → `store/`。

- `api/` 里没有 SQL，不碰 `better-sqlite3`、`store/db`；`store/` 不 import `api/` 与 `server.ts`。
- `SessionPool` / `EnvHub` / `McpRuntime` 只在 `server.ts` 里构造，别处靠注入。
- 没有 `export default`。
- 以上由 `src/structure.guard.test.ts` 守着。

## 新路由怎么落

一个资源一个 `api/<名>.ts`：校验在 api，业务在 `session/` 等领域目录，表与 SQL 只在 `store/<名>.ts`（`*Store`），测试同目录 `.test.ts`。**公共小件不复制**：

| 要做 | 用 |
|---|---|
| 判断对象、取字符串、取正整数 | `lib/validate.ts`（`isObject` / `str` / `posInt`） |
| 400 / 404 响应 | `api/lib/reply.ts`（`bad` / `notFound`） |
| 业务错误带 HTTP 状态 | 继承 `lib/http-error.ts` 的 `HttpError(code, message, status)`，路由用 `toHttp(reply, err)` 翻译，别自己查状态表 |
| WebSocket 心跳与慢客户端保护 | `api/lib/ws.ts`（`startHeartbeat` / `failIfOverloaded`） |

- **往没有 body 的 POST 带 `content-type: application/json`，Fastify 回 400 `FST_ERR_CTP_EMPTY_JSON_BODY`**：前端 `packages/web/src/api/http.ts` 的 `request()` / `call()` 无 body 时不带该头，所以界面没事；自写的探针 / 验收脚本里这类请求要传 `{}`。

## 写代码时守着的规矩

- **内部约定用英文标识，不拿中文当键 / 取值 / 标记**：对象键、线上枚举值、判别字段、前缀标记都用英文 id，展示名另走映射（`id → name / label`，范例：`env/activation.ts` 的 `ACTIVATION_STEPS`）；中文只出现在界面文案、说明文字、文件名与用户数据里，原样引用、不改名。别靠解析报错文字判类别，在源头带码（范例：`mcp/connection.ts` 的 `isAuthError` → 握手记录的 `authFailed`）；也别把「展示名」同时当排序键或哨兵。`src/names.guard.test.ts` 扫服务端、前端源码与 `prompts/` 的 JSON：对象键、`case`、相等比较、联合类型里出现中文字面量会红（一行里的 `{名: 值}` 说明文字与注释不算）。新写的模型看得见的文字也用英文。
- 每个状态只有一个 owner，不得两处写入；**库归 Server**（技能、MCP 登记、卡片、预设、供应商、密钥都存 Server 的库），web 不拼路径、不读密钥、不直连 SSH。
- 审批与执行分离：审批是独立事件，有超时、有审计、全端广播，先答先赢。
- 能力白名单默认最小：创建会话时带显式的工具白名单，未列出的工具对这个会话**不存在**，不是「关着」；框架工具必须显式并入。
- 隐私变量的值只在执行端出现一次，名字与描述进上下文，值不进。
- 文件与命令一律经 `ExecEnv`（local / ssh / virtual），业务里不直接 `fs` / `child_process` 碰「当前目录」。
- **文件工具的位置只有一个解析器**：`session/address.ts` 的 `createAddressBook().locate(host, path)`（位置是单独的 `host` 参数，`path` 只是路径：缺省 = 当前目录；裸主机名 `dev1` 只接绝对路径；`dev1:train` = 已登记目录，相对路径从它起；虚拟主机 `ys`（元枢自己的说明、全局配置与工作区级只读的附件区 `/attachments`）与 `collab`（同一棵会话树）只认 `/` 开头的路径；`local` = 工作区主目录所在主机，`server` = Server 本机）。六个文件工具（`env/tools.ts`）、`send_file`（`session/send-file-tool.ts`，主动把文件交给用户）、`bash`、`transfer_files`（`from_host` / `to_host`）、`browser_upload`（`host`）、权限层（`permission/extension.ts` 的 `locate` → `judgeTarget`，按目标的**归属目录**判）都经它；新工具要接收文件路径就用同一个 `locate`、同样带 `host` 参数（描述用 `session/host-param.ts` 的 `hostProperty`），别在工具里另写解析。同一台机器上目录名唯一（`directories` 表的唯一索引）。连接名不能叫 `local` / `server` / `ys` / `collab`（`address.ts` 的 `RESERVED_HOST_NAMES`，大小写不敏感，`api/connections.ts` 回 `reserved_label`），也不能含空白、冒号或斜杠（`isAddressableName`，`unaddressable_label`）；给模型看的「找不到文件」错误里，路径长得像附件文件而没落在附件区的会追加改用 `host="ys"` 加 `/attachments/…` 的提示（`attachmentHint`）。`pool.addressBookOf(sessionId)` 是唯一的地址簿实例化点（扩展、权限、传输、上传、子代理派发、画布都从它取）；目录引用统一用 `book.directory(ref)`，不再各处另写名称 / id 匹配。权限测试用 `permission/testkit.ts` 的 `locateAt`（文件类）/ `dirAt`（bash 的目录解析）造单目录解析，要测真解析再用 `session/address.ts`。
- **虚拟主机 `ys`**（设计 `docs/model/ys-home.md`）：`env/ys-map.ts` 是挂载表（虚拟路径 → 包目录 / ysHome / 附件区，读写规则按子树），`env/ys-env.ts` 的 `YsEnv` 是文件原语（符号链接逃出挂载范围一律当不存在，命令不执行）；写授权在 `permission/ys-gate.ts`（按子树、本会话授权一次、任何档位都问、无人值守拒绝，授权记在 `SessionEntry.ysGrants`），Server 本机上 ysHome 的真实路径由 `permission/ys-home.ts` 补一道（文件工具拒绝并指回 ys、非只读命令只交人工），两条都在 `permission/boundaries.ts` 的清单里，改规则要同步它的测试。**ys 的路径是虚拟的，不是 Server 磁盘上的路径**：`env/tools.ts` 里文件工具对它走环境原语（`virtualPaths`），find / grep 在进程内遍历（`env/virtual-search.ts`）；新工具要碰 ys 的文件，只能经 `ExecEnv`，别当成真实路径用 `fs`。**find / grep 所有环境（含 Server 本机）都走环境原语**（`globScript` / `grepScript`：`fd`→`fdfind`→`find`、`rg`→`grep` 逐级回退，一律不进 `node_modules` 与 `.git`），不用 pi 自带的本机实现（它要 `fd` / `rg`，没有就去 GitHub 下载、离线没有回退）；长线是 todo 里的「环境侧二进制执行后端」。附件区的真实位置是 `AttachmentArea`（`session/attachments.ts`，`<数据目录>/attachments/<工作区 id>`，服务端自己的写入不经 ys），对 agent 是 `/attachments/…`（地址簿换成带属主的形式再展示回去）。随包的 `packages/server/ys/`：`README.md` 手写入库，`docs/` 由 `scripts/sync-ys-docs.sh` 构建时拷入（`pack.sh` 与 `preview.sh` 会跑）。
- **技能内容在文件里、库登记清单**（设计 `docs/model/skills.md`）：内容在 `<ysHome>/skills/<名>/`，`store/skills.ts` 的清单 `files`（`[{path, mode}]`）是内容的定义，`hashFiles`（`skills/spec.ts`，含可执行位）算哈希，`reconcile` 按戳与哈希对账；**改技能内容只有三个入口**：库的安装 / 更新 / 编辑（`skills/library.ts`）、agent 经 ys 写（`skills/ys-sync.ts` 的 `applyYsChange`，由 `YsEnv` 的 `check` / `onChange` 钩子触发，`server.ts` 接线）、bash 改了之后的对账，别在别处直接写技能目录。全局技能的位置是 ys 路径（`session/delivery.ts` 的 `skillPath`），脚本用命令里的 `$YS_SKILLS`（`env/tools.ts` 的 `skillEnv`；本机指向库目录，ssh 指向 `<家>/.ys/skills` 的副本，只有清单含非 Markdown 文件的才拷，`skills/sync.ts` 的 `syncGlobalCopies`，命令前由 `SkillRuntime.shellEnv` 补齐）。**技能脚本信任**（`permission-rules.md` §7）：`SkillRuntime.trustsScript` + `permission/extension.ts` 的 `skillScripts`，分析命令前先展开 `$YS_SKILLS` / `$YS_HOME`（`permission/ys-home.ts` 的 `expandKnownVars`）；改了技能库的模型要同步这几处与 `permission/skill-scripts.test.ts`、`skills/ys-sync.test.ts`。名字以 `yuanshu` 开头的保留给内置技能（内容在包里 `ys/skills/`，`SkillStore.ensureBuiltin` 启动时登记成 `source = "builtin"` 的行：只有启用开关在库里，改文件 / 卸载 / 改作用域都拒绝，守卫在 `store/skills.ts` 的 `isBuiltin`、`skills/library.ts` 的 `uninstall` 与 `api/skills.ts`；新增内置技能 = 往 `ys/skills/` 放一个合规目录，别的不用动）；observed 只能是项目级。agent 装技能走 `skills/install-tool.ts` 的 `skill_install`（自动化组 `unit:automation`，只给根会话，自己出批准卡；注册在 `session/extensions.ts`，目录 / 矩阵 / 能力单元 / `SELF_GATED` / web 镜像共五处，新增同组工具照它加）。
- **MCP 的连接配置在 `<ysHome>/mcp.json`**（设计 `docs/model/mcp.md` §13）：`mcp/file.ts` 的 `McpFile` 读（按修改戳缓存）写（原文件上改一条、临时文件加 rename），`store/mcp.ts` 的 `McpStore` 是门面——`list` / `get` 先 `sync` 对账（新名字补默认选项行、`conf_hash` 变了作废缓存、文件里没了的清行与工作区勾选），`create` / `update` / `pin` / `remove` 先写文件再写库；表 `mcp_servers` 没有 `config` 列。**读连接配置只走 `McpStore`（`meta.config`），别直接读文件或 SQL**；校验全在 `mcp/conf.ts`（`parseMcpJson` 界面单条、`parseMcpFile` 整个文件）。agent 经 ys 写 `/mcp.json` 由 `mcp/ys-sync.ts` 的钩子管（写前整文件校验、写后对账、`McpRuntime.applySync` 后台检测），`ys:/mcp.status.json` 是 `mcp/status-file.ts` 合成的只读文件；写 mcp.json 的路由与批量要 `toHttp` 处理 `mcp_file_invalid`（文件被写坏时拒绝写）。测试里要登记库用 `test/support/mcp-store.ts` 的 `testMcpStore(db)`（连接配置落临时目录），别 `new McpStore(db)`。
- **用户发给 agent 的内容（文字 + 附件）只有一个解析入口**：`session/user-content.ts` 的 `resolveUserContent`（池里薄封装是 `pool.resolveContent(id, text, paths)`）：校验路径在附件区内、按磁盘识别 mime、图片读字节压缩、追加 `[attach_file]` 标记行；返回 `{ text, images, attachments }`。`send_message / answer_prompt / set_goal / edit_goal / edit_queue` 都经它，新入口（如定时任务的提示词）也要经它，别各写一套校验与读图。标记行格式是跨端契约（`attachments.ts` 的 `injectAttachmentMarkers` / `splitAttachmentMarkers`），要还原文字与附件（排队消息、回退回填）用后者，别自己切行。图片随消息走 `images`；目标是例外：图片只在新建 / 改附件后的第一轮带，之后只带标记行（`GoalDriver` 的待带图）。
- **弹窗（审批、`ask_user`、handoff、插件对话）只有一个模型**：问题 + 可选的选项（快捷回复）+ 可选的输入框（`PromptSpec.input`：缺省没有 / `text` / `rich` 带附件），答复是选项、文字、附件的任意组合（校验只在 `session/prompts.ts` 的 `PromptTable.answer`）。新增弹窗别再造 `kind` 之类的分支：审批一律 `input: "text"`，被拒时把用户的话用 `withUserNote`（`permission/`）或 `approve.ts` 的 `Verdict` / `withNote`（浏览器）追加到给模型的拒绝原因后面；插件的 select / confirm 不给输入框（pi 的返回值类型固定）。用户的话在 `ask_user` 里要区分「选了某项 / 自己写的 / 选项加补充」，别把自由回答当成选项。
- 工作区相关的状态变化（目录、会话归属）走库与推送流，别让前端自己推断。
- **命令的权限判定按段、按词前缀**（`permission/`，设计与细节见 `docs/model/permission-rules.md`）：`bash.ts` 的 `commandSegments` 把命令按 `&& || ; |` 切段，`decide.ts` 逐段判（只读白名单，或某条 `CommandRule` 覆盖，全部段放行才放行）；规则存 `permission_rules.value` 的 JSON（`command-rules.ts`：数组 = 前缀，对象带 `sha256` = 脚本规则，读不懂的忽略），「通过并记住」的前缀由 `prefix.ts` 的 `derivePrefix` 推导（审核模型的 `prefix` 建议或整段词，过禁用清单 `banned-prefixes.ts` 精确相等等几道闸）；运行脚本文件的段由 `script.ts` 的 `lookupScript` 识别并算哈希（读不到的算 `opaque`，只交人工）。加新的命令类权限行为时改这几处，别在 `extension.ts` 里另写判断；审核提示词的头尾与送审文字都是英文（`review-policy.ts`、`review.ts`）。
- **设置里能调的参数**（体积上限、压缩质量这类）放进 `DefaultsStore`，用的地方**每次请求现取**，别在构造时读死；有缓存的话缓存键要带上这些参数，改了才立刻生效、旧缓存也不用清（范例：`canvas/thumb.ts` 的 `settings`）。**输出会被浏览器长期缓存（`immutable`）的，地址里也要带设置的指纹**：缓存键只管服务端的磁盘缓存，浏览器按地址缓存，地址只带 mtime 时改了设置旧结果会一直留着；做法是接口把指纹（`thumbs.rev()`）随载入数据一起给，界面拼进地址。
- **目录打包下载**：`GET /environments/:envId/files/archive`，`lib/zip-stream.ts` 手写流式 zip（不引依赖；deflate-raw + 数据描述符，超 4GB 的文件与超 65535 个条目走 zip64，外部属性带文件类型位与 mode）、`env/archive.ts` 经 `ExecEnv` 原语走目录（`lstat` 不跟随链接）。**客户端断开要停止读盘**：`createZip` 覆盖了 `destroy`，先掐断正在读的源流；正在 `entry.open()`（ssh 慢）时被 destroy 靠 `stopped` 守卫。测试用 `test/support/zip-read.ts` 的最小读取器解包核对，别另写一份。
- **审核模型的提示词分三段**（`permission/review-policy.ts`）：固定头（角色 + 输出格式）、**判别准则**（唯一可改的一段）、固定尾（证据可信度 + 防注入）。全局准则存 `DefaultsStore.reviewCriteria()`，工作区的追加 / 覆盖存 `workspaces.review_mode / review_text`，两者由 `server.ts` 里池的 `reviewCriteria(workspaceId)` 每次审核现取、用 `resolveCriteria` 合成；别把审核相关的文字设置挂到会话上（会话级 `reviewPolicy` 已删）。
- **会花很久的写入（上传大文件）别占着 repo 的串行队列**：拆成「开头占位与建目录（在队列里）→ 字节流式写临时文件（在队列外）→ 结尾按结果落位（在队列里）」，出错就删临时文件；临时文件放在不进 git 的位置，崩溃残留也不会被提交。范例：`canvas/repo.ts` 的 `startAsset` / `finishAsset`，与 `api/canvas.ts` 的 `PUT /asset`。

## 浏览器（`browser/`）

- 浏览器流量只有一个出口（`browser/net/` 的代理，放行判定在工具层的 `browser/agent/access.ts`）；只有 `browser/engine/` 碰 `playwright-core`；页面状态只在 `browser/pages/` 的 `PageRegistry`。
- 新增 agent 浏览器工具要同时改四处：`browser/agent/` 里的注册文件、`BROWSER_TOOL_NAMES`、`session/tool-catalog.ts`、`permission/tool-matrix.ts`；开发 / 调试类的危险工具另归默认关闭的能力单元 `unit:devtools`。
- **模型看得见的文字一律英文**：工具的 `description`、参数 `description`、`throw new Error(...)` 的报错、工具结果里拼出来的文字行（`notes`、`ACTION` 行、各 `*-view.ts` 的渲染）；界面文案、工具的 `label`、注释、模拟的网页内容仍是中文。`src/browser/model-text.guard.test.ts` 用类型脚本编译器 API 扫这两类字面量，中文会红；同一句话既给模型又给界面时抛 `lib/dual-error.ts` 的 `DualError(message 英文, userMessage 中文)`，界面出口（REST 失败提示、地址栏、提示条）一律经 `userText(err)` 取中文那一句，守卫只看第一个参数；`EXEMPT` 里只剩只给界面看的文件（引擎启动问题、下载交付等），每条都写了理由。**页面控制台缓冲（`handle.console()`）模型也读得到（`browser_console`）**，往里写的取消原因等一律英文。
- 设计见 `docs/model/browser.md`、`docs/model/browser-content.md`。**改这块代码前读 `references/browser.md`**（工具文件共用件、内置预设、新增工具的完整清单与站点授权、Playwright 的坑、live 测试与接线类缺陷）。

## 服务转发（`forward/`）

- 经环境通道转 HTTP / WebSocket 的共用件在 `lib/tunnel-http.ts`；出口闸门只认会话 Cookie；转发只由用户动作开启，agent 没有入口。
- 设计见 `docs/model/forward.md`。**改这块代码前读 `references/forward.md`**（含改了接线后要跑的 `scripts/verify-forward.mjs`）。

## pi SDK 与 ssh 的坑

- **同步的 WASM 会堵住整个 Server 的事件循环**：pi 的 `resizeImage`（光子）解码缩放是同步的，一张 4k JPEG 约 0.9 秒，期间所有请求与 WS 都停；放进 `node:worker_threads`（见 `canvas/thumb.ts`，最多 2 个、FIFO、空闲 60 秒终止），别在主线程直接调。
- **`AgentSession.reload()` 只在会话「有绑定」时才重发 `session_start`**：`bindExtensions` 不传任何绑定，重载后 pi 的 MCP 扩展不重启、工具全消失。`session/factory.ts` 传一个空的 `onError` 就是为了它，别删。
- **ssh2 的通道一 `end()` 就不再发 `signal`**：往 stdin 写内容的命令别关写端（命令行按字节数读，`eval "$(head -c N)"`），否则超时与中止的 TERM 丢失，通道要等远端进程自己结束才关。`SshEnv.exec` 带环境变量的路径就是这样。
- **sshd 的 exec 通道是非登录非交互 shell**：PATH 只有系统目录。agent 的命令与 MCP 进程的环境靠 `env/login-env.ts` 的登录环境快照补，别在别处各自 `bash -lc`。
- **覆盖 pi 的 `SettingsManager` 要在会话工厂里按实例 `Object.defineProperty`**（先例：`getImageAutoResize`、`session/agent-settings.ts` 的 `overlayAgentSettings` 压缩与重试）：值在 `<ysHome>/settings.json`，getter 每次现读（按 mtime 缓存），所以运行中的会话改完立即生效，没写的键回落到 pi 自己的配置。SDK 里 `getCompactionSettings` 等是经 `this.getX()` 合成的，覆盖单项 getter 就够，但保留了合成的覆盖让「五个 getter 给同一份答案」有测试守着。测试里 pi 的 agentDir 用 `PI_CODING_AGENT_DIR` 指到临时目录，别读写真实的 `~/.pi` 与 `~/.ys`；跑真浏览器验收时给 Server 的 `HOME` 指到临时目录（`verify-defaults` 会真写 settings.json）。
- **给 pi 的 `tools` 白名单是创建时定死的**：MCP 只能写通配 `mcp__*`，别把当时缓存里的具体工具名写进去，否则之后才登记的 MCP 要么被过滤要么注册了不能激活。桩工厂不传白名单，这类问题要用真实工厂（`createSessionFactory()`）才测得出。
- **给 pi SDK 的工具白名单加通配会把 pi 自带的多余工具一并放进来**：`session/delivery.ts` 的 `allowlist()` 里的 `*` 靠同文件的 `EXCLUDED_TOOLS` 排除（`session/factory.ts` 把它作为 `excludeTools` 传给 pi）；pi 升级新增内置工具时 `session/plugin-tools.test.ts` 的守卫测试会变红，提醒补排除名。
- **MCP 工具名单以 pi 实际注册的为准**（`delivery.observe`），不是 Server 本机的检测缓存；审批档也据此取。direct 暴露下 pi 不写 `mcp_servers` 提示段。
- **Node 的 `http.request` 里 `agent: false` 会忽略 `createConnection`**（实测：自带连接的调用次数是 0，请求退化成直连 `host:port`；没传 host 就连 `localhost:80`，现象是空消息的 `ECONNREFUSED`）。要走自己的连接（如经 SSH 通道）：不传 `agent`，或传一个一次性 `new http.Agent({ keepAlive: false })` 并把它的 `createConnection` 换成自己的（先例：`lib/tunnel-http.ts` 的 `TunnelAgent`）。**测试要用解析不了的 host（如 `x.invalid`）才测得出**：host 恰好能解析到本机时请求会直连目标、看着「成功」，其实根本没走你的通道，预先建好却没人用的连接还会让进程退不出去。

## 目标（`session/goal*.ts`，设计见 `docs/model/goal.md`）

- **目标的操作与续跑只经 `entry.goal`（`GoalDriver`）**：WS 命令、模型的 `get_goal / create_goal / update_goal`、运行钩子都调它；`SessionStateHolder` 的目标方法只管「转移（`goal.ts` 的纯函数）→ 落库 → 广播 `goal.updated`」。**每次目标变更都出一张 notice 卡片**，由驱动统一经 `host.note` 发（或收尾消息自己当卡片），别在调用点各发一份。
- **模型看得见的文字全在 `goal-messages.ts`，一律英文**：纯函数与 `StateError` 的中文信息只给用户；驱动里模型侧的拒绝统一过 `modelFailure`。
- **别用 `??` 给「不限」补缺省**：轮数上限 `null` = 不限，是有效值（`deps.goalMaxRounds?.() ?? 50` 会把它吞成 50）。
- 续跑检查要「每次运行结束 + 每次 send / notify 收尾」都调（后者管 `run.ended` 到来时发送调用还没返回、`busy` 仍为真的窗口），`settled()` 幂等、用 `setImmediate` 推迟一拍；池里的接线（`onRunFailed` 转给目标、`onStop` 先暂停再 abort、`hasPendingWork`）单测测不出，靠 `goal-pool.test.ts` 的多轮用例与 `verify-goal.mjs`。

## 定时任务（`schedule/`，设计见 `docs/model/schedule.md`）

- **分工**：`scheduler.ts` 只管到点触发与记运行（单个定时器、重叠与并发上限记 `skipped`、启动时 `interrupted` / `missed`、连续失败自动暂停）；三类运行器 `run-script` / `run-session` / `run-wake` 经构造参数拿依赖，`server.ts` 一处接线；规则在 `service.ts`（创建 / 修改 / 暂停继续 / 删除，REST 与 agent 工具共用；`check` 是创建前的全部校验、`plan` 是改任务前的校验与换算，批准卡片要先校验再问人，写库仍走 `create` / `update`；`view` / `views` 给界面补 `scheduleText`、`upcoming`、`running`、`lastRun`），形状解析在 `input.ts`，保留与清理在 `retention.ts`。API 只经 `TaskService`，不碰库。**规则只写在 service**，别在路由或工具里各补一份；错误文案统一英文（模型会读），界面按错误码翻中文。**新的任务字段**先改 `types.ts` 与 `store/tasks.ts`，再改 `input.ts` 的解析与 `service.ts` 的规则。
- **会话任务运行出来的会话是「隐藏」的**：带 `sessions.task_id`，列表、工作区计数、归档判定、列表流、推送一律问 `pool.isListed`，**不要各处自己判 `taskId`**；用户发话（`sendUserMessage`，不是 Server 自己 `entry.send`）转正。无人值守沿用 `unattended` 标志，被拒与申诉的账在 `permission/scheduled.ts` 的 `DenialLog`，运行器收尾时 `take` 走。
- **调度器 `start()` 之前是停着的**：这时触发的立即运行结果会被丢弃，测试里 `runNow` 之前要先 `start()`；`server.ts` 在监听之后马上启动它。推送与清理挂在 `onRun`，它出错只记一笔。
- **任务工具**（`tools.ts` 注册，`session/task-tools.ts` 接线；卡片文字在 `task-cards.ts`，工具结果在 `task-report.ts`）：参数是扁平的，先换成嵌套形状再交给 `input.ts`；创建 / 修改 / 删除 / 立即运行走 `ask` 卡片，完全允许档或工具规则放行才不问；唤醒调用者自己的一次性任务（自唤醒）免批准、每会话待触发 ≤ `ALARM_MAX`；只在根会话的非定时运行里提供（`session/extensions.ts`：`spec || scheduled || !host.deps.tasks` 就不装）。**新增任务工具要同时改**：`session/tool-catalog.ts`、`permission/tool-matrix.ts`、`permission/extension.ts` 的 `SELF_GATED`（自己审批的）、`session/capabilities.ts` 的 `TASK_TOOLS`（并入 `unit:automation`）与 web 镜像 `packages/web/src/api/capabilities.ts`、`features/settings/tools/builtin/model.ts`、内置技能 `ys/skills/yuanshu-tasks/SKILL.md`，再跑 `verify-tools` / `verify-ys-host`（计数写死在里面）。任务服务在会话之后才建好：`PoolDeps.tasks` 是个 getter，`server.ts` 的 `taskServiceRef` 在 `TaskService` 创建后才赋值、停服务时清掉。
- **推送**：`push/task.ts` 的 `taskPushKind` 按任务自己的 `notify` 决定；脚本任务设了结果交付（`spec.deliver`，`schedule/deliver.ts`）的，成功时正文就是脚本打印的输出（`taskPushBody` 的 `max` 参数，Web Push 100、IM 传 `DELIVER_MAX`），且创建时 `notify` 缺省 `done`、工作区缺省取目标会话的工作区（IM 按工作区找聊天）；没设的只写退出码，整段日志不进通知。交付进会话的消息不起一轮（`pool.wake` 的 `triggerTurn: false`），`wake` 模式才起。
- 测试：`schedule/testkit.ts` 造任务与运行上下文，`test/support/task-service.ts` 的 `serviceKit` 造服务（**夹具不能放 `src/` 下再 import `test/`**：`tsc` 构建会报 rootDir）；整条链用 `schedule/world.test.ts`（真池、桩模型、真定时器），真机用 `scripts/verify-schedule.mjs`。
- REST 里 POST / DELETE 不带请求体就别带 `content-type: application/json`（Fastify 回 400），验收脚本里的 `call` 要这样写。

## 内部应用（`apps/`，设计见 `docs/model/apps.md`）

- **声明与自述分开**：`app.yaml` 是唯一被 Server 解析的清单（`manifest.ts`，`parseManifest`：`type: static|dynamic`、`build`、`static.output`、`dynamic.{start,cwd,env}`、`health.{path,timeout}`；拼错的键、放错位置的键一律给英文问题，不悄悄忽略；**没有端口字段**，Server 永远注入 `$PORT`）；`APP.md` 只有 `name` / `description`（`meta.ts`），正文 Server 不看；`spec.ts` 的 `readAppSpec` 把两个文件合成 `AppSpec`，每次按文件重读，库里不另存。
- **分工**：`service.ts` 的 `AppService` 管创建、托管、历史、启停与 apply（创建与删除串行，任一步失败回滚，什么都不留）；库里只有登记（`store/apps.ts`）；**创建两个入口共用私有的 `install`**：`register(draft)`（从目录，声明读自目录，`stage.ts` 先检查，批准卡片也先走这一步）与 `create(declared)`（`skeleton.ts` 生成骨架，dynamic 空壳 `enabled=false`）；`fileset.ts` 是「哪些文件算应用」的**唯一机制**（根 `.gitignore`，必需，∪ `SERVER_EXCLUDES`，嵌套 `.gitignore` 不支持），同一个 `FileSet` 决定登记拷什么（`transfer` 的 `skip`）、进不进 git（`repo.ts` 写 `.git/info/exclude`，有构建的 static 另加输出目录）、算不算源码变了（`fingerprint.ts`）——别在别处另写黑名单；`repo.ts` 是应用自己的 git 仓库（提交信息格式复用 `canvas/git.ts`，agent 不跑 git、`.git` 对它不可见）；`static-handler.ts` 托管 static 的文件。
- **apply 是唯一的「让它生效」入口**（`AppService.apply` / `applyWithin`）：构建（`build.ts` 的 `BuildRunner`，全局一次一个、环境只有基础白名单与 `APP_DATA`、日志 `data/.build.log`）→ 启动（`process.ts` 的 `ProcessSupervisor` 只管进程、**不认识「应用」**，启动规格由 `launch.ts` 每次现读）→ 等就绪（`health.ts`，`starting` → `running`）→ 给 `ApplyVerdict`。**构建失败不停旧进程**；源码指纹没变不重建；同一应用在飞的 apply 返回同一个 promise；`restore()` 把要应用的排进后台串行链，不阻塞启动。**新增触发点一律走 apply，别另写「先 start 再说」**（`reconcile` 换成 dynamic 也不起进程，就是为了不绕过构建）。状态汇总只在 `status.ts` 的 `appStatusOf`（纯函数），界面与 `.status.json` 都只翻译它；健康监视（`HealthMonitor`）只改显示、绝不重启。
- **`ys-hooks.ts`** 把 ys 的 `/apps` 视图、`/apps/<名>/.status.json` 合成文件与写入后的去抖提交接到服务；`tools.ts` 是 `app_register` / `app_create` / `app_restart` / `app_delete` / `app_install` / `app_update`，会话里的接线在 `session/app-tools.ts`；`remove.ts` 的 `removeApp` 是删除的共用流程；`api/apps.ts` 只经 `AppService` 与 `TaskService`，不碰库。应用服务在池与库之后才建好，所以池与钩子拿的都是 getter（`server.ts` 的 `appsRef`）。
- **端口不自己分配**：监听与分配在 `forward/listener.ts`（`createListen`、`listenFree`），与转发共用一段端口，`reserved` 把转发占着的传进来；别在应用里另写监听或另记端口。`AppService.restore()` 与转发的 `restore` 一样，在 Server 监听之后才调（`server.ts`），那时 Server 自己的端口已确定。
- **按应用授权**：ys 的写授权是 `env/ys-map.ts` 的 `app:<名>`（`appGrant`）。授权来源：创建 / 登记它的会话、`POST /apps/:name/grant`（界面「用会话调整」）、挂靠的会话任务每次运行前（`schedule/run-session.ts` 的 `grantApp`）、以及别的会话第一次写时弹的卡片。写入放行后经 `permission/extension.ts` 的 `appWritten` → `AppService.touched(名, 会话)`，去抖 3 秒按来源会话提交；**改了文件不会自动应用**，要 `app_restart`（它不单独审批，但要求本会话已有这个应用的授权）。**删应用**有两个入口：`DELETE /apps/:name` 与 agent 的 `app_delete { name, tasks? }`（要批准），都走 `apps/remove.ts` 的 `removeApp`：挂着任务要带 `tasks=delete|detach`，否则 409 `app_has_tasks`；规则的落点是 `TaskService.releaseApp`。**类型跟着 `app.yaml`**：`AppService.reconcile` 在 ys 写入后、读详情时、启动 `restore` 时让库里的 `kind` 跟上（监听不换，`handlersOf` 每个请求现看类型）；别把 `kind` 当成创建后不变的东西。
- **`app_register` / `app_create` / `app_delete` / `app_install` / `app_update` 只在有人能批准的根会话里提供**（`session/extensions.ts`：`spec || scheduled || !host.deps.apps` 就不装），完全允许档或工具规则放行才不问；`app_restart` 同样只在这些会话里，`flat("allow")`、不在 `SELF_GATED`；`app_update` 的 `finish` / `abort` 与它一样不问、但要求本会话已有该应用的写授权，`pull` 才出批准卡。改工具要同改：`session/tool-catalog.ts`、`permission/tool-matrix.ts`、`permission/extension.ts` 的自审批清单（只对自己审批的）、`session/capabilities.ts`（并入 `unit:automation`）与 web 镜像 `packages/web/src/api/capabilities.ts`、内置技能 `ys/skills/yuanshu-apps/`，再跑 `verify-tools` / `verify-ys-host`（计数写死在里面）。
- **dynamic 的进程层**：环境是白名单（`baseEnv`：PATH、HOME、语言、时区、临时目录、代理与镜像变量，不带 Server 令牌与供应商密钥），`PORT`、`APP_DATA` 最后写入、应用的 `env` 改不了（构建拿不到应用的 `env` 与密码库变量）；退避 1、2、4、8 秒…封顶 60 秒，运行满 60 秒后退出则连续失败数从头数，连续 5 次放弃并经 `PushNotifier.appStopped` 推 `app_stopped`；停止对进程组发 SIGTERM、10 秒后 SIGKILL；同时在跑（启动中、运行中、退避中）≤ 8，超了 409 `too_many_apps`；日志 `data/.run.log`。**判进程结束用 `close` 不用 `exit`**（要等管道关，失败原因才带得上最后几行输出）。进程层的行为用 `process.test.ts` 的假时钟与假 spawn 测，真进程经转发端口走 `process-app.test.ts`。
- 改了这一块要跑 `scripts/verify-app-lifecycle.mjs`（缺 `.gitignore` 的拒绝、登记与 `.gitignore` 过滤、经 ys 改页面与历史、任务挂靠、dynamic 的构建 / 健康 / `app_restart` / 构建失败不停旧进程、`app_create`、换类型、删除与 `app_delete`）、`verify-app-share.mjs`（git 来源的安装与更新）与 `verify-apps.mjs`（应用浮窗与定时任务）：转发接线与 `server.ts` 里的 `proxy` / `processes` 单测测不出。起真 Server 的脚本要给 `--forward-ports` 一个随机段，免得撞上 7431 预览占着的 `24100-24199`。

## 设备与手机入口（`devices/`、`api/devices.ts`）

- 身份只经 `auth.ts` 的 `authOf(req)` 取；管设备的路由（建配对码、列表、撤销）都要先过 `api/devices.ts` 里的 `globalOnly`，设备令牌只能删自己；不要求令牌的路由写 `config: { public: true }`（目前只有 `/devices/pair`）。
- 设计见 `docs/model/mobile.md` §8。**改这块代码前读 `references/push.md`**（「设备与手机入口」一节）。

## 推送（`push/`、`api/push.ts`、`store/push.ts`）

- 触发与策略全在 `push/notifier.ts` 的 `PushNotifier`；发送只经 `push/sender.ts` 的 `createSender`；`/push` 路由只认设备令牌。**别手写请求头 `Content-Length`**（pi SDK 装的 undici 会拒，单测测不出）。
- 设计见 `docs/model/mobile.md` §9；端到端用 `scripts/verify-mobile-push.mjs`。**改这块代码前读 `references/push.md`**（「推送」一节，含起真 Server 验推送时的代理变量）。

## IM 接入（`im/`、`api/im.ts`、`store/im.ts`，设计见 `docs/model/im.md`）

- IM 是会话池的又一个客户端（进程内订阅会话，不过令牌认证，**配对是唯一闸门**）；适配器只认 `im/types.ts` 的窄接口，每个平台用官方 SDK 加一层薄适配（现有 `im/qq/`）。`ServerOptions.imAdapters` 给了就整张替换默认工厂表，测试永远不会起真连接。凭据只进加密列、不进日志与响应。
- **改这块代码前读 `references/im.md`**（分工、红线、QQ 的被动回复额度与 `msg_seq`、按钮与应答、加平台的清单）；验收用 `scripts/verify-im.mjs`（进程内起 Server + 假适配器），交付文件的链路另有 `scripts/verify-send-file.mjs`。
- **文件的两种出口**：被动展示是回复里的 `file:` 引用（`im/link.ts` 的 `deliverPieces`，与文字按原顺序分段发，流式只送第一个引用之前的文字），主动交付是 `send_file` 工具（`session/send-file-tool.ts`，结果末尾的 `[attach_file]` 行，连接件在 `tool.ended` 里读同一行）。发图片还是文件由 `FileRef` 读到的 `mime` 定，不按 Markdown 写法；标记行是 WebUI 与 IM 共用的跨端契约，改格式要同时改 `im/link.ts` 与前端 `features/chat/tab/delivered.ts`。`send_file` 这类按文件位置判的用户工具注册在四处：`session/extensions.ts`（装配）、`session/tool-catalog.ts`、`permission/tool-matrix.ts` 与 `permission/extension.ts` 的 `READ_TOOLS`（与 `read` 同规则），工具计数断言（`src/api/tools.test.ts`、`scripts/prompt-scenarios.mjs` 的 `FILE_TOOLS`）跟着改。

## 不要再往大文件里塞

`session/pool.ts` 是服务端最大的文件，已经很大：新逻辑抽成独立文件，池里只留接线。先例是 `session/extensions.ts` 的 `buildExtensions` + `ExtensionHost`（把池内成员收成一个接口传进去）。

## 测试与构建

- **必须在 `packages/server` 下跑**（根目录 `npx vitest` 会把 `node_modules` 里的第三方测试扫进来）：`pnpm --filter yuanshu-harness-server exec vitest run <路径>`；类型 `pnpm --filter yuanshu-harness-server exec tsc --noEmit`。
- 全量里 `connections` / `terminals` / `attachments` 偶发失败是已知的（待修）：单独重跑过就不算回归。
- 测试里用 `git ls-files` 看含中文的路径要加 `-c core.quotepath=off`，否则输出是八进制转义。
- **测试里要建临时目录，一律走 `test/support/tmp-registry.ts` 的 `makeTmpDir`**（测试文件结束时统一删），别直接 `mkdtempSync(tmpdir())`：忘了删的目录会累积、占满 `/tmp` 的 inode，之后 `mkdtemp` 报 `ENOSPC`、全量测试随机失败。`scripts/check.sh` 开头有 inode 守卫（用到 85% 报错）；清存量用 `scripts/clean-test-tmp.sh`（默认只列，`--yes` 才删，只清超过 3 小时没动、没被进程占用的 `yuanshu-*`；靠扫 `/proc`，只在 Linux 上可用）。别把 `TMPDIR` 指到仓库 `tmp/` 下绕开：要起真 Server 的用例会大面积超时，临时目录在仓库里还会让 git 类测试向上找到仓库的 `.git`。
- 需要真实模型凭据的 live 测试（`scripts/e2e-real-model.mjs`、`scripts/contract-live.sh`）没有凭据就跳过；`packages/server/test/live/` 里除 `transfer-ssh` 外的手动冒烟默认被 `vitest.config.ts` 排除，要显式设 `YUANSHU_LIVE=1` 才跑（不然「有 `tmp/model` 的机器」与 CI 跑的就不是同一套测试）。
- 改了提示词基线卡或拼装后跑 `src/prompt/` 下的测试；要核对真实会话里模型收到的系统提示与工具声明，用 `node scripts/prompt-baseline.mjs`（在线，要先起 Server，与 `prompts/upstream/baseline` 逐项 diff）。
- 前端与 `verify-*.mjs` 用的是构建产物：改完服务端要 `pnpm --filter yuanshu-harness-server build` 才看得到。
- 仓库里的文件不写凭据、内部地址、个人路径；需要引用证据时写脱敏摘要。
