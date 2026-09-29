# god：飞书连接本地 Codex / Claude / pi

独立运行的个人网关。飞书负责发指令和展示结果，agent 适配器负责调用 Codex、Claude 或 pi 执行任务；不需要 Codex 桌面 App，也不运行 Hermes Agent。

支持新建会话、继续历史会话，以及查看、补充要求和中断共享后端中的活动任务。可写任务仅配置的本人可操作；已绑定项目群的成员可直接 `@机器人 问题` 或使用 `/ask` 创建和参与只读问答。每群绑定一个项目，同项目可绑定多个群并在私聊独立使用，群主消息流支持管理和创建只读问答，每个飞书话题对应一个固定后端会话；群管理命令需要 @机器人，已绑定话题内无需 @。多个会话共用该项目目录，不自动创建 worktree。私聊通过 `/cc codex`、`/cc claude`、`/cc pi` 切换独立上下文。群默认 Codex，本人可用 `@机器人 /cc pi` 切换新话题默认；旧话题保持原后端。支持文字、图片及图文消息；暂不处理文件、音频或视频附件。

## 本机命令与自动启动

在项目目录安装一次（Node.js 24+、依赖、`config.json` 和 `.env` 已准备好）：

```sh
./bin/god.mjs install
```

安装命令到 `~/.local/bin/god` 和 `~/.local/bin/.god`，同时安装 macOS 当前用户 LaunchAgent，立即启动，并在以后登录时自动启动。两个命令等价，可在任意目录执行；无需 sudo。不修改 shell 配置，`~/.local/bin` 须在 PATH 中。

```sh
.god restart          # 正常重启网关
.god status           # 查看进程与启动就绪状态
.god logs --lines 50  # 最近50行日志
.god check            # 检查配置和Codex连接，不调用模型
```

| 命令 | 行为 |
| --- | --- |
| `god install` | 安装命令和登录自启，立即启动；重复安装不覆盖已有配置 |
| `god start` | 启动已安装网关；可用的 Codex 共享后端直接复用 |
| `god stop` | 停止网关；下次 start 或重新登录仍会启动 |
| `god restart` | 正常停止后重启网关；共享 Codex 后端及任务继续运行 |
| `god status --json` | 输出可供脚本读取的安装、进程、ready、退出码和日志路径 |
| `god logs [--lines N]` | 查看最近日志，N 为1～1000，默认100 |
| `god uninstall` | 停止网关、移除自启与本安装的命令；配置、日志、会话及Codex后端保留 |

自动启动指 macOS 用户登录后的启动；没有修改系统级服务。网关异常退出由 launchd 重新启动，恢复路由而不重发输入。网关重启会停止它拥有的 Claude/pi 任务；Codex 是独立进程组，保持运行。正常退出超过30秒时由 macOS 回收网关进程组；状态未知的 Claude/pi 任务不会重发或接管未知进程。

启动时 Codex 后端缺失会启动配置 socket 对应的后端；存在但连接异常、前次启动仍活着或状态未知时不重复创建、不删除未知文件。Codex 仍不可用时保留 Claude 服务，可运行 `god check` 检查。服务启动就绪不等于已验证真实飞书消息收发。

配置始终读取安装所在项目的 `config.json`、`.env`。用户服务文件为 `~/Library/LaunchAgents/dev.god.gateway.plist`，只记录路径和运行环境，密钥留在 `.env`。不要在安装后移动项目或删除 Node；需迁移时先 uninstall，再从新位置 install。日志仍为 `.state/gateway.log`。安装过系统服务后，不要再并行手工启动第二个网关。旧 `node src/cli.mjs start/check` 和 `npm start` 仍可用于前台运行与排查。

本机已于2026-09-21安装并验证任意目录下的 `.god restart`，当前启用登录自启。配置与会话数据保持一致，共享Codex后端未重启；安装与核验记录见 `.state/install-service.json`。130项单元、4项集成及JS/TS检查通过；未实际重启机器或发送飞书测试消息。

## 安装

网关运行需要 Node.js 24+，以及已配置可用模型的 Codex CLI；使用 Claude 还需有效的 Claude 登录或 `ANTHROPIC_API_KEY`。飞书传输使用 TypeScript 和官方 Node SDK，无需 Python、uv 或 Hermes 运行时。协议在 **Codex CLI 0.155.1**、**Claude Agent SDK 0.3.278 / CLI 2.1.278** 上验证。Claude 默认使用 SDK 配套的本机可执行程序，也可设置 `claudeBin`。pi 使用固定 **0.87.1** 官方 SDK 在独立 Node 子进程中运行 RPC，不要求额外安装全局 CLI；沿用 `~/.pi/agent`（或 `PI_CODING_AGENT_DIR`）的认证和模型配置。

```sh
cd /Users/zhangyukun/project/god
npm ci
cp config.example.json config.json
```

