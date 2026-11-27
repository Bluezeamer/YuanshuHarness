# 内部应用

Author: bluezeamer
Status: 已实现（`static` 与 `dynamic`，清单化重做，2026-11-22；§8 从 git 仓库安装与更新，2026-11-25）；与代码不符时以代码为准，并改本文
Date: 2026-11-20
Verified: 2026-11-22（对着代码核对：`packages/server/src/apps/`、`session/app-tools.ts`、`api/apps.ts`、`forward/listener.ts`、`env/ys-map.ts`、`permission/ys-gate.ts`、`schedule/{service,run-script,run-session}.ts`；前端 `features/apps/library/`、`features/workspace/tabs/app/`、`mobile/pages/AppsPage.tsx`；真机脚本 `scripts/verify-app-lifecycle.mjs`）

回答一个问题：对话里做出来的一个小东西（私人资讯页、看板、小工具），怎么变成一个**长期存在、可以反复调整、全天候可用、将来还能分享**的东西。定时任务（怎么周期性地更新它）见 [`schedule.md`](schedule.md)；把端口交给用户浏览器的机制见 [`forward.md`](forward.md)；术语「工作区」见 [`workspace.md`](workspace.md)。

## 1. 定位与原则

- **应用是一等公民**：有自己的记录、生命周期（创建、调整、暂停、删除）和管理界面，独立于会话、工作区与定时任务。它是本项目「中心持有、持久运行、按需组装」的落点：从一个需求开始，由 agent 做出来，再通过对话反复澄清、调整，长成用户要的样子。
- **私人定制，默认不对外**：应用只通过 Server 的转发端口访问，与转发共用同一道门（Server 的会话 Cookie，见 `forward.md` §3），没有任何公开地址。
- **Server 持有，Server 运行**：升格为应用的东西，源码、数据、进程一律在 Server 上。开发与调试的临时服务可以在任何主机上，但那只是草稿，不是应用。理由：远程持有会遇到主机关机、网络不通、连不上；应用隐含的需求就是稳定持久；不依赖「local」也能成立（Server 单独部署在容器里，agent 只经 ssh 干活，应用照样跑）；整个系统只剩 Server 一个要保证稳定的点。
- **Server 只管三件事，像 MCP 一样**：构建能跑、命令能起来、入口端口健康能连上并转发。不识别语言和框架，不关心后端内部怎么实现。其余（怎么装依赖、怎么编译、用什么框架）是应用自己在 `app.yaml` 里声明的命令。
- **应用 = 被 git 跟踪的源码树**：登记、安装、分享拷贝的都是这棵树；依赖与构建产物一律在 Server 上就地重建，从不跨机器搬运。所以安装更像 fork，不像引用。哪些文件算「树」由一个机制决定（§2「文件集」）。
- **一个应用只有一个入口端口**：HTTP（含 WebSocket / SSE 升级）。清单里没有端口字段，Server 永远分配并注入 `$PORT`。看起来要多个端口（前端开发服务器加 API）的，让一个程序统一对外：自己托管构建好的前端，或在程序内部转发。
- **是否升格是用户的决定**：agent 可以提示，也可以申请，但创建与登记要经用户批准（§3）。临时服务照旧由后台任务与浏览器工具承担，不登记、不持久。
- **声明与自述分开**：`app.yaml` 是唯一被 Server 解析的清单；`APP.md` 是技能式的自述，任何一个会话读完它的索引就能接手调整，不依赖原来那场对话（§2）。两者解耦，才能把清单做成可分享的标准件，又不让所有东西堆进一个文件。
- **和定时任务是两个独立的原语**：应用没有任务也成立（固定内容的小工具），任务没有应用也成立（纯脚本）；唯一的连线是任务可以「挂在某个应用上」（`schedule.md` §2）。

**两条独立的轴**（别混）：

| 轴 | 取值 |
|---|---|
| 怎么对外提供 | `static`：Server 直接托管一个目录里的文件，页面在用户浏览器里运行，没有自己的后台程序。`dynamic`：应用自带后台程序，由 Server 保活并转发 |
| 数据谁产出 | 没人（内容固定）、脚本任务（不碰模型，如拉订阅源写文件）、agent 任务（唤起模型，如调研汇总）、应用自己的进程 |

RSS 聚合 = `static` + 脚本任务；语义调研 = `static` + agent 任务；固定内容的小工具 = `static` 且无任务；要在服务端存状态或自己取数据的 = `dynamic`。`static` 的局限：页面不能往服务端写，已读、收藏这类交互状态只能存在浏览器本地，换设备就没了。

## 2. 目录、清单与 APP.md

应用的家是 ysHome 下的 `apps/<名>/`（缺省 `~/.ys/apps/<名>/`，两个根的划分见 [`ys-home.md`](ys-home.md) §2；整个目录拷走就是备份与迁移）。库里只有登记（`apps` 表：名字、类型、转发端口、是否启用、来源、创建时间），内容与自述都在目录里：

```text
apps/<名>/
  APP.md       自述：前置信息只有 name 与 description，正文是索引
  app.yaml     清单：唯一被 Server 解析的文件
  .gitignore   必需；agent 写，把构建产物、缓存、本地配置与一切私密内容挡在应用之外
  docs/        建议的渐进式说明（结构、数据契约、已做的决定…）；Server 不解析
  public/      static 应用的页面（或 static.output 指定的目录；有构建时是构建产物）
  data/        运行时数据：不进 git、登记时不带过去；static 下 /data/* 只读托管，dynamic 的 $APP_DATA
               日志也在这里：.build.log（最近一次构建）、.run.log（dynamic 进程）、.build.json（上次成功构建的源码指纹）
```

