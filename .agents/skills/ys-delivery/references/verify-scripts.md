# 真浏览器验收脚本（`scripts/verify-*.mjs`）

单测在 jsdom 里跑，看不出真实布局、滚动、输入法、打包顺序、真实终端和各处接线。所以每个界面或接线改动，另有一份脚本起**真实 Server**（临时数据目录）+ **假模型**（`scripts/lib/fake-model.mjs`，按剧本回答，不需要真实模型）+ **无头 Chromium** 来验。每个脚本开头的注释写明它验什么、分几步、怎么用，**用途以那里为准**，这里不再逐个列。

## 怎么跑

1. 装 Chromium 本体（一次）：`pnpm --filter yuanshu-harness-server exec playwright-core install chromium`。脚本通过 `scripts/lib/playwright.mjs` 用服务端已依赖的 `playwright-core` 驱动它，**不需要另外装 Playwright 的命令行工具**。网络受限时先设 `PLAYWRIGHT_DOWNLOAD_HOST` 指向镜像。`check.sh` 找不到 Chromium 时真机验收阶段直接失败并打印这条装法。
2. 构建并同步产物（见 `SKILL.md` 收尾第 4 步），然后 `node scripts/verify-<名>.mjs [--shots 目录]`。
3. `check.sh` 把验收脚本按领域分成六个阶段（脚本清单在它的 `verify_scripts` 里，`scripts/check.sh --list` 可列出），可以只跑一个阶段，如 `scripts/check.sh browser`。浏览器那一组（`verify-browser*.mjs`、`verify-forward.mjs`、`verify-mobile-browser.mjs`）里 agent 用的 Chromium 取环境变量 `YUANSHU_BROWSER`，没设就用 playwright 装的那个。多数脚本各起一个真 Server，同一阶段内只能一个接一个跑；阶段之间在 CI 里并行。
4. 环境里设了 `http_proxy` 时：脚本起的 Server 要 `NO_PROXY=127.0.0.1,localhost`（Server 依赖的 SDK 装了按环境变量走代理的全局分发器，本机的假端点会被送去代理）；Chromium 访问非回环的主机名要 `--no-proxy-server`。

## 按改动选脚本