目录复制到其他机器后安装依赖即可。旧配置中的 `pythonBin` 不再使用。现有启动命令保持不变，Node 原生加载 `src/feishu/*.ts`。Python 仅用于旧版传输对照和集成测试的终端驱动，不参与生产运行。

## 飞书应用与本地配置

在飞书开放平台创建企业自建应用，启用机器人，允许本人使用并将机器人加入项目群。启用机器人发送权限（`im:message:send_as_bot`）、单聊消息接收权限，以及群内用户消息接收权限（`im:message.group_msg`，用于话题内免 @ 消息；仅有群 @ 消息权限不够），在「事件与回调 → 事件配置」设置长连接并订阅 `im.message.receive_v1`；在单独的「回调配置」页设置长连接并订阅 `card.action.trigger`，然后发布应用版本使配置生效。无需公网回调地址。图片下载还需开通 `im:resource`（获取与上传图片或文件资源）。本项目不请求日历或通讯录。

编辑 `config.json`：

| 字段 | 填写内容 |
| --- | --- |
| `appId` | 自建应用 App ID |
| `ownerOpenId` | 你在该应用下的用户 open_id；不是 user_id 或 union_id |
| `botOpenId` | 机器人自己的 open_id，可从飞书 `GET /open-apis/bot/v3/info` 的 `bot.open_id` 获取；不是 App ID |
| `allowedGroupIds` | 可选旧版字段，新安装填 `[]` 或省略。升级时保留原值供旧群绑定迁移和配置指纹检查；新群通过本人 `/bind` 授权 |
| `projects` | 项目简称到本机绝对目录的映射 |
| `socketPath` | 共享 Codex 后端的 Unix socket；默认 daemon 路径已给出 |
| `claudeBin` | 可选，Claude 可执行文件的绝对路径；省略使用 SDK 配套版本 |
| `piProvider`、`piModel` | 可选，新 pi 会话的提供商与模型；省略沿用本机 pi 默认，恢复会话保留原模型 |
| `stateDir` | 本机私有状态目录，用来保存绑定与消息去重 |

open_id 必须来自同一个飞书应用；可在开发者工具中查看本人消息事件里的 `sender.sender_id.open_id` 和 `message.chat_id`。不要把 App Secret 写入 JSON 或发到聊天中。macOS 默认 zsh 可隐式输入：

```sh
read -rs 'FEISHU_APP_SECRET?飞书 App Secret: '
export FEISHU_APP_SECRET
```

## 启动与终端共享

本机 npm 安装的 Codex 可以直接启动共享后端（另开一个终端保持运行）：

```sh
cd /Users/zhangyukun/project/god
mkdir -p .state
chmod 700 .state
codex app-server --listen unix:///Users/zhangyukun/project/god/.state/codex.sock
```

`config.json` 的 `socketPath` 应填 `/Users/zhangyukun/project/god/.state/codex.sock`。本机共享后端的历史启动记录见下方“本机接管状态”，日志在 `.state/codex-app-server.log`。本次代码改造未重启它。

凭据已保存于本机权限为 600 且被 Git 忽略的 `.env`。填完身份配置后，在另一个终端启动网关：

```sh
cd /Users/zhangyukun/project/god
node --env-file=.env src/cli.mjs check --config config.json
node --env-file=.env src/cli.mjs start --config config.json
```

如果使用 Codex 官方 standalone 安装，也可使用 `codex app-server daemon start`；npm 版的该命令会因缺少受管理的 standalone 路径而失败。daemon 模式使用它自己的默认 socket，须相应调整配置。

`check` 只验证配置与 Codex 协议，不连接飞书、不调用模型。`start` 输出表示网关已启动；是否已连通飞书，以机器人回复 `/help` 为准。退出网关不会关闭共享 Codex 后端，会停止网关拥有的 Claude/pi 子进程。Codex 启动连接失败或断线不会关闭其他 agent；Codex 恢复连接需重启网关。

另一个终端中：

```sh
codex --remote unix:///Users/zhangyukun/project/god/.state/codex.sock
# 接入飞书返回的同一个会话 ID：
codex resume --remote unix:///Users/zhangyukun/project/god/.state/codex.sock <会话ID>
```

自定义后端可用 `codex app-server --listen unix:///绝对路径/control.sock`，并让终端 `--remote` 和 `config.json` 的 `socketPath` 指向同一路径。socket 父目录应为用户私有目录。若设置了 `CODEX_HOME`，必须相应调整 socketPath，保持后端、终端与网关一致。

普通独立启动的 `codex` 进程不会自动变成共享后端中的活动任务。已有保存的 CLI 历史可以恢复；实时补充和中断要求终端连接这里的同一后端。空会话在第一轮输入前可能还未持久化：请先发一条任务，再从另一终端恢复。

## 项目群与话题会话

