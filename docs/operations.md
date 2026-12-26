# 运维与开发指南

首次安装见 [README](../README.md)，飞书命令见[使用指南](usage.md)。本文说明可重复执行的操作；单次部署和验收证据见[历史归档](history/2026-09-readme-records.md)。

## 本机服务

macOS 应用通过 `npm run build:app` 构建，`npm run test:app` 验证，`npm run install:app` 安装并迁移已有源码服务。LaunchAgent 指向 `~/Applications/Darwin.app/Contents/MacOS/god`，在用户登录后自动启动。`god` 与 `.god` 等价，可在任意目录使用；应用配置从 `~/Library/Application Support/darwin` 的 `config.json` 和 `.env` 读取。

| 命令 | 行为 |
| --- | --- |
| `darwin install` | 安装命令及登录自启，立即启动；重复安装不覆盖已有配置 |
| `darwin start` | 启动已安装网关；复用可用的 Codex 共享后端；默认地址缺失时调用 daemon start，自定义地址沿用独立启动 |
| `darwin stop` | 停止网关，保留下次 start 或登录自启 |
| `darwin restart` | 正常停止后重启 |
| `darwin status [--json]` | 查看安装、进程、启动就绪状态、退出码和日志路径 |
| `darwin ui [--delivery UUID]` | 申请一次性配对并在浏览器打开工作台或指定交付 |
| `darwin logs [--lines N]` | 查看最近日志；N 为 1～1000，默认 100 |
| `darwin check` | 检查配置及 Codex 协议连接，不连接飞书、不调用模型 |
| `darwin uninstall` | 停止网关并移除自启和本安装的命令，保留配置、日志、会话及 Codex 后端 |

网关停止或重启会停止它拥有的 Claude/pi 任务，独立进程组中的 Codex 共享后端及任务继续运行。正常退出超过 30 秒时，macOS 会回收网关进程组。异常退出后 launchd 会重启网关，恢复路由但不重发输入；状态未知的 Claude/pi 任务不会被自动重发或接管。

启动时会尝试恢复已绑定会话以订阅后续输出；恢复失败保留绑定，只记录 `gateway.session_restore_failed` 诊断日志，不主动向聊天发送恢复失败通知。需要继续时可用 `/resume` 手动恢复。

`/new` 创建新的 Codex 会话，但复用网关配置的共享后端进程。终端或桌面的登录变化不保证旧进程立即更新认证。遇到 `401 / invalid_api_key` 时，核对 默认 daemon 的 `~/.codex/app-server-daemon/daemon.stderr.log`（自定义 CODEX_HOME 时相应调整）、旧独立后端的 `.state/codex-app-server.log` 与网关启动日志的 `codex.auth_state`；确认共享后端没有活动任务后再重启该后端；默认地址使用 `codex app-server daemon restart`，旧 god 启动的独立后端需先核对 `.state/codex-app-server.pid`、进程身份和活动任务，完成迁移后由 daemon 接管。若修改了网关的连接地址，需重启网关加载新配置。单独 `darwin restart` 会复用仍存活的旧后端，不能代替后端重启；不要删除状态库或批量终止其他 Codex 进程。

普通私聊的 Codex 会话若本轮明确失败且无活动、排队或未确认运行，可直接 `/cc pi`、`/cc claude` 切换，或 `/death` 解绑；不需要会话 ID。`/stop` 会说明异常原因与退出方式。未知提交、停止超时和新活动轮次仍阻止解绑，原任务不会自动重发。

诊断事件以 JSON 行写入 `.state/gateway.log`，含 `time`、`event`、`backend` 及适用的 `runId`、`sessionId`、`turnId`、`collaborationId`、`method`、`error`。可用 `darwin logs --lines 200` 查看，或用 `rg '协作或运行编号' .state/gateway.log` 关联创建、提交、结束、RPC、交付和卡片错误。错误会脱敏并限制长度，不记录用户输入、工具参数或完整协议载荷。`codex.connected` 记录版本，`codex.auth_state` 仅记录认证类型，不验证凭据能否调用模型。原始 Codex 后端日志由 Codex 自身维护，不受网关脱敏器控制。

默认控制地址（当前 `CODEX_HOME`，未设置时为 `~/.codex` 下的 `app-server-control/app-server-control.sock`）由 Codex daemon 管理。地址缺失或断链时，god 仅调用 `codex app-server daemon start` 并验证协议，不删除链接、不写自己的后端 PID、不回退启动裸 app-server。命令不支持、失败或超时会报错，不自动重启共享任务。自定义 socket 保留原启动方式。

启动时若发现 Codex 连接异常、前次 god 启动进程仍活着或状态未知，不会重复创建后端或删除未知文件。其他后端继续服务。

网关启动时无法连接 Codex，或运行中因 daemon 升级等原因断线时，会按配置的 `socketPath` 自动重连。首次等待 1 秒，连续失败时等待时间翻倍，最长 30 秒。每次只进行一次握手，成功后恢复当前绑定且未休眠的 Codex 会话订阅。重连不会重启共享后端，也不会重发模型输入、工具调用或审批。断线前的审批码失效，结果不明的任务请先在原会话用 `/status` 核实。网关退出时停止重连，`check` 和 `doctor` 仍只检查一次。

日志中的 `codex.disconnected`、`codex.reconnect_failed` 和 `codex.reconnected` 分别表示断开、一次重连失败和协议握手恢复。单个会话恢复失败会记录 `gateway.session_restore_failed`，不会阻止其他会话恢复。