整个目录是一个 git 仓库（`apps/repo.ts`）。登记或创建时有第一个提交；agent 经 `ys` 改了应用里的文件，去抖 3 秒后提交，提交信息带来源（agent 的会话、用户、外部、回退，格式同画布仓库的 `canvas/git.ts`）；`.git` 对 agent 不可见，它不自己跑 git。用户在界面里看历史并回退，回退本身记成一次新提交，历史不改写。

**名字**与技能同一套规则（`skills.md` §1：`^[a-z0-9]([a-z0-9]|-(?=[a-z0-9])){0,63}$`），重名拒绝。

### app.yaml

Server 只读这个（`apps/manifest.ts`，每次按文件重读，库里不另存一份）：

```yaml
type: dynamic                 # static | dynamic（必填）
build:                        # 可选，两种类型都可有；在应用目录里经 sh -c 执行
  command: npm ci --omit=dev && npm run build
static:                       # 只在 type: static 时允许
  output: ./dist              # 缺省 public；相对应用目录的子目录
dynamic:                      # 只在 type: dynamic 时允许，且必填
  start: node server.js       # 一整条字符串，经 sh -c 执行；监听 127.0.0.1:$PORT
  cwd: src                    # 可选，相对应用目录
  env:                        # 可选
    - { name: NEWS_API_KEY, secret: news-api-key, description: 新闻接口密钥 }
    - { name: LOG_LEVEL, value: info }
health:                       # 只在 type: dynamic 时允许，可选
  path: /health               # 缺省：只检查 $PORT 能连上（TCP）
  timeout: 15s                # 启动后等就绪的时间；缺省 30s；1 秒到 10 分钟；写 15s / 2m / 纯数字（秒）
```

- **拼错的键、放错位置的键一律给问题**（英文一句话，指出键名）：agent 手写这个文件，不能悄悄忽略。解析错误是 `app.yaml cannot be parsed: …`。
- `env` 的值是明文或密码库引用（`secret`），复用 `store/mcp.ts` 的 `McpEntry` 与校验（引用的条目没了，这次启动记一次失败）；`description` 只给人看（以后分享时说明变量用途），Server 不用。
- `static.output` 与 `dynamic.cwd` 是相对路径，归一化、不含 `..`；`output` 不许是 `.`、`data`、`.git`。`health.path` 以 `/` 开头、不含空白。
- **没有 `port` 字段**，也没有 `command` + `args` 的形状：启动命令是一整条 shell 字符串，管道、`&&`、`exec` 都能写。

### APP.md

前置信息只有 `name`（必须等于目录名）与 `description`（≤ 500 字符，每次按文件重读）；多余的键忽略。**正文是索引，不是全部**：写做什么、给谁用、一句话讲怎么搭的，再把各个主题链到 `docs/` 下的文件（结构、**数据契约**——`data/` 里每个文件的格式、谁写入、多久一次，后来的会话最需要它——、已做的决定、怎么验证），按需展开，即技能的渐进式披露。任务的清单与提示词不写在这里（任务存库，`schedule.md` §2），只写意图与格式。细则在内置技能 `yuanshu-apps` 的 `references/app-md.md`。

**类型跟着 `app.yaml`**：`type` 是唯一真源，库里的 `kind` 只是登记时的缓存。agent 经 `ys` 改了应用里的文件后（`AppService.touched`），或读详情时发现对不上，`AppService.reconcile` 让登记跟上：`static` → `dynamic` 先让程序可以被启动，`dynamic` → `static` 停进程；转发端口与监听不换，处理器每个请求现看类型（`handlersOf`）。换不了的（改成 `static` 但没有页面、这台 Server 不跑 `dynamic` 应用）原样留着，详情里的「问题」写明原因，修好后下一次写入或读取再对账。Server 启动时（`restore`）也先对账再监听。所以改类型不需要删了重来。

**会话怎么知道有哪些应用**：应用清单（名字加一句描述）是提示词里内置的「应用」段，进状态映射 `prompt` 槽的 `prompt.apps` 一栏（`session/apps-section.ts`，池里的 `withApps` 追加；`prompt-delivery.md` §3.3），所有会话都有；没有应用时不写这一段。新增、改描述、删除时文本变化，由下一次运行前的比较发出一条状态通知，不改前缀。描述按 `APP.md` 的修改时间与大小缓存。要接手哪个，就去读它的 `APP.md`。

### 文件集：哪些文件算应用

「应用 = 被 git 跟踪的源码树」要有一个说得清的边界，边界只有一个机制（`apps/fileset.ts`）：**应用根目录的 `.gitignore`（必需，agent 写）∪ Server 固定排除**。固定排除是 `/data/`（根锚定，`src/data/` 是合法源码）、`node_modules/`、`.venv/`、`__pycache__/`、`.env`、`.env.*`（`.env.example` 例外），写进应用仓库的 `.git/info/exclude`（`AppRepo.writeExclude`）；有 `build` 的 `static` 应用，输出目录也在这里排除（它是构建产物）。同一个文件集同时决定：

1. **登记时从草稿拷什么**（`transfer` 的 `skip` 谓词，与批准卡片上的计数用同一个 `FileSet`，所见即所拷）；
2. **进不进应用的 git 历史**；
3. **算不算「源码变了」**（§7 的源码指纹：文件集内、除 `docs/` 与 `APP.md` 之外所有文件的路径、大小、修改时间的哈希）。

只读根目录的 `.gitignore`，嵌套的不支持。`.git` 恒排除（草稿本身是 git 仓库很常见，应用有自己的仓库，不报错、直接跳过）；被排除的符号链接不算问题，没被排除的仍然拒绝。`app.yaml` 与 `APP.md` 被排除时登记失败。`data/` 不随登记带过去；要带一部分运行时数据，登记之后 agent 用 `transfer_files` 搬到 `ys:/apps/<名>/data/`。