本机当前已注册 `god`、`youfi`、`corporate-action`、`Suhui`、`mdx`、`CineInsight`、`loopx`，分别对应 `/Users/zhangyukun/project/` 下的同名目录；项目名区分大小写。2026-09-21 已备份配置及状态库，完成保留原绑定的项目范围迁移并重启生效。此次迁移不改变日后配置变更的范围校验规则。

本机在 `projects` 配置允许操作的项目。将机器人加入群后，由本人发送：

```text
@机器人 /bind god
@机器人 /new
```

`/bind` 自动识别当前群并持久化绑定，同时授权该群；无需手工填写群 ID。同一项目可绑定多个群，每群仍只绑定一个项目，私聊可独立使用相同项目；重复同一绑定保持不变，未知项目和冲突覆盖会被拒绝。同一会话不能同时绑定到多个群或私聊。其他成员无法绑定或操作，但能看到所在群的话题内容。

`/new` 使用群绑定的项目，在这条命令下建立飞书话题和当前群默认 agent 的会话。进入话题后直接发任务，不用 @机器人；新会话使用 full access，无需执行审批；进度、结果和提问都在该话题中。再次回群发送 `@机器人 /new` 可创建另一个并行会话。上下文独立，文件目录共享；同时修改相同文件可能互相影响。

| 群主消息流输入（均需 @机器人） | 行为 |
| --- | --- |
| `/bind 项目名` | 绑定并授权当前项目群 |
| `/help`、`/projects` | 帮助、允许的项目名 |
| `/cc [codex\|pi]` | 仅本人查询或设置新话题默认；已绑定话题不变 |
| `/new` | 仅本人创建可写任务话题；话题内也仅本人可操作 |
| 普通问题或仅 @ | 默认创建独立只读话题；有文字则自动提交首问 |
| `/ask [问题]` | 群成员创建只读问答话题；可携带问题自动提交首问，省略则只创建；成员均可在话题内提问、`/status` |
| `/sessions [游标]` | 查看该项目历史及本群已绑定会话 |
| `/resume 会话ID` | 接入该项目历史；已绑定本群话题则在原话题回复，不重复创建 |
| `/status 会话ID` | 在目标话题回复状态，群里确认操作结果 |
| `/stop 会话ID` | 中断指定话题的当前任务 |
| `/death 会话ID` | 停止当前任务后解除话题绑定，保留 Codex 历史和飞书消息 |

`/help` 按入口显示内容：群主消息流只显示群管理命令及话题使用说明，私聊只显示私聊命令，已绑定话题只显示当前可写/只读模式适用的操作。帮助说明不改变权限：群主流和话题里的 `/help` 仍仅配置的本人可用。当前话题内建议 @机器人；免 @ 是否可达取决于飞书是否推送消息。

群主消息流中，@机器人的普通文字默认创建只读话题并提交首问；没有 @ 的普通消息忽略。未绑定群执行 `/new` 会提示先 `/bind`；未绑定话题不接受任务。可写话题仅本人可发送普通文字、`/status`、`/stop`、`/approve`、`/deny`、`/answer`；代码不要求 @，当前建议 @ 确保消息送达。只读话题成员可发送普通文字和 `/status`，停止/解除绑定仍仅本人。一个 agent 会话只能绑定一个入口，不能同时绑定私聊和群话题。解除绑定后可从群内 `/resume` 创建新的话题入口。

如果话题创建失败，不创建 Codex 会话；如果话题已创建但 Codex 创建超时或失败，保留该话题并提示未确认，不自动重发。可在群里 `/sessions` 查询历史，再 `/resume` 接入。话题回复失败不会把任务内容改发群主消息流。

`/status` 会显示当前会话所属的 `codex`、`claude` 或 `pi`；私聊尚未绑定会话时，也会正常显示当前选择的 agent，以及 `/new`、`/resume` 使用提示。群话题显示实际所属后端，不受私聊选择或之后的群默认变化影响。

### 群成员只读问答

群主消息流发送 `@机器人 当前公司行动做交易限制的逻辑是什么样子的？`（也可保留 `/ask`），会创建只读话题并自动提交这条问题，回答和后续讨论都在该话题中。也可只发 `@机器人` 或 `@机器人 /ask`，再进入生成的话题提问。问题可以多行，内部空白保留；问题中的 `/stop` 等文字不会作为管理命令执行。创建或提交失败不自动重试，已创建的话题保留；重复推送不会重复创建或提交。图片请进入话题后发送，管理命令仍须单独用文字发送。

所有成员共享这个问答上下文；正在回答时发来的文字会补充到当前轮次。其他成员在 `/new` 可写话题中的消息被忽略，不会改变任务。

