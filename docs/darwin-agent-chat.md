# Darwin 本机交互 Agent

Darwin 接受自然语言目标，保存自己的会话与步骤，直接向你配置的模型 API 请求一个结构化的下一步。模型不直接运行工具，Darwin 检查并执行允许的动作，把真实观察结果交还给模型，再决定下一步。旧的交付、渠道、会话和 `darwin agent verify-head` 不变。

## 启动终端 Agent

在交互式终端直接输入 `darwin`，马上可以在终端界面编辑目标。启动目录就是本次工作目录：不要求选择或登记项目，也不会跳到父目录、子仓库或其他已配置项目。配置好默认模型后，运行 `darwin agent setup --trust-default` 可以仅为这个确切模型和 API 地址启用按 Enter 直接发送所输入的文字。没有该确认、或地址与模型变更时，Darwin 仍先显示接收方；拒绝会返回可编辑草稿。

Git 目录中，裸启动只能读取当前目录内已有的 Git 跟踪文件，即使当前目录只是仓库子目录。打开普通新对话不会把旧对话、文件名或代码随文本自动发送。同一窗口可延续最近四轮不涉及工具的文字聊天，文件轮次不会加入这份上下文，退出或换模型便清空；模型实际请求读取、检查、列出或搜索时，Darwin 会另行询问用户，要不要执行并把这一步的结果发给同一模型。拒绝仍可聊天。非 Git 目录仍可对话，但不会读取所在目录或下面的仓库。裸启动在 Git 目录默认使用 Manual 逐次确认本地编辑；完整权限和边界见下方说明。`darwin --plain` 关闭 TUI，`darwin --help` 和管道调用只显示帮助。Mac 应用仍可从 Finder 打开。

兼容的终端默认使用全窗口界面：顶部显示 Darwin，中部查看会话和工具结果，输入区固定在底部两条细线之间，模型、目录和已建立的会话 ID 放在输入框下面，会话开始后，权限行显示实际档位。正文用 `›` 表示已提交输入，用 `●` 表示实际模型回复；仅请求仍未返回时才显示等待或重试状态，不模拟流式输出。网络临时失败或等待超时时，前台交互最多自动重试当前模型请求 10 次，不重跑本轮或任何工具。每个模型步骤（包含退避和重试）最多 120 秒，整轮最多 135 秒；可用预算优先于次数。后台与独立续接不自动重试，原有 60 秒模型步骤和 90 秒整轮上限不变。认证、拒绝、格式错误和取消不自动重试。输入文字会替换占位提示；`Ctrl-J` 换行，`PgUp/PgDn` 浏览会话。未信任的模型接收方须先确认，项目数据仍单独审批，退出后恢复原终端画面；会话仍按原有本地回执保留。非兼容或过小的终端可用原行式界面，也可主动运行 `darwin --plain`。

若从源码运行而 `darwin` 不在 PATH，可创建一个指向仓库 `bin/darwin.mjs` 的命令链接。无需安装后台服务：

```sh
mkdir -p "$HOME/.local/bin"
ln -s /仓库绝对路径/bin/darwin.mjs "$HOME/.local/bin/darwin"
export PATH="$HOME/.local/bin:$PATH"
darwin
```

首次使用，在源码仓库根目录或 Mac 应用的数据目录创建 `config.json`，其中 `stateDir` 必须已存在。裸启动无需配置 `projects`；显式项目模式要求状态目录在项目外。开启本机对话无需飞书配置。最小配置示例：

```json
{
  "stateDir": "/私有状态目录绝对路径"
}
```

然后运行 `darwin agent setup` 配置自己的模型。Darwin 原生 Agent 不读取 Pi 的配置、登录或技能。当前原生传输支持 OpenAI 兼容的 Chat Completions 接口（下方使用示例域名，不是预配置提供方）：

```json
{
  "projects": {"demo": "/项目绝对路径"},
  "stateDir": "/私有状态目录绝对路径",
  "modelProviders": {
    "my-provider": {
      "baseUrl": "https://model-api.example/v1",
      "apiKeyEnv": "DARWIN_MODEL_API_KEY",
      "models": [{"id": "your-model"}]
    }
  },
  "defaultModel": {"provider": "my-provider", "id": "your-model"}
}
```

