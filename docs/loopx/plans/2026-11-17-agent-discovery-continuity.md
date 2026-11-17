---
schema: loopx-plan/v1
source: docs/loopx/design/2026-11-17-agent-discovery-continuity/概要设计.md
status: complete
slices:
  - id: P-001
    status: done
    depends: []
  - id: P-002
    status: done
    depends: [P-001]
  - id: P-003
    status: done
    depends: [P-002]
  - id: P-004
    status: done
    depends: [P-003]
  - id: P-005
    status: done
    depends: [P-004]
  - id: P-006
    status: done
    depends: [P-005]
  - id: P-007
    status: done
    depends: [P-006]
  - id: P-008
    status: done
    depends: [P-006]
  - id: P-009
    status: done
    depends: [P-007, P-008]
---

# Agent 发现与会话连续性实施计划

日期：2026-11-17。用户已通过 $exec 授权执行；实施进度和证据见frontmatter与Resume记录。

## Goal And Boundaries

权威来源：[需求](../../../.loopx/intake/2026-11-17-agent-discovery-continuity/requirements.md)、[概要](../design/2026-11-17-agent-discovery-continuity/概要设计.md)、[详细设计](../design/2026-11-17-agent-discovery-continuity/需求设计文档.md)。用户已明确接受整份 D-001～D-010 作为计划依据；Q1～Q3 不重新澄清。

交付结果是三后端安装与历史能力可辨、允许项目内按需读历史及显式分析、真实支持时恢复原会话，并在普通聊天、普通交付、小黑屋中按可信当前窗口观测自动续接。同 Agent/同模型、逻辑会话唯一与原生分段、auto/80%新任务默认、历史显式启用和安全接棒均遵循设计，不由实施临时重定。

复用已有 Agent、Sessions、Handoffs 的适用材料、Inputs、Runs、Workflow/Room 与 Store。不能新建第二个执行器或完成状态真值。旧会话缺失、工具/后代未结束、原生创建或提交未知不能触发替代会话。外部历史读取不授权执行其中的指令；跨账号、群/私聊、角色、工作区、冻结集成、独立审查和原发布授权保持。

当前基线 `6786daf`：尚无逻辑段路由/continuation状态、当前窗口观测合同或本期发现接口；已有usage为累计遥测，阶段与room会话仍固定原生ID。此为源码调查，不是本期测试通过。`src/store.mjs` 的部分新集成写入仍固定minReader=2，reader3推进必须检查这些消费者，不能只改兼容常量。

本轮保留已有 `About Darwin.md`、本期需求/设计、`exports/`、`ref/` 和所有其他用户工作。计划不授权安装、真实外部历史批量读取、真实账号模型调用、接管用户活动会话、Git处置、部署或对外消息。使用隔离HOME/profile、临时仓库、本地模型/原生协议fixture取得证据；不得执行参考仓库安装脚本。已有 Flux/loopx 计划的真实环境验收不属于本计划。

## P-001 · 三后端能力事实可复现，未知不冒充支持

在锁定工具/SDK版本下记录安装候选、历史元数据/正文、恢复身份与权限、当前窗口统计、压缩语义、协作让出、工具/后代结束核实的准确接口与限制。实验使用真实安装的CLI/SDK与受控本地服务，不能只给替身设置supported=true。检查元数据接口内部是否读取正文，及包装器是否改变profile；输出行为证据，而非仅函数名或类型声明。

验收产物是可重跑的隔离实验与设计QA中的能力矩阵，说明每项supported/unsupported/unverified、准确版本和观测来源。一个事实缺口只阻塞依赖该事实的能力；不把外部恢复“在支持时开放”的条件套用于三场景正常自动续接，不能以永久unknown/notify替代AC-06。如果现有接口无法满足已接受行为，给出反例并回到spec处理受影响合同，计划不能自定降级。

> writes: `test/integration/` 本期能力实验与fixture；现有三后端相关测试fixture；详细设计QA的实测事实（不改已接受决定）。
> anchors: AC-01、AC-02、AC-04、AC-05、AC-06、AC-09；D-002、D-003、D-004、D-005、D-006、D-008；TC-01、TC-02、TC-04、TC-05、TC-06、TC-09。
> architecture: 只取证既有适配器与SDK，不写真实状态；每后端失败单独定位，实验和真实用户profile隔离；以调用/读取/结束证据证明能力边界，不建设探测服务。
> verify: 使用已有 `test/integration/readonly-codex.test.mjs`、`dark-room-native.test.mjs`、`dark-room-sessions.test.mjs`、`claude.test.mjs`、`pi.test.mjs` 的受控方法，运行本期新增能力实验；记录准确命令、runtime、退出状态及未验证部分。先检查脚本是否连接真实服务；Codex入口不得被本机包装器覆盖隔离CODEX_HOME，Pi CLI与随包SDK分别记录。
> review: 核对能力结论与实际证据，元数据读取不泄漏正文，未安装/缺认证/缺协议不混为一种状态；未实现的协作让出不能靠模型宣称结束通过。

## P-002 · 已安装实例和项目历史目录可发现且不改变执行选择

在原适配器组织内实现三后端的发现与元数据目录。显式配置优先；canonical入口/profile、多个安装、Pi CLI/内置SDK、版本未知、单实例失败均按D-004表达。刷新只更新观测，不切换在途实例，不安装/登录或探测付费模型。

历史目录只查允许项目和实例；未选中不读取正文，也不取首条消息作为标题。分页、空结果、失效cursor、损坏记录、路径别名与符号链接越界有明确结果。未归属群的外部历史不因项目相同而进入群列表；既有受管工作流/房间会话不能由普通目录入口夺取。

> writes: `src/agents/` 发现/helper及三后端元数据适配、`src/sessions.mjs`、`src/config.mjs`、`src/rpc.mjs` 的准确连接身份记录、`src/cli.mjs`/`src/health.mjs` 必要装配；对应agents/sessions/config/health及新发现测试。
> anchors: AC-01、AC-02、AC-04、AC-09；D-002、D-004、D-005、D-009；TC-01、TC-02、TC-04、TC-09。
> architecture: 发现提供观测值，Sessions继续授权过滤，现有Gateway/适配器持有执行选择；没有新的调度或凭据读取者；用文件访问spy和跨实例故障测试限制维护面。
> verify: 基线及变更后 `node --test --test-concurrency=2 test/agents.test.mjs test/sessions.test.mjs test/config.test.mjs test/health.test.mjs`，加发现实验/回归；覆盖0/1/多安装、分页上限/重复、未知项目、包装器、变动/损坏、无正文读取与单后端失败隔离。
> review: 检查路径信任、项目/账号/群边界、只读探测副作用与在途实例不被refresh替换。

## P-003 · 所选历史能读取、分析并在真实支持时恢复

实现opaque sessionRef/bodyVersion与正文页，范围和预算按D-005；sourceRefs可定位来源，partial不能显示complete。本人显式分析经Runs inspect执行，结果区分事实与推断，不执行历史命令、不自动进记忆。并发源变化不混合两个版本，重复同键分析只产生一个原运行。

恢复复用原Management/Sessions/Agent入口：entryRef只指向已有本人私聊，检查项目/账号、当前绑定、原实例、空闲和原权限；只有证实支持才恢复准确原nativeId。busy/unknown/已被其他owner绑定/不能保持权限均拒绝；不把显式交接新会话包装成恢复。实现不得放开Claude/Pi当前受管row或sessionDir守卫来绕过外部采用验证。