| 位置 | 内容 |
| --- | --- |
| `~/Applications/Darwin.app` | 原生启动器、内置 Node、编译后的程序、生产依赖；不含用户配置 |
| `~/Library/Application Support/darwin/config.json`、`.env` | 身份、项目、后端路径及凭据 |
| `~/Library/Application Support/darwin/tasks/` | 当前安装的定时任务实现 |
| `config.json` 的 `stateDir` | SQLite 绑定、去重、会话索引、运行/交付及定时任务状态 |
| 同一 SQLite 的 `session_metadata`、`handoffs` | 会话名称/收藏/归档、最后管理范围及绑定代次；交接草稿、来源/目标/运行关联 |
| `stateDir/.god-cache` | 输入附件与导出快照（默认保留 7 天、上限 1 GiB） |
| `stateDir/.health.json` | 带 PID 和时间戳的运行快照，不含正文或凭据 |
| `stateDir/pi-sessions` | pi 对话历史 |
| `~/Library/Application Support/darwin/.state/gateway.log` | 网关日志 |
| `~/Library/Application Support/darwin/.state/codex-app-server.log` | 由服务启动的 Codex 后端日志 |
| `~/Library/LaunchAgents/dev.god.gateway.plist` | 当前用户的自启配置，记录路径和运行环境，飞书密钥留在 `.env` |

开发目录的源码和依赖可独立修改，不影响已安装应用。项目仍是 agent 的工作目录，`config.json` 引用的项目路径需要保留。不要直接移动已安装的应用；服务和命令入口使用它的绝对路径。应用更新使用安装脚本，不在运行中手动覆盖。已安装服务时，不要并行手工启动第二个网关。

安装生成的 LaunchAgent 使用当前用户 HOME，PATH 去重并排除临时 shell/Codex 目录。Node/Codex 位置变化后，在含新依赖 PATH 的终端重新运行 `darwin install`（或重新安装 App）：本安装的启动配置会刷新并重启，失败恢复原描述文件；其他安装仍拒绝覆盖。不要把另一台机器的 plist 直接复制过来。App 内置 Node，但 Codex CLI、模型认证和项目目录仍是本机依赖。

`darwin doctor` 的 `ok` 表示核心检查没有失败，`degraded` 表示仍有需处理项。可选 Flux CLI/skill 缺失和未确认运行会明确列为 warning；模型账号和 Flux 平台权限仍需真实请求才能验证。Flux 可用 `.env` 中的 `FLUX_BIN`、`FLUX_SKILL_PATH` 指定本机绝对路径，不读取其他用户目录。

构建使用 esbuild 打包本项目代码，保留 SDK 的生产依赖和原生资源，随应用附带官方 Node 运行时。产物针对当前 macOS 架构，经过本机 ad-hoc 签名，未做 Developer ID 公证。Codex CLI、Flux、模型登录和项目目录仍使用本机配置。打包不会包含 `.env`、会话库、定时任务或开发依赖。`npm run test:app` 将应用复制到临时目录，用内置 Node 检查搬迁、依赖与 worker/SDK 行为，不修改正式产物。

### 工作台服务与开发

飞书需求文档读取复用本机 `lark-cli docs +fetch --doc <URL> --as user --format json`。CLI 必须能从服务 PATH 找到并已拥有用户授权；Darwin 不执行自动登录或权限扩展。只读 Agent 不直接执行该 CLI，正文由宿主按采用版本提供。CLI 的 `length` 是 UTF-8 字节数，`total_length` / `offset` 是字符位置，分页按 Unicode 字符推进。未完整读取、缺少 CLI 和失败都保留明确状态，不用失败结果冒充正文。

工作台由同一个网关进程提供，默认监听 `127.0.0.1` 的随机端口。`config.json` 可选配置 `workbench.enabled`（默认 true）、`port`（默认 0）和 `skillRoot`（默认 `~/.agents/skills`，含 clarify/spec）。源码运行前执行 `npm run build:ui`；应用构建会自动打包 React 界面及 Cocoa/WKWebView 薄壳，不需要独立前端服务。

`stateDir/workbench.json` 是权限 0600 的本机握手描述，含只用于申请一次性票据的 bootstrap 凭据；不要复制或分享。票据放在临时 URL fragment，页面配对后移除，建立 HttpOnly/SameSite Strict 会话及 CSRF 校验。服务重启使旧票据和会话失效。`darwin ui --url` 仅用于本机桌面桥接，输出同样不得发到聊天或日志。不要将本机端口反向代理成团队入口。

`packages/god-core` 复用 Store/Runs 与工作区/本机接口，`god-workflow` 拥有交付和发布状态，`god-integrations` 转换 Meegle/Flux/Git 事实，`god-ui`、`god-desktop`、`god-feishu` 提供入口。所有入口使用同一 SQLite 与调度器；手动来源配置、任务、快照、产物、外部操作和事件记录持久化于 `wb_*` 表。现有 WorkItems 自动执行与交付竞争同一来源所有权，发布按准确平台资源预留。

交付工作区位于 `stateDir/workbench-worktrees`，检查基线位于 `workbench-evidence`。首版不自动删除交付证据；不要单独删除工作区、ownership 或 unknown 记录来“解锁”。恢复根据原 attempt、Run、提交、平台申请和命令进程证据判断。Flux 没有返回原申请 ID 且不能准确查询原任务时，会保持未知，不使用平台最新任务冒充原结果。

本机重编译串行执行，Go 项目的 build/test/vet 检查须配置 `agent-go`。本仓库验收包括 `npm run check`、串行 Node 全套、应用构建及 `test:app`；工作台 E2E 使用临时 Git、真实本地检查、两个已配对 HTTP 客户端和可控模型/发布适配器。真实平台读取、真实模型执行和业务环境发布应分别记录，不把 fixture 结果称为已上线。

## 前台运行与 Codex 终端共享

前台运行需要先启动 Codex 共享后端。以下命令均在项目根目录执行；示例使用项目内 `.state/codex.sock`，请将 `config.json` 的 `socketPath` 改为同一绝对路径。已有状态目录的配置变更须遵循下文迁移规则。