推荐只写环境变量名。若不使用环境变量，可在应用私有 `config.json` 中把该供应商的 `apiKeyEnv` 删除，改成 `"apiKey": "YOUR_PRIVATE_TOKEN"`，二者不能并列。内联值只允许放在当前用户的普通独立私有文件（例如 `0600`）中；所在目录必须私有（例如 `0700`），不能有符号链接，且必须位于所有 Git/项目工作树之外。不要把文件提交、发送或共享；应用升级创建的私有配置备份也会包含该值。设置向导仍只接收环境变量名，不回显内联值。配置后运行 `darwin`，确认显示的模型和确切接口地址才可发送；启动、配置、列模型本身不发送请求。本地模型只在显式接受本机 HTTP 且目标为 `127.0.0.1` 或 `[::1]` 时允许使用 HTTP。只给实际支持推理档位的模型声明可选的 `efforts`（例如 `["low","medium","high"]`），Darwin 按当前会话档位发送 `reasoning_effort`，不猜测服务端能力。

## 显式命令（兼容）

```sh
node bin/darwin.mjs agent chat --project demo --config /绝对路径/config.json
node bin/darwin.mjs agent chat --project demo --resume <会话ID> --config /绝对路径/config.json
node bin/darwin.mjs agent chat --project demo --status <会话ID> --config /绝对路径/config.json
```

`projects.demo` 指向 Git 工作树根，`stateDir` 需存在且不能位于该项目内。使用自己在 `modelProviders`、`defaultModel` 显式配置的模型。不需要飞书配置、运行中的 Darwin 服务或新增 SDK。现有已安装命令尚未更新时须从源码入口运行。

每次新开或续接会话都会询问是否向选定模型服务发送问题、近期会话摘要和为完成目标而读取的项目内容。不希望发送的项目不要选用；这里只过滤隐私路径和明显密钥文件名，不是内容级秘密扫描。不会向模型自动加载本机技能、额外项目上下文或原生命令工具。模型如果选错格式或请求未开放动作，不能执行该动作。工具结果和模型报告不是授权。

## 交互指令

- `/help` 查看列表（Tab 可补全）；`/exit` 退出，`/quit` 仍可使用。未知斜杠命令不发给模型。若要发送以 `/` 开头的普通文本，多写一个 `/`，例如 `//src/main.mjs`。
- `/model` 列本机注册模型和当前模型，不验证云端可用性。`/model 编号` 明确同意后切换到新会话，不发旧上下文、不改全局设置。会话绑定实际模型及 API 地址；显式续接时二者任一变化都会拒绝。旧 Pi 会话仍可用 `--status` 离线查阅，但不会带着旧历史向新连接发送，请新开会话。`/effort [档位]` 查看或设置模型支持的推理档位，仅影响当前会话。
- `/clear` 新开空白会话；`/fork` 则用最近最多四轮未调用工具的普通对话摘录开启分支。两者都保留旧回执，不沿用旧操作、权限或特殊输入。`/resume [ID]` 查看同项目可续接的普通回执并在确认后用原模型恢复，不会接管锁、恢复未核实的操作或重放动作。
- `/status` 看当前回执，`/context` 核对下一轮可能外发的上下文范围，`/agents` 看本机子代理状态，`/diff` 查看当前项目已跟踪改动的本机摘要和有限行级补丁（不执行外部 diff 或转换器）。
- `/skills [show 名称]` 列出 Darwin 本机目录 `~/.darwin/skills/<名称>/SKILL.md` 或本机预览，不向模型发送。`/mcp` 仅列本机 Darwin `config.json` 的可选 `mcpServers` 映射中的名字，不输出连接细节；交互 Agent 不会连接它们或继承约定的 MCP 能力。