`/ask` 沿用群项目原目录、所选后端的本机模型配置与编码规范。项目文件通过 `project_query` 列举、读取和搜索；Flux 使用原生 `flux` CLI 参数与 `flux_skill` 本机说明，不再使用五种操作的 `flux_query`。Flux 全部原生命令和参数可用，包括 XXL-JOB、部署等写操作；执行目标及含义由 CLI/skill 解释，默认 cwd 为绑定项目。agent 仍遵循具体任务授权，不自行扩大任务范围。通用 shell、直接文件写入、自行联网、其他 MCP/Apps/插件/技能和审批扩权保持关闭；Flux 是明确开放的例外，不能据此宣称话题完全无写入能力。话题模式在重启、解除绑定、再次 `/resume` 后保留；原有本人专用可写话题不变。

查询只接受项目内相对路径，拒绝符号链接、特殊文件、隐藏文件/目录、`config.json`、credentials/secret 命名文件及 `.env/.pem/.key/.p12/.pfx` 文件。单文件最多 1 MiB；每次读取最多 24,000 字符，列表/搜索最多 100 条，并明确返回截断标志。规则不识别任意业务文件中的秘密，群成员应只加入允许查看项目代码的群。

只读话题在任务空闲且连续5分钟无收发后自动休眠（后台每30秒检查），保留话题和历史；已有交流时下次同话题消息恢复原会话，空白会话则关闭后按需新建，首问只提交一次。新建结果未知时不自动再次创建，需本人查询处理。正在执行或状态未知时不休眠，私聊和可写话题不适用。网关重启后已有交流的绑定恢复并重新计时；已关闭的空白会话保持待新建状态。本人显式 `/death` 仍解除绑定，不会被新消息自动恢复。

Flux 需要本机已安装，skill 从 `~/.agents/skills/flux/SKILL.md` 按需读取，登录及配置使用本机现有 Flux 环境。`flux` 接收不含程序名的 `args` 数组、可选 `stdin` 文本和 `timeout_ms`（默认60秒）；原样传参，不解释 shell，不提供交互终端。stdout、stderr、退出码返回给 agent，保留凭据脱敏；不再限制日志200行、固定端点、服务片段或返回字段。保留并发2个、进程输出4 MiB、单流回复24,000字符的资源边界并标记截断。超时/取消不代表远端操作回滚，应查询原操作状态，不能盲目重发。升级后需新建 `/ask` 话题获取 `flux` 和 `flux_skill`；旧话题工具列表无法原地更新，调用旧 `flux_query` 会提示新建，原历史保留。

当前协议验证版本为 Codex CLI 0.155.1。项目文件查询边界依赖工具禁用与网关校验；Flux 由网关在宿主机运行，不受 Codex 的 `sandbox=read-only` 约束。升级后端后应重新运行集成测试。

### 图片消息

私聊或已绑定话题中可以直接发图片，或发送带图片的富文本。单独发图默认请求分析；同条文字与图片一起交给当前 agent 会话；Codex/pi 执行中也能补图，Claude 须等待完成或先停止。权限与文字一致：可写话题仅本人，只读话题群成员均可发送；群主消息流不接收图片任务。

每条最多 5 张静态 PNG/JPEG/WebP/GIF，单张最多 5 MiB、2000 万像素。图片下载后先验证格式与解码；任意图片无效、超限或无法获取，整条消息不会提交给模型。图片不写入项目目录，Codex 仍按原有机制保存会话输入。文件、视频、音频与动态图暂不支持；管理命令请单独发送纯文字。

下载使用飞书消息资源接口，应用需具备相应资源读取权限。群话题免 @ 仍需 `im:message.group_msg` 权限；图片能力不替代该权限，也不启用只读会话的 shell/view_image/外部工具。

## 私聊命令

| 输入 | 行为 |
| --- | --- |
| `/cc` | 查看当前 agent 与可选列表 |
| `/cc codex`、`/cc claude` | 切换 agent，各自绑定和历史独立保留 |
| `/help`、`/projects` | 帮助、允许的项目 |
| `/new god` | 在配置项目中新开并绑定会话 |
| `/sessions god` | 查看该项目的历史，结果有下一页游标时可继续查询 |
| `/resume <会话ID>` | 恢复当前 agent 的历史；Codex 还可接入共享后端中的活动会话 |
| 普通文字 | 空闲时开始一轮；Codex 支持执行中补充，Claude 明确拒绝执行中追加 |
| `/status` | 查询状态和最近回复 |
| `/stop` | 中断当前 turn，不删除历史 |
| `/death` | 停止当前任务后解除绑定，以便其他聊天接入 |
| `/approve <请求码>`、`/deny <请求码>` | 单次审批，也可点击对应卡片（详情不全或会话级扩权须在终端批准） |
| `/answer <请求码> {"问题ID":["回答"]}` | 回答当前 agent 的交互问题 |

