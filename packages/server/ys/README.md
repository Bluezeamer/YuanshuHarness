# 元枢自身的说明与全局配置

这里是虚拟主机 `ys`：元枢自己的文档、全局技能、全局约定、命名工作流与会话附件，都从它进。读写用文件工具，写 `host="ys"`，路径以 `/` 开头；下面所有路径都是 `ys` 上的路径，不是磁盘上的真实位置。命令不能在 `ys` 上执行；要跑全局技能里的脚本，在真实主机上用 `$YS_SKILLS`（每条 `bash` 命令都带这个变量，指向那台机器上的技能目录），例如 `bash "$YS_SKILLS/<技能名>/scripts/run.sh"`。

## 里面有什么

| 路径 | 内容 | 能不能改 |
|---|---|---|
| `/README.md` | 本文 | 否 |
| `/docs/` | 随包文档：`README.md`、`deployment.md`、`deployment.en.md` 与整个 `model/`（设计依据，中文） | 否 |
| `/skills/` | 技能库：名字以 `yuanshu` 开头的是内置技能（随包：`yuanshu` 是总览，`yuanshu-capabilities` 讲怎么装技能、配 MCP，`yuanshu-tasks` 讲定时任务与等待的分工，`yuanshu-apps` 讲怎么把做出来的东西登记成长期可用的应用、怎么接手已有的应用），其余是全局技能 | 内置否；全局技能授权后可改 |
| `/mcp.json` | MCP 服务登记（通行的 `mcpServers` 形状，只有连接配置） | 授权后可改，写入时当场校验 |
| `/mcp.status.json` | 各个 MCP 服务的检测结果（生成的） | 否 |
| `/AGENTS.md` | 全局约定（对所有会话生效的个人约定） | 授权后可改 |
| `/workflows/` | 命名工作流 | 授权后可改 |
| `/apps/` | 内部应用：每个应用一个目录（`APP.md`、`public/`、`data/`），列出与读取所有会话都行；写要用户按应用批准一次；删除只有用户能在「应用」页做 | 授权后可改 |
| `/attachments/` | 当前工作区的会话附件（用户上传、下载的文件） | 否，要改先复制到目录里 |

- 改全局的东西会**影响所有会话**（包括之后新建的），所以第一次改某一类时会弹出审批卡片，由用户决定；通过后本会话内同一类不再询问。没有用户可答复的会话（定时运行、子代理）不能改。
- 这些路径在 Server 本机的真实位置不让文件工具直接碰：用 `ys` 上的路径，别去找磁盘上的 `~/.ys`。
- 项目级的技能与约定（项目目录下的 `.agents/skills`、项目自己的 `AGENTS.md`）不在这里，是普通项目文件。

## 装技能

用户给了一个仓库、npm 包或目录，就用 `skill_install { source }` 装成全局技能（取回后弹卡片，由用户批准；仓库里有多个技能时它会列出候选，带 `subdir` 再来一次）。装完读 `/skills/<名>/SKILL.md` 照着做。自己沉淀技能就在 `/skills/<名>/` 下写 `SKILL.md`（前置信息的 `name` 与目录名一致，写错当场被拒）；它默认是项目级的，要所有会话都用请用户在设置里打开「对所有会话生效」。详细步骤读技能 `yuanshu-capabilities`。

## 定时任务

要在以后或按时间做某件事（每天汇总、夜间备份、几小时后回来看看），或要等 5 分钟以上，用 `task_create` / `task_list` / `task_update` / `task_delete` / `task_run`：创建、修改、删除、运行都由用户批准，一次性地叫醒本会话的自唤醒除外。选任务还是后台任务、怎么写无人值守的提示词，读技能 `yuanshu-tasks`。

## 内部应用