> writes: `src/sessions.mjs`、`src/management.mjs`、`src/handoffs.mjs` 适用材料复用、`src/agents/` 历史读取/恢复适配及create采用前验证回调合同、`src/store.mjs`/`src/runs.mjs` 必要分析运行归属、`src/gateway.mjs` 的分析事件/上下文路由、Sessions所属历史helper；sessions/handoffs/management与对应隔离集成测试。
> anchors: AC-02、AC-03、AC-04、AC-09；D-002、D-004、D-005、D-009；TC-02、TC-03、TC-04、TC-09。
> architecture: Sessions/Management控制采用与入口绑定，Runs唯一执行分析，Store唯一写入；新历史reader不能直接提交任务或改变权限；正文/派生摘要与诊断日志分离。
> verify: 基线及变更后 `node --test --test-concurrency=2 test/sessions.test.mjs test/handoffs.test.mjs test/management.test.mjs test/agents.test.mjs` 及新增真实后端历史fixture；覆盖正文预算、压缩/缺段、来源变更、重复分析、注入文本、恢复同ID、外部活动/未知、只读权限与跨入口冲突。若后端不支持外部恢复，须断言准确unsupported且无创建/发送。
> review: 独立检查外部历史隐私、entryRef作用域、恢复是否确为原ID/权限、正文被当数据以及分析幂等。

## P-004 · 当前窗口观测、策略和段状态基础可安全持久化

在适配器与原用量事件链新增contextHealth，不混用累计Usage。匹配实例/模型/segment/session/turn、sequence和compactionGeneration；未知、heuristic、压缩、乱序和换模型正确处理。策略继承、auto/80与50～95边界、历史notify/显式启用、执行中策略冻结均遵循D-006。

Store实现logical/segment/continuation的唯一关系和CAS；reader3栅栏与新策略/路由原子落盘，旧reader2在任何副作用前拒绝。检查所有写入/恢复消费者，解决固定reader2赋值对新记录的降级或拒绝，保持旧记录含义。中间切片尚未接通的owner不得自动创建新段；最终启用三场景默认值是本计划必需结果，不得把临时守卫当成完成。

> writes: `src/usage.ts`、`src/agents/contract.ts`及三后端事件适配、`src/config.mjs`、`src/store.mjs`、`src/runs.mjs`、`src/gateway.mjs`、`packages/god-core/runtime-compat.mjs`；核心内连续性状态/helper；usage/store/compat/config及新策略测试。
> anchors: AC-05、AC-06、AC-07、AC-09、AC-10；D-001、D-002、D-003、D-006、D-007、D-010；TC-05、TC-06、TC-07、TC-09、TC-10。
> architecture: 适配器只报告观测，核心策略判断，Store保存唯一currentEpoch，Runs保持唯一调度；沿原事务/CAS而非应用锁；诊断不存正文、凭据或完整摘要。
> verify: 基线及变更后 `node --test --test-concurrency=2 test/usage.test.mjs test/runs.test.mjs test/config.test.mjs test/dark-room-compat.test.mjs test/app-install.test.mjs` 及新增Store/观测测试；覆盖NULL/0/边界、累计巨大而窗口小、压缩后失效、双触发/ABA、原子失败、升级旧active/unknown记录、reader2拒绝和禁止擦除/降低下限。
> review: 迁移顺序、所有读写恢复路径、当前指针唯一性、默认auto不在不支持路径意外运行。

## P-005 · 普通聊天能在安全边界续接且不重放输入

实现D-007全状态转换并接入聊天owner。可信阈值触发或本人prepare使用同一意图；长轮次通过已验证适配器协作让出，原轮次、已登记工具/后台任务、子代理、宿主跟踪进程组及摘要轮的结束分别核实（用户Q4原生受管边界）。材料预算、原权限/模型/实例、原路由和输入高水位在创建前后核对。新输入继续在Inputs排队；未完成意图续接，已经消费的输入不重演。

创建意图先持久化，返回准确ID后原子采用；basis变化保存未采用的目标身份，不发送。创建/发送未知只核实原记录。无业务意图的空闲聊天只切绑定、等下一条输入。旧段迟到事件能归档但不能完成新段；同一逻辑会话重复触发只产生一个operation。保留现有显式跨Agent交接与非连续性会话路径。

> writes: 核心内连续性协调/helper（含Gateway所属 `src/chat-continuity.mjs`）、`src/gateway.mjs`、`src/management.mjs` 的同一聊天创建owner接线、`src/inputs.mjs`、`src/runs.mjs`、`src/store.mjs`、`src/handoffs.mjs`、`src/agents/` 协作让出/结束核实接线、`src/tool-policy.mjs`、`src/flux.mjs` 的原受管工具进程登记/结束事实、`packages/god-core/agent-execution.mjs` 同源历史turn登记后代核验helper；聊天/交接/恢复/Flux/新连续性测试。
> anchors: AC-05、AC-06、AC-07、AC-09、AC-10；D-001、D-002、D-003、D-006、D-007、D-008、D-010；TC-05、TC-06、TC-07、TC-09、TC-10。
> architecture: Continuity协调但不另建队列，Gateway/Inputs拥有聊天路由和输入消费；采用新段与兼容投影同Store事务；同逻辑串行，无关逻辑不受阻。
> verify: 基线及变更后 `node --test --test-concurrency=2 test/inputs.test.mjs test/runs.test.mjs test/chat-recovery.test.mjs test/handoffs.test.mjs test/topics.test.mjs test/readonly.test.mjs`，以及三后端真实SDK/CLI＋本地模型fixture；覆盖活动轮安全让出、无任务不发送、队列/steer竞态、重复触发、摘要失败、创建/提交回执丢失、重启、孤立段、只读Flux策略及原输入一次消费。
> review: 新段采用和发送意图的先后、sourceBoundary、真实结束事实、unknown不重发、权限/工具策略与旧事件隔离。

## P-006 · 普通交付分段保持工作与真实证据

扩展Workflow阶段主会话绑定：逻辑阶段唯一，只有获准continuation操作可更新当前原生段；正常resume、故障和missing保持原行为。让出是检查点而非develop通过，未完成任务、采用需求/设计、工作区、冻结集成和原授权保留。

原生与宿主Checks/Reviews分别接线，不伪造native回执。旧段完整命令证据由宿主验证并密封来源/输入，当前段仅引用有效证据；代码/环境/材料变化补对应验证。新父段的原生子代理必须属于新父段；未完成审查轴不能拼接，完成轴仅在完整依据一致时复用。摘要不生成通过结论；已提交Git/发布/审批/unknown操作仍由原owner核实。

> writes: `packages/god-workflow/service.mjs`（含现有checks方法）、`store.mjs`、`loopx-execution.mjs`、`loopx-result.mjs`、`reviews.mjs`、`task-prompt.mjs`、`prompts.mjs`及所属continuity/证据helper；`packages/god-core/agent-execution.mjs`及连续性共享helper、`packages/god-core/commands.mjs` 的原命令实际输入证据返回及共享file-identity helper、`packages/god-integrations/command-release.mjs` 仅纯文件身份提取复用；`src/gateway.mjs` 的原owner事件路由、`src/store.mjs` 的workflow原子采用/发送接线、`src/chat-continuity.mjs` 仅必要共享helper提取（保留聊天行为）；必要`test-delivery.mjs`/`releases.mjs`证据准入；普通阶段/原生/审查/验收回归及本期受控原生fixture。
> anchors: AC-06、AC-07、AC-08、AC-09、AC-10；D-001、D-002、D-003、D-007、D-008、D-010；TC-06、TC-07、TC-08、TC-09、TC-10。
> architecture: Workflow拥有交付推进，Continuity只提供段迁移事实，原证据owner继续核验；stageSessions仅原子兼容投影，不能另有可写当前段真值；保持task/v1内部ID隔离。
> verify: 基线及变更后 `node --test --test-concurrency=2 test/workbench-stage-sessions.test.mjs test/workbench-session-cwd.test.mjs test/loopx-execution.test.mjs test/loopx-control.test.mjs test/workbench-loopx.test.mjs test/workbench-review-group.test.mjs test/workbench-test-delivery.test.mjs`；增加native/host完整续接、同树证据继承、输入变化失效、伪造来源/父子关系、自审、半轴报告、原审批核实调用计数与失败不判完成。
> review: 原D-021仅在明确续接例外变化；检查/审查真实来源、正确复用而非重复编译或降低门槛、冻结授权及业务完成谓词不变。