`/cc` 仅 `ownerOpenId` 可操作。私聊选择 Codex/Claude/pi，默认 Codex；群主消息流可选 codex/pi，只影响新话题，话题内不能切换。切换本身不创建会话、不调用模型、不复制上下文；首次选择 Claude/pi 后用 `/new 项目名`。切回时恢复该 agent 原绑定。Codex 未加载的历史会话可恢复后切回；目标恢复后须确认空闲。当前会话活动或未知时先 `/stop`、`/status`，目标会话活动或未知时提示具体 agent 和会话 ID，当前 `/stop` 不会停止目标会话；只读来源须先 `/death`。选择和各后端绑定重启后保留，停放会话不能被其他聊天占用。

通过 `/new` 创建的 Codex 会话使用 `danger-full-access` 与 `never`，恢复时保留该权限；旧会话和外部历史保留原权限，不自动提权或批准挂起请求。Claude 只管理本网关创建的独立会话，不接管另一个 Claude 终端的活动任务，不提供群只读问答。所有 agent 共用配置项目文件目录，上下文独立不代表文件隔离。

Claude 使用官方 SDK 的持久化会话，网关 SQLite 仅保存索引、当前状态和最近回复摘要。默认沿用本机 Claude 认证，环境变量仅传递必要的运行/认证项（包含本机登录账号 `USER`），不传飞书密钥。使用 `CLAUDE_CONFIG_DIR` 时需保持目录不变；执行路径或配置目录变化会使 Claude 不可用，须恢复原配置或使用新 `stateDir`。

Claude 不加载用户/项目 settings、磁盘 hooks、插件、MCP 或 CLAUDE.md，只开放 Read、Glob、Grep、Edit、Write、Bash、AskUserQuestion。本网关创建的 Claude 会话每轮使用 `bypassPermissions`，允许本机完整文件和命令访问，不启用执行沙箱或项目路径门禁；无需执行审批。澄清问题仍经 `/answer` 回答，停止或完成后旧问题失效。升级 SDK 后应重新运行真实 SDK 集成测试。

重复推送不会重复提交。提交超时、断线或崩溃后不自动重发任务；重启后用 `/status` 查看原任务。改变身份、项目、后端或旧 `allowedGroupIds` 配置时须换一个 stateDir，防止旧绑定被用于新的接收范围。群内 `/bind` 保存到 SQLite，不修改配置，也不需要换 stateDir。异常退出若残留 `instance.lock`，确认其中 PID 对应的旧网关已停止后，仅删除该锁目录；保留 SQLite。

## 升级与重启

本次代码更新需要重启 god 网关，Codex 共享后端无需重启。先正常停止旧网关，保留当前 `config.json`、`.env` 和整个 `stateDir`，再启动：

```sh
node --env-file=.env src/cli.mjs start --config config.json
```

升级前先停止旧网关并备份整个状态目录。新版本首次打开旧状态库时，在事务中保留原 Codex ID、路由、只读来源和输入去重记录，添加后端选择和 Claude 索引。旧程序不能识别多 agent 路由；回滚须停新程序并恢复升级前数据库备份。旧版 `allowedGroupIds` 中的群级绑定不再自动路由，原记录仍保留；由本人在对应群 `/bind` 后，使用原会话 ID `/resume` 建立话题入口。不要为了新增群修改旧允许列表或删除 SQLite。新版本运行后，旧程序不能识别新话题路由，不能直接用旧程序继续操作同一个状态目录。

还需在飞书应用后台核实群内用户消息权限已发布，并在目标群实际验证免 @ 收发与审批卡片；代码测试不代表应用权限已开通。本次多 agent 修改已按授权部署；未修改应用权限或发送飞书测试消息，部署记录见下方。

## Hermes 复用范围

TypeScript 消息算法来源于 Hermes 提交 `593aa74c6182ce2e5e23bc102daaaae71710c05d`，保留 [MIT 许可](src/feishu/HERMES-LICENSE) 和 [来源说明](src/feishu/SOURCE.md)。

- `src/feishu/messages.ts`：文字/富文本/图片引用规范化、Markdown 行构造、Unicode 分片及单次审批卡片。
- `src/feishu/transport.ts`：官方 Node SDK 长连接与请求、话题目标检查、受限图片下载及 sharp 完整解码。
- `src/feishu.mjs`：保留每目标发送队列和进度消息管理，直接调用 TypeScript 传输，不再启动 Python 子进程。

`python/`、`test/python/` 和抽取脚本暂保留为旧版迁移对照，不由启动路径加载；其依赖无需为运行网关安装。`test/fixtures/feishu-normalization.json` 由迁移前 Python 实现生成，Node 测试直接核对内容、发送人及话题元数据。

## 验证

```sh
npm test
npm run check
npm run test:integration
```