做出来的东西（私人资讯页、看板、小工具）要长期可用、以后还要反复调整，就升格成内部应用：用户批准后，Server 把草稿登记到 `/apps/<名>/`，在转发端口上托管，用户在「应用」页或工作区标签页里打开。新建与接手都读技能 `yuanshu-apps`；`<apps>` 提示词段列着此刻已有的应用，接手前先读它的 `APP.md`。任务可以挂在应用上（`task_create` 的 `app` 参数），每次运行都能改它的文件。

## 配 MCP 服务

README 里的 `mcpServers` 片段原样合并进 `/mcp.json` 就能用（文件不存在就用 `write` 新建，内容是 `{"mcpServers": {...}}`）：

- 用 `edit` 或 `write` 改；内容不合规（JSON 不对、命令里带空格、名字重复、引用了不存在的密钥）这次写入整个失败，工具结果里写明原因，文件不会被改动。
- 密钥不要写明文：在 `env` / `headers` 的取值里写 `${secret:名字}`（可带前缀，如 `Bearer ${secret:token}`），名字是用户在设置页「密钥」里建的；密钥只能由用户在界面里建。
- 写成功后，Server 会在后台启动并检测新增或改动的服务；过一会儿读 `/mcp.status.json`，看每个服务的 `state`（`ok` / `error` / `checking` / `unchecked` / `disabled`）、`error`（启动失败会带 stderr 的最后几行）与 `tools`。缺的运行时（`npx`、`uvx`、`docker`）元枢不管，状态里会是 `ENOENT` 或 stderr，按报错在目标主机上补。
- 审批档、暴露方式、是否对所有会话生效这些选项不在文件里，在设置页「工具与能力 · MCP」；新增的服务默认**不是**全局的，要让会话用上它，请用户在那里打开「对所有会话生效」或在工作区设置里勾选，然后在会话里 `/reload`。
- `mcp.json` 不能删，也不能写成空文件（空文件被当成没写完，写入会被拒）；要清空就写 `{"mcpServers": {}}`。

## 只能在界面里管的

供应商与模型、密钥与隐私变量、权限规则与审批档、主机与连接、设置页里的各项参数。它们不在 `ys` 里，也没有对应的文件；用户问到这些，告诉用户去哪个设置页，不要尝试用工具改。

## 文档在哪（`/docs/model/`）

先读 `/docs/README.md`（总目录与阅读顺序）。按问题找：

| 问题 | 读 |
|---|---|
| 元枢整体怎么设计、有哪些不变式 | `overview.md` |
| `ys`、`~/.ys` 的布局与权限 | `ys-home.md` |
| 提示词怎么拼、能力与工具怎么开关 | `prompt.md`、`prompt-delivery.md` |
| 技能怎么来、怎么同步到主机 | `skills.md` |
| MCP 登记与检测 | `mcp.md` |
| 命令的权限规则、怎么「记住」 | `permission-rules.md` |
| 供应商、模型 | `provider.md` |
| 隐私变量 | `variables.md` |
| 远程主机与连接 | `remote-connection.md` |
| 工作区、目录、地址（`host` 与 `path`） | `workspace.md` |
| 子代理、后台任务 | `subagent.md` |
| 动态工作流 | `workflow.md` |
| 团队（agent teams） | `team.md` |
| 目标（goal）自主续跑 | `goal.md` |
| 定时任务 | `schedule.md` |
| 内部应用 | `apps.md` |
| 浏览器工具与页面内容 | `browser.md`、`browser-content.md` |
| 服务转发 | `forward.md` |
| 文件、预览与改动追踪 | `files.md` |
| 终端 | `terminal.md` |
| 灵感画布 | `canvas.md` |
| 对话区、窗口与标签的渲染 | `chat-tab.md`、`chat-render.md`、`layout.md` |
| 手机端 | `mobile.md` |
| 审计 | `audit.md` |
| pi 插件兼容 | `plugin.md` |
| 部署、升级、备份 | `/docs/deployment.md`（英文版 `deployment.en.md`） |

每份文档末尾的「遗留」是还没回答的问题；文档与实际行为不符时，以实际行为为准。