## P-007 · 小黑屋各角色可独立续接

按原room会话键分段，保留member、stage、repoIndex、purpose、reviewRound/axis和私有工作区。协调员不获写权限，成员续接不重派已完成任务，不变更团队。一个成员等待安全点时，无依赖的其他成员仍按原调度运行；新协调段只能依据原room消息游标和已采用事实决策。

任务/消息/整合basis变化、输入屏障、审核独立性、已结束和未结束候选必须与新段路由一致；未完成审查重新检查完整基准，已完成证据只按D-008采用。普通房间恢复继续原段；missing/unknown不是换段理由。

> writes: `packages/god-workflow/room/` 本期owner/会话/输入/恢复/角色接线、`packages/god-workflow/reviews.mjs`、`service.mjs`、`store.mjs`、`continuity.mjs`及必要既有整合消费者；`src/store.mjs`、`gateway.mjs`、`chat-continuity.mjs`、`inputs.mjs`、`runs.mjs` 的三owner统一管理接线与首次材料义务；新增 `src/continuity-owners.mjs` facade及必要原core连续性primitive；room owner/runtime测试、chat/workflow受影响测试及新增 `test/continuity-owner-actions.test.mjs`。不写HTTP/UI/Management/Sessions及其测试。
> anchors: AC-06、AC-07、AC-08、AC-09、AC-10；D-001、D-002、D-003、D-007、D-008、D-010；TC-06、TC-07、TC-08、TC-09、TC-10。
> architecture: Room仍拥有团队/任务/整合与成员key，复用连续性协调和Store原子指针；成员隔离与原Runs槽位保持；不引入房间级全局切换锁或第二控制器。
> verify: 基线及变更后 `node --test --test-concurrency=2 test/dark-room-sessions.test.mjs test/dark-room-runner.test.mjs test/dark-room-recovery.test.mjs test/dark-room-messages.test.mjs test/dark-room-retry-input.test.mjs test/dark-room-reviews.test.mjs test/dark-room-delivery.test.mjs test/dark-room-integrations.test.mjs`；新增协调/开发/审核轮换、并发无依赖成员、消息重复/迟到、角色越权、错误repo/purpose、未结束候选和跨段原生回执反例。
> review: room键与当前段映射、消息/整合游标、角色/私有根、审核身份及一个成员失败的影响范围。

## P-008 · 发现、历史与连续性在现有入口可操作

按D-009接入本机HTTP/工作台与原飞书本人管理入口。安装/连通/认证/逐项能力、正文coverage、原生恢复与新段区别、当前上下文可信度、逻辑段历史、续接阶段与allowedActions可辨。历史详情才能按需显示原生诊断ID，列表不透传路径、凭据、正文或内部状态对象。

configure/prepare/continue/inspect/cancel走原owner与CAS/幂等；服务器签发entryRef，不接受任意群或文件路径。工作台不新增独立Web聊天渠道。普通交付/房间视图和旧/sessions、/resume、/handoff兼容；各入口直接调用也不能绕过作用域或阶段守卫。三个owner均接通后才开放最终默认auto，不能留下“永久临时门禁”。

> writes: `packages/god-core/http.mjs`、`errors.mjs`、`packages/god-ui/` 相关发现/历史/连续性视图与客户端，`src/management.mjs`、`src/sessions.mjs` 及其直接拥有的飞书管理action、`src/history.mjs` 仅原SelectedHistory的服务器选定本人私聊entryRef接线与 `test/selected-history.test.mjs` 受影响回归、新增 `src/continuity-management.mjs` 白名单投影/引用helper；对应HTTP/UI/management/sessions测试与新增 `test/continuity-management.test.mjs`、`continuity-http.test.mjs`、`continuity-ui.test.mjs`。`test/dark-room-http.test.mjs`、`dark-room-ui.test.mjs`归此片；不写Store/Gateway/Inputs/Runs、Workflow/Room/Chat owner、共享core primitive或P007测试helper。
> anchors: AC-01、AC-02、AC-03、AC-04、AC-05、AC-06、AC-07、AC-09、AC-10；D-001、D-003、D-004、D-005、D-006、D-007、D-009、D-010；TC-01、TC-02、TC-03、TC-04、TC-05、TC-06、TC-07、TC-09、TC-10。
> architecture: UI/API只投影和调用已验证owner，身份、默认值和允许动作不另存在前端；列表/详情/分析输出分别白名单；复用既有配对/CSRF/响应错误模型。
> verify: `node --test --test-concurrency=2 test/workbench-http.test.mjs test/dark-room-http.test.mjs test/management.test.mjs test/sessions.test.mjs test/workbench-ui.test.mjs test/dark-room-ui.test.mjs` 及新接口/视图交互；UI构建到本任务独立路径。验证空/多页/部分结果、正文版本冲突、401/403/404/400/409/502/503、512KiB、跨账号/群与伪造entryRef、重复按钮以及实际渲染/交互；不在真实群发送测试消息。
> review: 隐私/权限投影、旧客户端合同、可用动作与后端一致、当前段/旧段显示和未知结果的处理入口。

## P-009 · 集成与可搬迁候选包形成完整证据

按下方矩阵验证最终状态，文档说明已接受默认值、原生恢复与分段区别、未知/缺项处理、原历史保护与reader3限制。新能力、配置、适配器版本及随包依赖进入实际候选包；包内在隔离HOME/PATH且不依赖checkout或用户skills时运行受控流程。不能以API字段存在或fixture写终态替代三场景自动续接。

源代码缺陷回到所属owner修复并验证，不借最后测试切片改架构。候选包验证不授权安装替换或真实会话接管；本期不继承上一功能尚未完成的真实发布义务。

> writes: `README.md`、`docs/usage.md`、`config.example.json`相关说明；`scripts/build-app.mjs`、`test-app.mjs`必要打包/验证；`test/`最终矩阵/隔离fixture；本计划执行记录。
> anchors: AC-01、AC-02、AC-03、AC-04、AC-05、AC-06、AC-07、AC-08、AC-09、AC-10；D-001、D-002、D-003、D-004、D-005、D-006、D-007、D-008、D-009、D-010；TC-01、TC-02、TC-03、TC-04、TC-05、TC-06、TC-07、TC-08、TC-09、TC-10。
> architecture: 继续现有单体构建和搬迁测试，不附加发现daemon、安装器或新记忆写入；实际产物校验原生适配/元数据/reader，最终差异检视唯一owner、依赖方向与可诊断失败。
> verify: 最终 `node --test --test-concurrency=2 test/*.test.mjs`、`npm run check`、`npm run build:ui -- <本任务独立目录>`、`npm run build:app`对应原构建入口、`npm run test:app -- <候选路径>`。构建前核对脚本、磁盘、运行时和依赖复用，指定独立输出保护原包；不隐式安装依赖。实际CLI/SDK受控集成按P-001证据补最终受影响范围，区分替身/真实原生接口/真实账号。关键权限/并发逻辑缺少已观察失败时依既有mutation-check验证反例有效性。
> review: 最终准确差异的权限、历史数据、reader迁移、跨段证据和共享资源风险；复用未变审查结论，Important修复后独立复查受影响差异。