- 工具活动默认显示简短回执（如 `Read`、`Edited`、`Checked syntax`），以及实际结果、未执行或待核对的状态。按 `Ctrl+O` 或输入 `/details` 展开本次会话里已经获准的本地工具输出；`--plain` 使用 `/details`。展开不重新运行工具，也不会发送网络请求。文件摘录和修改预览有长度上限，只保留在当前会话内存，不进入诊断日志；新开、切换或恢复会话不恢复这些摘录。等待状态和回执不展示模型的私有推理。
- `/logs [行数]` 查看当前终端这次运行的最近事件；启动失败后可用 `darwin agent logs --lines 50`，支持 `--session ID`。诊断记录仅存本机私有目录 `~/.darwin/chat-diagnostics-v1`，滚动保留；不写提示词、模型正文、文件内容、凭据或错误原文。现有网关命令 `darwin logs` 不变。

## 能力和边界

- 默认只读。支持列出、字面搜索、分段读取已跟踪的普通文本文件。隐藏目录、符号链接、硬链接及典型密钥路径不开放。输入、单文件大小、搜索量、步数、会话长度、模型等待均有上限。
- 普通交互会话的 Git 工作目录默认 **Manual**。可读取范围内已有的已跟踪普通文本文件；修改前显示原文、替换、行号和摘要，每次由你确认。裸启动仍限定在当前目录及子目录，不提升到 Git 根；非 Git 目录维持 **Chat only**。读取结果发送给模型仍按既有外发批准规则。
- **Plan** 可只读探索，不修改。**Accept edits** 需通过 `/permissions accept-edits` 在当前会话明确启用；仅同一目录中由当前用户拥有、工作字节与 Git 暂存及提交一致的普通文件可免逐次编辑确认，未满足时回到 Manual 的逐次编辑确认。每次编辑仍需本轮确切读过同一份字节，再核对路径、索引和文件身份。特殊或无法检查的文件属性（例如扩展属性、ACL）不通过此交互编辑入口，即使在 Manual；Linux 需要系统 `/usr/bin/python3` 读取属性名，未找到时不启用这种写入。该授权不跨会话/模型，也不授权额外外发、发信、命令、提交或发布。Shift+Tab 只切换已授权的模式；用 `/permissions` 查看或选择。专用修复等写入入口仍要求原有独立工作树。不要与其他进程同时修改。
- **Bypass permissions**：在符合条件的 Git 目录中以普通用户运行 `darwin --dangerously-skip-permissions`，首次发送前确认，再进入底栏显示 `bypass permissions on` 的模式。它跳过当前目录内已支持的本地编辑审批，包含已修改的跟踪文件；不开放 shell、额外路径、特殊文件、Git 暂存/提交或项目数据外发。仍核对同一轮读取、字节摘要、路径和文件元数据。使用独立 worktree 可减少误改。仅当前交互会话有效，重开、清空、恢复和换模型时不会继承。
- 检查工具只会用固定的 Node 语法解析检查 `.mjs` 或 `.cjs` 的确切字节，不执行项目代码。这个证据只证明指定文件、摘要和验证方式，不证明功能、测试或整体目标成功。没有通用命令、项目测试运行、外部工具和网络访问动作；模型传输本身由已配置的提供方承担。
- Ctrl-C 取消。正常关闭可按同一 ID 接着聊，复用有限的最近摘要，而不重做工具动作；不等于自动恢复停在半途中或启动后台任务。进程异常退出或未核实写入时不会抢锁、接管或重复写；先用命令行 `--status ID` 只读查看证据并人工核对，必要时另开新会话。会话私有记录不会存工具返回的完整源码，但会保存用户输入、模型答复和精简凭据，请勿把敏感内容写入会话。
- 下方七项均有有边界的本机入口；通用自动验收、项目测试、无人值守的模型续作仍不在此版本；已确认的只读约定可由单独进程运行。

原生终端 Agent、子代理、茶话及着落的原生只读续接均用 Darwin 自己的运行时；已有飞书网关的可选 Pi/Codex/Claude 兼容后端是另一条入口，未被移除，也不会被原生 Agent 调用。

本地验证：`node --test test/darwin-chat.test.mjs test/agent-goal.test.mjs`；`node --test test/integration/darwin-native-agent.test.mjs` 使用本机合成模型，不使用个人账户。

对于配置修改，可以由操作者预先指定一个固定的 JSON 验收条件：

```sh
node bin/darwin.mjs agent chat --project demo --write-worktree --config /绝对路径/config.json \
  --assert-json settings/feature.json --json-pointer /flags/enabled --json-equals true
```