**`.gitignore` 是必需的**，缺了登记失败（`The draft has no .gitignore…`，空文件也行，它表示「我检查过」）。这是把私密信息挡在外面的唯一一道闸：没被排除的东西会被拷到 Server、进历史，将来分享时也会带出去。skill 要求 agent 有意识地隔离凭据（走 `secret`，不进文件）、本地配置与下载的数据。

## 3. 创建：两个入口，一个核心

对话里做出来的东西，常常到某个节点才发现「这类需求适合做成应用」，所以升格要容得下**中途发生**——这是 `app_register`（从已有目录登记）的场景；也要有「一开始就想做应用」的场景——`app_create`（在 Server 上直接生成骨架就地开发）。两者共存，共用同一个登记核心（`AppService.install`：检查重名与目录占用 → 落到 staging → 填内容 → 原子换位 → `AppRepo.init` 与第一次提交 → 分配转发端口 → 落库）。

1. **提议**：agent 发现适合升格时在对话里说出来，由用户决定；用户直接说「做成应用」效果相同。agent 不能自己创建或登记。
2. **起草**：agent 先讲清三件事——做什么、`static` 还是 `dynamic`、数据从哪来（任务写，还是应用自己取）。
3. **整理与自述**：写 `app.yaml`、`APP.md`、`.gitignore`；页面放输出目录，数据只读 `data/` 下的文件，**不写死绝对路径与主机**；依赖自包含，`dynamic` 的依赖写进 `build.command` 里装；凭据走隐私变量。
4. **试看**：用 agent 浏览器打开草稿页面自己看一遍。
5. **登记或创建**：弹出审批卡片；批准后 Server 才动手。

**`app_register { host?, path }`**（框架工具，自动化组，见 `schedule.md` §6；`apps/tools.ts`，会话里的接线在 `session/app-tools.ts`）：从已有目录登记，**声明从目录里读**（`app.yaml`、`APP.md`、`.gitignore`），不再有 `name` / `description` / `kind` 参数。`host` 的写法同文件工具，缺省是当前目录；`path` 是含 `APP.md` 的那个目录。

- **审批卡片**写明：名称、描述、类型、构建与启动命令（`dynamic` 另说明它们以 Server 的用户身份在这台机器上执行，与 Server 本机的 `bash` 同级信任）、草稿位置、文件数与总大小、不会带过去的顶层条目（最多 12 个，超出写总数）、「登记后会在转发端口上提供，任何能登录这台 Server 的人都能访问」。这次批准就是转发所需要的那次「用户动作」：agent 自己仍然开不了任何转发。完全允许档或工具规则放行时不问；**无人值守的会话（定时运行、子代理）工具集里不提供**。拒绝与没人答复都不动任何东西。登记与拒绝都写审计。
- **Server 动手**：先检查（`apps/stage.ts`，不写任何东西，批准卡片也先走这一步再问人）：两个声明文件合法、`.gitignore` 存在、`app.yaml` / `APP.md` 没被排除、`static` 无构建时要有 `<output>/index.html`、符号链接、条目数与总大小（默认 100 MB，只计文件集内的）、名字没被占用（409 `app_exists`）；再复制进 `apps/.staging-<随机>/`（跨主机复用传输机制，`transfer_files` 同一条链路）→ 原子换位到 `apps/<名>/` → `git init` 并第一次提交 → 分配转发端口并开监听 → 落库。任一步失败回滚，什么都不留；创建之间串行（同名、抢端口的两个会话，后到的看到先到的结果）。Server 启动时清掉遗留的 `.staging-*`。
- **登记之后**：草稿留在原处当草稿，之后一律以 Server 上这份为准；登记它的会话自动获得「修改该应用」的授权（§4）。构建与启动在后台进行，工具等一个有限的时间（90 秒）把**首次结论**一起返回：成功给入口，失败给失败的阶段与日志尾部，没等完就说「还在进行」。**首次构建或启动失败不删应用**，它留在那里等 agent 修好重来。

**`app_create { name, description, type }`**：不从目录来，由 Server 在 `apps/<名>/` 里生成骨架（`apps/skeleton.ts`：`APP.md`、`app.yaml`、`.gitignore`，`static` 另有 `public/index.html` 占位页），agent 之后就地在 `ys:/apps/<名>/` 开发。**`dynamic` 的空壳 `enabled=false`**：还没有程序，否则没写完就崩溃重启并推送「应用已停止」；agent 写好程序、在 `app.yaml` 声明 `build` 与 `start` 后调 `app_restart` 才启动。`static` 创建后立即可访问占位页。批准卡片写明名称、描述、类型，是空壳，之后 agent 会在应用目录里写代码。

两者创建的会话都获得「修改该应用」的授权。**标准打法的载体**：内置技能 **`yuanshu-apps`**（随包发布、只读、缺省全局生效，`ys-home.md` §7；正文是创建的选择与步骤、`.gitignore` 的要求，`app.yaml` 的键、`APP.md` 的写法与 `dynamic` 应用的写法放在 `references/` 里按需展开）。工具描述只写参数与「先读 `yuanshu-apps`」。

## 4. 接手权限

应用目录经虚拟主机 `ys` 的 `/apps/` 暴露给文件工具（`ys-home.md` §3，同一个 `ys`，不另设主机）：`ys:/apps/` 列出已登记的应用（本身不可写，也不能经文件工具删应用），`ys:/apps/<名>/…` 对应 `~/.ys/apps/<名>/…`（`.git` 不可见）。**不另做 app_read / app_edit 工具**，读写走现有的 `read` / `edit` / `write` / `grep`。