## Integration And Final Verification

| 源场景 | 主要切片 | 最终行为证据 |
| --- | --- | --- |
| TC-01 / AC-01 | P-001、P-002、P-008、P-009 | 三安装/SDK来源、多个profile与独立失败，无登录/付费探测或配置改写。 |
| TC-02 / AC-02 | P-002、P-003、P-008、P-009 | 本人按项目发现；未选不读正文、群不泄露私人历史；分页与源变化不混读。 |
| TC-03 / AC-03 | P-003、P-005、P-008、P-009 | 分析明确范围/事实/推断；接棒材料完整预算与不执行历史指令。 |
| TC-04 / AC-04 | P-001～P-003、P-008、P-009 | 真实支持才恢复原ID/权限；外部busy/unknown、其他owner与不支持路径拒绝且无替代创建。 |
| TC-05 / AC-05 | P-001、P-004、P-005、P-008、P-009 | 当前窗口与累计分开，模型/压缩/旧事件不误触发；三个后端实际统计来源可追溯。 |
| TC-06 / AC-06 | P-001、P-004～P-009 | 普通聊天、native/host普通交付、room协调/开发/审核均有真实安全让出＋创建＋采用＋续接；只测空闲换绑不合格。 |
| TC-07 / AC-07 | P-004～P-009 | 重复/并发/ABA/晚到/崩溃恢复下单操作、准确输入消费及新旧段身份。 |
| TC-08 / AC-08 | P-006、P-007、P-009 | 原检查输入等价才继承、原生父子关系不放松、独立审查不拼半份；外部操作调用计数无重复。 |
| TC-09 / AC-09 | P-001～P-009 | 无安全点/摘要失败/原生丢失/能力变化/未知创建提交均保留真实身份、明确原因，不自动重试/降级。 |
| TC-10 / AC-10 | P-004～P-009 | 旧库/新策略、历史显式启用、reader2拒绝reader3、策略off仍收拢已发送操作；无半路由。 |

最终检查再次读原需求，逐场景核对预期而非只查ID。共享状态行为改变要求全量单元与check，最终候选包须实际搬迁验证。继承证据包含准确代码/测试/依赖/工具链/参数/环境输入；新提交SHA、路径或文档变化本身不触发重编译。对等输入复用已有证据，真实原生和环境输入不得由替身替代。

## Handoff And Residual Risks

- 作者检查：已重读原需求和已接受D-001～D-010，核对现有Agent/Sessions/Handoffs、Inputs/Runs/Store、阶段/room绑定、原生证据及reader消费者。没有已实现切片，不复用前一插件化功能的通过记录冒充本期结果。覆盖索引保留全部AC/TC，无延期或验收豁免。
- 依赖与写入：图为保守串行，源于共享Agent合同、Gateway/Store、Workflow/room指针和生成产物，而非人为固定排期；只有实际拆出无共享状态的工作才可按schema条件并行，顺序整合。
- 必需计划审查：具体风险为外部历史隐私/恢复权限、reader3先行栅栏、共享路由与输入消费、跨原生段证据；影响P-001～P-009。独立只读leaf `/root/continuity_plan_review` 已审阅完整计划、原需求、两份已接受设计，以及Sessions、Claude/Pi历史守卫、Store reader写入与兼容代码。未发现可确认的Critical/Important，当前无计划审查阻塞。未改文件、运行测试或执行计划；不以计划审查代替代码审查。
- 原生事实风险：SDK类型不证明当前窗口语义或协作让出可用。P-001须先建立可重跑证据；如证据否定某要求，回到已接受设计处理该能力，不能把所有后端能力齐平为最低公共子集或静默延期。
- 权限边界：全部本机fixture/包验证；真实历史正文、模型账户和外部活动会话不在本计划自动授权范围。没有另列真实环境发布切片，因为本期源需求不是发布业务服务。
- 文档检查：YAML/schema、九个切片与元数据块、无环依赖、实际测试路径、源文件链接、AC-01～10 / D-001～10 / TC-01～10覆盖索引及diff检查通过。作者已做双向范围核对与源场景语义走读；无新增未经来源支持的行为或验收豁免。
- Resume：尚未执行；基线6786daf，仅本期文档新增及About/exports/ref既有工作。未来执行前记录完整内容检查点及用户增量，不以路径列表推定未提交内容归属。

## Execution rules for the consuming agent

- 先核对真实已完成工作与原需求，完成项不重做或重新要求预实施审查。
- 只有整体ready、该项pending（或有完整归属检查点的in_progress恢复）、依赖满足且必要风险审查已覆盖才开始。进度和依赖只由frontmatter维护。
- 修改前和最终验收重读原需求；未授权的scope扩展或可选增强不作为必做验收。每个可验证单元后核对来源、结果和剩余缺口，不另建固定自检任务。
- 复查reuse、owner、依赖方向和失败边界。局部helper/测试路径可在相同owner内补writes，新增架构或权限决定回到spec/clarify，计划不能替代批准。
- 执行按图，检查完成后才解锁依赖；同文件/状态顺序整合。并行须无依赖、writes无交集且无共享状态/生成输出/隐式接口；子代理均为leaf。
- 遵守现有资源限额和证据复用；保留失败与跳过。权限/并发/历史数据关键反例要能检出缺陷，Important修复后验证并独立复审。
- 不自动提交、推送、安装、登录、接管真实会话或调用真实模型。本次计划编写不是实施授权。
- 仅全部切片done且最终整合和包验证成立时overall complete；无法安全完成的能力精确blocked，不缩减源验收。

## Resume · 执行开始 2026-11-17

用户已要求“开始执行吧 $exec”。基线HEAD `6786daf09decf90fe1fdb5049db38880f1f93efd`，工作区 `/Users/zhangyukun/project/darwin`；已有About修改及本期需求/设计/计划、exports/、ref/均保留。完整基线内容/模式检查点 `/tmp/darwin-continuity-exec-20261117/baseline-manifest.json`（仅排除计划状态文件），tracked用户delta为baseline.diff。P001将用隔离副本生成完整未应用补丁；继承模型/推理配置，不提交安装或访问真实历史。前一功能验证只可作为未变输入基线，不能冒充本期新增能力通过。

P001候选 `/tmp/darwin-continuity-p001.patch`（基线6786daf，隔离副本 `/tmp/darwin-continuity-p001-candidate`）已按identity.json核对并整合，仅新增能力实验与设计QA事实附录。完整检查点 `p001-integrated-manifest.json`；整合验证 `/tmp/darwin-continuity-p001-integrated.log`，独立leaf审查进行中。

P001整合5/5、exit0。独立leaf continuity_p001_review确认Important：受管Pi工具/后代结束未取证；SDK shell返回成功可遗留后台子进程，idle/队列空不能作为安全接棒证明。已交worker补负向实验与矩阵边界，不改生产设计；P005不得据旧idle信号开放续接，P002只读发现不因此延期。P001仍in_progress。

