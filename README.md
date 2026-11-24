# Darwin（达尔文）：本机研发工作台与飞书编程助手

终端中直接运行 `darwin`，选择项目后即可进入默认只读的[本机交互 Agent](docs/darwin-agent-chat.md#启动终端-agent)，无需启动飞书网关，也不依赖 Pi；使用 `darwin agent setup` 配置 Darwin 直连模型。

打开 Darwin 应用即可进入任务工作台，也可用 `darwin ui` 在浏览器打开。直接浏览本机 Meegle 需求，选定后只需选择项目目录与 Agent，支持多仓库父目录；各仓库隔离开发并使用同一分支名，贯通分析、设计、开发、代码审查、发布与业务验证；决定、产物和恢复操作留在同一项交付里。桌面和浏览器共用后台，关闭窗口不会停止任务。首次配置与操作见[研发工作台](docs/usage.md#本机研发工作台)。

Darwin 把飞书私聊和群话题连接到本机的编程 agent。你可以创建或恢复会话、发送文字、图片和文档附件、查看进度、补充要求或停止任务。本人让 agent 导出的文件可以直接作为附件发回原聊天，无需运行 Codex 桌面 App 或 Hermes Agent。

本人私聊可直接发任务：尚未绑定时会保存正文和附件，选择项目后继续，无需重发。`/new` 也可直接打开项目选择。失败后使用卡片检查恢复，确认原失败会话空闲后可点击“继续原任务”；不会自动重放旧操作。任务面板同时显示自迭代是否启用、处理中和已安装的改进。

私聊和可写任务只允许配置中的本人操作。项目群成员可以通过 `@机器人 问题` 或 `/ask` 发起共享问答。普通聊天的同项目会话共用文件目录；工作台交付另建隔离 Git 工作区，基于涉及仓库已提交的 HEAD，原目录修改保留；可勾选仅 test/qa 的自动发布。

| 能力 | Codex | Claude | pi |
| --- | --- | --- | --- |
| 本人私聊 | 支持 | 支持 | 支持 |
| 普通群任务、成员问答 | 支持 | 不支持 | 支持 |
| 多 Agent 协作（私聊或项目群） | 讨论、执行或审查 | 讨论、执行或审查 | 暂不支持 |
| 接收文档附件（沿用原会话权限） | 支持 | 支持 | 支持 |
| 导出文件并发回附件（本人可写会话） | 支持 | 支持 | 支持 |
| 执行中补充文字或图片 | 支持 | 需等待完成或先停止 | 支持 |
| 历史会话 | 网关会话；按项目发现并选读外部历史 | 网关会话；按项目发现并选读外部历史 | 网关会话；按项目发现并选读外部历史 |
| 与本地终端控制同一活动任务 | 需连接同一共享后端 | 不支持 | 不支持 |

群问答限制项目文件写入，但开放完整的 Flux 命令，**包括部署等写操作**。具体权限见[使用指南](docs/usage.md)。

网关提供定时任务调度能力，默认不附带已安装的任务。使用者在本机 `tasks/` 目录自行编写任务（可选 codex、claude 或 pi），到点执行并将结果以飞书卡片推送到本人私聊。该目录不纳入 Git；`examples/tasks/` 仅供参考，不会自动加载。私聊 `/tasks` 查看状态，`/tasks run 任务ID` 立即执行。接口见[运维与开发指南](docs/operations.md)的「定时任务」一节。

自迭代可从本人任务中发现 god、loopx、Flux 的改进，自动实现、测试、审查、提交及安装本机更新；默认关闭，配置、版本与恢复规则见[自迭代指南](docs/evolution.md)。

需要交互式编码帮助时，可使用 [Darwin 本机交互 Agent](docs/darwin-agent-chat.md)，通过现有 pi 模型调查、在独立工作树内逐项确认编辑，并查看准确的语法证据。

Darwin 原生目标的首个只读能力可在本机验证指定项目的 Git HEAD，保留可查询的证据回执。见[原生目标用法](docs/agent-goals.md)。

## 安装

需要 Node.js 24+、已配置模型的 Codex 命令行工具（CLI），以及一个飞书企业自建机器人应用。Claude 使用本机登录或 `ANTHROPIC_API_KEY`；pi 使用本机 `~/.pi/agent` 的认证和模型配置，也可通过 `PI_CODING_AGENT_DIR` 指定目录。Claude 和 pi 的开发工具包（SDK）随依赖安装，pi 无需另装全局 CLI。

在项目目录执行：

```sh
npm ci
cp config.example.json config.json
```

示例项目路径 `~/project/darwin` 按当前用户展开；若仓库不在这里，修改 `projects` 为本机实际目录。每台机器单独配置，不复制另一台机器的 LaunchAgent 或状态库。

Flux 是可选的运维能力，需要另外安装 CLI 和 skill。默认从 PATH 查找 `flux`，读取 `~/.agents/skills/flux/SKILL.md`；安装位置不同时，在 `.env` 设置 `FLUX_BIN` 和 `FLUX_SKILL_PATH` 的绝对路径。`darwin doctor` 会报告缺失项，普通聊天可继续使用；本机文件检查不代表平台已登录。

### 配置飞书应用

在飞书开放平台启用机器人，允许本人使用，并将机器人加入需要接入的群。配置以下权限和订阅后，发布应用版本：

| 配置 | 用途 |
| --- | --- |
| `im:message:send_as_bot`、单聊消息接收权限 | 私聊收发 |
| `im:message.group_msg` | 接收群话题内免 @ 消息；仅开通群 @ 接收权限不够 |
| `im:resource` | 下载图片及附件、上传导出附件 |
| `im:message.reactions:write_only`（或 `im:message`） | 在成功提交的消息上添加“了解”回执 |
| 事件配置：长连接，订阅 `im.message.receive_v1` | 接收消息 |
| 回调配置：长连接，订阅 `card.action.trigger` | 接收卡片操作；此项在单独的回调配置页 |

长连接无需公网回调地址。本项目不请求日历或通讯录权限。

### 配置本机

编辑 `config.json`：

| 字段 | 说明 |
| --- | --- |
| `appId` | 飞书自建应用 App ID |
| `ownerOpenId` | 本人在该应用下的 open_id，不是 user_id 或 union_id |
| `botOpenId` | 机器人 open_id，不是 App ID；可从 `GET /open-apis/bot/v3/info` 的 `bot.open_id` 获取 |
| `projects` | 项目简称到本机绝对目录的映射；名称区分大小写 |
| `socketPath` | Codex 共享后端的 Unix socket，通常可保留示例默认值 |
| `stateDir` | 保存绑定、去重记录和会话索引的私有目录 |
| `claudeBin` | 可选，Claude 可执行文件绝对路径；默认使用 SDK 配套版本 |
| `piProvider`、`piModel` | 可选，新 pi 会话使用的提供商和模型；恢复会话保留原模型 |
| `sessionContinuity` | 新任务续接策略，默认 `auto` / 80%，阈值 50～95；项目可覆盖，历史任务须显式启用，见[会话连续性](docs/usage.md#上下文监控与同-agent-续接) |
| `allowedGroupIds` | 旧版迁移字段；新安装填 `[]` 或省略，新群由本人 `/bind` 授权 |

各 open_id 必须来自同一飞书应用。本人 ID 可从消息事件的 `sender.sender_id.open_id` 获取。

在项目根目录创建 `.env`，填入下面的变量，并将文件权限设为 `600`。该文件已被 Git 忽略；App Secret 不要写入 JSON 或发送到聊天中。

```dotenv
FEISHU_APP_SECRET=替换为应用密钥
```

使用服务运行时，额外的模型认证或 `PI_CODING_AGENT_DIR` 等环境变量也应放入 `.env`，不要只在当前终端中 export。

### 启动

终端 Agent（`darwin`）和前台网关（`node src/cli.mjs start`）可在 macOS 和 Linux 上运行；网关使用的本地 Codex 后端需要支持 Unix 域套接字。当前项目不提供 Linux 系统服务安装器；Darwin.app、`darwin install/start/stop/restart/status/logs` 的 LaunchAgent 服务管理只支持 macOS。在 Linux 终端，Agent 诊断可用 `darwin agent logs`，这和网关服务日志是两个命令。

macOS 下构建独立应用并安装当前用户的登录自启服务（构建需要 Xcode Command Line Tools 和官方 Node.js 24+，例如通过 nvm 安装）：

```sh
npm run build:app
npm run test:app
npm run install:app
```

产物为 `dist/Darwin.app` 和对应架构的 ZIP 安装包。应用内置 Node、编译打包后的程序和生产依赖，安装到 `~/Applications/Darwin.app`；修改仓库源码或运行 `npm ci` 不会改变已安装网关。它是后台应用，双击会启动已安装服务，没有聊天窗口。

首次安装会把当前配置、凭据和定时任务迁到 `~/Library/Application Support/darwin`，保留原 `stateDir` 和会话。之后修改此目录内的 `config.json`、`.env` 和 `tasks/`。安装程序备份旧服务和数据，启动或健康检查失败时自动恢复原安装。应用更新仍执行上面三条命令。

安装后会立即启动。`god` 和 `.god` 是等价命令，位于 `~/.local/bin`，指向应用内的原生启动器；请确保该目录在 PATH 中。安装无需 sudo，也不会修改 shell 配置。

```sh
.darwin status
.darwin check           # 检查配置和 Codex 连接，不调用模型
.darwin logs --lines 50
```

最后在飞书私聊机器人发送 `/help`，确认实际收发。前台启动、Codex 终端共享及故障排查见[运维与开发指南](docs/operations.md)。

## 消息渠道

已运行 Darwin 的本机工作台新增「消息渠道」，可以查看现有飞书连接，或独立连接 Telegram、个人微信。仍用原飞书配置启动 Darwin；添加微信或 Telegram 不会迁移原飞书机器人、项目群、话题或会话。

- **Telegram**：在 BotFather 新建 Darwin 专用 Bot，把 Token 填进本机工作台，再用本人账号在该 Bot 的私聊中发送一次性绑定指令。Darwin 使用长轮询，不移除其他应用的 webhook；不要共用 Bot。
- **微信**：在工作台生成二维码，用本人微信扫码确认，然后在微信里与刚接入的机器人私聊，发送工作台上的一次性码。走腾讯官方 iLink 机器人通道，不读取个人微信收件箱或微信群。若微信要求额外 PIN，本版会停止绑定，不绕过校验。
- 等页面显示「已连接」再发任务。新渠道只支持**绑定者本人私聊文本**；发送 `/projects` 查看可用项目，`/new 项目名` 建立本渠道会话，等机器人确认已绑定后发需求。用 `/help` 查看可用命令。新渠道不开放飞书卡片、历史会话接管、群聊、附件或远程审批，不会自动跨渠道转发。
- 绑定和凭据保存在本机 Darwin 状态目录的私有普通文件（目录 0700，文件 0600），不是系统钥匙串。断开只移除该渠道的本地凭据和路由，不删除历史或注销平台机器人；重新连接会建立一个新路由。令牌、配对码和二维码不要转发。

## 开始使用

### 私聊

默认使用 Codex。以 pi 为例，先选择后端，再在配置好的项目中新建会话：

```text
/cc pi
/new god
帮我看看这个项目
```

`/cc codex`、`/cc claude`、`/cc pi` 分别保留各自的会话绑定和历史。切换前当前会话和目标会话都须空闲。

`/model` 查询模型，`/model 模型ID` 保留上下文并设置下一轮模型，同时更新此私聊或群内同 Agent 的新会话默认。群成员只能查询；详细规则见[选择模型](docs/usage.md#选择模型)。

### 项目群

由本人在群主消息流中绑定项目、选择新话题的后端，再创建任务：

```text
@机器人 /bind god
@机器人 /cc pi
@机器人 /new
```

`/new` 创建本人专用的可写话题。群成员发送 `@机器人 问题` 或 `@机器人 /ask 问题` 可创建共享问答话题，后续讨论留在该话题中。

群默认使用 Codex，`/cc pi` 只影响新话题，已有话题继续使用原后端。一个群绑定一个项目，同一项目可绑定多个群，也可在私聊中使用。

### 常用操作

| 输入 | 用途 |
| --- | --- |
| `/collab` | Codex 与 Claude 独立讨论、确认方案、指定执行和独立审查 |
| `/center` | 会话中心：跨 Agent 查询、筛选、新建、继续、命名、收藏和归档 |
| `/dashboard` | 任务面板：查看运行与交付状态，停止、取消排队或补发 |
| `/handoff` | 当前会话生成可编辑交接摘要，确认后交给另一 Agent |
| `/projects` | 查看允许使用的项目 |
| `/sessions god` | 私聊中查看当前后端的项目历史；群主消息流使用 `/sessions` |
| `/resume 会话ID` | 恢复会话；群内 pi ID 须保留 `pi:` 前缀 |
| `/status` | 查看当前会话状态和最近回复 |
| `/stop` | 停止当前任务，保留绑定和历史 |
| `/death` | 停止任务并解除绑定，保留历史 |
| `/sync on`、`/sync off` | 开启全部新输出同步，或恢复只推送飞书发起/补充的任务 |

群主消息流中的命令需要 @机器人；操作指定话题时使用 `/status 会话ID`、`/stop 会话ID` 或 `/death 会话ID`。话题内免 @ 取决于飞书群消息权限是否生效。

需要文件时直接说“把结果导出成 Excel 发给我”即可。支持本人私聊和可写话题，单文件不超过 30 MB，每轮最多 5 个；群成员问答暂不提供文件导出。

本人私聊 `/runs` 查看各入口运行，`/resend 运行编号` 补发保存的结果，`/queue` 查看等待任务。结果和附件默认保留 7 天，附件缓存上限 1 GiB；`darwin doctor` 检查连接和运行环境。

完整命令、审批、附件限制和问答权限见[使用指南](docs/usage.md)。

会话中心和任务面板仅本人可操作：私聊查看所有允许项目，项目群中 `@机器人 /center` 或 `/dashboard` 只展示本群范围。归档只隐藏会话，保留绑定和原生历史。交接先由源 Agent 生成摘要，编辑确认后新建同项目的目标会话；群来源在原群创建新话题，保留只读或可写模式。草稿和来源/目标关联可从会话中心的「交接记录」找回。

### Agent 发现、外部历史与会话续接

本机工作台「Agent 与会话」或本人私聊 `/center` →「Agent 安装与历史」可刷新安装发现，按项目和实例选择历史，再读取正文。安装、可运行、历史可读、原生恢复、上下文监控分别显示能力和未知原因；Pi 本机 CLI 与随包 SDK 分开。目录不读取完整正文，阅读不会调用模型；点击分析后才对明确选中的页或片段调用只读模型，区分来源事实、推断和缺失内容，不自动送入记忆库。

**原生恢复继续同一个原生 ID；上下文续接创建新段。** 当前外部历史的空闲状态及原权限仍未核实，不提供原生恢复，也不自动创建替代会话冒充恢复；原 `/resume` 与显式跨 Agent `/handoff` 保持各自语义。

新普通聊天、普通交付及小黑屋的受管会话默认在可信当前窗口达到 80% 时准备同 Agent、同模型续接；历史任务须本人显式启用。全局配置启动加载，修改后按原流程重启；项目覆盖影响新任务，已有任务在详情修改策略。累计 tokens 不代表当前窗口占用，未知不显示成 0%。原轮次及登记任务未结束、创建或发送结果未知时保留原身份，只核实原操作，不重放。

「上下文与会话续接」显示逻辑会话、原生分段、策略和处理入口；取消只停止尚未发送的续接动作，不回滚已确认创建、不暂停整项任务。权限、工作区、冻结团队、检查、独立审查、Git/发布授权和业务验收不因换段改变。启用或写入新路由后状态库要求 **reader 3**，不能删除连续性记录或降低 reader 回退。操作细节与故障处理见[使用指南](docs/usage.md#agent-发现与外部历史)。

## 日常维护与开发

```sh
.darwin restart         # 重启网关
.darwin stop            # 停止网关，保留下次登录自启
.darwin start           # 启动已安装的网关
.darwin uninstall       # 移除自启和命令，保留配置与会话
```

停止或重启网关会中断它拥有的 Claude/pi 任务；Codex 共享后端及任务继续运行。应用安装程序负责停服、备份、替换与启动验证，具体步骤见[运维与开发指南](docs/operations.md)。

- [使用指南](docs/usage.md)：命令、会话恢复、群权限、图片和输出同步。
- [运维与开发指南](docs/operations.md)：服务管理、终端共享、升级、测试和代码入口。
- [技术设计](docs/loopx/design/2026-09-20-feishu-codex/概要设计.md)：模块与后端合同。
- [历史记录](docs/history/2026-09-readme-records.md)：迁出的阶段验收和本机部署记录，不代表当前运行状态。

飞书消息算法源自 Hermes，保留其 [MIT 许可](src/feishu/HERMES-LICENSE)和[来源说明](src/feishu/SOURCE.md)。

显式配置 `sources` 可接入 GitHub 与 Meegle 工作项，默认空数组不监听。工作项结果进入本人面板，评论及状态/节点动作先完整预览，再由本人确认；unknown 动作不自动重发。Meegle 不监听评论，发布后的评论读取只用于核实原动作。配置及范围见 [使用说明](docs/usage.md#meegle-来源与确认回写)。

项目英文名称为 **Darwin**，中文为 **达尔文**。主命令为 `darwin` / `.darwin`；旧 `god` / `.god` 和 `god://` 入口保留用于历史调用。服务标识、内部协议和历史项目 ID 沿用原值，现有任务无需迁移业务身份。

## 可选的 Flux 与 loopx

新示例配置明确关闭两项集成；Darwin 仍提供内置分析、设计、开发、检查与独立审查，小黑屋仍沿原团队执行。是否启用 Flux 与是否使用 loopx 方法互相独立：

```json
"integrations": {
  "schema": "darwin-integrations/v1",
  "flux": {"enabled": false},
  "loopx": {"enabled": false}
}
```

完全没有 `integrations` 的旧配置保留“旧版默认”，无快照的旧交付也保留原语义。显式新格式省略的开关默认为关闭。全局配置按原启动生命周期加载，修改后需重启；项目设置可选择继承、启用或禁用，只影响新交付。已启动交付冻结选择，暂停、恢复、审查和验收不会改用最新默认值。旧任务依赖卸载后会明确阻塞，不替换会话或自动切换方法。

全局 Flux 可配置 `bin`、`skillPath`（绝对路径）和不含凭据的 HTTPS `apiBase`；loopx 可配置 `skillRoot`、`reviewSkillPath` 与 `rules`。项目仅覆盖开关、loopx 补充规则及 `deliveryRules`，不配置可执行入口。规则最多 32 KiB UTF-8；省略继承，空字符串清除补充，null 和未知字段拒绝。补充规则不能修改宿主权限、角色或证据合同。启用侧依赖失败会显示缺项，禁用侧不会探测依赖；原生开发需适用的 plan2exec/exec 材料，小黑屋不要求未使用的 exec 控制器。

### 不使用 Flux 时发布

先在本机配置中登记受信 runner，再在项目设置中引用它。以下仅示意配置形状，路径和目标必须换成已核实的真实值；保存配置不授权部署。

```json
"releaseRunners": [{
  "id": "team-release",
  "command": ["/absolute/path/to/node", "/absolute/path/to/release-runner.mjs"],
  "timeoutMs": 600000,
  "supportsApproval": false
}]
```

`command` 是固定 argv，不运行 shell 字符串或替换占位符。入口及解释器脚本必须是固定绝对路径，内容摘要在准备/授权后核对。最多 32 个 runner；命令 1～64 项，超时 1 秒～30 分钟。凭据由 runner 原登录方式管理，不通过项目 UI 传秘密或任意环境变量。

项目的命令目标包含 `id`、项目内 Git 根的相对 `repoPath`、`runnerId`、`targetName`、准确 `environment`、`resource:{authority,namespace,id}`、`gitRemote`、服务 `endpoint` 和人工 `rollback` 说明，最多 40 项。资源身份描述真实被部署服务；两个 provider 指向同一服务时必须使用相同身份。没有目标仍能分析开发，但发布和要求发布的交付不能完成。启动时尚缺目标的任务，只能通过准确预览/确认补齐同一 provider 的首次绑定，不能借补配置切换发布方式。

runner 接收追加的 `--request <JSON路径>`，读取 `darwin-release-request/v1`：`action` 为 `inspect-target`、`deploy`、`inspect-operation` 或 `execute-approved`，另含原 `operationId`、`requestId`、`target`、准确 `commit`、`branch`、变更说明及 `reportPath`。目标采用 `ReleaseTarget/v1` 的 provider、目标 ID、环境、物理资源、Git remote、endpoint 和 providerRef 身份。只读核实不得提交部署。

runner 原子写入 `darwin-release-report/v1`，报告不超过 1 MiB，必须是普通非链接文件，包含匹配的 action/operationId/target、state、effectsKnown、observedAt 和证据 source；部署报告还须含 commit、原 requestId 和实际观测的 versions。状态可以是 running、approval_required、deployed、failed 或 unknown。exit 0、复述输入提交和健康检查都不能代替部署证据。审批必须保留原申请；不支持审批或效果未知时不执行下一次写操作。

超时、取消、错误身份或丢失报告可能发生在外部已提交之后，因此保留 unknown 与资源占用。使用“核实原操作”查询原身份，不能重发 deploy、自动重试或回滚。多目标部分成功会保留已部署结果；业务验收失败也不重新部署。原脚本丢失或变化时恢复准确入口后再核实。

### 业务验收与兼容

新 command 交付使用 `e2e-environment/v2` 和 `e2e/v2`；Flux 与旧记录保持原 v1。环境文件包含 `environment:test` 和 `targets:[{target:ReleaseTarget/v1,endpoint}]`，endpoint 必须属于冻结目标。验收 runner 的参数为 `--environment/--scenarios/--run-id/--report`；报告须提供真实 before/after 版本观测、场景 actual、fixtures 和 HTTP/gRPC 调用证据，由宿主比较预先独立 expected。runner 不提交宿主 planDigest，测试数据按 retain 保留。准确协议见[已接受设计 D-007/D-008](docs/loopx/design/2026-11-16-optional-integrations/需求设计文档.md#D-007)。

自动 test 仍核对既有 test 或 release/test 分支、准确 remote、实际整合树、检查和独立审查，之后才发布并执行业务断言。配置变化不会重算旧授权。可选集成新语义写入后状态 reader 下限至少为 2；启用连续性后提高到 3，旧运行时必须拒绝接管。不要删除快照或降低下限来回退。首期没有第三方插件加载、下载市场、热加载或自动重启。