| 动作 | 规则 |
|---|---|
| 读 | 所有会话放行，不弹窗 |
| 写（`APP.md`、`app.yaml`、页面、源码、`data/`） | 需要授权「本会话修改应用 X」（`env/ys-map.ts` 的 `app:<名>`，按应用分别授权）：弹一次审批，卡片写明授权也包括改 `app.yaml` 里会在这台机器上执行的构建与启动命令；批准后本会话内记住（记在会话状态里）；没登记过的名字直接拒绝；无人值守的会话没有授权就拒绝 |
| 授权的另外三个来源 | 创建或登记它的会话；界面上的「用会话调整」新建的会话（`POST /apps/:名/grant`）；挂在这个应用上的会话任务的每次运行（创建任务时已由用户批准） |
| `ys:/apps/<名>/.status.json` | 合成的只读文件（不在磁盘上，也不进 git，每次读时现算），内容是状态（§7）；写被拒并给出原因 |

这就是「用户可以在不同会话里接手调整已有应用」的全部机制：应用是自我解释的，权限是按应用授权的，与原始会话无关。授权后每次写入都会让服务按来源会话去抖提交（§2）。**改了文件不会自动重建重启**：agent 调 `app_restart { name }`（§7；不单独审批，因为它只重跑创建时已批准的命令，并且要求本会话已有这个应用的写授权，没有就回说明让它先写一个文件或请用户在应用页里重启）。

## 5. static 应用怎么托管

- **目标是目录，不是 TCP**：转发出口的监听与闸门（只认会话 Cookie）原样沿用，目标从「环境里的一个端口」换成「应用目录」。监听件在 `forward/listener.ts`（`createListen`、`listenFree`，转发与应用共用，`forward.md` §3），静态处理在 `apps/static-handler.ts`。
- **端口**：取自转发端口段（`YUANSHU_FORWARD_PORTS`），从段首起找最小的、不被转发或别的应用占用、不是 Server 自己的、且真的能监听的端口，写进应用记录；重启后 `AppService.restore()` 在同一个端口上重新监听，书签不失效。端口被别的进程占着时记录保留、不监听，界面写「地址没有启用」。段用完登记失败（409 `range_exhausted`）。
- **路径映射**：只接 `GET` / `HEAD`（别的方法 405）；`/data/*` 映射到应用的 `data/`（只读），其余映射到 `app.yaml` 的 `static.output`（缺省 `public/`），缺省文档 `index.html`，目录请求不带斜杠时 301 补上；不做单页应用回落。输出目录里不要放名为 `data` 的目录，重名时以数据目录为准。符号链接解析到目录之外一律当不存在。
- **缓存**：`data/` 与输出目录都用 `no-cache`（弱 `ETag` 加 `Last-Modified` 重验证，支持单段 `Range`）：应用正在被反复调整，数据每天变。
- **内嵌**：不发 `X-Frame-Options`，`Content-Security-Policy: frame-ancestors` 限定为「访问 Server 用的同一个主机名（取请求的 `Host`，去掉端口）、任意端口」，见 §6。
- **`dynamic` 应用**走同一个监听，请求经 `ForwardHandler` 连到 `127.0.0.1:$PORT`（`envId` 是本机），进程在启动中回 503「应用正在启动」（`Retry-After: 2`），没在运行回 503「应用没有在运行」，构建中也有对应文案，WebSocket 同样；见 §7。

## 6. 界面

**页面框架**：「应用」入口在左轨底部、与「设置」并列（路由 `/apps/<页>`；服务端的前端路由回退要列上 `/apps`），不放进设置（这是日常使用与管理，不是设置）。它是**浮在工作区上的窗口**（`features/apps/AppsWindow.tsx`，`Modal` 放大到约 1040×720，不占满整屏）：只是快速浏览与管理的入口，背后的工作区还在；右上角、Esc、点遮罩关闭回到 `/`，有未保存的修改时先问；地址照旧，刷新还在原处。两个分区在窗头上用分段控件切换：**应用**（`/apps/apps`，进入时的默认页）、**定时任务**（`/apps/tasks`，任务页见 `schedule.md` §7）；内容的骨架沿用设置页的标准件：主从列表、详情头、悬停详情、二次确认按钮。应用的设置都在 `app.yaml` 与 `APP.md` 里由 agent 改，所以这里没有草稿与保存条。

**状态怎么显示**：服务端把构建、进程、健康汇成一个阶段 `AppStatus.phase`（§7），界面只翻译，不自己推断：`building` 构建中、`ready` 在线（static）、`missing` 还没有页面（static）、`stopped` 已停止、`starting` 启动中、`healthy` 运行中、`unhealthy` 运行中但健康检查失败、`backoff` 重启中、`gave-up` 反复失败已停止；构建失败但旧版本还在跑时阶段照旧，另标「最近一次构建失败，运行的是旧版本」。有未应用的改动（`pending`）时详情里提示「源码或清单改了，还没应用」，用「重启」应用它。

**应用页**（`features/apps/library/`）：