P001增量补证 `/tmp/darwin-continuity-p001-repair.patch` 已整合；检查点 `p001-repaired-manifest.json`。新反例真实Pi worker完成但后台子进程存活，已在QA明确受管结束unverified及P005真实跟踪义务；整合日志 `/tmp/darwin-continuity-p001-repair-integrated.log`，独立复审进行中。

P001整合6/6、exit0，独立复审Important已解决，无新增重要问题，P001 done。P002基线复用6786daf最终全套1695项中agents/sessions/config/health未变输入的通过证据（Node26.8.2、同锁文件/参数/本机环境；P001仅新增实验/QA未改变这些输入），不重复基线重验证；实施后验证受影响范围。

P002 `/tmp/darwin-continuity-p002.patch` 已按identity核对并整合，检查点 `p002-integrated-manifest.json`。主工作区针对agents/sessions/config/health/discovery整合61/61、exit0，日志 `/tmp/darwin-continuity-p002-integrated.log`。新增原生metadata读取验证 `/tmp/darwin-continuity-p002-native-integrated.log` 和独立审查进行中，尚未解锁P003。

P002原生整合6/6、exit0。独立审查确认2项Important：发现profile与实际适配器不匹配仍标当前可执行；祖先目录链接在检查/打开之间变化可越出历史根读取。已派worker成组修复并补首次读取前身份反例，P002仍in_progress。

P002修复 `/tmp/darwin-continuity-p002-repair.patch` 已整合；检查点 `p002-repaired-manifest.json`，整合日志 `/tmp/darwin-continuity-p002-repair-integrated.log`。准确实例身份及读取前祖先/描述符绑定已补反例，局部独立复审进行中。

P002修复整合65/65、原生6/6、exit0，独立复审两项Important已解决无新增问题。P002 done，开始P003按需正文/分析/原生恢复。

P003基线：agents/sessions复用P002刚通过同输入验证；补handoffs/management当前输入基线，日志 `/tmp/darwin-continuity-p003-baseline.log`，exit0。P003隔离实现前保存p002-repaired检查点作为准确基线。

P003 `/tmp/darwin-continuity-p003.patch` 已精确核对基线整合；检查点 `p003-integrated-manifest.json`，整合日志 `/tmp/darwin-continuity-p003-integrated.log`。正文/分析已接线，外部恢复仍因真实跨进程权限/空闲证据缺失而拒绝；不改变原受管/resume。独立审查进行中。

P003整合130/130与原生6/6、exit0。独立审查确认Important：分析create返回既有工作流会话ID时未拒绝owner冲突，可能双重归属并遮蔽原Gateway上下文。已交worker修复采用/发送前原子所有权校验，冲突返回ID只作非路由核实证据；P003仍in_progress。

P003修复 `/tmp/darwin-continuity-p003-repair.patch` 已整合；检查点 `p003-repaired-manifest.json`。创建前验证回调及原子采用校验保护原owner，冲突ID仅非路由核实字段。整合验证 `/tmp/darwin-continuity-p003-repair-integrated.log`，独立复审进行中。

P003修复整合160/160、原生6/6、exit0。复审发现同一不变量剩余Important：另一creating/unknown分析保留的historyCandidateSessionId未纳入冲突校验，仍可能被新请求采用。已交回worker补候选身份保留反例，P003仍in_progress。

P003候选保留修复 `/tmp/darwin-continuity-p003-candidate-fix.patch` 已整合，同名p003-repaired检查点已更新；整合日志 `/tmp/darwin-continuity-p003-candidate-integrated.log`，局部复审进行中。

P003最后整合19/19、exit0，独立复审全部Important已解决，无新增问题。P003 done，开始P004当前窗口/策略/reader3与段状态基础。

P004基线usage/runs/config/compat/app-install指定5文件48/48、exit0，日志 `/tmp/darwin-continuity-p004-baseline.log`。独立leaf在隔离副本实现当前窗口、策略与状态基础，主工作区保持p003-repaired检查点。尚不接通P005/6/7自动执行。

P004 `/tmp/darwin-continuity-p004.patch` 已按patchSHA/文件before核对整合；检查点 `p004-integrated-manifest.json`。整合验证 `/tmp/darwin-continuity-p004-integrated.log`，原生contextHealth接线验证 `/tmp/darwin-continuity-p004-native-integrated.log`，独立审查进行中。没有owner自动创建/发送接线。

P004整合75/75及原生6/6、exit0。独立审查确认2项Important：原生ID跨instance重复归属及采用后端不匹配；显式logicalId查无记录时context校验退为允许。已交worker在Store边界修复，不提前开放owner自动执行。P004仍in_progress。

P004修复 `/tmp/darwin-continuity-p004-repair.patch` 已整合；检查点 `p004-repaired-manifest.json`，整合日志 `/tmp/darwin-continuity-p004-repair-integrated.log`。全局native归属/目标后端及完整logical引用均已加反例，独立复审进行中。

P004修复整合81/81、exit0，独立复审两项Important解决，无新增问题。P004 done；P005将接聊天owner、真实结束证据及原子输入/路由。

P005基线140项139通过/1失败（exit1）：topics.test.mjs508的/ask只读权限失败来源标记回归，源于P003创建顺序修复。P003重开针对修复，P005尚未派发；原保护行为不得以改断言绕过。日志 `/tmp/darwin-continuity-p005-baseline.log`。

/ask只读来源修复 `/tmp/darwin-continuity-read-origin-repair.patch` 已整合；最新完整检查点 `pre-p005-read-origin-fixed-manifest.json`，日志 `/tmp/darwin-continuity-read-origin-integrated.log`，局部复审进行中。P005暂blocked仅等待此P003回归复审，不重跑P004未变状态验证。

/ask来源修复整合87/87、exit0，独立复审无Important，P003恢复done并解锁P005。P005基线原140项中139通过复用，唯一失败已由受影响topics/readonly/selected-history整合验证覆盖，不重复全部基线。

P005 leaf已派发，准确基线为pre-p005-read-origin-fixed检查点，源码在隔离副本实施。要求真实Pi后代跟踪、Claude受管结束证明和原Inputs/Runs路由，不能idle即换段；P006/7尚不开放。

P005先整合反例实验 `/tmp/darwin-continuity-p005.patch`（仅新增test），检查点 `p005-boundary-evidence-manifest.json`，整合日志 `/tmp/darwin-continuity-p005-boundary-integrated.log`。Pi shell/原PGID退出不能证明脱离OS后代退出，子进程自行结束；无生产续接接线。独立复核确认原设计“工具/子代理”与“所有工具/后代”的边界歧义，不能扩大成普遍不可能。已向用户询问原生登记生命周期或全部OS后代边界；等待裁定期间只可推进不依赖该定义的工作，三场景覆盖不缩减。

用户已明确回答“采用原生受管生命周期边界（推荐）”；需求Q4与概要D003/详细D007-D008已明确，任意脱离OS进程全退出不在保证内，登记受管工作未结束/unknown仍阻塞且不重放。继续P005真实跟踪与接棒实现，不缩减三场景。仅对受影响安全边界做独立复核，原计划其他结论保持。

Q4受影响安全边界独立复核通过，无Important；需求/设计控制器更新后完整检查点 `p005-q4-accepted-manifest.json`。worker继续P005原生受管跟踪与接棒，源生命周期须由真实登记/结束事实证明，不以idle替代。

P005候选全套1773项1767通过/6失败，日志 `/tmp/darwin-continuity-p005-full-unit.log`。旧聊天受管跟踪兼容由P005修；workitems迁移回滚指纹缺陷在P005之前精确副本复现，属P004 continuity DDL位于主事务前。P004重开，由独立隔离副本worker仅修Store构造迁移，P005继续不依赖该修复的已授权工作，不同时编辑共享副本。