仅检查当前项目已跟踪的普通 JSON 文件，在模型结束后由程序读取实际字节，回执记录预先指定的路径、标量和文件 SHA-256。条件不满足或无法核实时，本轮不能标为已答复；模型的文字不覆盖回执。该检查不执行应用或脚本，不验证其他行为，也不会自动回滚错误编辑。数字按 JavaScript 的 JSON 数值语义比较。条件将保存在本机会话里，也可能出现在终端历史；不要填写敏感数据。

## Agent 管理：限定的只读子代理

运行时加 `--allow-worker`，Darwin 可以为当前对话并发派多个独立的只读子任务，例如「分派格式和调用入口两个角色，各自调查，然后给我两份原始答复」。父 Agent 可以创建、列出、查看状态、停止、对已停止或结束的任务追问、收取准确派发版本的答复。状态查询不冒充结果；只有收取时返回对应版本的答复和步骤。子代理使用同配置模型的独立上下文，不继承父对话原文，只能查看当前项目允许的文件或执行同一个固定语法检查。不会写文件、接入终端或再生成代理。模型选择的任务和读取内容适用上面的发送确认。

默认不开；每会话最多三个不同角色，最多两个任务并发运行。每个角色含初次最多三次派发，每次最多四步、30 秒。取消一个角色不会取消其他角色；尚未退出的模型请求仍占并发名额。旧版单子代理会话仍可读，下次派发再转为新版；新版记录不应交回旧二进制续接。父会话退出即请求取消，迟到答复不会更改已停止回执；若进程异常退出，只能查看已落盘记录，不接管或重派。此功能不是「茶话」的多视角讨论，也不接入 Herdr 或任意外部活动 Agent。设计参考 [Herdr 的 agents-run-agents](https://github.com/herdrdev/herdr-core/blob/master/README.md#agents-run-agents) 和 [Agent automation](https://herdr.dev/tui/docs/agent-automation/)，不引入依赖。

## 七项候选能力的本机入口

以下均为源码命令 `node bin/darwin.mjs` 的参数，项目与状态目录沿用上面的配置。这些是可试用的有边界功能，不等于已部署或通用目标已验收。

| 能力 | 入口和边界 |
| --- | --- |
| 未发生的历史 | `agent records --project NAME add history --confirm` 写入 JSON；用 `reopen ID REV --confirm` 提交变化的前提、符合重开条件的理由和新证据。可用 `check-history ID` 只读比较这个备选的项目文件是否变化：将基线 `source` 写成 `git-worktree:<项目相对路径>#sha256:<原文件字节摘要>`（只接受无冲突的 Git 跟踪普通文本），`changed` 只表示文件字节不同，不表示重开条件已满足。不会自动监控或重启方案。 |
| 默契 | `agent records --project NAME add rapport --confirm` 提议，`review ID REV --confirm` 审核；`agent chat --project NAME --rapport ID` 才会在本次会话向模型发送那一条已批准的偏好及适用边界。每次都另有终端发送确认。偏好不是权限；编辑后重新审核并重新选择。会话只使用选定版本，撤回或修改后停止使用该版本；后续模型不重放与该版本关联的旧答复及工具摘要，保留用户原话和本地审计。未标记来源的旧会话同样只保留用户原话进入模型。已经发送给提供方的请求不能收回，但迟到回复不会触发动作。与该版本关联的子 Agent 任务和答复也不能在撤回后进入模型或继续执行。 |
| 离席 | `agent records --project NAME handoff-session SESSION --confirm` 从会话最后一轮的真实回执提取目标、已核实的单文件语法、工具事实和待人工核对的状态，标准输入只填 `{"next":"交接后下一步"}`；`export ID` 输出，不会自动发送。显式运行 `agent chat --project NAME --handoff ID`，终端会展示准确交接并要求确认发送；新会话只读一轮。验收：能按当前目标重新验证跟踪文件；不能继承写入、同侪和子 Agent 权限，不重放旧动作，后续恢复也不会自动把交接正文或模型复述发给提供方。 |
| 且慢 | `agent records --project NAME add objection --confirm` 录入并由本人决定；`agent chat --project NAME --allow-objection` 才开放本轮证据绑定的暂停。只接受本轮读过且摘要未变的文件或失败语法检查，终端显示证据和风险，由人选继续或停止。引用本轮真实证据但该证据已失效时，本轮直接停止，不落盘为有效异议、也不转入普通编辑审批。继续不增加编辑或发信权限，也不是全局自动拦截。 |
| 着落 | `agent continuity --help`：专用语法检查目标由程序核实指定文件和摘要；通用目标用 `chat-bind`、`chat-continue`、在原会话明确送出续接提示、`chat-capture`、`chat-accept`。已明确确认的续作也可用 `chat-run-read-only --allow-provider` 在同一会话执行一次只读模型轮次；由所有者审核接受，不会后台循环或无人值守修复。 |
| 茶话 | `agent chat --project NAME --tea` 创建一个独立只读会话，需要终端接受模型发送。两个子 Agent 独立查看真实文件，再按条件互相追问；输出建议、反对意见、分歧、未解问题（空答标为不完整）和各自精确派发版本的会话回执。不强求共识，不自动采取行动。引用由工具回执核对是否实际读取，不当成结论得到证实。 |
| 约定 | `agent continuity --help`：用 `schedule-preview` 和 `schedule-confirm` 确定时机与次数；`watch` 前台运行、`serve` 无终端运行，或显式 `tick` / `tick --check`；只会执行选定的只读语法检查。用 `notices` 看本机收据，不外发、不自动安装，也不执行模型续作。 |

创建记录需传 `--confirm`；修改已有记录还需指定当前版本，不会因聊天模型建议而写入。执行前可用 `agent records --help`、`agent continuity --help` 查看具体操作。

## 主 Agent 同侪通信

`agent peer --help`：仅同一用户、同一项目中显式登记的本机主会话互通；送达回执和实际答复不同，使用准确收件人和请求 ID。默认聊天不读取同侪数据。用 `--allow-peer-read` 才可查看元数据；加 `--allow-peer-propose` 只允许模型提议发送，本人须就完整正文和接收者逐次确认。接收方先在 CLI 明确 `accept`，再选择用 `agent chat --resume ID --allow-peer-read --allow-peer-propose --peer-input REQUEST --project NAME` 仅对那条正文做隔离分析及提议回复；再次确认才提交。此模式无项目读取/写入、无子 Agent、无默契、无旧模型上下文，不能转移授权或自动处理/重发。

发起方收到答复后，可显式在原会话运行 `agent chat --resume ID --allow-peer-read --peer-reply REQUEST --project NAME`，单独确认把准确答复作为不可信资料发给模型。仅导入原请求的正式答复，不导入拒绝理由、未签收或未回复的消息；不会启动其他会话、读取项目文件、发送消息或把答复带进后续普通对话。


### 约定：无终端服务

`node /path/to/darwin/bin/darwin.mjs agent continuity serve --project NAME --config /absolute/config.json`
在当前用户下持续运行，不需要终端、模型凭据或飞书。只执行已明确确认的本项目语法约定，输出本机 JSON Lines 生命周期与通知。终止用 SIGTERM 或 SIGINT。重启只补跑仍在已确认补跑期限内、尚未认领的约定；已认领但无确切回执的不自动重跑，先人工核对。异常退出若留下写锁，服务会拒绝自动接管；请在确认原进程已结束之后检查状态，再人工处理。

例如，用 Linux **用户** systemd 监管（仅示例，不会随 Darwin 自动安装）：

```ini
[Unit]
Description=Darwin schedule runner for NAME
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
ExecStart=/absolute/node /absolute/darwin/bin/darwin.mjs agent continuity serve --project NAME --config /absolute/config.json
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillSignal=SIGTERM

[Install]
WantedBy=default.target
```

替换路径与项目名并使用拥有工作区和状态目录的用户。只运行一个监管实例；不要与同一状态目录的长期 `watch` 重复部署。服务不需要网络、不会代你安装或启用开机运行。在其他支持 Node 的主机上，可用对应进程监管器运行相同命令并发送 SIGTERM 停止。