| 改了什么 | 跑什么 |
|---|---|
| 设计令牌、全站布局 | `visual`、`shell` |
| 设置页框架或某一页 | `settings` 与对应页（`providers`、`variables`、`studio`、`remote`、`tools`、`defaults`、`review-prompt`），框架改动全跑 |
| 工作区外壳、窗格、目录、标签状态 | `shell`、`workspace`、`directories`、`state`、`tab-zoom` |
| 小项打磨（输入框聚焦时 PageUp / PageDown 滚对话流、子代理观测标签的输入栏版式、编辑文件时「磁盘上的文件已被改动」按基线判断、拖标签进含 iframe 的窗格仍出落点并带反向对照；子代理靠假模型调 `spawn_subagent`，窄窗格里要悬停右栏 `[data-rail="sub"]` 才展开树） | `polish` |
| 切标签保状态（对话流滚动位置：切走 / 刷新后回到原处、贴底的仍贴底；画布保活：缩放与位置、选中、编辑到一半的卡片，藏着时按删除键不误删；刷新后画布视口与笔记未保存正文还在；应用标签保活：iframe 里输入框的字与页面不重载；应用是假模型 `app_register` 建的，要 `PUT /defaults {permissionTier:"full"}`，画布窗格窄时树栏悬浮、新建走 `[aria-label="画布快捷栏"]`） | `tab-keep` |
| 左轨会话的置顶与折叠（超过 5 个折叠、展开 / 收起、悬停置顶按钮、置顶不占名额、正在看的露出、搜索不折叠；手机列表同一条规则；手机要配对设备令牌，抄 `verify-mobile` 的前几步） | `rail-fold` |
| 左轨按主机分组（第二台主机用直接写库造：登记环境、几个主目录在它上面的工作区与分组；主机头只在两台以上时出现、点主机头折叠且刷新后还在、右键菜单只列本主机的分组、远端工作区「新建分组并移入」建出的分组属于那台主机、拖到别的主机的分组头上无效、服务端拒绝跨主机入组、手机列表有主机小标题且叫法与桌面一致；连接一直没激活也显示登记的名字而不是 id、别处改名后页面回到前台就跟上） | `rail-host` |
| 公式渲染（对话回复里 `$..$` / `$$..$$` / `\(..\)` / `\[..\]` 排版、KaTeX 字体真的加载、代码里的不动、写错的公式用 `--danger` 色、很宽的公式在块内横向滚动不撑破页面、选中整条回复复制仍是 Markdown 原文、只选一截带公式的句子或只拖选公式的一部分复制出来也是公式原文、用户气泡不渲染、文件预览里渲染；拦掉 KaTeX 块时回退成 TeX 原文且页面不出错，放开后下一条回复能排版；**拦资源的上下文要 `serviceWorkers: "block"`**，站点自己的 service worker 发的请求 Playwright 的 `route` 管不到） | `math` |
| 对话区 | `chat`、`chat-scroll`、`chat-copy`、`jobs`、`goal`、`schedule`（定时任务：REST、三类运行、唤醒卡片、删任务连带）、`input`、`md`、`math` |
| 应用浮窗（定时任务页：左轨小点、浮窗不占满整屏与 Esc / 点遮罩 / 刷新、对齐与滚动、保存与离开保护、新建、运行与日志、打开运行会话、用会话调整、暂停与删除；`useAppsHost` 的接线只有它测得出） | `apps`（手机的任务页在 `mobile-layout` 里有两个场景） |
| 内部应用（缺 `.gitignore` 的登记被拒、登记与 `.gitignore` 过滤、经 `ys` 改页面与历史、任务挂靠与 `APP_DATA`、应用页与 `app` 标签、dynamic 的构建 / 健康 / `app_restart` / 构建失败不停旧进程 / 状态文件、依赖由构建装而不是随登记带过去、`app_create`、换类型、删除的 409 与取消挂靠、agent 的 `app_delete`；**刷新 `/apps/*` 后样式层顺序**也在这里查；起 Server 要带 `--forward-ports` 随机段，免得撞上 7431 预览的转发段） | `app-lifecycle` |
| 应用的分享与安装（界面安装的预览与确认、上游有新提交的检查与更新、本机改过后停在冲突上、放弃更新、agent 的 `app_update` pull / finish 与 `app_install`、固定在标签、预览之后上游又动了；上游是本机 git 仓库，经 `GIT_CONFIG_*` 的 `url.<…>.insteadOf` 改写，这同时验了文档里给受限网络的镜像办法） | `app-share` |
| 虚拟主机 `ys`（读写授权、真实路径保护、附件寻址）、全局配置面（技能 / MCP 经 ys 写入、内置技能、`skill_install`） | `ys-host`（改了附件标记行还要跑 `browser-downloads`、`browser-assets`） |
| 画布与版本历史 | `canvas`、`versions` |
| md 渲染态（所见即所得式编辑；文件预览、画布笔记、画布卡片编辑态：标记隐藏与显形、两种显示方式往返、输入法组词用 CDP、块级小部件、图片在六种位置时光标进出不动、过长降级、卡片编辑态与展示态对齐（含公式）、长文档切走再切回与刷新后滚动位置落在同一行） | `wysiwyg`（相关段落还在 `md`、`math`、`canvas`、`state`、`tab-keep`、`versions`、`note-bar` 里） |
| 画布笔记工具条在窄窗格里（名字很长、有未保存改动是最挤的情况：两个分段各一行、控件都在条里、条不溢出；再窄时「添加到对话」收起；量法：Range 的 `getClientRects` 数行、`scrollWidth` 比 `clientWidth`；右侧画布窗格本来就只有三百多像素宽） | `note-bar` |
| 终端、预览、插件 | `terminal`、`html-preview`、`plugins` |
| agent 浏览器与服务转发 | `browser*`、`forward` |
| IM 接入（设置页「即时通讯」与整条链路：新建渠道、凭据只出不进、配对码与 `/pair`、没配对的对端不回不建会话、对话回到聊天、`/new` 与 `/list`、页面改绑与解除配对、停用 / 启用 / 删除、聊天很多时详情列自己滚；**进程内 `createServer` 注入假 QQ 适配器**，`bin` 起的 Server 注入不了；入站 / 出站都由脚本里的假适配器推与收，页面靠 4 秒轮询看到新聊天） | `im`（归 `ui-settings` 阶段） |
| `send_file` 主动交付文件（网页会话里成功的调用直接是可点下载的附件卡片、下载内容逐字节相同、刷新后还在；IM 聊天里同一个工具让适配器收到文件与图片（并行的两个调用谁先结束谁先发，不比先后）、类型按 mime、名字去掉附件区的随机前缀；敏感名在默认档位出审批弹窗、拒绝后不交付；**同样进程内注入假 QQ 适配器**，默认档位不能设完全允许，否则敏感名不拦） | `send-file`（归 `ui-chat` 阶段） |
| 手机端、设备令牌、推送 | `mobile`、`mobile-browser`、`mobile-layout`、`devices`、`mobile-push`、`foreground`（写法见 `ys-mobile`） |
| 真实模型的端到端 | `e2e-real-model`（要 `tmp/model` 里的真实模型端点，不进 `check.sh`） |
| 提示词与工具描述有没有把真实模型带到对的写法（附件、跨主机读写传、文件引用、后台等待、定时；改提示词前后各跑一遍对 `summary.md`；要真实端点与本机 sshd，不进 `check.sh`） | `prompt-scenarios`（过程与结论见 `docs/work/prompt-tuning-log.md`；写新场景的坑也在那里） |

## 写新脚本

照最接近的现有脚本抄骨架：起 Server（临时数据目录、`HOME` 指到临时目录）→ 配假模型与供应商 → 起 Chromium → 逐项 `check(名称, 条件, 详情)` → 清理并以退出码报告。几条通用规则：