```sh
mkdir -p .state
chmod 700 .state
codex app-server --listen "unix://$PWD/.state/codex.sock"
```

保持后端运行，在另一个终端进入项目目录：

```sh
node --env-file=.env src/cli.mjs check --config config.json
node --env-file=.env src/cli.mjs start --config config.json
```

`npm start` 也调用前台入口，但需自行提供环境变量。退出网关不会关闭共享 Codex 后端。使用 Codex 官方 standalone 安装时，也可通过 `codex app-server daemon start` 启动；daemon 使用自己的默认 socket，配置需相应调整。若当前 CLI 不支持 daemon 管理，默认地址启动会明确失败；需先准备支持该命令的 Codex 安装，或按本节使用明确的自定义 socket。

终端必须连接与网关相同的后端，才能补充或停止同一活动任务：

```sh
codex --remote "unix://$PWD/.state/codex.sock"
codex resume --remote "unix://$PWD/.state/codex.sock" <会话ID>
```

自定义 socket 时，后端 `--listen`、终端 `--remote` 与网关 `socketPath` 必须一致，父目录应为用户私有目录。设置 `CODEX_HOME` 后也要检查三者是否一致。

普通独立启动的 `codex` 进程不会自动成为共享后端的活动任务，但保存过的 CLI 历史可以恢复。空会话在第一轮输入前可能尚未持久化；先发送一条任务，再从另一终端恢复。

## 升级、配置迁移与回滚

升级应用版或从已有源码服务迁移时，在仓库执行：

```sh
npm ci
npm run check
npm test
npm run build:app
npm run test:app
npm run install:app
```

安装前完成产物签名与可执行性检查，然后停止旧服务，将配置、凭据、定时任务、整个 `stateDir` 和旧应用备份到 `~/.local/state/god-app-backups/` 的独立目录。首次迁移复制配置到应用数据目录，保留身份、项目和会话范围；后续升级沿用应用目录中的配置。服务就绪及 `darwin doctor` 的连接检查成功后才报告安装成功；失败自动恢复旧应用、服务入口和状态文件，并恢复原先运行的服务。

备份含私有数据，不要分享。部署成功后需要手动回滚时，先 `darwin stop`，再用匹配的备份同时恢复应用、配置、状态目录、LaunchAgent 与命令入口。不要直接启动旧应用访问升级后的数据库。

仅开发调试时可以使用源码服务 `./bin/darwin.mjs install`。它与应用版共用同一服务名，不能同时安装；应用版安装后应使用 `god` 管理。维护尚未迁移的源码服务时：

1. 使用 `darwin stop` 正常停止网关。
2. 备份 `config.json`、`.env` 和整个 `stateDir`，保留备份的私有访问权限。
3. 更新代码，在项目目录执行 `npm ci`。
4. 使用 `darwin start` 启动，检查 `darwin status`、日志和 `darwin check`。
5. 在飞书验证受影响的实际操作。进程就绪或协议检查通过，不代表消息、图片、卡片和免 @ 权限均已验收。

状态库迁移会保留原 Codex ID、路由、只读来源和去重记录，并加入后端选择及 Claude/pi 索引。旧程序不能直接处理新版本的多后端或话题路由；回滚须停止新程序，恢复升级前数据库备份，再运行匹配的旧版本。

工作台将 `workitem_schema` 提升到 3，保留原工作项与动作记录，增加交付和共同所有权表。旧版明确拒绝该库；不能只替换旧应用来降级。安装器在服务停止后备份完整状态，失败恢复匹配旧应用和数据库。构建格式 2 的身份校验还覆盖界面与原生桌面程序；应用自更新映射须包含这些产物。

会话中心升级在同一迁移事务中增加整理和交接表，只从当前绑定回填管理范围，不用旧运行记录推断群归属。整理字段、路由范围及绑定代次持久化；解绑后重新绑定仍能识别旧草稿，防止旧卡片启动交接。归档不删除历史或路由。仍应备份整个 stateDir，不只备份新表。

管理卡片复用已订阅的 `card.action.trigger`，无需新增飞书菜单事件或额外服务。按钮令牌保留在进程内，有效期 30 分钟，重启后由用户重新打开界面。交接草稿和关联持久化；重启把未完成 preparing/starting 记录标为 unknown，不自动执行创建、提交或发送。ready 草稿可从「交接记录」重开；正文沿用 retentionDays，过期清理正文但保留关系。数据库回滚不能撤销已发生的原生 Agent 执行或飞书消息。

身份、项目范围、后端路径或旧 `allowedGroupIds` 属于状态范围校验的一部分。修改这些配置时，应使用新的 `stateDir`，或按已批准的迁移方案保留原绑定；不要删除 SQLite 或绕过校验来启动。群内 `/bind` 写入 SQLite，不修改配置，也不要求更换 `stateDir`。

从旧群级路由升级时，`allowedGroupIds` 保留原值供迁移和指纹检查；本人在对应群 `/bind` 后，用原会话 ID `/resume` 建立话题入口。不要为新增群修改旧允许列表。

异常退出若残留 `instance.lock`，先确认其中 PID 对应的旧网关已经停止，再仅删除该锁目录，保留 SQLite。不能仅凭一条旧部署记录判断进程已退出。

## 后端配置与权限

### Codex

已验证协议版本为 Codex CLI **0.155.1**。本网关 `/new` 创建的可写会话使用 `danger-full-access` 和 `never`，恢复时保留该权限。旧会话和外部历史保持原权限，不自动提权或批准挂起请求。只读会话依赖工具禁用与网关路径校验限制项目访问；升级后端后应重跑相关集成测试。

### Claude