P004迁移修复 `/tmp/darwin-continuity-migration-repair.patch` 已整合，仅连续性DDL移动到原迁移事务及对应回滚测试；检查点 `p005-pre-owner-migration-fixed-manifest.json`。整合日志 `/tmp/darwin-continuity-migration-integrated.log`，独立复审进行中。P005其余候选仍隔离未整合。

P004迁移修复整合120/120、exit0，独立局部复审通过，无Important；P004恢复done。P005须顺序纳入同一constructor修复作为外部已接受基线，不重复提交该delta。

P005 production补丁 `/tmp/darwin-continuity-p005-production.patch` 已按完整基线及23文件SHA256核对整合；包含原生受管闭包、聊天owner、输入屏障、候选回执/隔离与未知不重发。基线含已接受P004迁移修复，未重复覆盖；整合全量日志 `/tmp/darwin-continuity-p005-integrated-full.log`，独立leaf审查进行中。controller检查确认并由leaf修复子代理MCP/dynamic工具漏查及坏身份回执未保留，反例先失败后通过。P005仍in_progress。

P005当前整合全量1784/1784、exit0；不能据此标done：独立审查确认空闲换段后首条真实输入未携带已保存接棒材料，违反D001/D008。正在完成同轮审查并交leaf成组修复，保持无业务意图时不新造轮次、原输入不重放。有效原生fixture与check证据见 `/tmp/darwin-continuity-p005-result.md`，文件hash与整合一致。

P005独立审查最终确认2项Important（空闲首条未携带材料、前轮/前段原始约束未完整继承）。leaf修复 `/tmp/darwin-continuity-p005-review-repair.patch` 已按7文件identity整合，checkpoint `p005-repaired-manifest.json`。新反例先失败；整合受影响/规定切片验证203/203、exit0，日志 `/tmp/darwin-continuity-p005-repair-integrated.log`，独立局部复审进行中。原全量1784通过证据保留，修复后未声称重新全量；真实三后端owner4项已补空闲首条材料断言并通过。

P005局部复审：原两项材料问题正常路径已解决，但确认2个新交互Important：unknown首条发送核实成功未唤醒保留输入；既有无messageId的handoff-summary消耗bootstrap未登记接棒sendIntent，导致永久bound。均有隔离fixture复现，已交leaf成组修复，保持原显式交接和一次提交合同。整合JS/TS check通过；P005仍in_progress，不解锁P006。

P005第二轮局部修复 `/tmp/darwin-continuity-p005-followup-repair.patch` 已按6文件identity整合，checkpoint `p005-followup-manifest.json`。unknown接受核实复用队列释放；现有Handoffs preparing意图按原owner/绑定/模式/项目/固定prompt摘要原子登记首段发送。整合192/192、exit0，日志 `/tmp/darwin-continuity-p005-followup-integrated.log`；独立局部复审中，P005仍in_progress。

P005第二轮恢复修复独立复审确认已解决；新增FIFO直接交互Important：排队首项明确取消后，Inputs.failed未唤醒后续received输入。隔离fixture复现，已交同leaf修复明确终止出口，unknown继续阻塞、不重试。当前整合JS/TS检查通过，P005仍in_progress。

P005队首退出修复 `/tmp/darwin-continuity-p005-queue-exit-repair.patch` 已按4文件identity整合，checkpoint `p005-queue-exit-manifest.json`。Inputs已确认未提交终态通知原owner，unknown仍保留FIFO屏障；取消/queue-full/preparation_failed反例通过。整合181/181、exit0，日志 `/tmp/darwin-continuity-p005-queue-exit-integrated.log`，独立局部复审进行中。

P005完成：整合181/181、JS/TS检查exit0；最后局部独立复审无Critical/Important，前述全部确认问题已解决。原全量1784通过及未变原生协议证据复用，后续修复均有影响范围整合验证；不声称已再次全量。P006开始，基线checkpoint `p005-queue-exit-manifest.json`；按现有Workflow/证据owner接线，不改变完成/发布谓词。

P006 writes按既有源码局部补齐：checks实际为service.mjs方法，非独立checks.mjs；contextHealth目前仅Gateway分发聊天owner，Store发送目前只准chat，故增加原Workflow事件路由和同Store事务接线。共享闭包/材料helper可在原core提取复用，聊天语义保持。无新增执行器/owner/数据源，无并行共享写入。

P006 leaf `/root/continuity_p006` 使用原隔离candidate，src/packages/test 300文件与P005 checkpoint零漂移，before `/tmp/darwin-continuity-p006-before`。7组阶段/原生/审查/交付基线236/236、exit0，日志 `/tmp/darwin-p006-baseline.log`。仅候选中实现Workflow owner接线，跨段证据/恢复与实际native/host验收仍未完成，尚未整合。

P006局部writes补充commands.mjs：原runCommand唯一拥有过滤后childEnv、插值后argv和实际spawn，原checks owner需直接取得执行时哈希/工具身份，避免复制过滤逻辑或事后倒填。仅原执行路径返回证据，不增加执行器或凭据输出。native环境证据另有实际反例，受影响继承合同正在spec核对，独立owner接线继续。

P006最小提取复用扩展：command-release.mjs既有runnerFileIdentity的有界FD哈希/稳定文件检查抽到原core helper；原发布identity输出、错误与owner行为保持，用于commands及受约束检查profile，禁止复制第二份弱文件身份算法。变更须验证原发布依赖及竞争反例。

## P007/P008 独占接线与并行准备

独立协调审查确认可在P006验收后采用“实现并行、验收顺序”，当前依赖图尚未切换，未提前派发。D007/D009已固定取消、segment首次材料、历史启用、owner facade、opaque revision与持久requestKey合同；这只是已接受行为的实施细化，不新增owner/执行器或产品范围。

P007独占三owner必要hook与Store/Gateway装配，提供 `gateway.continuityOwners.entries/describe/enableHistorical/action`（准确签名见详细D009），Room owner访问点为 `gateway.workflow.roomRunner.continuity`。该facade只调用原Chat/Workflow/Room，不持有队列或完成状态副本；原共享helper的必要更改也只归P007。既有 `Workflow.saveProject` 对D006项目 `sessionContinuity` 覆盖的校验、保留与返回由P007接线，省略字段不删除已有策略；新任务取冻结有效策略、旧任务仍须显式启用。Room保留原team契约（当前支持Codex/Claude），不在本期追加Pi房间角色或扩大inspect能力。

P008只在Management中装配白名单投影/ref helper，延迟访问上述facade，不修改Gateway/owner构造或复制其状态机；HTTP继续现有配对/Origin/CSRF，UI只调用D009及既有项目设置接口。可以用明确的facade契约替身推进界面与HTTP边界测试，但不能将其当作Room已经接通。两片使用独立副本、独占测试/临时构建输出；若新发现共享写入，先交controller归属并串行整合，不能自行改对方文件。

P006实际通过后才可把P008依赖调整到P006并派发。先整合/验证P007，再整合P008；真实三owner管理动作、历史启用、未知核实、取消后的首次材料、过期按钮/CAS、账号/入口隔离和默认auto全接通，以及联合准确差异独立审查均通过后，P007/P008才可验收完成。P009仍等待二者完成；不削减原各片verify或最终全量/搬迁验收。