- **让 Server 写画布（`.canvas/`）或应用的脚本，工作目录若在本仓库内（如 `tmp/` 下）会把本仓库提交掉**：画布每次写入都 `git -C .canvas add -A && commit`，`.canvas/.git` 不在时 git 一路向上找到本仓库，整个工作区（含没提交的改动）被提交进当前分支（2026-11-25 一次跑出 29 个提交）。给 Server 进程设 `GIT_CEILING_DIRECTORIES=<仓库根>`；清理只清内容、保留 `.canvas/.git`（Server 里的画布对象缓存了「仓库已就绪」，整个删掉不会重建）；跑完 `git log -1` 核对。
- **给 Server 的 `HOME` 指向临时目录**：不然供应商注册失败时会悄悄用上真实 `~/.pi` 里的默认模型，现象是「假模型没被调用、回复来自别处」。
- **探针里的 `POST` 没有 body 时要传 `{}`**：带 `content-type: application/json` 而没有 body，Fastify 回 400 `FST_ERR_CTP_EMPTY_JSON_BODY`（前端 `request()` 无 body 时不带该头，所以界面没事）。
- **假模型**：剧本是数组，每个元素是一轮回答；`requests` 里带着每次请求体（`body.messages`、`body.tools`），可以断言系统消息、尾部通知、工具声明。建会话要用 `reasoning: true, levels: ["off", "low", "high"]` 的供应商载荷（`levels: ["off"]` 会被 400 `invalid_models`，没有默认模型时消息发不出去，模型一个请求都收不到）。`aux` 选项让不带工具的辅助调用回自定义内容，消息内容是分段数组，取文字要拼 `text` 字段；**设辅助模型要用 `POST /providers` 返回的供应商 id，不是 slug**。
- **让 agent `browser_open server:端口` 之前，剧本里要先有一步 `bash` 打印这个端口**（`echo "ready on http://localhost:PORT/"`），否则会卡在「允许 agent 访问这个服务？」的审批卡片上。
- **默认「规则」档下 bash 要审批**：脚本里先 `PUT /defaults {permissionTier:"full"}`，或在界面里处理审批卡片。
- **从工具结果里取元素编号要认两种写法**：页面内容走机械层时是 `button "名" [ref=e12]`，走意图路径展开后是 `e12 button "名"`；只认一种，换了路径整条剧本就落空。
- **需要令牌的场景**（Cookie 闸门、设备令牌）起 Server 时要配令牌；用 `addInitScript` 把令牌放进 `sessionStorage`（键 `yuanshu.token`）让界面登录并落会话 Cookie。
- **iframe 里的东西**要经 `elementHandle().contentFrame()` 取 frame 再 `evaluate`；iframe 盒子的像素比对用元素截图，在两种状态下 `Buffer.equals`。
- **后台任务相关**：对话窗格较窄时右栏收成竖排标签，要先 hover `[data-rail="job"]`；任务标签与对话标签同窗格，看对话流里的字要先点回对话标签。
- **弹窗 / 浮层的 Esc 监听与「打开时清空输入」都在渲染后的 effect 里**：元素一出现就按 Esc、或马上打字，会落空，或把新字接在旧内容后面；先等一小会，或等输入框清空再操作。
- **画面里的键盘输入**要落在可编辑元素上（浏览器标签用一个看不见的 `textarea`）；验收用 CDP 的 `Input.imeSetComposition` + `Input.insertText` 模拟组词与上屏。
- **进程内脚本**（`verify-browser.mjs`、`verify-browser-tools.mjs` 这类不起 Server 的）手工装配 `BrowserService` 与 `browserTools`：`BrowserToolsDeps` 加了新字段要同步补进这些脚本。
| 布局快捷键与窗口条（Alt+方向键换窗格、Alt+W 关标签、Ctrl+1…9 切窗口、Alt+1…9 切标签、Alt+` 来回、Alt+[ ] 上一个 / 下一个；窗口条双击 / 右键 / F2 改名、Esc 取消、刷新后还在；设置 · 快捷键页录键、冲突、保存到 Server、另一个浏览器里同样生效、全部恢复默认、页面能滚到底；焦点在对话输入框 / 终端 / CodeMirror 里的表现：终端收不到按键、CodeMirror 里也能用 Alt+方向键离开；换到的窗格里光标直接落在输入上（对话输入框、终端、编辑器正文末尾；没有输入的标签落在页签按钮上）；设置页盖着、菜单开着时不响应；真 PTY，终端里用 `cat -v` 看有没有收到 `^[[1;3C`，Alt+Q 当对照） | `keys` |
- **镜像相关**（`verify-browser-mirror.mjs`）：故意不给浏览器、镜像指向没人监听的端口，靠引擎的下载失败原因核对「下载源」；**别触发到官方源的下载**（连得上就是下 200MB），清空镜像后不再 `ensure`。
- **接线类缺陷**（把依赖传下去、`listen` 之后才知道的值）单测与突变都测不出，只有这类真 Server 脚本测得出：委派他人实施服务端改动后，验收时要问「哪一步是接线、什么测它」。
- 新页面照 `verify-variables` / `verify-studio` / `verify-remote` 加一份，并归进 `scripts/check.sh` 的某个阶段（`verify_scripts` 里按领域选一个；漏接自检会失败）。
