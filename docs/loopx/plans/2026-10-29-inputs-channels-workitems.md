---
schema: loopx-plan/v1
source:
  - .loopx/intake/2026-09-20-feishu-codex/requirements.md#2026-10-29-可执行方案的确认规则与验收
  - docs/loopx/design/2026-09-20-feishu-codex/概要设计.md#D-038
  - docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md#workitem-contracts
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
    depends: [P-005]
  - id: P-008
    status: done
    depends: [P-006, P-007, P-009, P-010]
  - id: P-009
    status: done
    depends: [P-005]
  - id: P-010
    status: done
    depends: [P-007, P-009]
---

# 可恢复输入、统一渠道及 GitHub／Meegle 工作项自动处理

## Goal And Boundaries

交付三个阶段：输入可持久追踪并由本人恢复、飞书经过统一渠道合同、GitHub 和飞书项目（Meegle）的匹配工作项自动处理并在本人确认后回写。原始需求与场景以[需求来源](../../../.loopx/intake/2026-09-20-feishu-codex/requirements.md#2026-10-29-可执行方案的确认规则与验收)为准，架构以[概要 D-039～D-044](../design/2026-09-20-feishu-codex/概要设计.md#D-039)及[字段合同](../design/2026-09-20-feishu-codex/需求设计文档.md#workitem-contracts)为准；不从计划推断额外授权。

用户已确认：未提交输入不自动恢复；来源按配置条件自动执行，可使用当前 full access 改代码与测试；god 管理的外部评论／状态动作须本人预览确认。Git 提交、推送、PR、合并、发版、部署及外部消息不随本计划授权。full access 不提供进程级 Git／联网隔离；规则只强制约束 god 自身动作入口。共享原项目目录，不自动创建 worktree／分支，不处理或丢弃用户其他修改。

保持单服务、Store/SQLite 唯一状态源、Runs 唯一调度器、原三 Agent、原会话权限、D-017 准确来源推送、D-035 审查权限、D-036～037 未知不重放及现有回滚边界。ref 仅为借鉴材料，不作为运行依赖，不执行其自动合并／发版模板。所有来源默认未启用。

计划前核对：当前 HEAD `4529c60`；业务代码仍为 inbound 只保存 ID/目标、内存输入／运行队列、Feishu 专有入口，没有 WorkItems／Sources 实现。现有已完成的任务恢复、协作、交付不能替代本轮验收。原有未跟踪 `exports/`、`ref/` 保留。本轮只改文档，不运行模型或业务操作，不将旧测试数字作为当前基线。开始实施时从实际工作区重新建立相关基线。

## P-001 输入持久化和提交证据

阶段一的存储交付。规范输入保存正文、图片／文档引用及固定目标／权限／模型版本，准备后关联 FileCache 与 run。持久化 submitting 在 start/steer 之前，accepted 只认准确原生回调。任何失败不能把一次失败提交关联到并发本地轮次；旧格式、命令、未确认的新话题不伪装为可恢复模型输入。

验收 TC-67：去重／事务并发、空／文字／图片／文档、资源准备失败、落盘失败、跨网络崩溃、缓存配额与过期；新增测试应能在移除提交前持久化、去重或绑定版本守卫时失败。普通接收和表情回执语义保持，业务网络请求不进入 SDK 接收同步路径。

> writes: `src/inputs.mjs`（新）, `src/store.mjs`, `src/gateway.mjs`, `src/runs.mjs`, `src/cache.mjs`, `src/attachments.mjs`, `src/agents/pi.mjs`, `test/pi.test.mjs`, `test/inputs.test.mjs`（新）, `test/gateway.test.mjs`, `test/runs.test.mjs`, `test/attachments.test.mjs`, `test/artifacts.test.mjs`
> anchors: AC-63 / TC-67；D-038、D-039；保护 D-017 / AC-25 / TC-29
> architecture: 扩展 inbound 与 FileCache；Inputs 组织准备，Gateway 授权，Store 持久化，Runs 调度；不另建收件箱；网络不跨事务，唯一键与 revision CAS；审查输入生命周期没有重复存储和无界正文
> verify: `node --test --test-concurrency=1 test/inputs.test.mjs test/gateway.test.mjs test/runs.test.mjs test/attachments.test.mjs test/artifacts.test.mjs test/pi.test.mjs`；临时 SQLite 的中断／旧格式迁移与缓存故障证据；`npm run check`
> review: 输入隐私、迁移原子性、提交前后崩溃窗口及旧轮次误认

## P-002 本人确认恢复与面板入口

阶段一的行为闭环。重启将明确未提交输入归为 awaiting_resume，本人可在 dashboard 查看、继续或放弃；确认使用原输入、原绑定版本和新 attempt/run，不能自动转向其他会话或 steer 新任务。未知提交与已接受输入只核实原轮次；停止／恢复／状态等控制命令不受普通排队阻挡。

验收 TC-68：全部状态分支、准备途中重启、排队重启、提交未知、重复点击与旧卡片、非本人、绑回原 ID 的 ABA、活动会话、mode/model 改变、附件过期、取消竞态。面板能给出准确失败原因，绝不通过重跑 Agent 补发历史结果。

> writes: `src/inputs.mjs`, `src/gateway.mjs`, `src/runs.mjs`, `src/management.mjs`, `src/presentation.mjs`, `src/store.mjs`, `src/health.mjs`, `src/feishu/cards.mjs`, `test/inputs.test.mjs`, `test/management.test.mjs`, `test/gateway.test.mjs`, `test/runs.test.mjs`, `test/health.test.mjs`, `docs/usage.md`, `docs/operations.md`, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者合同澄清）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者合同澄清）
> anchors: AC-64 / TC-68；D-039、D-044；保护 D-037 / AC-60～61 / TC-64～65
> architecture: Management 复用原本人／卡片 token 校验，Inputs 管理人工恢复，Store CAS 消费确认；Runs 为唯一启动门禁；精确轮次和绑定 revision 为故障边界，确认冲突只拒绝不重试
> verify: `node --test --test-concurrency=1 test/inputs.test.mjs test/management.test.mjs test/gateway.test.mjs test/runs.test.mjs test/health.test.mjs test/scheduler.test.mjs test/agents.test.mjs test/topics.test.mjs test/models.test.mjs`；进程重启夹具证明模型调用计数为零直到本人确认；`npm run check`
> review: 非本人恢复、旧绑定复用、未知轮次被误重放及控制入口不可达

## P-003 统一渠道合同并迁移现有飞书

阶段二的完整交付。渠道边界产出规范消息和可信账号，所有目标键包含 channel/account/scope，私聊／群主流／群话题使用显式 scope 和 topic 判别。飞书卡片、主题、资源、来源推送、缓存和跨 Agent 会话行为保持；统一 registry 按配置目标选择渠道，不以文本猜目标。原 schema 到新目标身份的迁移有版本、失败回滚、旧卡片失效和备份回滚证据。

集成基线的 readonly-codex 夹具在一条模型响应并发发出多个 Flux 命令却断言全部成功，与既有 D-019 单操作忙碌拒绝合同不一致。将测试模型的这些请求串行分轮发出，保留读、写、权限和隔离的全部断言；不新增生产排队／重试或提高 Flux 并发。

验收 TC-69 覆盖 Gateway、Management、Handoffs、Collaborations、Scheduler、Runs、Cache 的直接调用链；规范对象私聊必须仍被识别为私聊；已登记私聊协作话题保持private，未知private topic拒绝，普通私聊只允许主流，协作运行/缓存/入站迁移按原scope及归属而非topic形状判断；全量替换 typeof target/chatId/route 的身份分支（含 Sessions）。同 chat/message ID 的不同账号／渠道／scope 不得混合授权或去重。后台open_id投递保留deliveryTarget，逐卡用可信实际receiptTarget绑定回调与执行scope；验证ou_投递/oc_回调和错误账号/目的地/缺失回执不得激活token。已有明确会话和PATCH不得任意重绑定。不支持的渠道能力明确拒绝。利用纯测试适配器证明通用合同，生产只保留飞书一个聊天渠道，不扩展额外平台。

> writes: `src/channels/contract.ts`（新）, `src/channels/index.mjs`（新）, `src/feishu.mjs`, `src/feishu/transport.ts`, `src/feishu/messages.ts`, `src/target.mjs`, `src/sessions.mjs`, `src/config.mjs`, `src/store.mjs`, `src/gateway.mjs`, `src/inputs.mjs`, `src/management.mjs`, `src/handoffs.mjs`, `src/collaborations.mjs`, `src/scheduler.mjs`, `src/runs.mjs`, `src/cache.mjs`, `src/cli.mjs`, `src/health.mjs`, `test/*.test.mjs`, `test/fixtures/`, `test/integration/`, `docs/usage.md`, `docs/operations.md`, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者回执合同）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者回执合同）
> anchors: AC-65 / TC-69；D-040；保护 D-017 / AC-25 / TC-29、D-035 / AC-57 / TC-61、D-036 / AC-59 / TC-63
> architecture: Feishu 拥有平台转换，Gateway 拥有授权，registry 拥有渠道分发；迁移和规范 key 仍由原 Store/target 所有；共享目标合同使所有直接调用方构成一个整合边界，禁止并行修改同一状态模型；保留 Hermes 许可
> verify: `node --test --test-concurrency=1 test/*.test.mjs`、`npm run check`、`env PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin UV_THREADPOOL_SIZE=2 node --test --test-concurrency=1 test/integration/*.test.mjs`；临时旧库迁移／失败回滚与跨账号夹具；无真实平台发信
> review: 目标命名空间迁移、跨群／账号泄漏、来源推送回归、偏好与缓存残留旧 key、旧版本误读升级库

## P-004 自动工作项状态与统一调度

阶段三的核心，使用假来源完成“发现匹配工作项→修订持久化→自动排队→准确轮次→结果待确认”闭环。新增 WorkItems 所有者，不修改现有协作的方案确认含义；自动任务用新独立 Agent 会话，按配置 write 或 inspect。配置不能缺项目／信任范围／首次扫描策略；无配置保持原行为。新增工作项所有权必须以稳定workitem schema/指纹同事务隔离旧P003运行时，防止旧代码忽略新项目占用；可变sources配置仍只变自己的revision，不加入全局身份scope。

验收 TC-70、TC-74 的引擎部分：修订去重、事件乱序、一个工作项一个活动 attempt、运行中有更新、unknown 阻挡后续、来源 policyRevision 变化（Agent、write/inspect、trustedActors、filters、暂停/停用及改回 ABA）使旧排队／恢复／草稿失效，活动轮次请求停止且确认前不释放占用；停止晚到事件、队列容量、来源积压预算（仅 scanBackpressured，不改策略／停已有任务，消化积压后恢复扫描）、同目录别名／父子路径的工作项／协作／聊天／定时任务／steer 冲突，其他项目继续。源读取失败不影响聊天。重启前未提交工作项必须等待本人恢复，轮询不得绕过。

> writes: `src/workitems.mjs`（新）, `src/sources/contract.ts`（新）, `src/store.mjs`, `src/runs.mjs`, `src/gateway.mjs`, `src/inputs.mjs`, `src/agents/contract.ts`, `src/config.mjs`, `src/management.mjs`, `src/sessions.mjs`, `src/cli.mjs`, `src/health.mjs`, `src/diagnostics.mjs`, `src/feishu/cards.mjs`, `test/workitems.test.mjs`（新）, `test/runs.test.mjs`, `test/collaboration-foundation.test.mjs`, `test/gateway.test.mjs`, `test/config.test.mjs`, `test/management.test.mjs`, `test/sessions.test.mjs`, `test/pi.test.mjs`（关闭顺序夹具）, `test/health.test.mjs`, `test/fixtures/`, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者schema合同）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者schema合同）
> anchors: AC-66、AC-70 / TC-70、TC-74；D-041、D-044；保护 D-035 / AC-57 / TC-61、D-036 / AC-59 / TC-63
> architecture: WorkItems 拥有工作项和来源生命周期，Sources 不依赖 Agent；Runs 合并已有项目 ticket 占用，Store 单写入者与 CAS/唯一约束；工作项 session 映射独立，不能放宽普通 route 或冒充协作；维护验证不产生第二队列或权限来源
> verify: `node --test --test-concurrency=1 test/workitems.test.mjs test/runs.test.mjs test/collaboration-foundation.test.mjs test/gateway.test.mjs test/config.test.mjs test/management.test.mjs test/health.test.mjs test/sessions.test.mjs test/pi.test.mjs`；假来源端到端与原生后端隔离集成夹具；`npm run check`
> review: full access 说明与真实权限一致、跨项目授权、共享 ticket 顺序、unknown 提前释放、工作项来源与结果身份伪造

## P-005 GitHub 自动发现与原对象关联

接入 gh 的只读来源，完整处理 Issue、PR、普通／行内评论和 review/head 修订。固定 host/account/repo、显式初扫策略、可信 actor/filter，scan 保存事实后才推进 checkpoint；分页失败、限流、输出超限或投递失败不能跳过事件。自身回复不会循环触发。执行前重新读工作项，已失去资格不执行。

验收 TC-71 所有场景及本机 CLI 进程行为。测试验证参数数组和独立认证范围，每轮 scan／每次动作前验证真实 host/主体且与绑定一致，active account 切换使旧 authGeneration 失效；禁止真实发评论或为测试拉取／执行不可信 PR 构建代码；生产 mode=inspect 不会被错误升级为 write。PR inspect 输入按固定 base/head SHA 对与 merge-base 身份绑定完整差异；若动态采集则前后完整版本对须一致，head 不变而 base 变化同样须重采集／标不完整，截断不能判完整审查；PR write 的本地 HEAD 不匹配须拒绝，不能偷偷 checkout 或声称已修改远端 PR。

> writes: `src/sources/github.mjs`（新）, `src/sources/cli.mjs`（新，共用有界命令执行）, `src/sources/contract.ts`（必要事实证据类型扩展）, `src/workitems.mjs`, `src/config.mjs`, `src/cli.mjs`, `src/health.mjs`, `test/github-source.test.mjs`（新）, `test/workitems.test.mjs`（来源context门禁回归）, `test/source-cli.test.mjs`（新）, `test/fixtures/`, `config.example.json`, `docs/usage.md`, `docs/operations.md`, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者head归因合同）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者head归因合同）
> anchors: AC-67 / TC-71；D-042；AC-66 / TC-70 的 GitHub 配置及自动触发
> architecture: Sources/GitHub 只封装 gh 与事实转换，通过 WorkItems/Store 入库；复用有界子进程，不向 Agent 传 token；持久 checkpoint 与事件去重同一事实边界，ETag 不跨查询复用；测试 CLI 合同替代网络依赖
> verify: `node --test --test-concurrency=1 test/github-source.test.mjs test/source-cli.test.mjs test/workitems.test.mjs test/config.test.mjs test/health.test.mjs`；分页／限流／投递失败重扫夹具证明无越过水位；`npm run check`
> review: 读取凭据泄漏、源 URL 注入、伪造自身标记、部分失败后游标推进

## P-006 Meegle 缺陷与需求自动发现

接入 meegle 的只读来源，配置明确 host/profile、projectKey、工作项类型和元数据筛选；读取工作项，按用户后续裁定不读取／监听Meegle评论，正确处理 MQL 分页和不同字段配置。没有可靠更新游标时用有界完整扫描，不假设 webhook。启用前认证／元数据不满足就标明不可用，不自动登录，不影响其他源或聊天。

验收 TC-72 的读取与动作能力发现部分：空间／类型隔离、字段失效、状态流与节点流区分、合法动作及必填、分页、评论更新不触发工作项执行、详情部分失败；以固定 JSON 夹具证明实际 CLI 参数结构。同名 profile 的实际主体／host 更换须使来源不可用并使旧 draft/attempt 失效；实际认证身份不可验证时不得启用来源。具体业务空间的字段不是编译常量，配置可通过预检验证后启用。

> writes: `src/sources/meegle.mjs`（新）, `src/sources/cli.mjs`, `src/sources/contract.ts`（元数据/工作流事实类型）, `src/workitems.mjs`, `src/config.mjs`, `src/cli.mjs`, `src/health.mjs`, `test/meegle-source.test.mjs`（新）, `test/workitems.test.mjs`（Meegle直接调用方回归）, `test/source-cli.test.mjs`, `test/fixtures/`, `config.example.json`, `docs/usage.md`, `docs/operations.md`
> anchors: AC-68 / TC-72；D-042；AC-66 / TC-70 的 Meegle 配置及自动触发
> architecture: Meegle 只依赖统一 Sources 和有界 CLI，不依赖飞书 IM SDK／ownerOpenId；WorkItems 拥有生命周期，元数据及 workflow 能力为该 binding 私有；共享 CLI/config 注册顺序整合，不引入第二状态库
> verify: `node --test --test-concurrency=1 test/meegle-source.test.mjs test/source-cli.test.mjs test/workitems.test.mjs test/config.test.mjs test/health.test.mjs`；认证 host 与 profile 夹具、MQL 多页与类型元数据矩阵；`npm run check`
> review: Meegle 身份误用飞书 open_id、跨空间类型污染、错误分页、无可靠增量键却推进假游标

## P-007 本人确认、动作记账与 GitHub 回写核心

复用原 P-007 的 D-043～D-044，先完成不依赖 Meegle 动态响应的统一草稿／动作账本、本人预览确认、GitHub 评论与 close/reopen。目标仍是原 AC-69～70；Meegle provider 的实际流转及 App 交付顺移到 P-008，未降低或删除原验收。工作项修订、结果／代码版本、binding/policy/authGeneration 固定到草稿；本次本人确认只消费具体动作，不能解释为 Git、PR 或合并授权。

验收 TC-73、TC-74 的核心及 GitHub 部分：预览零写入、编辑／取消／重复及并发确认、原本人／卡片／private 回执校验、源/结果/代码改变拒绝旧确认；逐项动作记账和部分成功，未知只核实不自动重发；同 remoteObjectKey 的 unresolved unknown 跨新草稿/sourceId/账号/profile/本地项目/TTL 仍阻止全部后续平台写入，只有确证未发送／未执行才 failed，状态目标已满足仅 state_satisfied；评论不能凭缺失证明失败。自身回复的来源去重覆盖发送后回执落盘前的竞态，不用外人可伪造标记当授权。新持久动作语义必须通过稳定 schema/指纹同事务隔离不理解它的旧运行时。

> writes: `src/workitems.mjs`, `src/sources/github.mjs`, `src/sources/contract.ts`, `src/store.mjs`, `src/management.mjs`, `src/feishu/cards.mjs`, `src/health.mjs`, `src/config.mjs`, `src/cli.mjs`, `src/diagnostics.mjs`, `test/workitems.test.mjs`, `test/github-source.test.mjs`, `test/management.test.mjs`, `test/gateway.test.mjs`, `test/health.test.mjs`, `test/fixtures/`, `docs/usage.md`, `docs/operations.md`, `.loopx/intake/2026-09-20-feishu-codex/requirements.md`（控制者实施授权/取样pending记录）, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者schema2合同）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者动作持久合同）
> anchors: AC-69～70 / TC-73～74；D-043～D-044；保护 D-037 / AC-62 / TC-66
> architecture: Management 复用本人及逐卡回执校验，WorkItems 拥有定版草稿和动作生命周期，Sources 唯一执行受确认平台动作，Store CAS及稳定schema拥有账本，网络不跨事务；复用Runs而不重跑Agent补发，不造第二状态源
> verify: `node --test --test-concurrency=1 test/workitems.test.mjs test/github-source.test.mjs test/management.test.mjs test/gateway.test.mjs test/health.test.mjs`、`npm run check`；整合后完整单元/原生隔离集成及旧P005拒读/失败回滚临时库验证；无真实平台写入
> review: 确认绑定、稳定schema、跨配置unknown门禁、部分成功及回写来源去重、外部状态TOCTOU；Critical/Important修复后定向复核

## P-008 Meegle 确认回写与最终可交付整合

完成原 P-007 剩余范围：Meegle 状态流/节点流合法动作及必填、本人确认后 comment/transition 和读回核实，与已完成核心账本对接；完成 CLI 绝对路径／doctor／App 包模块／临时安装回滚和文档。依赖 P-006 的真实响应合同与读取实现，以及 P-007 的统一动作核心；不把 auth-only 占位当 Meegle 已接入。

验收 TC-72 流转、TC-73 的 Meegle 及 TC-74 全部交付：状态流 transitionId 与节点流 nodeId/action 区分，未知/部分成功/再次预览/代码源版本守卫保持核心规则；body/资源有界保留但未知门禁不失；真实关闭顺序和来源 IO 有界结束；配置无来源原行为、依赖缺失清晰诊断、官方 Node/Xcode 下临时 App build/test/install/rollback 夹具，无已安装服务接管。全部原始 AC-63～70/TC-67～74 按最终工作区重新核验。

> writes: `src/workitems.mjs`, `src/sources/github.mjs`, `src/sources/meegle.mjs`, `src/sources/cli.mjs`, `src/sources/contract.ts`, `src/sources/index.mjs`（P010已抽取的唯一运行/doctor注册工厂）, `src/store.mjs`, `src/management.mjs`, `src/feishu/cards.mjs`, `src/health.mjs`, `src/config.mjs`, `src/cli.mjs`, `src/service.mjs`, `src/diagnostics.mjs`, `scripts/build-app.mjs`, `scripts/test-app.mjs`, `test/workitems.test.mjs`, `test/github-source.test.mjs`, `test/meegle-source.test.mjs`, `test/source-cli.test.mjs`, `test/management.test.mjs`, `test/health.test.mjs`, `test/service.test.mjs`, `test/app-install.test.mjs`, `test/fixtures/`, `test/integration/`, `README.md`, `config.example.json`, `docs/usage.md`, `docs/operations.md`
> anchors: AC-68～70 / TC-72～74；D-043～D-044；保护 D-037 / AC-62 / TC-66
> architecture: 复用P007 WorkItems/Sources/Store动作所有权；Meegle仍独立于IM open_id；安装/打包复用原service与esbuild，不带凭据/状态/ref，最终共享接口顺序整合
> verify: `node --test --test-concurrency=1 test/*.test.mjs`、`npm run check`、隔离native `test/integration/*.test.mjs`、`git diff --check`；官方Node临时 `npm run build:app` 后 `npm run test:app`，不运行install:app/不接管已安装服务；外部调用计数/unknown及部分成功夹具
> review: 精确Meegle合法动作、双端完整diff、unknown门禁、同业务上下文/源身份、关闭与打包回滚；不以假CLI宣称真实联调成功

## P-009 原输入接受证据与一次性回执衔接修复

P005/P007完整native验证重复暴露：Codex成功turn/start并原子保存准确turn ID后，后续thread/resume返回list_turns unsupported，整段start Promise拒绝使原输入缺少回执。独立只读归因确认这是D039本轮必要接受证据衔接；不修原生backend、不重试输入、不减少集成断言。只把明确Agent输入接受证据与本地轮次ID预留区分，真实接受后一次回执，后续订阅未知保持原状态。

验收：Codex准确接受持久化后即使后续attach失败也一次回执，模型start仅一次且状态unknown可核实；接受落盘失败／无确证接受／Pi或Claude prompt/query前拒绝不提前回执；回执失败只记录、不重试，重复／迟到回调输出生命周期有界。普通成功三后端、steer、附件、控制命令、规范渠道／账号目标保持。原shared-codex全断言和三后端native隔离验证通过，backend原-32601仍如实记录不能宣称修复。

> writes: `src/gateway.mjs`, `src/agents/codex.mjs`, `src/agents/contract.ts`, `test/gateway.test.mjs`, `test/inputs.test.mjs`, `test/agents.test.mjs`, `test/pi.test.mjs`（必要后端语义回归）, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者接受/回执合同）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者接口合同）
> anchors: AC-63～65 / TC-67～69；D-039～D-040；保护原回执及D017/TC29
> architecture: Agent声明输入接受证据，Gateway复用Store接受事务及原messenger回执/输出追踪；不引入提交重试、另一收据队列或权限来源，其他后端ID预留不误报
> verify: `node --test --test-concurrency=1 test/agents.test.mjs test/gateway.test.mjs test/inputs.test.mjs test/pi.test.mjs`、`npm run check`；整合后全单元及原native集成命令，原断言不改；变异或先红证明早期ID/元数据落盘边界
> review: 原输入／账号／轮次关联、错误前后接受证据、重复回执、Pi/Claude前置失败不可正向回执及unknown不误重放

## P-010 独立运行交付准备与 App 验证

将原 P-008 中不依赖 Meegle 动态响应的交付准备先串行实施：关闭来源 CLI I/O 及禁止关闭后入库/dispatch、外部依赖绝对路径/doctor、打包模块/资源检查、官方 Node 的临时 App build/test/install/rollback。P008仍负责Meegle wire后重建完整产物并最终全验收，不将当前GitHub构建当作完整Meegle支持。

验收：关闭中scan/read不得继续提交批次或将未提交工作消费为failed/processed，源CLI继承pipe子进程按生命周期有界结束；writer已调用后取消unknown gate保持。无sources原关闭/依赖不回归。启用源程序缺失/业务能力不在当前构建清晰诊断，CLI存在不等于Meegle响应已验证。服务持久路径不含临时shell目录，临时App可搬迁/无Node PATH运行，禁带config/token/source快照/ref，构建/内嵌测试资源串行，保留原回滚。

> writes: `src/workitems.mjs`, `src/sources/github.mjs`, `src/sources/cli.mjs`, `src/sources/contract.ts`, `src/sources/index.mjs`（仅有现注册点复用证据时需要的工厂）, `src/cli.mjs`, `src/health.mjs`, `src/config.mjs`, `src/service.mjs`, `src/diagnostics.mjs`, `scripts/build-app.mjs`, `scripts/test-app.mjs`, `test/workitems.test.mjs`, `test/github-source.test.mjs`, `test/source-cli.test.mjs`, `test/health.test.mjs`, `test/service.test.mjs`, `test/app-install.test.mjs`, `test/fixtures/`, `README.md`, `config.example.json`, `docs/usage.md`, `docs/operations.md`, `docs/loopx/design/2026-09-20-feishu-codex/概要设计.md`（控制者关闭合同）, `docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md`（控制者接口合同）
> anchors: AC-70/TC-74；D-044；保护AC-62/TC-66及D-039未提交恢复/unknown不重放
> architecture: WorkItems原生命周期停止入口，Sources拥有可取消CLI资源，Store/Runs保持唯一拥有者；service/esbuild现有安装打包复用，注册点若抽取仅保持单一工厂不另造权限来源
> verify: 来源/WorkItems/health/service/app-install直接包、`npm run check`；官方Node隔离 `npm run build:app`/`npm run test:app`（内嵌Node测试串行），临时安装回滚，不运行用户install:app；整合后全单元/native/diff
> review: 关闭后事实/attempt不丢、inflight writer未知、依赖作用域、产物凭据/路径及临时安装回滚；Meegle字段协议仍须P006/P008单独完成

## Integration And Final Verification

- 执行前重读原需求及 D-038～D-044，相关基线先于行为修改；执行中每一切片按 verify 留存命令、退出状态和范围，现有失败单独记录。所有本机重验证串行，Node 测试显式 `--test-concurrency=1`；若确需运行 Go 参考测试，只能通过用户指定 agent-go 入口且不属于本计划必需验证。
- TC-67～74 全覆盖；输入恢复跨两个真实进程／临时 SQLite，来源和回写使用假 CLI 与原生 Agent 协议夹具，证明正文／输入／运行／原生轮次／draft/action 同一身份链。必须覆盖“提交后回调前崩溃”和“发送后落盘前崩溃”，不能用普通 happy path 代替。
- 共享合同改变要求全量单元、check 和隔离集成；最终状态再运行 `node --test --test-concurrency=1 test/*.test.mjs`、`npm run check`、`env PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin UV_THREADPOOL_SIZE=2 node --test --test-concurrency=1 test/integration/*.test.mjs`、`git diff --check`。若此前同树已有这些新鲜证据可引用，不因汇报机械重复。Python 仅在实际修改 Python 运输代码时执行仓库 Python 套件。
- 保护合同集中映射：D-017 / AC-25 / TC-29 验证准确来源推送与静默本地轮次；D-035 / AC-57 / TC-61 验证 inspect 不开放写／Flux；D-036 / AC-59 / TC-63 验证协作项目门禁和未知占用；D-037 / AC-60～62 / TC-64～66 验证旧定时恢复、过期诊断、跨机器安装。本轮其他历史 AC 不作为重做范围，原功能由全量回归覆盖。
- 对新条件、CAS、状态转移和错误处理，先观察回归测试失败或依照已安装 tdd mutation-check 参考做有针对性变异；不能只用镜像测试宣布可靠。迁移测试用升级前临时库、失败注入、数据／作用域核对及备份回滚，不能仅检查新表存在。
- 审查最终 diff 的模块所有权、全部目标 key 调用方、来源凭据及真实认证主体/host、快照保留、单队列／单状态源和项目占用；安全、兼容和迁移实现变更须独立精确 diff 审阅，Critical/Important 修复后复测及定向复审。
- 真正 GitHub／Meegle 联调须使用运行配置指定的仓库／空间及测试对象，先只读预检；真实发布评论／流转需要对该测试对象的明确授权。不能把假 CLI、历史证据或 inspect 的帮助输出报告为真实联调成功；没有这些条件时保留其未验证范围，不能声称生产可用。发布、安装接管和部署不在本次计划编写／后续默认代码实施授权内。

## 执行证据

- P-001：主区整合v3完整patch170453a454792007cf2e56bd543f69f2e454bdd6c3c6972047390eeae874cfea（含核对后加入的Pi适配器及直接测试），focused145/145、npm run check、diff check退出0；日志 /tmp/god-exec-p001-v3-integrated.log、/tmp/god-exec-p001-v3-check.log。worker原4项手工变异4 killed/0 surviving/0 invalid，另有控制配额、accepted配额、Pi client/set_model及post-begin边界的失败先行回归。独立审阅者 /root/review_p001 的3项Important经两次定向复核均已关闭，当前范围无Critical/Important；无真实平台或模型调用。

- 整合扩围发现：P001+P002全量单元464/466，agents串行切换后首问及topics空白唤醒首问失败；初始源码对应两文件91/91通过（/tmp/god-exec-original-agents-topics.log）。独立审阅确认正常输入绑定冻结过早为1项Important。D039/详细合同已澄清首次受控路由固定与人工恢复严格绑定的区别，交原worker在P002范围修复；不修改/削弱原回归。

- P-002：主区原候选292024f3...加首次路由f00535bb...、alias/新运行项目关联68158659...顺序整合；完整单元473/473、check/diff0（/tmp/god-exec-p002-v3-unit.log、/tmp/god-exec-p002-v3-check.log）。双真实Node进程/SQLite证明确认前0调用、确认后新run1调用，5项恢复守卫变异及2项first-pin变异均捕获。独立 /root/review_p001 完整审阅未发现恢复主体问题；首次绑定整合Important修复及alias/交付增量均经定向复核关闭。旧源码agents/topics91/91用于区分回归；默认PATH wrapper覆盖CODEX_HOME问题已用仅当前测试命令的原生CLI PATH隔离。独立集成8/9，Flux并发夹具busy失败在初始源码同样复现，归P003相关验证维护，不修改生产并发限制。

- P-003：41文件原候选1be2aba2...及11文件修复9d5614f9...顺序整合；主区fullunit490/490、check/diff0、native隔离集成9/9（/tmp/god-exec-p003-v2-unit.log、/tmp/god-exec-p003-v2-check.log、/tmp/god-exec-p003-v2-integration.log）。worker7项迁移/键/回执守卫变异及2项审批消费/绑定ABA变异均捕获，源码恢复。权限轴 /root/review_p001 原2项Important及迁移轴 /root/review_p003_migration 原1项Important均经定向复核关闭，无剩余Critical/Important。P003源合同新增回执/private协作/OriginLocator/PendingTopic另经独立源审阅通过；未真实平台联调或部署。

- P-004（整合验证，待独立审阅）：主区v5完整patch66c48c53...及Pi夹具关闭顺序46ba0968...顺序整合，v6 fullunit526/526、check/diff0、native隔离9/9（/tmp/god-exec-p004-v6-integrated-unit.log、-check.log、-native.log）；临时库实际原P003 Store拒读升级库、注入失败后旧scope/data可读且无新表、完整备份可回滚（/tmp/god-exec-p004-v6-migration.log，proof的New Store/直接导入与主区逐字相等）。workerfocused212/212、真实Pi/native接受/shutdown定向5/5及A～D/dispatch/旧卡/auth/TTL失败先行和变异均留存。初v5 fullunit524/526仅两处Pi fixture清理先关Store，扩writes仅修fixture关闭依赖，业务断言未削弱。独立权限轴发现1项Important：pause/resume后新attempt未同步item执行版本，使重启恢复错误拒绝；交leaf保持严格旧策略守卫修复。状态/迁移轴仍审阅中，尚不解锁P005。

- P-004最终：全部修复整合后fullunit537/537、check/diff0、native隔离9/9、原P003旧运行时拒读/失败回滚/完整备份证据均通过（/tmp/god-exec-p004-v8-unit.log、-check.log、-native.log、-migration.log）。独立权限轴2项Important（新attempt/item策略镜像、TTL后旧trusted事实重触发）及状态轴1项Important（A→B→A回返被历史摘要吞掉）均经修复后原reviewer定向复核关闭，无剩余Critical/Important。修复先红/集中focused223/223，原unknown/准确轮次/不重放守卫保持。无真实来源/平台写入。P004 done，P005解锁。

- P-005首轮整合：完整patchfbe365b8...主区fullunit564/564、check/diff0、native9/9（/tmp/god-exec-p005-integrated-unit.log、-check.log、-native.log）。workerfocused68/68/check、7项mutation killed；均未真实业务请求。独立权限轴3项Important（可选head证明不可用阻断、累计预算、baseline证明补齐误触发）修复中；auth ABA疑点经重读已撤回，已有handler/回归。数据/故障轴无重要问题，源读取改为明确有界全扫另经原reviewer定向核对，未削减AC67/TC71；不得宣称增量恢复或无限历史规模可用。

- P-005最终：三轮候选fbe365...、2385557a...、b3d4457f...顺序整合，最终full582/582、check/diff0；native首次8/9遇隔离Codex RPC list_turns unsupported回执不足，同源码单文件1/1后完整重跑9/9（/tmp/god-exec-p005-v3-unit.log、-check.log、-native.log、-shared-codex-repeat.log、-native-repeat.log）；未改原断言或生产代码规避。原权限轴3Important及数据轴后续2Important均经修复、fresh verify与原reviewer定向复核关闭；权限增量复核亦通过，无剩余重要问题。worker最终focused86/86，7初始+7业务/预算+6fence/TTL变异均killed，关键失败先行保留。真实GitHub未启用/未联调，无平台写入。P005 done，P006解锁。

- P-007整合修复证据：v2 94c715...+review增量8d2e46e3...顺序整合，fresh full609/609、check/diff0（/tmp/god-exec-p007-v3-unit.log、-check.log）。原权限轴2Important/数据轴1Important均经原reviewer定向复核关闭，无新增重要问题；最终远端投影与beforeWrite同步guard、精确own前缀版本、live in-flight gate均验证。先前native8/9因Codex真实turn/start已接受后attach报-32601而Ack等整promise，是D039独立必要修复P009；不改原native断言/不重发输入，P009后再全量native验证，P007暂不宣称该整合项完成。

- P-009及P007验收收口：P009六文件a68a1a2d...整合后full628/628、check/diff0、完整native9/9（/tmp/god-exec-p009-integrated-unit.log、-check.log、-native.log），原shared-codex断言未改；Codex backend原attach错误不重试、不宣称修复，接受后的独立Ack准确闭合。P009两独立轴未发现Critical/Important；P007原全部重要问题闭合且完整native通过，两片done。

- P-010最终：完整13路径v2 patch ec8429a5e1979f1d7f0c506b396f90e96e790e50778fe9466c1cc3b5b90f60e9已整合，主区fullunit638/638、check/diff0、native隔离9/9（/tmp/god-exec-p010-integrated-unit.log、-native.log及/tmp/god-exec-p010-controller-check.log）。主区与worker运行/测试/构建文件逐字一致，差异仅未整合Meegle两文件；controller核对官方Node签名App build3b4c261a7a4b3bd0fb7bcb7f89b08139ef49897bbc9db43853d847d9b4bdb475、zipSHAffc50a0f798e10f16df759f25fb8686ed23766912b9a8e2fefa7560348fb2476后，隔离worker再次test:app56/56退出0（/tmp/god-exec-p010-controller-app.log），主区native包含临时安装失败回滚1/1。workerfocused139/check、原4+history变异均killed；两独立review轴无Critical/Important。Minor：doctor F_OK/X_OK可能将可搜索目录描述为CLI可执行，仍为unverified、未触发业务请求。主区旧dist、已安装服务、配置和真实平台均未动。P010 done；Meegle协议及最终全功能App仍未完成。

- P-006最终：897d376a...四路径原候选、92d01d43...真实空源、edb91dc6...匹配集合/opaque ABA/创建归因、91f1cab1...空字段初填顺序整合。fresh全664/664、check0（绝对npm/login=false命令，先前login重定向一次exit1且空日志，未改源码重跑通过）、native9/9、diff0；日志/tmp/god-exec-p006-final-integrated-unit.log、-native.log。两原reviewer确认原3Important/创建验收缺口关闭；security新增old空数组Important经先红/修复/变异及原reviewer定向复核关闭，无剩余重要问题。worker最终focused106/check0，多项手工变异捕获；既有CLI writer pidFile1秒等待在worker若干集中运行偶发失败，未改断言，原命令重跑及主区全量通过。只读真实样本证实两类流程/创建秒精度含TZ/状态MQL，生产仅支持states筛选及doing节点confirm，labels/assignees非空明确unavailable、rollback不冒称支持；Meegle生产注册及确认回写仍P008。用户另明确“你直接建一个呗”，授权新建专用god接入验证工作项并发布已给出的测试评论以补齐读回结构；不扩成既有业务修改/状态推进。

- P-008代码验收：完整16path cc6b51b7566bb6f696e07766d11acc4440940ac6fcec69dddf98a49e40057a43已主区整合，fresh full681/681、check0、native隔离9/9、diff0（/tmp/god-exec-p008-integrated-unit.log、-check.log、-native.log）。两独立精确diff审阅轴均无Critical/Important；无receiptID时foreign marker不能证明实际writer主体，继续unknown而不把伪造marker当认证冲突，已有精确ID作者不符仍失效身份。worker基线185/185、最终focused227/227、check0及5关键守卫变异均killed。实际Meegle纯文本测试评论的单末尾LF/稳定creator/无add ID协议已补证，schema fixture脱敏。最终App重建进行中：代码115个运行/测试/构建/package文件与主区等同（Finder metadata除外），旧P010 v2已备份p010-before-p008-build；首次临时官方Node npm缺lib/cli.js在进入script前失败，无源码变更，改用仅任务目录npm shim让同官方Node执行完整宿主npm CLI，禁止改全局配置。P008未done，待App/hash/搬迁/隔离回滚及controller核验。

- P-008及最终交付：源码未再变更，官方Node v24.22.2/darwin-arm64最终App build `cb71431c5ed7f882cd59b6fef2d9194e735170590eedbd1e814dd30973a5142c`，ZIP SHA256 `03efc522132dbf273870f93e2f250757cdac52d21bb4b49c21fb93038d98c517`，路径 `.worktrees/inputs-channels-workitems/dist/God-Gateway-arm64.zip`。worker build/codesign/App89/临时安装失败回滚1均exit0；controller逐字核对主区与worker运行/测试/构建/package源码、重算ZIP hash、重新codesign并直接用同官方Node执行原test:app脚本，89/89 exit0（/tmp/god-exec-p008-controller-app.log）。包中只有god适配层，无meegle/gh外部程序、@lark-project/meegle、用户config/env/state/ref或本项目测试。主区full681/check/native9/diff证据保持新鲜，native含隔离安装回滚，原工作区ref/exports158项与初始完整baseline不变，整体73路径均落声明模块内。旧主区dist/已装服务未动，隔离旧P010产物已备份。全部切片done，overall complete；完成指源码/隔离产物验收，不代表生产来源启用或部署。

### 最终原需求核对

| 原验收 | 最终实现与验证范围 |
| --- | --- |
| AC-63 / TC-67 | inbound/Inputs+FileCache有界正文/资源、去重及准确提交证据；输入/附件/Store直接与全量回归 |
| AC-64 / TC-68 | 明确未提交等待本人，真实双进程重启/SQLite、新attempt、绑定/权限/模型ABA、控制可达；unknown不重放 |
| AC-65 / TC-69 | channel/account/private-group/topic规范目标及全调用方迁移；private真实回执/跨账号/原三Agent/native隔离回归 |
| AC-66 / TC-70 | 显式配置、来源修订/策略auth世代、单活动attempt/项目Runs门禁、背压、暂停/重启恢复；原可信创建/字段修改/实际扫描ABA/跨源冲突 |
| AC-67 / TC-71 | GitHub完整有界扫描、Issue/PR/评论/review、固定SHA与真实head归因、预算/部分失败/执行前复查；假CLI及隔离端到端，未实际目标仓库联调 |
| AC-68 / TC-72 | Meegle真实元数据/两种流程/实际分页与空结果协议、字段创建/编辑归因及合法目标/必填；按用户收敛不监听评论，actual Source→WorkItems→SQLite回归 |
| AC-69 / TC-73 | 本人完整预览及具体optionId/版本、一次writer、逐动作账本/局部成功、跨草稿账号及TTL unknown门禁、原身份精确核实；Meegle真实专用纯文本评论补证，其余使用严格假CLI |
| AC-70 / TC-74 | 原本人面板追踪/恢复/停止/确认，来源诊断、关闭取消、单factory、依赖缺失及空sources保护；新App签名/搬迁89、隔离安装失败回滚1，外部CLI不捆绑 |

D017准确来源推送、D035审查只读/Flux原边界、D036协作项目占用及D037定时未知不重放/跨机安装保护由最终681单元及9原生隔离集成覆盖；未删弱断言。真实验证仅默认Meegle少量只读和已授权新测试项/单条纯文本评论；未真实UI、GitHub目标仓库、状态/节点推进或模型账号请求。Meegle非空labels/assignees筛选明确不可用，节点仅支持当前doing的confirm、不宣称rollback；复杂评论格式不精确则unknown，不能借有限真实样本声称全格式联调。

## Handoff And Residual Risks

- Review：2026-10-29，独立只读叶子审阅者 `/root/plan_risk_review` 已完整审阅本计划、原始需求、概要 D-038～D-044、详细合同及相关源码；随后仅定向复核修复和 PR 版本增量。共 6 项 Important 已关闭：目标缺少 private/group 判别（补 scope、全量调用方及迁移矩阵）；unknown 动作跨新草稿重复发送（补远端对象持久门禁和核实证据）；策略变更未失效旧 attempt/draft（补 policyRevision/ABA/停止规则）；CLI 真实主体偏离绑定（补 authGeneration 及每轮／每动作验证）；读入背压误当本人暂停（区分运行态与策略）；PR head 不变但 base 更新（绑定完整 SHA 对／merge-base）。当前审阅范围无剩余 Critical/Important，切片已解除本次审阅阻塞。此结论仅为方案合同审阅，不证明实现或真实联调通过。
- P007源schema2增量复核：独立只读 /root/review_p003_migration 核对稳定版本、同事务升级/回滚、跨可变配置的对象级sending/unknown门禁及TTL保留，无Critical/Important或新需用户裁定。要求remoteObjectKey完整非空/规范且不可变、state合法（避免SQL NULL绕索引）和GitHub仓库大小写同键，已补详细字段合同；实现仍须精确diff及临时库验证。
- P004源合同增量复核：独立只读 /root/review_p003_migration 核对稳定workitem schema/指纹与同事务迁移、旧P003拒读及失败回滚，未发现Critical/Important或需用户裁定事项；实现须实际以原P003 Store打开临时升级库证明拒读。
- P003源合同增量复核：独立只读叶子 /root/plan_risk_review 定向审阅D040新增MessageReceipt、private协作topic例外、CallbackOrigin/TopicLocator及pendingTopic；与原AC56～59/AC65一致，无剩余Critical/Important或需用户裁定的选择。此结论只覆盖源合同，不代替待完成P003候选的精确差异审阅。
- Blockers：本轮实施与隔离交付无剩余阻塞。真实运行仍须用户自行安装外部CLI、显式配置账号/目标/筛选；源码提交、部署/安装接管、真实来源启用及状态/节点实测不在本轮授权内。
- Residual risks：外部手工终端不受项目门禁约束；full access 不限制 Agent 自行执行外部命令；远端无 CAS 时存在状态读取与写入窗口；外部资源可能失效；CLI 外部认证配置在检查与调用间被并发修改仍有竞态窗口，不承诺跨进程原子认证；未提交本地变更需要本人维护，网关不自动清理。CLI 能力在开发／启用时须重新预检。本机当前 Node 为 v26.8.2，是否符合 App 的官方静态依赖要求须以 build:app 实测为准。
- Resume note：全部切片done/overall complete；fresh主区681/check/native9/diff及两轴review、controller最终App89通过，App/ZIP build cb71431c.../SHA03efc522...位于隔离dist，未覆盖旧主区产物或已装服务。测试7149899355及单条测试评论已创建/核实，journal位于/tmp/god-exec-20261029/meegle-test-item，不得重放。当前完整内容检查点 /tmp/god-exec-20261029/checkpoint-089；HEAD4529c608d314220415c160603894df590117b5c4，所有源码delta未提交，ref/exports原158项保留。后续仅按用户新指令处理提交/部署/配置，不自动启用来源。计划为命名记账例外。

## Execution rules for the consuming agent

- 先核对实际已完成工作；按原需求及新鲜证据判断，不重新评审已完成行为。
- 仅在 overall ready、切片 pending 且依赖已完成时实施；高风险切片必须有覆盖其风险的独立审阅。执行时更新 YAML 状态，完成值为 done；全部集成验证通过才设 complete。
- 修改前重读原批准要求与对应 D，不能只看计划 IDs；源合同有新冲突时回到 spec/clarify，仅阻塞受影响工作。
- 共享 Store、目标 key、Runs 门禁、CLI registry、迁移和配置写入顺序整合；即使源码路径不同，也不能并行更改隐含接口或共享状态。
- verify 通过后再开启依赖切片；记录既有失败、最终验证范围和未完成真实联调，不削弱验收。
- 遵守工作区资源限制及 Git 纪律；不提交、推送、合并、部署、发送外部消息或丢弃用户修改。


## 2026-10-30 本机提交与部署

用户后续明确要求“提交并部署吧”，并分别批准corporate-action目录关联保留历史迁移、God改连已健康运行的标准Codex daemon。功能提交 `a4a021df79049add59a47ebbca5b0c317b13c23e`（73文件）已落本机main；未推送，原ref/exports未纳入提交。

部署沿用现有源码LaunchAgent `dev.god.gateway`，未迁移为App安装。原网关PID3845已正常停止，新PID51882，installed/autoStart/ready=true，Feishu connected，Codex/Claude/pi适配器均available。旧Codex后端4408/4504保持运行（独立PGID4408），没有停止当前任务；God仅复用已运行的标准daemon0.166，不新建模型轮次。

配置仅两个批准改动：projects.corporate-action更新至`/Users/zhangyukun/project/youfi/corporate-action`，socketPath更新至`/Users/zhangyukun/.codex/app-server-control/app-server-control.sock`。其余7项目和账号/群/任务/状态目录不变，.env字节摘要未变；旧socket别名/PID线索保留。标准daemon上的8条原Codex会话已只读核对可访问，不做resume/start/steer。来源仍为空数组，未自行启用GitHub/Meegle自动监听。

完整备份/原代码/原依赖及分阶段legacy回滚态位于 `/Users/zhangyukun/.local/state/god-deploy-backups/20261030T033156Z`（私有权限）。审核后运维脚本归档其中；目录准备使用已批准精确旧scope，只移动1条idle/completed pi会话的cwd及原生header.cwd，其余行字段和首行之后18条原生历史字节核对完全相同。先验证旧Store仍可读的已迁移legacy副本，再用实际当前Store升级target_schema=1/workitem_schema=2；7条route、32条run、bindings/Claude/Pi索引/投递/会话元数据计数均保持，PRAGMA integrity_check=ok。

部署保持service-control及原态/准备态instance-mutex，完整STATE内容与配置版本复核后才交换；新用户配置/原生历史/直接启动实例有变化时停止而不覆盖。运维独立安全审阅的DB/sidecar链接、回滚新配置、原生历史追加及直接启动并发共4项Important已修并定向复核关闭；软/硬/悬空链接、错误身份、非终态、失败注入、第三版本配置、原生追加、双mutex目录交换边界均实测拒绝或正确保护。

正式执行journal phase=deployed/exit0，锁定依赖npm ci与JS/TS check通过；运行/依赖版本与已通过的681单元、9原生隔离集成保持一致，无源码行为变更。正式 `god status --json`、`god check`、`god doctor --json` exit0，doctor.ok=true/modelProbe=false，只有原有1条unknown warning保留未重发；平台消息/UI及实际模型任务不以健康检查冒称通过。LaunchAgent PATH中的2个临时目录已通过原servicePath规则剔除，根目录/Node/Codex入口和原身份环境保持。

日志与私有证据：备份目录的deployment-state.json、status.json、doctor.json、npm-ci.log、check.log；后验数据/原生SDK核实确认历史保留及两schema版本正确。健康预检曾发现旧socket目标ENOENT，用户批准切换后已消除Codex连接error；未重启任何共享后端或清除unknown。早期验证脚本的对象原型比较错误已改为按内容摘要核对，不是数据差异，最终验证exit0。