- 左列表：名称、描述、一枚状态点；筛选搜索同其他列表；悬停卡片写类型、登记时间与来源；行菜单有「在新窗口打开」与「在工作区里打开」。**没有「新建」**：创建只经 agent 的 `app_register` / `app_create`；列表底部（与空状态里）有「从仓库安装」（§8，`InstallDialog`：填地址与可选的分支 / 标签 → 检查 → 预览写明类型、来源提交、构建与启动命令、环境变量名、文件数与大小以及会以 Server 的用户身份执行的说明 → 安装；检查失败留在第一步，预览之后来源有了新提交就拒绝并要求重新检查）。
- 右详情：头写类型与来源，右侧是状态、「在新窗口打开」、「在工作区里打开」和「⋯」菜单（回到创建它的对话——仅 agent 创建的、用会话调整、删除应用）。页签：
  - **概览**：`APP.md` 的描述与正文（只读渲染；渲染器按需加载）；`APP.md` 或 `app.yaml` 读不了或与登记不一致时顶上写一条问题。**从仓库装来的应用最上面多一行「来源」**（`SourcePane`）：仓库、分支（固定在标签的写「固定版本」）、当前提交；打开时静默检查一次更新（Server 取回上游，5 分钟内沿用上次的结论），有新提交时给「更新…」（弹窗列出新提交、命令的变化与本机修改会被合并的说明，确认的是检查时看到的提交号）与「让 agent 更新」，没有就给「检查更新」；合并停在冲突上时给提示、「让 agent 处理」与「放弃更新」（要点两下）。两个「让 agent」都是新建会话、先领授权、再放进开场草稿，与「用会话调整」同一条路（`AppsActions.adjustApp(app, draft)`）。
  - **运行**（`dynamic`，或 `static` 带构建）：阶段与最近一次失败的原因、构建状态（时间、失败原因）、健康检查（路径、最近探测、失败原因）、日志（运行日志与构建日志切换，每 3 秒刷新）、启动 / 停止 / 重启（`static` 带构建的没有进程，只有「构建」按钮，它走重启接口触发重新构建：源码指纹没变就不真构建）。停止的应用 Server 重启后也不会自己拉起（`enabled` 落库）。
  - **任务**：挂在这个应用上的任务（点击跳到任务页签并选中它）。
  - **历史**：`git` 记录，可回退到某一版（二次确认）。
  - **访问**：地址（访问 Server 用的主机名加转发端口）、复制与新窗口打开、端口段的提示；控制台是 https 访问时转发端口不能用，写明原因（`forward.md` §4）。
- 删除：二次确认；挂着任务时同一个弹窗里要选「取消挂靠并暂停」或「一并删除」（接口是 `DELETE /apps/:名?tasks=delete|detach`，挂着任务又没说怎么处理就回 409 `app_has_tasks` 并列出任务名；`schedule.md` §2）。删除会停进程与监听、取消在飞的构建，连目录（含 `data/` 与历史）一起删。agent 也能删：工具 `app_delete { name, tasks? }`（自动化组，要用户批准，卡片写明连目录、数据与历史一起删、不可恢复，以及挂着的任务怎么处理；挂着任务又没带 `tasks` 时不打扰用户，直接把任务名回给模型让它选；无人值守的会话不提供）。界面与工具共用 `apps/remove.ts` 的 `removeApp`。
- 「用会话调整」：在当前工作区里新建一个会话，先领到修改该应用的授权，再把开场草稿（指向它的 `APP.md`）放进输入框；没有工作区时提示先建一个。

**`app` 工作区标签页**（`features/workspace/tabs/app/`）：标签类型 `app`（`model/tabKinds.ts` 里 `host: none`，绑定应用名，不能从「+」新建，只从应用页的「在工作区里打开」进；已有这个应用的标签就切过去，没有就在焦点窗格右侧新开一格，让它和对话并排）。内容是该应用转发地址的嵌入页：左边对 agent 说「标题字大一点」，右边直接看到变化。每 3 秒读一次应用详情的内容指纹（`rev`：`APP.md`、输出目录、`data/` 里最新的修改时间与条目数），`static` 应用变了就自动重新载入；应用被删了标签留着、提示可以关。顶部一行：名称、状态、刷新、「在新窗口打开」。**切标签保活**（`TAB_KINDS.app.keepAlive`，`layout.md` §3）：同窗格切走只是藏起来，iframe 不重新载入，页面里的状态（输入框里的字、滚动、播放进度）原样都在；藏着时不轮询应用详情（`useApp` 只在 `active` 时轮询）；拆分窗格、切窗口、刷新仍会重新载入。

- **允许内嵌**（`forward.md` §6 的例外）：应用页面在自己的源（独立端口、根路径）下，不是 `srcdoc`，所以页面里的相对链接与站内跳转和在新窗口里一样正常；它与 Server 界面跨源，碰不到界面的 DOM，也读不到 `HttpOnly` 的会话 Cookie。因此嵌入不加额外限制（不设 `sandbox`），也不改应用的响应头；`static` 应用只发 `frame-ancestors`，限定为访问 Server 用的同一个主机名（任意端口），防第三方站点嵌入它。`dynamic` 应用自己设了 `X-Frame-Options` / CSP 而挡住内嵌时页面会是空白，标签顶栏对 `dynamic` 应用常驻一句「页面空白？该应用可能不允许内嵌，请在新窗口打开」（探测不到被挡）。

**入口上的小点**：左轨「应用」入口在有失败或被拒动作的运行、而用户还没看过时亮一枚被动的点（「看过」= 打开了任务页签，记在浏览器本地）。不推送、不弹提示。

**手机**（`/m/`）：任务视图见 `schedule.md` §7 与 `mobile.md`；应用是 `/m/apps`（入口是列表顶栏的图标）：列出应用与状态，点一行在新窗口打开应用（不嵌进标签页，手机上没有应用标签）。创建、调整、历史、启停与删除只在桌面。

## 7. dynamic 应用与「应用」这个动作

Server 把 `app.yaml` 里的命令当不透明的黑盒；进程层是 `apps/process.ts` 的 `ProcessSupervisor`，不认识「应用」，只管给定规格的进程。应用层（`AppService`）把构建、监督器、健康监视串起来，对外只有一个动作：**apply**。

### apply：构建 → 启动 → 等就绪 → 给结论

`AppService.apply(name, { enable?, force? })` 是创建、启动、重启、Server 启动恢复共用的唯一入口（同一应用已有在飞的 apply 时返回同一个 promise，不排第二个）：