单元测试覆盖消息权限、审批与跨聊天隔离、重复输入、排队、持久化、失败不重试、Hermes 富文本与分片，以及真实 SDK 请求构造。集成测试使用隔离 CODEX_HOME、真实 Codex app-server、本地 Responses 模型 fixture 、实际 CLI 终端和协议客户端验证创建、恢复、由终端发起的活动 turn 的 steer/interrupt。Claude 集成同样使用隔离 HOME / CLAUDE_CONFIG_DIR、真实 SDK 与本地 Anthropic Messages 模型 fixture，验证无执行审批的 full access、磁盘配置隔离、本机网络与项目外文件访问、图片、问答、重启恢复及中断。测试不使用用户模型凭据。

`npm run check` 校验 JavaScript 语法和 TypeScript 类型。集成测试的 PTY 驱动需要 Python 3；只有回看旧版传输时才需要 `uv sync --frozen --python 3.13` 和 `npm run test:python`。

四项改造已完成：105项单元、3项真实SDK/CLI集成及JS/TS检查通过，独立复审无剩余Critical/Important。最终证据见[实施计划](docs/loopx/plans/2026-09-21-multi-agent.md)。服务已按授权启动，认证和连接检查通过；图片显示、卡片点击及命令收发仍需实际验收。


### pi 私聊与群聊

私聊发送 `/cc pi`，再 `/new 项目名`。已绑定群由本人发送 `@机器人 /cc pi`，之后的 `/new`、`/ask` 和普通 @ 提问都会使用 pi；`@机器人 /cc codex` 改回默认。旧话题继续原后端。群 `/sessions` 查询当前默认后端，并补充本群已有绑定；管理 pi 会话时复制完整 `pi:UUID`，例如 `/resume pi:UUID`、`/status pi:UUID`。群裸 UUID 始终表示 Codex，避免改默认后误操作旧会话。

pi 仅管理本网关创建的会话；历史在 `stateDir/pi-sessions`，执行状态及路由仍在原 SQLite。支持文字、图片、执行中补充、停止、重启恢复；`/stop` 会清空待处理补充再中断。正常重启停止网关拥有的 pi 任务，保留历史；崩溃后仍存活或无法确认的进程保持未知，不重发、不接管。`/status` 可查状态，不能把未知任务当成已完成。

本人可写会话开放 pi 原生 read/bash/edit/write/grep/find/ls；只读话题只开放现有 project_query、flux_skill、flux，保留项目路径、敏感文件和成员权限限制，Flux 仍允许其完整原生命令。pi 不加载第三方扩展、skills、模板或项目可执行设置；保留上下文规范文件。模型和认证使用本机原路径，设置在内存中覆盖，关闭自动重试及启动包安装，不写全局 settings.json，不转发飞书凭据。模型能力仍取决于本机配置。

pi 接入已通过173项单元、JS/TS及真实pi专项验证，独立审查问题已关闭；全量集成中原有Codex共享历史恢复测试仍失败。本轮实现尚未部署。上线前停服务并备份 stateDir；新增 pi 话题后，旧版本不能直接读取新状态，回滚应使用升级前备份。

## 代码边界与新增 agent

- `src/gateway.mjs`：身份授权、聊天路由、去重、每聊天队列、命令、审批 token 和展示。
- `src/agents/contract.ts`：统一会话、输入、状态、事件、能力与交互合同。
- `src/agents/codex.mjs`：Codex RPC、历史分页、实时订阅补偿、只读能力与原生审批转换。
- `src/agents/pi.mjs`、`pi-worker.mjs`：pi 生命周期、官方 SDK/RPC 子进程与受控只读工具桥。
- `src/agents/claude.ts`：Claude SDK、受控子进程、工具权限、独立会话恢复与执行状态。
- `src/store.mjs`：路由、后端选择、消息去重和 Claude/pi 会话索引；各 SDK 拥有完整对话历史。
- `src/feishu/`：TypeScript 消息处理与官方 SDK 传输。

接入 Grok 等后端时，实现 Agent 合同和对应的事件/审批转换，再在 `src/cli.mjs` 注册适配器。非 Codex 会话使用 `backend:原生ID` 内部标识；网关不需要了解新后端的 RPC。需明确声明 steer、只读等能力并提供合同测试；群默认只允许 Codex/pi；话题固定创建时后端，不随注册或群默认变化而改变。

旧版真实私聊收发已有下方验收记录；本次话题模式、话题审批卡片和真实模型调用尚未完成飞书端验收，测试不代表新版本已上线。实现和合同见[设计](docs/loopx/design/2026-09-20-feishu-codex/概要设计.md)。

2026-09-20 验证记录：Node 单元测试 26 项、Python 单元测试 8 项全部通过；1 项真实 Codex 集成测试通过（含独立 codex exec 保存的历史与真实 TUI 发起的活动任务）；JavaScript/Python 语法检查、依赖锁定检查及抽取重现检查通过。独立安全审查发现的审批详情不足已修复并复审，未余留 Critical/Important。