用户最新执行要求：加快，非必要验证可不做。后续只做已确认行为/缺陷的必要验证和规定风险审查；同输入已通过证据复用，完整全量统一留在P009最终整合，不在每片反复运行。P006最终24文件补丁 `/tmp/darwin-continuity-p006-handoff/p006.patch`（SHA256 db8ac99dd5eeaa1fec231f46e75b0edb0eb2bcd30c4402090049dfc00662a966）已按before/after hash整合，checkpoint `p006-integrated-manifest.json`；保留用户src/.DS_Store与controller设计更新。规定切片/关键整合日志 `/tmp/darwin-p006-integrated.log`；独立审查按生命周期/身份兼容与证据来源两块并行，只读无重复测试。P006仍in_progress直到必要审查完成。

## Resume · Claude 接手 2026-11-17

用户明确要求读取原 Codex 会话 `01a1e4bc-3fdf-72f1-b721-a393aa9462c0` 后由当前助手接手，而非恢复 Codex。已核对原会话批准记录、需求、两份设计与实际工作区；原 `p006-integrated-manifest.json` 的401条检查点内容/模式无漂移。P006整合日志完整结束为311/311通过、fail0；依用户加快要求复用该未变输入证据，不重跑同范围全量。P006准确补丁SHA256仍为 `db8ac99dd5eeaa1fec231f46e75b0edb0eb2bcd30c4402090049dfc00662a966`，当前独立只读leaf `a2800333f60024766` 收尾检查生命周期/身份/reader与证据继承；P007/P008在P006验收后才解锁。此接手不增加提交、安装、发布、真实账号调用授权。

接手审查确认P006 Important：摘要或新段Run因容量限制排队时，pause未通过Runs准确撤销未提交job便等待inFlight，可无限等待。隔离leaf `a2248b3875ded41b7` 在 `/var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/darwin-claude-p006-repair-hltbqwie` 修复；写入限原Workflow continuity、Store的准确未提交取消事务及workflow-continuity回归，不挪用材料失败状态。P007基线142/142、exit0（`/tmp/darwin-claude-p007-baseline.log`）；P008基线97/97、exit0（`/tmp/darwin-claude-p008-baseline.log`）。这些是未开发切片的现状基线，不代表新功能验收。

2026-11-18：P006排队暂停修复已按三文件before/after SHA256核对并整合；原摘要/目标排队反例修复前均失败，proof-guard mutation被反例检出。主工作区 `node --test --test-concurrency=2 test/workflow-continuity.test.mjs` 19/19、exit0，日志 `/tmp/darwin-claude-p006-repair-integrated.log`。完整内容检查点 `/tmp/darwin-continuity-exec-20261117/p006-claude-pause-repaired-manifest.json`；原审查leaf仅复查此次修复，确认Important已解决，无新增Critical/Important；修复patch SHA256 `d6b28b9adb40e519f187e42d7d11907feaa1e06355da47328a0494f1f15a9685`。P006 done。

P007/P008按前述已审定独占接线方案并行实现、顺序整合验收，P008依赖改为P006，P009显式等待二者。隔离候选位于 `/var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/darwin-claude-remaining-mbprkod0/{p007,p008}`，各自base-manifest.json固定当前基线，父目录base-identity.json记录HEAD及P006检查点。P007独占owner/Store/Gateway/core，P008独占HTTP/Management/UI；二者不写主工作区或计划，交完整未应用补丁，由controller按P007→P008整合。管理facade签名以详细设计D009为准；跨owner联合验证及独立审查后才验收完成。当前host-native leaf：P007 `a66b6be58a80cf0e5`，P008 `a7c26a32fbc331486`；均继承默认模型/推理配置，禁止再派helper。每候选最多一个重验证命令，全机本轮不超过两个；不使用Codex resume。

P007/P008内部投影对接：entries(scope,{deliveryId}|{sessionId}|{})返回describe对象数组，{}仅枚举作用域允许的聊天；调用方先按原视图授权，facade仍独立校验。describe顶层沿D009，owner为{kind,project,backend,model,mode,deliveryId?,stage?,memberId?,purpose?,axis?,reviewRoundId?}；segments为{epoch,state,nativeSessionId,previousEpoch,mode,model,materialState?}；operation为null或{id,state,reason,sourceEpoch,targetEpoch?}；allowedActions为字符串数组（历史对象enable），reason固定码或null。selector只供服务器内部，列表不透传原生ID，授权详情才可诊断。此为已接受D009的实施字段对齐，不改产品或权限范围。

P008接线发现本机HTTP使用ownerOpenId目标，真实飞书私聊绑定使用oc_ chatId，原SelectedHistory.entry/resume强制同target会导致本机无法选到已有本人私聊。按D005/D009服务器签发并选择既有本人私聊入口的已接受合同，将 `src/history.mjs` 的有界entryRef接线及selected-history回归归P008：保留来源scope绑定，只允许服务器枚举同账号、私聊、仍获准且绑定版本一致的目标；浏览器不能传target，外部恢复unverified仍不得调用后端。与P007无写入交集；不是新增恢复权限或放宽未知结果。

P008候选冻结于上述p008目录，`p008.patch` SHA256 `2d533289aab25f2fa927c1d485a947fbdb6fba2d80d8a948d9837847830866c8`，13文件before/after由controller核对，git apply --check通过；已走读完整准确差异，尚未应用，按约定等待P007先整合。候选验证初次111/114（3个fixture适配失败已修正），受影响UI14/14与HTTP/SelectedHistory26/26通过；5个安全/版本/unknown mutation被检出并还原，隔离UI构建通过。真实三owner联合动作尚未由此替身验证证明，P008保持in_progress。新增只读路由仅服务既有引用/结果：GET /api/sessions/entries、/api/sessions/continuity、/api/deliveries/:id/continuity、/api/runs/:id（仅原SelectedHistory作用域结果）。

P007稳定补丁SHA256 `523d7fc13b3f74d79b8659fa07ecdc32fd5e076a3d334b3d0a6c8218a31f9ee5`，18文件按before/after核对并整合；主工作区规定Room组及新增owner/room/chat/workflow回归220/220通过，日志 `/tmp/darwin-claude-p007-integrated.log`。候选真实原生4/4（Codex协调/开发/审核＋Claude协调）、check及2个mutation通过证据保留原p007目录。

随后P008准确13文件补丁已整合，主工作区134项通过但continuity-management文件有1个测试收尾错误：替换整个facade的fixture缺少Gateway启动microtask调用的intents方法（`/tmp/darwin-claude-p008-integrated.log`）。不判全部通过。联合检查点 `/tmp/darwin-continuity-exec-20261117/p007-p008-integrated-manifest.json`；隔离修复/实际三owner HTTP联合验证候选 `/var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/darwin-claude-joint-sl4ykytv` 归原P008 leaf，仅test/continuity-{management,http,joint}.test.mjs。P007/P008联合准确差异由只读leaf `ae49e05762fbc52fb` 审查；仍待联合验证/审查，不提前done。

联合独立审查已结束，确认2项Important、无Critical：①聊天列表候选与resolve条件不一致，多后端保留绑定或尚无Run的新会话会使全列表403；②Chat flush等待原生read期间公共cancel成功，返回后continuityReplay仍可把旧排队输入自动提交。已核对Store backend路由与flush源码，成组交P007原leaf在 `/var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/darwin-claude-owner-fix-rgnwidiy` 修复。仅原owner/Inputs/Gateway必要准入与对应回归；保留当前直接动作权限、原输入ID顺序和取消终态，不吞权限错误、不自动重放。P008联合候选12项通过，多后端403反例已红；继续保留真实失败直到修复整合。随后tests-only补丁（SHA256 `3e9f832b36b8853433c0cf320c51eaf992755f421699ad0d72840e10dd24df16`）已整合：原fixture启动错误消除，实际HTTP联合测试主工作区12通过/2失败（新会话无Run及多后端列表均403!=200），日志 `/tmp/darwin-claude-joint-integrated-red.log`。P007修复候选可复制这两文件作为已接受测试基线，不将其重复计入修复补丁。