1. 读 `app.yaml`，有问题 → 结论 `failed/manifest`。
2. 有 `build`：算**源码指纹**（§2），与 `data/.build.json` 里上次成功构建的指纹一致就跳过构建，否则构建（`apps/build.ts` 的 `BuildRunner`：`sh -c`、`detached`、全局一次只跑一个、15 分钟超时，日志覆盖写 `data/.build.log`）。构建的环境只有基础白名单与 `APP_DATA`，**不带**应用的 `env` 与密码库变量。**构建失败不停任何东西**：旧进程继续跑，旧页面继续在，结论 `failed/build` 带日志尾部。
3. `static`：`<output>/index.html` 在 → `ok`，不在 → `failed/output`。
4. `dynamic`：（`force` 则重启）启动进程，等就绪（`starting` → `running`），`running` → `ok`，其余 → `failed/start`（带最近一次失败原因与进程日志尾部）。空壳或被停止的（`enabled=false`）不启动。
5. 等待有预算（`applyWithin`）：预算用完返回 `unfinished`，apply 本身继续跑，之后读状态。

触发点：`app_register` 与 `app_restart`（agent，同步等并返回结论：`ok` 给入口、`failed` 给阶段与日志尾部、`unfinished` 说还在进行；等 120 秒）；应用页的启动 / 重启（接口等 3 秒，失败回 409 `app_failed`）；Server 启动（`restore` 把启用的 dynamic 与有构建且指纹变了的 static 依次排进后台，不阻塞启动）。改了文件**不会**自动应用。agent 要在写完文件之后的下一步再调 `app_restart`，不能和写文件放在同一批并行的工具调用里（同一轮的工具并行执行，会读到旧文件；工具描述与 skill 都写明了）。

### 进程、就绪与健康

- **注入**：`PORT`（应用只监听 `127.0.0.1:$PORT`，每次启动由系统分配一个空闲端口）、`APP_DATA`（数据目录），两者最后写入，应用的 `env` 改不了。基础环境用白名单（PATH、HOME、语言、时区、临时目录、代理与镜像变量），**不带** Server 的令牌与供应商密钥。对外的转发端口另开，重启后不变，经现有转发路径连到 `127.0.0.1:$PORT`（§5）。
- **就绪**：spawn 之后进入 `starting`，按 `health` 探测（有 `path` 就 `GET`，200–399 为通；没有就只连端口），通过才算 `running`，超时算一次启动失败；进程先退出、被停止都会中止探测。就绪之前页面回「应用正在启动」。
- **健康**：运行中每 30 秒探测一次（`apps/health.ts` 的 `HealthMonitor`，连续两次失败才记 `failing`），应用刚就绪时 `apply` 会立刻探一轮（`kick`），不必等下一个周期才有结论；**只改显示、不重启任何东西**：`unhealthy` 出现在界面与状态文件里。
- **保活**：独立的操作系统进程组（`detached`），崩溃不拖垮 Server；退出（或就绪超时）后按 1、2、4、8 秒…封顶 60 秒退避重启，运行满 60 秒再退出则连续失败数从头数；连续失败 5 次就放弃（状态 `gave-up`），并给所有已订阅的手机设备推一条 `app_stopped`（标题是应用名，正文是最近一次失败原因的第一行，`mobile.md` §9）；停止时对进程组发 SIGTERM，10 秒后 SIGKILL；启停落库（`enabled`）。同时「在跑」（启动中、运行中或退避中）的应用数上限 8，超了启动回 409 `too_many_apps`。
- **日志**：`<应用目录>/data/.run.log`，只留尾部（1 MB），随应用一起删；失败原因里附最后几行输出，起不来时带回 `ENOENT: command not found` 这类原因。
- **同生共死**：Server 重启或升级时应用一起重启，不做脱离 Server 的托管，代价是升级时应用中断几秒。
- **缺运行时 Server 不管**（沿用 MCP 的原则，`mcp.md` §11）：现在的 Docker 镜像只有 Node，所以约定 `dynamic` 应用用 Node；别的运行时由用户自己加进镜像，Server 不替它装。**依赖在 `build.command` 里装**（与 MCP 的 `npx` 同一个思路）：登记时依赖目录不会从草稿带过去（固定排除，§2），`build` 在 Server 上就地安装，不进 git；构建只在源码变了才重跑，没变的重启很快。装依赖会联网下载，地址用环境变量换镜像（`npm_config_registry` 等，白名单里的镜像变量会带给构建与进程）；构建失败时安装器的输出在 `data/.build.log` 里。
- **信任边界**：构建命令与应用进程在 Server 所在的机器上无人值守地跑 agent 写的代码，与 `server` 虚拟主机上的 `bash` 同级信任，由创建 / 登记时的审批把关（卡片列出命令）；之后 agent 改 `app.yaml` 的授权卡片也写明这一点。Docker 里以 `node` 用户运行。更强的隔离（单独的系统用户、沙箱、资源限额）是后续加固，想要容器隔离的人可以把 `docker run …` 写成启动命令；这里不假装已经隔离。
- **数据采集**：需要读远程主机的数据时，由定时任务里的 agent（它有主机工具与审批）采集后写进 `data/`；应用自己不连远端、也不拿 ssh 能力。

### 状态：一个结论、一个文件

`apps/status.ts` 的 `appStatusOf` 是状态汇总的唯一落点（纯函数）。`AppStatus` = `{ phase, build, health, entry, pending? }`：