依赖固定为 Claude Agent SDK **0.3.278**，配套 CLI **2.1.278**；默认使用 SDK 自带程序，也可配置 `claudeBin`。认证沿用本机登录或 `ANTHROPIC_API_KEY`，只传必要的运行和认证环境变量（包括 `USER`），不传飞书密钥。使用 `CLAUDE_CONFIG_DIR` 时须保持目录稳定；可执行路径或配置目录变化会使适配器不可用，需恢复原配置或使用新 `stateDir`。

Claude 管理网关创建的独立私聊会话及协作成员会话；协作可从私聊或项目群发起。它不接管其他终端的活动任务，也不提供普通群问答。完整对话由官方 SDK 持久化，SQLite 只保存索引、状态和最近回复摘要。

若本机 Claude 通过 `~/.claude/settings.json` 的 `env` 使用自定义接口，需将连接配置单独放进项目 `.env`：`ANTHROPIC_AUTH_TOKEN`（或 `ANTHROPIC_API_KEY`）、`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL`，以及需要的 `ANTHROPIC_DEFAULT_*_MODEL`。网关不会读取全局 settings；修改 `.env` 后执行 `darwin restart`。认证失败会明确提示检查这些字段。

Claude 对临时模型接口错误默认最多重试 2 次，可在 `.env` 中用 `CLAUDE_CODE_MAX_RETRIES=0`～`3` 调整。这是同一轮内部的 API 请求重试，不会重新提交任务或重放已执行的工具；认证错误仍直接失败。接口服务错误会显示分类及接口域名。

普通可写会话只开放 Read、Glob、Grep、Edit、Write、Bash、AskUserQuestion，不加载用户或项目 settings、磁盘 hooks、插件、MCP 或 CLAUDE.md。每轮使用 `bypassPermissions`，允许本机完整文件和命令访问，不启用执行沙箱或项目路径门禁；无需执行审批。澄清问题通过 `/answer` 回答，停止或完成后旧问题失效。升级 SDK 后应重跑真实 SDK 集成测试。

### pi

依赖固定为官方 SDK **0.87.1**，在独立 Node 子进程中运行 RPC，无需另装全局 CLI。仅管理网关创建的会话，不导入外部历史或接管活动终端。历史在 `stateDir/pi-sessions`，路由、索引、执行状态和最近回复保存在 SQLite。

认证和模型配置来自 `~/.pi/agent` 或 `PI_CODING_AGENT_DIR`；可选的 `piProvider`、`piModel` 仅影响新会话，恢复会话保留原模型。设置在内存中覆盖，不写全局 `settings.json`，关闭自动重试和启动时包安装。第三方扩展、skills、模板及项目可执行设置不加载，保留上下文规范文件；不向子进程转发飞书凭据。

飞书 `/model` 的会话选择和入口默认另存于原 SQLite，优先用于飞书发起的任务，不改上述全局设置或定时任务定义。升级自动增加模型表及 Claude/pi 型号摘要列；旧数据没有选择时保持原生行为。备份和恢复仍以整个 `stateDir` 为单位。

网关将 pi 单次模型请求超时限制为最多 120 秒（本机配置更短时沿用），同时关闭 agent 层和接口层自动重试；接口超时会结束本轮并给出错误提示。