## 本机接管状态（2026-09-20）

已按用户要求将原飞书机器人从 Hermes 切到 god。Hermes 的 `platforms.feishu.enabled` 已设为 `false`，旧网关服务已停止；原配置备份位置保存在 `.state/cutover.json`。god 已使用飞书消息 API 核验的本人身份，当前允许群为 `[]`。

god 网关与 Codex 共享后端以本机后台进程运行，PID 分别记录在 `.state/gateway.pid`、`.state/codex-app-server.pid`，日志分别为 `.state/gateway.log`、`.state/codex-app-server.log`。该段为历史手工运行记录；当前自启方式见上方“本机命令与自动启动”。正在运行时不要重复启动。飞书中 `/help` 可验证收发，`/new god` 创建项目会话。

切换后验收：用户已在飞书发送 `/help` 并确认收到 god 命令帮助，真实私聊收发验证通过。真实模型任务、群内操作与审批卡片尚未在此应用中验证。

## 项目群话题改造验证（2026-09-20）

本次 40 项 Node 单元测试、12 项 Python 单元测试通过。真实隔离 Codex 集成测试通过：除原有 CLI 历史和终端实时控制外，新增同群两个话题共享 cwd、同时执行、单独 steer/interrupt、结果回到各自话题的验证。飞书发送使用 fixture；Python 检查真实 SDK 的话题回复、分片与卡片请求构造。空会话重新接入及网关重连后的首次执行、结果订阅、快速完成去重和新旧轮次审批交错均有回归覆盖。JavaScript/Python 语法检查通过，抽取的 vendor 文件保持不变。独立审查发现的问题已修复并复审，未余留 Critical/Important。本机网关已按用户随后授权重启加载新版本，飞书话题模式待真实应用联调。

本机重启记录（2026-09-20）：已正常停止旧网关并启动新版本，Python 飞书适配器存活、状态锁及话题迁移完成，原有 1 条私聊路由保留，Codex 共享后端连接检查通过且后端未重启。升级前 SQLite 快照位于 `.state/gateway-before-topics-20260920-235604.sqlite`。运行 PID 继续以 `.state/gateway.pid` 为准；此记录不代表真实群话题和卡片已验收。

### 2026-09-21 只读问答验证

`/new` 本人专用可写、`/ask` 群成员共享只读已实现。44 项 Node、12 项 Python、2 项真实隔离 Codex 集成及 JavaScript 语法检查通过。只读集成覆盖初建、客户端重连、后端冷重启，7 类未开放工具的强制调用均被拒绝；项目读取成功，越界与隐藏文件读取失败。配置和全局规范保留，外部工具/notify 未运行。独立安全审查无 Critical/Important。Python 与 vendor 保持不变，文档本地引用通过。测试使用模型和飞书 fixture，不代表真实群联调；2026-09-21 已按用户授权重启网关加载本次修改：网关 PID 37799、飞书 worker PID 37800；Codex 后端 PID 89041 保持不变。启动标记和协议连接检查通过，1 个原路由及 1 个项目群绑定保留，路由模式及只读身份表迁移成功。重启前 SQLite 备份位于 `.state/gateway-before-ask-20260921-010345.sqlite`。真实群内 `/ask` 收发尚未联调。

2026-09-21 群内联调诊断：真实 `/ask` 已成功创建飞书话题及只读 Codex 会话，但应用已授权权限只有群 @ 消息接收，缺少 `im:message.group_msg`。以同一机器人身份查询该话题消息，API 返回 230027：`Lack of necessary permissions, ext=need scope: im:message.group_msg`。因此话题内免 @ 的前置应用权限尚未满足；需在飞书应用后台开通群消息读取权限并按后台要求发布生效。未自动修改应用权限。网关和话题绑定正常，未通过轮询或重发规避权限。

### 2026-09-21 图片消息验证

图片及图文支持已实现，沿用原会话、身份与读写权限。50 项 Node、15 项 Python、2 项真实隔离 Codex 集成及 JavaScript 语法检查通过，依赖锁定检查通过。真实 Codex 收到 image 输入，空闲 start、活动 steer、只读重连和后端冷重启均有覆盖。新增损坏/超限图片拒绝、大图历史单 item 分页、首轮快速完成且终端已开新轮时按 turnId 补发的回归。独立安全复审未余留 Critical/Important。集成 HTTP fixture 对主动中断导致的 ECONNRESET 做了明确处理，其他异常仍失败。

当前仅代码和依赖就绪，尚未重启网关加载图片功能；未修改飞书应用权限，真实飞书图片收发尚待联调。已核验应用具有 `im:resource`，仍缺少 `im:message.group_msg`，话题内免 @ 消息的接收因此仍受阻。权限管理页面已在浏览器打开，但自动化无法访问右侧权限控件。