- `phase`：`building` | `ready` | `missing`（static）| `stopped` | `starting` | `healthy` | `unhealthy` | `backoff` | `gave-up`（dynamic）。构建中永远是 `building`；构建失败但旧版本还在跑（或旧页面还在）时仍按运行情况给，失败只在 `build.state`。
- `build`：`{ state: none | idle | building | ok | failed, at, error }`（`none` = 清单没有 build，`idle` = 有 build 但还没跑过）。
- `health`（仅 dynamic）：`{ path, state: unknown | ok | failing, checkedAt, error }`。
- `entry`：dynamic 在启动中或运行中时是 `http://127.0.0.1:<port>`，给 agent 浏览器用（`browser_open` 以 `host="server"` 加这个端口）。
- `pending`（只在详情与状态文件里算，列表不遍历目录）：已启用，且当前源码指纹不等于上次成功应用时的指纹，或从没成功应用过。

REST 的应用对象带 `status`；`GET /apps/:名/log?source=run|build` 读两份日志。agent 读 `ys:/apps/<名>/.status.json`（合成只读文件，`AppService.statusJson`）：`{ name, type, enabled, problem, phase, build, health, entry, pending, run, logs, updatedAt }`，`run` 是进程状态，`logs` 指两份日志的相对路径。工具 `app_restart` 的结论文字由 `verdictText` 生成，成功时再附一行冒烟信号（`AppService.peek`：static 读页面标题，dynamic 对 `/` 发一次 GET，只告诉 agent「有答复、标题是什么」，不替代它自己用浏览器看）。

## 8. 分享与安装（git 来源）

状态：已实现（`apps/source.ts`、`apps/share.ts`、`AppService` 的 `previewInstall` / `installFromSource` / `checkUpdate` / `update` / `finishUpdate` / `abortUpdate`，工具 `app_install` / `app_update`，应用页的安装与更新）。用户 2026-11-25 定的：第一批只做 git、安装前确认构建与启动命令（与 MCP 同一信任模型）、更新用拉新而且冲突交给 agent、界面按钮与让 agent 更新两个渠道、安装入口只放应用页；「来源不加字段」与冲突期间的约束是我的建议，用户没否决前按此做。清单可移植是前提：`app.yaml` 里没有端口与路径之类的机器相关项，依赖与构建产物不跨机器，`.gitignore` 管住私密信息，`secret` 只写名字、`description` 说明变量用途。

- **范围**：第一批只做 git 仓库的安装与更新。npm 包、私有仓库（带凭据或 ssh）、把自己的应用发布出去都不做。入口只有「应用」页的安装与 agent 的 `app_install`（agent 何时提议由它自己判断，工具本身要用户批准）；真有人外部分享了再看这条路好不好用。
- **来源写法**与 `skill_install` 同一套识别（`skills/source.ts` 的 `detectSource`）：`https://host/owner/repo`、`owner/repo`（补成 github.com）、`host/owner/repo@分支或标签`，一律走 https，**不许带用户名口令**（地址会存进仓库配置并显示在界面上）。应用是仓库根，不支持子目录。`ref` 省略 = 默认分支并跟踪它；写分支同理；写标签 = 固定在这个版本，不提供更新；不支持提交号。
- **安装 = clone**：应用目录就是这份克隆，`origin` 指向来源，历史是上游的历史加这台机器上的修改，所以安装更像 fork。克隆不拉子模块（上游的钩子 git 本来就不传）；之后的目录与登记过来的应用没有区别（同一个 `AppService.install` 核心：换位、端口、落库，不再 `init`）。
- **来源怎么记：不加字段。** 来源就是应用仓库里 git 自己记着的 `origin` 远端与跟踪分支，界面与状态文件读它（`AppView.source = { url, branch, commit }`，本机创建的没有 `origin`，为 null）。不写进 `app.yaml`：它是随应用被分享的文件，写进去的来源一转手就是错的；不进库：库里的 `origin` 说的是「谁在这台 Server 上建的它」，与「从哪来」是两件事，混在一起两边都说不清，而且加列要动三处迁移，git 已经有这个概念。
- **安装流程：预览 → 确认 → 安装**，确认的内容必须是真正会执行的内容：
  1. **预览**（`previewInstall`）：浅克隆到 `apps/.staging-*`，跑登记同一套检查（`inspectDraft`：两个声明文件、`.gitignore`、static 页面、符号链接、条目数与大小），另外三条——被 git 跟踪的文件不许落在文件集的排除范围里（`data/`、`.env`、`node_modules/` 等：否则绕过大小限制，还会把别人的数据与密钥当成这台机器的）、名字没被占用、`origin` 是 https。返回名称、描述、类型、构建命令、启动命令与目录、环境变量名（明文 / 密码库）、健康检查、来源、提交号、文件数与大小。用完即删。
  2. **确认**：界面弹窗与 agent 的批准卡片写同一份内容，并写明构建与启动命令会以 Server 的用户身份在这台机器上执行，与 MCP、dynamic 应用登记同一个信任模型；密码库引用的变量这台机器上不一定有，列名字，由用户自己补。
  3. **安装**（`installFromSource`）：全量克隆，`HEAD` 必须等于用户看过的提交号（上游期间动了就 409 `source_changed`，重新预览），按预览同一套检查再过一遍，然后走 `install` 核心；安装后后台首次 apply，与 `app_register` 一样等首次结论。装它的会话（或界面）获得修改该应用的授权。