可写会话开放原生 read/bash/edit/write/grep/find/ls。只读话题只开放 `project_query`、`flux_skill` 和 `flux`，沿用[使用指南](usage.md#共享问答的工具范围)中的项目路径、敏感文件、成员权限及 Flux 例外。

### Flux 运行要求

Flux 需在宿主机安装，沿用本机登录与配置，skill 位于 `~/.agents/skills/flux/SKILL.md`。它由网关执行，不受 Codex `sandbox=read-only` 约束。

工具接收不含程序名的 `args` 数组、可选的 `stdin` 文本和 `timeout_ms`（默认 60 秒）。参数原样传入，不解释 shell，不提供交互终端。返回 stdout、stderr 和退出码，并保留凭据脱敏；不限制为固定端点、服务片段、日志 200 行或固定返回字段。

最多并发 2 个进程，单进程输出上限 4 MiB，回复中 stdout/stderr 各最多 24,000 字符，超出时标记截断。超时或取消不代表远端操作回滚，应先查询原操作状态，不能盲目重发。

旧 `flux_query` 话题的工具列表不能原地更新；需新建问答话题才能使用 `flux` 和 `flux_skill`，旧历史保留。

## 运行诊断与容量配置

`darwin status` 区分进程状态与最近的飞书连接状态。`darwin doctor`（或 `darwin doctor --json`）检查配置、目录权限、依赖、Codex 协议连接及飞书应用认证，不发送消息、不调用付费模型。Claude/pi 凭据是否真正可用、飞书资源权限是否生效仍标为“未验证”，须由实际请求确认。运行快照每 15 秒更新，超过 45 秒或 PID 不匹配即视为未知。

`config.json` 可调整以下限制，修改后重启生效：

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `retentionDays` | `7` | 结果正文、卡片及附件快照保留天数 |
| `cacheMaxBytes` | `1073741824` | 附件缓存总量；满时拒绝新快照，不淘汰未过期文件 |
| `maxConcurrentRuns` | `2` | 网关聊天与定时任务共享的全局执行容量 |
| `maxConcurrentPerAgent` | `1` | 每个 Agent 的执行容量 |
| `maxQueuedRuns` | `20` | 等待队列上限，`0` 表示不排队 |
| `taskMissedPolicy` | `"skip"` | 错过排程默认跳过；`"once"` 仅补一次 |

缓存目录不得作为项目根或包含项目根。只读项目查询无法访问隐藏缓存；文档解析使用无凭据环境的 worker，最长 15 秒、V8 堆上限 128 MiB，DOCX/XLSX 的 ZIP 解压总量上限 32 MiB。这是有界解析，不是操作系统沙箱。原生 Agent 历史和项目导出文件不受缓存保留期影响。

## 开发与验证

```sh
npm test
npm run check
npm run test:integration
```

`npm test` 覆盖权限、路由、跨聊天隔离、审批、去重、排队、持久化、失败不重试及消息转换。`npm run check` 检查 JavaScript 语法和 TypeScript 类型。

集成测试使用真实 Codex CLI、Claude/pi SDK，配合隔离的配置目录和本地模型服务模拟响应，不使用用户模型凭据。覆盖会话创建与恢复、图片、工具权限、交互、中断及活动任务补充；共享 Codex 测试还会驱动真实终端。终端驱动需要 Python 3，生产网关无需 Python、uv 或 Hermes 运行时。

附件交付通过飞书文件上传和文件消息接口完成，复用 `im:resource` 及消息发送权限；仅在网关收到有效的当前任务声明时上传。每次只读取和上传一个有界文件快照，避免多个话题同时导出时积累文件缓冲区。上传、发送或取消结果未知时不自动重试，重启不自动恢复旧交付队列；本人可按运行编号显式补发尚未过期的保存结果。用户侧用法见[导出文件](usage.md#导出文件到飞书)。

阶段通过数量、失败和未验收范围记录在对应[多后端实施记录](loopx/plans/2026-09-21-multi-agent.md)、[pi 实施记录](loopx/plans/2026-09-29-pi.md)及[历史归档](history/2026-09-readme-records.md)，不作为持续通过的保证。最近 pi 交付记录中，原有 Codex 共享历史恢复集成测试仍失败；升级后应以当前命令输出为准。

### 代码入口

| 模块 | 职责 |
| --- | --- |
| `src/gateway.mjs` | 身份授权、路由、去重、每聊天队列、命令、审批 token 和展示 |
| `src/agents/contract.ts` | 统一会话、输入、状态、事件、能力与交互合同 |
| `src/agents/codex.mjs` | Codex RPC、历史分页、实时订阅补偿、只读能力及原生审批转换 |
| `src/agents/claude.ts` | Claude SDK、子进程、工具权限和会话恢复 |
| `src/agents/pi.mjs`、`src/agents/pi-worker.mjs` | pi 生命周期、SDK/RPC 子进程和受限工具桥 |
| `src/store.mjs` | 路由、后端选择、去重和 Claude/pi 会话索引；完整历史由各后端保存 |
| `src/feishu/cards.mjs` | 帮助、系统通知与定时报告共用的有界 Markdown 卡片构造 |
| `src/runs.mjs`、`src/cache.mjs` | 共享执行容量、运行/交付记录、显式补发及有界快照缓存 |
| `src/attachments.mjs`、`src/attachment-worker.mjs` | 有界附件解析；只读会话仅获得提取文本 |
| `src/health.mjs` | 无模型调用的 doctor 与运行快照 |
| `src/artifacts.mjs` | 附件声明解析与项目文件快照校验；Gateway 管理交付生命周期 |
| `src/scheduler.mjs` | cron 定时任务：加载 tasks/ 目录、无头执行 agent 会话、状态持久化和卡片推送 |
| `src/feishu/` | TypeScript 消息处理与官方 Node SDK 传输 |

新增后端时实现 Agent 合同及事件、审批转换，并在 `src/cli.mjs` 注册。非 Codex 会话内部使用 `backend:原生ID`，网关不依赖其 RPC 细节。适配器须声明执行中补充、只读等能力并提供合同测试；注册新后端不会自动扩大群可选范围，也不改变旧话题归属。详细约束见[技术设计](loopx/design/2026-09-20-feishu-codex/概要设计.md)。

## 定时任务

项目只提供通用调度和推送能力，具体任务由每位使用者自行实现、安装和维护。默认不安装任何任务。本机 `tasks/` 已被 Git 忽略；公共示例放在 `examples/tasks/`，不会自动加载，也不会因为设置了某个凭证就启用。

网关启动时加载 `tasksDir`（默认项目根目录的 `tasks/`）下全部 `*.mjs` 任务定义，按 5 字段 cron（分 时 日 月 周，本机时区）调度无头 agent 会话；完成后把结果组装成飞书互动卡片推送到本人私聊。人工请求（审批、提问）在无头模式自动拒绝，模型自行继续；超时从准备会话开始计时，覆盖 prompt、启动与执行阶段，`timeoutMinutes` 默认 30、上限 360。超时请求中断；未确认停止则保留 `unknown`，不自动重跑。状态持久化在原 SQLite；升级时一次性导入旧 `scheduled-tasks.json`，原文件保留用于备份，但不再更新。首次启用等待下一计划时间，重启默认跳过错过的排程。全局 `taskMissedPolicy: "once"` 或任务级 `missedPolicy: "once"` 可补最近一次，任务级设置优先；默认均为 `skip`。

先创建 `tasks/` 并添加自己的 `*.mjs`，或按需复制[跑鸭示例](../examples/tasks/yayarun-daily.mjs)，修改项目、模型、调度和提示词后在私聊执行 `/tasks validate`、`/tasks reload`。`tasksDir` 也可指向仓库外的个人任务目录；若使用仓库内其他目录，请自行将其加入 Git 忽略规则。升级前备份自己的任务实现，任务状态文件不包含源码。

在机器人私聊中使用：`/tasks` 查看全部任务及下次执行时间；`/tasks run 任务ID` 立即执行一次。还可用 `/tasks pause|resume|stop|recover|history 任务ID` 管理，详见[使用指南](usage.md#管理定时任务)。任务接口如下：

```js
export default {
  id: 'my-task',            // 必填，唯一；字母数字下划线横线
  agent: 'codex',            // 必填：codex / claude / pi
  project: 'god',            // 必填，config.json projects 中的项目名（即工作目录）
  schedule: '0 7 * * *',    // 必填，5 字段 cron，本机时区
  enabled: true,             // 可选，默认 true
  timeoutMinutes: 30,        // 可选，默认 30，1-360
  mcpServers: {},            // 可选，claude / pi：显式注入 MCP 服务器
  tools: ['mcp__server'],    // 可选，claude / pi：允许的 MCP 工具（支持 server 前缀和 * 后缀）
  missedPolicy: 'skip',      // 可选：skip 跳过错过排程；once 仅补一次
  // piProvider: 'codex',   // 可选，仅 pi：覆盖此任务的供应商，不修改聊天默认值
  // piModel: 'gpt-6-astra', // 可选，仅 pi：覆盖此任务的模型
  // piModelFallbacks: ['magpie/provider/model'], // 可选，仅 pi：未产生工具调用时按顺序换模型重试，最多 3 个
  // requireMcpResult: true,// 可选，仅已配置 MCP 的 pi：至少一次成功调用才算任务完成
  async prompt(context) {    // 必填；context: { now, lastRunAt, state, config }
    return '要发给 agent 的完整指令';
  },
  async card(result) {       // 可选；自定义飞书卡片对象，缺省用 Markdown 卡片
    return { /* 飞书卡片 JSON */ };
  },
};
```

任务模块和 prompt 函数在网关进程中执行，只应加载可信代码；超时能停止异步等待，无法抢占死循环等同步 JavaScript。重载不改变本轮定义，后续运行使用新定义。任务以可写会话在 `project` 目录运行，拥有该项目完整文件权限，请仅添加自己编写的任务。凭证类信息写在项目 `.env` 并在任务模块中读取环境变量，不要提交到 Git。cron 无匹配时间（如 2 月 30 日）会在 `/tasks` 中显示无法计算，不会执行。

pi 任务按“任务指定模型 → `piModelFallbacks`（如有）→ 当前默认模型”尝试，候选去重，每个至多一次。默认模型在每轮开始时读取：优先使用网关 `piProvider` / `piModel`，未设置的字段取 pi agent 目录 `settings.json` 的 `defaultProvider` / `defaultModel`；均未设置时保留 SDK 默认选择。不会把任务指定模型写回用户默认设置，后续修改默认模型会在下一轮生效。每次尝试用独立会话直接启动对应模型，主模型被删除不影响备用 worker 启动。

`piModelFallbacks` 可声明 1-3 个 `provider/model` 完整名称。所有回退（包括默认模型兜底）仅在**明确未提交的准备阶段失败**或**首个工具调用之前已确认结束并报错**时进行；一旦产生任何工具调用（包括 MCP 读取和 bash），即使失败也不再重试，避免重复写入或重复推送。`prompt()` 每个任务运行只生成一次，回退复用相同输入，函数失败不回退。切换时保存上一尝试的会话/轮次元数据并清空当前轮次，不能将新会话与旧 turnId 拼接。回退次数仍受任务总超时限制，全部失败时卡片会列出尝试过的模型。`unknown`、主动停止、任务总超时及模型接口超时都不回退；有明确未提交证明的准备失败仍可换模型。默认模型也不可用时明确失败，不循环重试。

pi 任务的 MCP 当前支持 Streamable HTTP：`{ type: 'http', url: 'https://example.com/mcp', headers: { Authorization: process.env.MCP_TOKEN } }`。必须显式配置 `tools`；连接和凭证保留在 god 进程，pi 子进程只收到工具定义和调用结果。普通聊天和只读会话不会获得这些任务专用工具；pi 的全局扩展仍不会加载。工具错误、没有成功读取 MCP 数据（启用 `requireMcpResult` 时）或模型失败都会生成失败卡片，避免把“准备调用工具”当作报告。HTTP 工具调用不自动重发。

跑鸭示例 `examples/tasks/yayarun-daily.mjs` 展示 **pi / codex / gpt-6-astra**、每天本机时间 07:00 的配置。只有使用者将它复制到自己的任务目录，并在 `.env` 配置 `YAYARUN_AUTHORIZATION` 后才会启用。示例只开放 `runyay_get_*` 查询工具，不修改跑鸭训练计划；项目、模型和执行时间均可按个人需要修改，不是网关的默认任务或全局默认值。

### Hermes 来源与旧实现

飞书消息算法来自 Hermes 提交 `593aa74c6182ce2e5e23bc102daaaae71710c05d`，保留 [MIT 许可](../src/feishu/HERMES-LICENSE)和[来源说明](../src/feishu/SOURCE.md)。`messages.ts` 负责文字、富文本及图片引用规范化、Markdown 行构造、Unicode 分片和单次审批卡片；`transport.ts` 使用官方 Node SDK 处理长连接、请求、话题目标检查、受限图片下载及 sharp 完整解码。`src/feishu.mjs` 保留每目标发送队列和进度消息管理。

`python/`、`test/python/` 和抽取脚本仅保留为旧版迁移对照，启动路径不加载它们，旧配置中的 `pythonBin` 不再使用。`test/fixtures/feishu-normalization.json` 来自迁移前 Python 实现，Node 测试用它核对内容、发送人和话题元数据。仅在核对旧版传输时才需要执行 `uv sync --frozen --python 3.13` 和 `npm run test:python`。


## 协作任务运行与升级

协作使用原 SQLite Store 新增 collaborations、collaboration_members、inspection_sessions 及话题唯一索引，迁移与既有多 Agent 表处于同一事务。项目资格按真实路径和持久递增 ticket 派生；不要手动删除 unknown 运行或清空 ticket 来绕过正在执行的任务。停止尚未确认时继续占用，明确结束后才释放。

升级前停止网关并备份完整 stateDir；回滚须先确认所有外部执行停止，再恢复升级前数据库并启动对应旧代码，不能让旧版忽略新协作的项目占用。配置和凭据不需为此变更。新版本重启保留方案、公开讨论、成员及原生运行标识；不会自动继续模型执行。恢复查询不把缺失 ID 的提交当成已结束。

每个协作子运行在原 run_records 中标记 source=collaboration，并含 collaborationId、stage、generation、sessionId、turnId；按运行编号查日志和交付记录。inspect 策略固定保存，不能通过普通恢复将其提升成 write。独立审查使用新 inspect 会话；普通 /ask 的 Flux 例外不变。

代码快照用于版本比较与审查材料：最多 4000 文件、8000 非 Git 目录项、单文件 1 MiB、快照总字节 32 MiB、单次完整差异材料 1 MiB。Git 清单使用固定参数，不执行仓库 diff/textconv/fsmonitor 工具。敏感文件和二进制文件只保存摘要，其变化无法形成完整审查材料时阻止通过。快照与公开讨论保存于协作记录，模型原生历史仍由各后端拥有；stateDir 按原规则只限本机用户访问。

原位卡片更新失败只记诊断，不自动补发替代面板；原消息 ID 保留，可显式刷新。阶段回复通过 Runs 保存交付状态，可在任务面板查看或补发原结果，不重新执行模型。真实 Feishu 账号权限和 UI 仍需部署后人工验收，本地协议测试不能代替。

### 输入恢复与启动分类

启动时先按输入的持久提交证据分类，再收敛旧运行。明确未提交的新格式输入进入 `awaiting_resume`，旧未提交运行结束但不丢弃输入；`submitting` 无确认记录进入 `unknown`，不会重发；`accepted` 保留原生会话和轮次身份。入口曾标为 handled 的排队输入同样参与恢复，不只查询 inbound 的 received 记录。

本人从 `/dashboard` 的待恢复输入确认继续，创建新的 attempt/run，旧关联保留。绑定 revision、模型 revision（包括改回原值）、权限和资源检查必须通过。停止准备中的恢复会取消该输入，不能在资源下载返回后再启动。doctor 的「待恢复输入」仅报告数量及入口，不输出正文。正文保留期不因等待确认延长；回滚仍先停止实例、核实活动执行并使用升级前完整状态备份。

### 渠道目标升级

目标状态采用独立的渠道、账号、private/group 与话题标识。现有字符串和旧话题只在兼容入口或迁移时按本实例飞书 appId 解释，身份不通过进程全局变量传递。Store 在事务中迁移绑定、偏好、入站去重、整理作用域、输入及观察绑定、交接、协作、运行、交付和资源缓存键；私聊协作由原 scope 与归属记录识别，不能按有无 topic 推断成群聊。旧群未确认指令继续静默处理，不新增群授权。

`target_schema=1` 与升级后的身份指纹同时提交；旧二进制的原身份校验会拒绝升级库。迁移异常回滚，归属冲突拒绝猜测。更新前停止旧实例并备份整个配置、SQLite 和缓存；回滚必须使用升级前备份，先核实外部执行已经结束，不能让旧程序直接读取新库。

发送给 open_id 收件者的地址与实际 chat_id 不做全局互换。飞书适配器保留 SDK 返回的实际会话回执；管理卡片逐消息绑定渠道、账号、实际会话、原消息和本人，回调后续操作也在该实际会话执行。缺少 open_id 卡片实际会话回执时不注册动作、不重发；PATCH 沿原卡片已确认的会话。后台运行保留原收件者地址，不借一次回执批量重绑其他记录。

### GitHub 来源证据与故障

gh 是宿主外部依赖，配置保存绝对 `cliPath`；应用包经 CLI 显式导入包含来源模块，不包含 gh 或用户凭据。doctor 区分已启用来源的程序缺失、执行权限、业务适配器未就绪及最近运行态故障，不调用真实平台业务接口；真实主体与目标权限在来源读取时检查。未启用来源不会增加 CLI 依赖检查。当前构建通过同一注册工厂包含 GitHub 与 Meegle；CLI 存在仍不代表目标空间、类型与账号权限已经验证。来源错误不影响聊天或其他来源，scanUnavailable 不撤销策略；积压预算满只标 scanBackpressured。认证冲突则单调失效 authGeneration，旧 attempt 不得继续。

CLI 使用 argv 数组与结构化 JSON；每请求 15 秒、stdout+stderr 合计 1 MiB 预算，POSIX 专有进程组只终止本次调用派生的 CLI 树，超时／取消／超输出会关闭本次管道并有界结束，无自动重试／登录。超时、退出、取消、输出预算或 JSON 错误仅记录分类，不输出原始 stderr、header、token。PR 检查本地 HEAD 使用只读 git rev-parse；没有拉代码或执行不可信分支的预检。

协议依据（2026-10-29，只读核实官方文档及本机 gh --help）：[gh api](https://cli.github.com/manual/gh_api) 支持固定 hostname／结构化请求；[Issue GraphQL](https://docs.github.com/en/graphql/reference/issues) 与 [PR GraphQL](https://docs.github.com/en/graphql/reference/pulls) 的 editor、lastEditedAt 区分原作者与编辑者；[repository activities](https://docs.github.com/en/rest/repos/repos#list-repository-activities) 提供 ref／before／after 与 Link 游标；当前[官方 OpenAPI schema](https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json) 的 activity 合同使用 actor／activity_type／timestamp（页面历史示例中的 pusher／push_type 与该 schema 不同，实现严格使用 schema，不猜测兼容形状）；[compare](https://docs.github.com/en/rest/commits/commits#compare-two-commits) 提供 merge-base；[trees](https://docs.github.com/en/rest/git/trees#get-a-tree) 的 truncated 必须为 false；[blobs](https://docs.github.com/en/rest/git/blobs#get-a-blob) 读取固定对象内容。不会把 compare/files 的可截断 patch 当完整审查证据。push 证明缺失、接口不可用或可选归因分页未完成时仅保留未归因上下文，不借旧 pusher，也不阻止独立可信正文／评论与完整 diff 的处理；已确证的身份冲突仍失效认证代次，可选证明遇到 scope／仓库身份不符时拒绝该证明且不跟随其目标；必需事实／diff 请求失败仍拒绝该批读取。

测试仅 fake provider／CLI 和临时文件，未访问真实 GitHub／Meegle／飞书业务数据、未请求付费模型。启用目标账号仍需只读核实 CLI 版本、GraphQL 字段、权限与实际 repository activity 能力；本文与夹具不构成真实联调成功证据。

GitHub 每轮扫描包含配置仓库的历史集合，checkpoint 只是完整批次入库标记，不是增量时间水位；超预算后需本人显式调整配置。全工作项累计 1000 事实／256 KiB 上限在每页、每个事实和上下文追加时检查，超限立即停止该项后续分页／线程；预算只属于当前 read，失败不阻塞其他来源或聊天。业务内容摘要与 editor／push 归因和文件证据分开保存，baseline 中的旧正文或旧 head 不因后续补齐证明而触发；真正的新可信内容、head 改变和有序 A→B→A 仍可形成新处理代次。

工作项平台动作账本使用 `workitem_schema=2`。Store 打开已知 v1 库时先验证 v1 的稳定身份指纹，再在同一 SQLite 事务中建立 `external_drafts`／`external_actions`、更新 schema 和指纹；未知未来版本拒绝打开，旧 P005 运行时拒读 v2 库。可变 sources 配置不加入全局身份指纹。升级前需保留完整状态库备份；回滚先核实外部原生执行及平台写动作，再恢复整个备份，不让新旧版本共用已升级数据库。

`external_actions` 的 sending／unknown 使用真实 provider、规范 host、容器、类型及对象 ID 唯一门禁。GitHub 仓库大小写归为同对象；Meegle 项目 key 保留权威大小写。正文按原期限清理，门禁、目标、原认证引用、动作摘要和远端 ID 不随正文清理。进程在发送后退出而没有远端回执时，持久 sending 在启动恢复时转为 unknown，保留同一对象门禁与原草稿核实入口；只有本人显式只读核实，不自动重放。核实使用动作原持久目标／认证身份，即使来源已暂停，也不能偷偷换当前账号。准确评论 ID、作者及完整内容摘要关联才能核实为 delivered；源轮询在回执落盘前通过已确认完整动作标识、真实作者、对象和内容记录观察到的远端 ID，这只是核实线索，不自动消除 unknown。

健康快照仅包含草稿待确认、局部失败、unknown／sending 数量，正文与凭据不会进入健康诊断。本人私聊 `/dashboard` 的回写详情显示具体动作状态和核实入口；普通 `/resend` 只补发原聊天结果。GitHub 写入协议采用固定 hostname 和稳定 GraphQL viewer ID；评论通过 [Issue comments API](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment)，Issue／PR 的关闭重开通过对应 GraphQL mutation，核对新的 [ClosedEvent／ReopenedEvent](https://docs.github.com/en/graphql/reference/issues#closedevent) 真实 actor 和准确节点读回。对象创建者不是状态动作作者。

Sources 在真正 writer 调用前的本地认证、对象／状态检查或读取失败，通过运行时品牌错误提供确定未执行证据，动作记 failed；原始 CLI/API 返回的 submitted:false 不作为证明。真正 POST／mutation 调用开始后的超时、坏响应、退出码或落盘失败仍为 unknown。实际模型输入的业务身份、context／prompt 摘要和版本证明在提交 fence 冻结；同一业务后续补齐证明不会改写原输入或使其实际结果失效。新平台预览绑定当前证明，证明变化使旧预览失效；业务正文或 PR SHA 对改变不能借旧结果回写。

服务关闭先停止 WorkItems 发现／调度并取消来源 CLI 进程组；晚到扫描不入库、不推进水位，已登记未提交工作仍等待本人恢复。平台写调用已经开始时取消仍保留 unknown 门禁，须核实，不能自动重发。来源 `cliPath` 和 `profile` 保存在持久 config.json，选择稳定的绝对程序路径，避免临时 shell 目录；更换外部工具路径后更新配置并重新安装服务。App 不携带 gh/meegle、用户配置、凭据或来源快照。

Meegle 的只读适配器使用固定 profile 的 auth status 与 user me 校验真实 host/user_key，并按真实类型及字段元数据读取详情、完整 MQL 集合和工作流动作。MQL 采用 session_id/group_pagination_list，扫描未完整时不提交批次。仅对完整字段操作记录中唯一最新且精确匹配的标题或描述字段修改归因；缺少匹配证明或富文本转换不明确时只作上下文。新建内容仅在完整操作记录中有唯一创建事件、对象与创建者一致、创建时间按明确时区及原始精度相符，且该字段无后续修改时归因。按本轮裁定不读取或监听 Meegle 评论，评论变化本身不触发处理。GitHub 评论规则保持。Meegle 的 labels/assignees 筛选映射尚未验证，配置这些非空筛选时来源明确不可用；节点仅发现当前 doing 节点的 confirm 动作，rollback 未声明支持。来源默认不启用；显式配置后支持本人确认的评论、状态流 transition-state 和节点 confirm。评论发布后或 unknown 核实时单独读回，只有原对象、实际 creator、完整正文摘要及可见动作标识唯一匹配才登记评论 ID；add 的 success 本身不是投递证据。一个末尾 LF 是唯一允许的传输归一化。状态/节点没有准确调用事件时只登记 state_satisfied，不冒充原调用 delivered。