两项Important修复补丁SHA256 `c1788f11b61828f68d96e1c254564bc77af1b1072cc0eda49fd45174b38a3bdb` 已按6文件before/after核对整合；scope为原Chat/ContinuityOwners/Gateway/Inputs与两组owner测试。候选5个原缺陷反例先红；主工作区Chat、owner、真实HTTP joint、Management、Inputs、Gateway、Handoffs 226/226、exit0，日志 `/tmp/darwin-claude-owner-fix-integrated.log`。原审查leaf仅复查此修复，确认两项Important均解决，无剩余Critical/Important，未重启完整审查。P007/P008均done。

P009开始：原需求AC01～AC10已重新阅读，最终验收仍要求全量root测试、check、UI构建、独立候选app及搬迁验证。接受状态检查点 `/tmp/darwin-continuity-exec-20261117/p007-p008-repaired-manifest.json`（排除本计划自身及未触及ref/exports/work）；P009隔离候选 `/var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/darwin-claude-final-65m99z8q`。此前原生能力/三owner/权限回归的未变输入证据复用，最终搬迁不能以源码fixture冒充。P009 leaf `a285cf9939aba6a55` 负责文档和原打包验证脚本，controller执行最终实际构建/搬迁。

最终root全套 `node --test --test-concurrency=2 test/*.test.mjs` 已结束：1889项，1877通过/12失败/0跳过，exit1（`/tmp/darwin-claude-final-unit.log`）。失败为optional-integrations两处旧reader2预期与新策略reader3合同不符、stage-interaction和test-delivery-ui十处旧fetch替身缺少新/continuity entries响应；交P009在原test范围精准更新，不改生产fallback。后续未变通过输入复用，已改测试必须fresh通过。

打包运行时：现有可复用生产依赖与官方便携Node为24.22.1，主工作区Homebrew26.8.2依赖外部dylib不可直接打包。D008语法继承profile仅资格26.8.2，是显式可选能力；不得将扩展24资格当成新必需需求，不新增下载/安装。P009保留26正向资格测试，同时对候选24断言准确unverified、不虚假继承且普通验证仍执行；三owner正常续接和搬迁验收不豁免。

P009补丁SHA256 `de61807c2543a333cfe42e6cb8a411f3cb02f57c2e3bf781a853ac803fb991a7` 已按10文件before/after核对并整合；生产owner未改变。主工作区受影响5文件75/75通过、0跳过，日志 `/tmp/darwin-claude-p009-integrated.log`。与全量初次通过的未变测试证据合并覆盖1889项，12个适配失败均已由fresh范围解决；不声称重新执行过1889项一次性全绿。`npm run check` JS/TS通过，`npm run build:ui -- /tmp/darwin-continuity-ui-final-M9U97l`通过。git diff --check通过，About/exports/work等16个原用户文件hash未变。

独立候选app正在构建，路径记录 `/tmp/darwin-claude-final-app-path.txt`，日志 `/tmp/darwin-claude-final-app-build.log`；只复用已锁定依赖，不npm ci、不安装替换。P009新增app验收覆盖发现/历史/reader/三owner HTTP及原生聊天3、交付3、房间4条真实本地协议续接。P009准确差异独立审查无Important，测试未放宽；候选构建exit0，产物 `/tmp/darwin-continuity-app-final-IrtmOt/Darwin.app`，build `0206e1552ec760519365d4f53c1e4dfb400f26ed8f840228cf0f95e52d9b02f3`，Node24.22.1/reader3。178个bundle源输入与当前工作区hash一致。实际搬迁验证运行中（`/tmp/darwin-claude-final-app-test.log`），未宣称通过。

用户于2026-11-18新增明确授权“代码提交并push”。本次仅提交本功能97个代码/测试/需求设计计划/使用文档文件，排除原有About Darwin.md、exports/、ref/。从main创建 `feature/agent-discovery-continuity` 推送至origin同名分支，不合并main、不安装或部署。提交/推送授权不改变P009仍需实际搬迁验收的完成门槛。

随后用户明确“就推main”。提交 `538f7e8aaaf3f0e8a6635e0fcf95d8ba0c1bdfeb` 已快进本地main并推送origin/main，远端HEAD核对一致；最初功能分支push因GitHub443连接超时失败，无强推。

实际搬迁首轮967项：965通过/2失败/0跳过，exit1，日志 `/tmp/darwin-claude-final-app-test.log`。失败在loopx-execution仍假定Node24具备仅26.8.2取证的syntax profile，以及Pi MCP使用events.at(-1)而新增contextHealth可后到；尚未执行后续10条原生续接。P009 leaf定向修复这两份验收测试，保留26正向继承及Pi准确原session/turn完成断言。原965未变产物输入通过证据保留，不重新构建相同应用；修复文件及尚未跑的原生10条须在同候选搬迁副本fresh验证。

两测试修正patch SHA256 `f257510f4f15a04c27a8203c0695c25fca3917cb40d95628370a81409b3053b0` 已整合；Node24原两失败先复现，Node26主工作区受影响文件84/84通过、0跳过（`/tmp/darwin-claude-app-repair-integrated.log`）。原26正向资格断言保留，24拒绝继承且要求新原生命令回执；Pi按准确session+turn查唯一完成事件，不依赖事件末尾。生产owner及候选bundle输入未变。同候选的定向搬迁（原签名/隔离/副本校验保留，选择修正2文件与原生10条）已结束exit0：受影响84/84、聊天3/3、交付及房间7/7，均0跳过，日志 `/tmp/darwin-claude-final-app-focused.log`。这是定向验证，非整套967重跑；与首轮未变965项通过证据合并后，967项搬迁范围及额外10条原生正常续接均有通过证据。

## Final acceptance · 2026-11-18

原需求AC01～10已按行为重新核对：三后端安装/项目历史/按需分析；外部恢复准确unverified并禁止替代；可信当前窗口监控；Chat/Workflow/Room正常检查点/摘要/创建/采用/单次续接；取消、幂等、历史启用、原生身份/权限/证据与reader3保护均已通过对应源码/联合HTTP及真实本地协议验证。P001～P009全部done，overall complete。真实外部用户历史、付费模型账户、安装替换与业务部署仍未执行，也未以fixture声称完成真实账户联调。

源码root全套1889项的初次1877通过与后续受影响75项、84项fresh通过合并覆盖最终状态；错误日志保留，无删除或放宽断言。JS syntax/TypeScript、独立UI构建、独立app构建/签名/搬迁、原生续接10条通过；原native/host继承证据、独立风险审查未变部分复用，全部确认Important均已修复并定向复审。最终候选build `0206e1552ec7` 与当前生产源178项hash一致，Node24下可选syntax profile保持unverified并要求新检查，Node26正向证据继承验证保留。

最终可搬迁候选：`/tmp/darwin-continuity-app-final-IrtmOt/Darwin.app`；压缩包同目录 `Darwin-arm64.zip`。测试与执行记录补充提交按用户明确授权快进推送main，不触及原有About/exports/ref；没有安装或部署。