- **更新 = 拉新（fetch + merge）**，而不是覆盖：
  - **检查**（`checkUpdate`，界面打开详情时调一次，另有「检查更新」按钮）：先把没提交的改动记成提交，`git fetch origin`，给出上游新提交（最多 50 条）、本地领先的提交数（用户与 agent 的修改）、变动文件数、清单里变了的命令（`build` / `start` / `cwd` / `env` / `health` 逐项旧 → 新，没变的不列）、是否在合并中与仍有冲突的文件。固定在标签的与本机创建的应用没有更新。
  - **更新**（`update`，带用户看过的上游提交号 `to`，与此刻上游尖端不符 409 `source_changed`）：`git merge`。无冲突：合并后把预览那套检查再过一遍（上游可能新加符号链接、改坏清单），不合格就回到合并前并报原因，合格则 apply（构建 + 重启）给结论；本地没有修改时就是快进。有冲突：合并停在半途，工作区里是带标记的文件。
  - **合并中的约束**（`.git/MERGE_HEAD` 存在即是）：自动提交暂停（否则会把冲突标记提交进去），回退与 `apply` 拒绝（`apply` 回 `failed/manifest`，说明有更新在等解决），**正在运行的程序不动**，状态里带 `update.merging` 与冲突文件。
  - **冲突交给 agent**：它经 `ys` 改文件消掉标记（它不自己跑 git），再调 `app_update` 的 `finish`：校验冲突文件里已无标记，提交合并，重过检查并 apply；或 `abort` 放弃，回到合并前，一切如旧。界面在合并中给出提示、「让 agent 处理」与「放弃更新」。
  - **两个渠道，同一台状态机**：界面「更新」（弹窗展示检查结果，确认后更新；遇冲突转「让 agent 处理」）；「让 agent 更新」（新建会话、先领授权、草稿让它读状态文件并调 `app_update`）。agent 也可以自己提出更新，`pull` 要用户批准，卡片内容与弹窗一致。
- **工具**（自动化组，无人值守不提供）：`app_install { source, ref? }`（批准）；`app_update { name, action: pull | finish | abort }`（`pull` 批准；`finish`、`abort` 只要求本会话已有该应用的写授权，不问）。
- **接口**：`POST /apps/install/preview`、`POST /apps/install`、`POST /apps/:名/update/check`、`POST /apps/:名/update`、`POST /apps/:名/update/abort`。安装与更新的确认都带提交号，服务端不留预览状态。
- **镜像与失败提示**：克隆与拉新都走本机的 git，所以镜像用 git 自己的 `url.<镜像>.insteadOf`（Server 用户的 gitconfig，或 `GIT_CONFIG_COUNT` 一组环境变量），不另设开关；失败时报出失败的地址、原因分类（连不上 / 不存在 / 超时），并写明这个办法。
- **前提**：Server 所在的机器要有 `git`（装包部署的机器有；Docker 镜像的第一个 `apt-get install` 里已加，`scripts/smoke-image.sh` 断言镜像里有它）。没有 `git` 时克隆失败，错误原样报出，不退化。
- **不做**：私有仓库、npm 来源、发布、子目录、更新的自动检查与推送、应用之间的依赖、更新时对新增 `secret` 变量的专门提示（预览里列名字而已）。

## 9. 未实现与未决

- **验收到什么程度**：server 与 web 的单测、集成测试（`apps/process-app.test.ts` 起真 node 进程经转发端口访问，覆盖构建、就绪、健康、重启）、真机脚本 `scripts/verify-app-lifecycle.mjs`（创建与登记、经 ys 改页面与历史、任务挂靠与 `APP_DATA`、应用页与应用标签、dynamic 的构建 / 启停 / 日志 / 健康、依赖目录不带过去而由构建装、换类型、删除的 409 与取消挂靠、agent 的 `app_delete`、`app_restart` 与状态文件），浮窗的版式与关闭行为在 `scripts/verify-apps.mjs`；**安装与更新**在 `scripts/verify-app-share.mjs`（20 项：界面安装的预览与确认、上游新提交的检查与更新、本机改过后停在冲突上与放弃、agent 的 `app_update` pull / finish 与 `app_install`、固定标签、预览之后上游又动了、同名 409；上游是本机 git 仓库，经 `GIT_CONFIG_*` 的 `url.<…>.insteadOf` 改写，所以镜像办法也验了）。**没有验过**：真实模型按 skill 创建应用、改完调 `app_restart` 的行为与质量，以及用 `app_install` / `app_update` 的行为（含冲突解决得好不好）；真实远端（https、慢网络与超时、托管站的 404 文案）与真实私有仓库（不支持）；安装与更新界面没有人手点过；`app_create` / `app_restart` 的批准卡片只有单测；dynamic 应用的崩溃重启与放弃只有单测（假时钟）覆盖，没有在真机上长时间跑过；`app_stopped` 推送只验到载荷与发送调用，没在真实设备上收过；agent 浏览器看 static 应用的转发页受会话 Cookie 门限制，只有 `peek` 的冒烟信号；手机的 `/m/apps` 只有组件测试。
- `static` 不做单页应用回落：靠前端路由深链接再刷新会得到 404；需要时在 `app.yaml` 里加一项开关，现在不做。
- 预览标签里 HTML 文件的「预览」态是 `srcdoc`（`files.md` §1），相对链接不可用，那是另一件事，不在本文范围。
- `dynamic` 应用的保活参数（5 次、60 秒、10 秒）、同时运行上限（8）与构建超时（15 分钟）是默认值，按实测再调。
- 只读根目录的 `.gitignore`；嵌套 `.gitignore` 不支持（约定，不是遗漏）。
- `dynamic` 应用被自己的响应头挡住内嵌时，标签页探测不到，只能常驻一句提示（§6）。
- 应用的回收站：删除即删除（目录与记录），误删无法找回；是否做回收站未定。
- 应用目录的备份：整个 `apps/` 拷走即可，Server 不提供导出界面。
- 「应用存储」（给 `static` 页面一个很小的服务端读写接口，解决已读、收藏跨设备同步）：不做，用起来再看；真需要的应用走 `dynamic`。
- 应用之间的数据共享、应用调用 agent（页面里直接发起对话）：未考虑。
- 一个应用多个入口端口：不支持，让一个程序统一对外（§1）。
- 隔离（§7 信任边界）：后续加固。
- 手机端的完整编辑（创建、调整、历史、启停）：未定。
- 应用页的「运行」页签没有推送流，靠每 3 秒轮询日志与状态。