`/death` 已替换旧 `/detach`：运行中先停止，确认停止后解绑；空闲直接解绑。停止失败、超时或终端已开启新轮次时保留绑定，不自动重试。仅本人可用；群话题内请回群主消息流 `@机器人 /death 会话ID`。`/stop` 仍仅停止任务。

2026-09-21 death 改造验证：62 项 Node、2 项真实隔离 Codex 集成、语法及文档引用检查通过，独立复审无剩余 Critical/Important。真实后端已验证群内及私聊活动任务停止后解绑。代码尚未重启加载；本次未提交、推送或修改飞书权限。

`/resume` 已替换旧 `/use`，恢复原会话及上下文，原 `/ask` 会话恢复后仍只读。任务开始后在你的原消息上添加 **[了解]** 表情，不再发送“任务已开始：ID”。它仅表示成功提交，不代表任务已经完成；结果和错误照常回复。需 `im:message.reactions:write_only`（当前应用已开通）或 `im:message`。表情发送失败不重发任务、不补发开始文字，记录到网关日志。

2026-09-21 resume/了解回执验证：66 项 Node、16 项 Python、2 项真实隔离 Codex 集成及语法检查通过，独立复审无 Critical/Important。新命令、原消息表情目标、只读恢复及回执失败不重发均已验证。代码尚未重启加载，真实飞书表情显示待联调。

### 2026-09-21 最新重启状态（08:16）

已按用户明确授权正常停止旧网关并加载当前代码：图片输入、`/death` 停止并解绑、`/resume` 和原消息 [了解] 回执均已部署到本机进程。网关 PID 48993，Python worker PID 48994；Codex 共享后端 PID 89041/89042 未重启。启动日志无错误，实例锁匹配，Codex连接检查通过。重启前后 routes/project_groups/thread_modes 各1条记录完整一致。SQLite备份：`gateway-before-resume-ack-20260921-081628.sqlite`，位于 `.state`，权限600。以上新功能“尚未重启”的记录均为此次重启前状态。实际飞书图片和表情显示仍待用户端验收，未发送测试消息或修改飞书权限。


### 2026-09-21 多 Agent 部署更新（用户授权“重新部署一下”）

部署前确认旧网关PID63374、共享后端PID89041均已退出，旧socket无人监听；完整备份配置/SQLite后清理对应残留锁和socket，恢复Codex共享后端并启动新版网关。当前网关PID48550，共享后端入口PID48420。飞书认证及机器人身份校验通过，网关存在持续HTTPS长连接；Claude本机已登录。2条原会话均已在原项目恢复为idle，2个群绑定、2条只读来源、68条消息记录及旧metadata逐项摘要一致，config.json和.env字节未变。生产网关没有Python子进程。

备份：`.state/gateway-before-multi-agent-20260921T035134Z.sqlite`及同名前缀`.config.json`，权限0600；部署记录：`.state/restart-multi-agent.json`。依赖检查、JS/TS检查、Codex协议检查均通过。未发送飞书测试消息或发起模型任务；实际`/cc`交互、图片与卡片显示仍待用户端验收。上文多Agent“尚未部署”的陈述为本次部署前状态。
## 会话输出推送

默认只推送从飞书发起或成功补充的任务。接入已有会话后，本地终端发起的新任务不会自动把进度、回复、结果和审批发到飞书；`/status` 仍可主动查看，发送任务文字可以继续或补充当前会话，`/stop` 仍可停止当前任务。

在机器人私聊或对应群话题中，本人可以发送：

- `/sync`：查看当前推送范围。
- `/sync on`：同步当前会话的全部新输出，包括本地发起的任务。
- `/sync off`：恢复仅推送飞书发起或补充的任务。

开关按绑定保存，重启保留；更换绑定会话默认关闭，不补发历史。群成员不能改变开关。一次飞书任务完成后，本地新轮次仍保持静默。升级前的活动任务没有来源记录，可用 `/status` 查询或显式开启同步。

## 2026-09-21 项目绑定与会话恢复修复

允许同项目多群并保持私聊独立；补齐Claude认证环境USER；Codex未加载历史会话可恢复后切回，恢复后仍复核空闲。163项单元测试、真实Claude SDK/共享Codex两项集成及JS/TS检查通过，独立审查无遗留发现。真实Codex集成覆盖未加载停放会话经/death后切回且不发模型请求；真实Claude SDK在重启服务环境下识别本机登录。

已按用户授权重启网关，PID53759且ready=true，共享Codex后端PID48420保留。2条项目群、6条路由、1条agent选择、4条只读来源及2条Claude会话记录逐项保留，配置/凭据文件未变，SQLite迁移和完整性检查通过。备份为`.state/gateway-before-session-fix-20260921-230302.sqlite`。未发送飞书测试消息，用户端收发未代测。
