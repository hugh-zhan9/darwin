---
schema: loopx-plan/v1
source: docs/loopx/design/2026-11-16-optional-integrations/概要设计.md
status: blocked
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
    status: blocked
    depends: [P-007]
---

# Flux / loopx 可选插件化实施计划

计划建立：2026-11-16。2026-11-16～17 已按用户 /exec 指令执行；当前进度与验证以 frontmatter 和末尾执行记录为准。

## Goal And Boundaries

权威来源：[首期需求](../../../.loopx/intake/2026-11-16-optional-integrations/requirements.md)、[概要设计](../design/2026-11-16-optional-integrations/概要设计.md)、[详细设计](../design/2026-11-16-optional-integrations/需求设计文档.md)。用户已接受 D-001～D-010；本计划不重新定义字段、状态机或产品选择。

交付目标是让 Flux、loopx 独立可选，全部关闭且没有外部依赖时仍有普通交付及小黑屋基础能力；非 Flux 发布接项目受信命令，并保留准确目标、版本、授权、实际检查、独立审查和业务验收。全局默认＋项目覆盖只决定新交付，在途选择冻结。显式新格式默认关闭，缺新格式及无快照旧交付保留 legacy 语义，不能推测历史参数。

复用 Workflow / Store / Runs、Checks / Reviews、Releases / Acceptance 和既有 GitChanges / TestMerge。小黑屋的团队、协调、隔离、主会话和整合合同不重做。不存在新插件平台、调度器、配置数据库、自动重启、故障降级、自动重发或自动回滚。新增代码须有明确 owner，不能通过全局重命名删除旧协议。

实现基线调查为 `a91240b`：新快照、runner 及 v2 报告尚无实现；`runtime-compat.mjs` 当前 reader=1；现有 Releases 有 adapter 注入点，Reviews 仍读取外部 skill。此为静态调查，不是基线测试结果。保留用户已有 `About Darwin.md`、`exports/`、`ref/` 及所有其他未提交工作；不执行下载材料中的脚本，不读取实际密钥配置。

本计划不授予提交、推送、安装、对外消息、真实部署或环境数据写入权限。受控临时仓库/本机 runner 测试不能冒充真实环境验收；也不承接旧小黑屋计划尚需授权的安装工作。

## P-001 · 有效选择可冻结、可恢复且旧运行时不能误接管

在原配置加载、项目保存、普通及 room 准备/启动路径实现 D-004 的明确继承与校验。交付原子冻结有效选择及摘要，attempt/run 通过原 owner 绑定所属选择。持久化新语义前在同一事务提升 minReader；显式新全局配置须在调度前建立栅栏。旧记录有明确 legacy 路由，快照在 Store 层不可变。

验收覆盖四组合、两项目隔离、省略/false/空规则/null、未知字段、UTF-8 大小边界；关闭的依赖不访问。保存旧客户端省略的字段必须保留。prepare/start 期间修改、A→B→A、全局重启、成功幂等重放、同键异内容、CAS 冲突和事务中途失败均可观察；不能出现孤立 ownership、半冻结房间或新记录配旧 reader 下限。恢复不替换原会话或 provider，卸载旧依赖明确阻塞。

项目目标及全局 runner 的配置校验、启动时已有绑定的冻结容器按 D-007 建立；首次补齐的外部核实与授权仍由 Releases 承担，不在 resolver 执行命令。新格式尚未接通的消费者必须明确拒绝未支持操作，不能暂时借 legacy 分支执行；切片可验证不代表中间版本可发布。

> writes: `src/config.mjs`、`src/cli.mjs`、`src/gateway.mjs`、`src/store.mjs`、`packages/god-core/runtime-compat.mjs`、`packages/god-workflow/service.mjs`、`store.mjs`、`room/prepare.mjs`、`room/start.mjs`、`packages/god-core/http.mjs` 的临时禁用守卫与安全准备投影、`releases.mjs`、`src/agents/codex.mjs`、`src/agents/pi.mjs` 的新语义消费者守卫（后续切片接通后替换）；所属模块内配置 resolver/校验 helper；配置、store、启动、兼容测试。
> anchors: AC-01、AC-04、AC-05、AC-06、AC-08、AC-10；D-001、D-002、D-004、D-007、D-010；TC-02、TC-05、TC-06、TC-07、TC-11。
> architecture: 配置只返回值，Workflow 解析并创建、Store 唯一写入，Runs 仍唯一调度；复用 revision CAS、operation 与原事务，不新增锁或表；用竞争、回滚和 reader 拒绝测试约束共享状态维护面。
> verify: 修改前运行 `node --test test/config.test.mjs test/dark-room-store.test.mjs test/dark-room-compat.test.mjs test/app-install.test.mjs`，单列既有失败；修改后重跑并加入普通启动/项目 CAS、新旧记录和新语义消费者拒绝反例。验证 reader1 在任何副作用前拒绝 reader2，安装兼容检查不接受无栅栏旧二进制。
> review: 独立核对准确差异中的事务栅栏顺序、幂等优先级、不可变选择及旧记录路由；不允许中间状态启动硬编码 Flux/loopx。

## P-002 · 内置方法贯通普通执行与小黑屋，证据门槛不变

在 god-workflow 内提供随包分发的内置材料和显式 loopx 材料选择，按 D-005 执行组织矩阵装配。分析、设计、开发、审查均不得留下禁用侧外部 skill 读取。材料使用完整读取预算及 digest，合法补充规则不改变角色、权限或协议。已排队材料变化拒绝发送；已接受运行只按原身份收拢。

原生证据能力与外部方法解耦：内置 `task-plan/v1` 和既有 loopx 计划按冻结 methodId 严格选格式，复用原检查点/主会话，不伪造 loopx 或 room 回执。非原生执行器沿原 Checks/Reviews；room 沿原团队与整合，不注入另建控制器的 exec/plan2exec。完整代码基线、当前快照、acceptance 摘要、Standards/Spec 两轴、独立身份及结束证据仍为必要条件。内部 ID 不进入 task/v1 业务上下文。核对准入消费者，不因名称变化丢失真实能力。

> writes: `packages/god-workflow/prompts.mjs`、`loopx-prompt.mjs`、`loopx-execution.mjs`、`loopx-result.mjs`、`task-prompt.mjs`、`reviews.mjs`、`service.mjs`、`releases.mjs` 的未接通发布消费者守卫、相关 `room/` 材料装配与准入；模块内方法材料/helper；`packages/god-core/agent-execution.mjs`、`src/agents/contract.ts` 及实际能力适配声明；方法、原生证据及 room 回归测试。
> anchors: AC-01、AC-02、AC-06、AC-08、AC-09、AC-10；D-001、D-004、D-005、D-010；TC-01、TC-02、TC-07、TC-10、TC-11。
> architecture: 材料模块不写状态、不调度、不授予权限；原证据核验及 Reviews 保持 owner；原生、非原生、room 的证据类型不混用，以矩阵及伪造证据反例控制维护成本。
> verify: 基线及变更后运行 `node --test test/workbench-loopx.test.mjs test/loopx-execution.test.mjs test/loopx-control.test.mjs test/dark-room-reviews.test.mjs test/dark-room-delivery.test.mjs`；新增隔离 HOME/PATH、拒绝外部读取 spy、无 skill 完整基础阶段测试，覆盖缺完整材料、错误计划 schema、材料漂移、自审、失败检查、旧快照与业务上下文泄漏。按实际适配器能力测原生/非原生/room，不能只 stub 一个 loopxExec=true。
> review: 独立核对执行组织/能力分派、业务上下文隔离、审查身份与当前版本证据，及 legacy/room 主会话未被替换。

## P-003 · Flux 聊天工具从声明到宿主执行一致受控

按当前聊天轮次或交付冻结选择生成 toolPolicy，贯通提示词、Codex 工具、Pi worker 声明/父进程 allowlist 与宿主分派。关闭时没有 Flux 说明或工具，直接伪造及过期调用也不能执行；inspect 始终不获 Flux 写能力。设置变更不取消已接受轮次；下一轮按新策略，后端不能安全刷新则保留历史并明确要求新话题，不自动换会话。

doctor 把 disabled 与 missing 区分，不探测关闭依赖；启用能力的缺项、错误只影响该能力/项目。交付、无项目聊天和不同项目并存时无进程级 mutable 开关串扰。

> writes: `src/gateway.mjs`、`src/readonly.mjs`、`src/health.mjs`、`src/store.mjs` 的运行/会话工具策略归属、`src/agents/codex.mjs`、`pi.mjs`、`pi-tools.mjs`、`pi-worker.mjs`，实际 run/tool 分派 owner 及共享策略 helper；相关聊天、工具、diagnostic 测试。
> anchors: AC-01、AC-04、AC-05、AC-06、AC-07、AC-08；D-001、D-002、D-004、D-006；TC-01、TC-02、TC-05、TC-06、TC-07、TC-08。
> architecture: Runs/入口 owner 持有本轮策略，Agent 适配器消费同一值；不以工具对象存在授权调用，不建第二套权限真值；服务与适配器接线和运行身份共享，须顺序整合并测试父子进程契约。
> verify: 基线及变更后运行 `node --test test/readonly.test.mjs test/pi.test.mjs test/topics.test.mjs test/health.test.mjs test/flux.test.mjs`；增加 Codex、Pi 错 project/session/turn、旧工具列表、伪造 worker 调用、下一轮策略刷新及禁用无探测断言；真实后端联调与替身结果分开记录。
> review: 独立核对权限旁路、active run 归属、只读会话策略变化及错误/诊断脱敏。

## P-004 · 通用发布与 Flux 共用准确身份、授权及未知结果保护

在 Releases 原 adapter 接点实现按 delivery/release 的不可变选择、ReleaseTarget/v1 统一比较和兼容资源键。Flux 映射保留 job 及原申请；command 只执行本机允许的固定 argv，通过宿主请求/独立报告文件实现 D-007 协议，不解析脱敏 stdout，不接受 UI 任意脚本。

配置可为空而发布必须覆盖所需仓库；预览前全部只读核实目标与 remote。首次补齐仅允许同冻结 provider、无既有绑定/在途操作、当前 project/delivery revision 与显式预览确认；已有绑定变化仍须原重新授权。入口/脚本、目标和代码摘要在准备、排队发送、恢复查询中保持。

持久意图与资源占用先于外部提交。exit 0 不等于 deployed；发送后失败/缺回执/错误身份保持 unknown 和原操作，inspect 不重发 deploy；审批只能按原申请执行一次。只有未提交且 effectsKnown/进程结束证据充分才能安全释放。多目标部分成功保留，遇 unknown 不继续写入、不回滚。已部署后的验证失败不触发重新部署。

> writes: `packages/god-workflow/releases.mjs`、相关 `service.mjs` 发布接线；`packages/god-integrations/flux.mjs`、模块内 command adapter/中性目标 helper；必要的 `src/store.mjs` 同 provider 首次发布绑定事务、`packages/god-core/integrations.mjs` 发布消费者接通、`packages/god-core/http.mjs` 在中性公开DTO接通前的新格式发布门禁、`packages/god-core/commands.mjs` 报告进程接点；release/Flux/受控 runner fixtures 与测试。
> anchors: AC-01、AC-03、AC-05、AC-06、AC-07、AC-08、AC-09、AC-10；D-001、D-002、D-003、D-004、D-007、D-010；TC-02、TC-03、TC-04、TC-06、TC-07、TC-09、TC-11。
> architecture: Releases 拥有授权和账本，适配器仅转换目标/执行协议；复用 runCommand、Runs、ExecutionOwnership 与原部分发布记录；跨 provider/项目同物理资源互斥，用状态和副作用计数测试约束故障边界，不复制 scheduler 或发布状态机。
> verify: 基线及变更后运行 `node --test test/workbench-release.test.mjs test/flux.test.mjs` 并补本机真实进程 runner 协议测试；覆盖空/单/多目标、最大数与超限、部分失败、错误 remote/commit/action/operation/requestId、报告超限/符号链接/损坏、超时/取消/进程未结束、脚本漂移、审批不支持及双击、原入口卸载、同资源跨 provider 冲突。记录 deploy 调用次数与 ownership 保留；不连接真实平台。
> review: 独立核对命令注入/路径/报告信任边界、一次提交、发送前意图事务、资源键兼容、冻结恢复和首次绑定权限。

## P-005 · 自动 test 与业务验收接通非 Flux 路径

TestDelivery 的 candidates、capable、prepareAcceptance、writeGate、assertTarget/assertPromotion、整合采用与重审消费真实执行证据和中性目标。内置普通执行与 room 都能沿原 test 分支、准确 remote、多候选选择及授权闭环推进；实际整合树变化重新检查/独立审查，继续原阶段主会话，不因禁用 loopx 丢能力。

command 使用持久 runnerProtocol 选择 e2e/v2 与 e2e-environment/v2，Flux/旧记录保留 v1/god-e2e/v1。复用同一业务断言核心，仅按版本解码目标。实际 before/after 版本、独立 expected/actual、场景、fixtures、HTTP/gRPC calls 和目标端点全部核对；宿主附加 planDigest，runner 不自证归属。新授权覆盖 integrationDigest/provider，旧摘要不重算。发布回执通过或健康检查不等于业务完成，不扩到生产自动验收。

> writes: `packages/god-workflow/test-delivery.mjs`、`acceptance.mjs`、`releases.mjs`、`release-preparation.mjs`、`auto-release.mjs`、`service.mjs`、`loopx-execution.mjs`、`room/stages.mjs`、`task-prompt.mjs`、`prompts.mjs`、`room/prompts.mjs` 中相关证据准入与协议传递；必要的 `packages/god-integrations/command-release.mjs` 授权runner身份传递、`packages/god-integrations/test-merge.mjs`、room 整合消费者；test-delivery/acceptance/e2e/整合回归及受控 HTTP fixtures。
> anchors: AC-02、AC-03、AC-05、AC-06、AC-08、AC-09；D-003、D-005、D-007、D-008、D-010；TC-01、TC-03、TC-04、TC-06、TC-09、TC-10。
> architecture: TestDelivery 编排既有测试交付，GitChanges/TestMerge 保持 Git owner，Acceptance 唯一判定业务通过；发布与验收共享目标身份、授权和状态必须整合测试，不能复制 Acceptance 或虚构 native receipt。
> verify: 基线及变更后运行 `node --test test/workbench-test-delivery.test.mjs test/workbench-test-merge.test.mjs test/workbench-acceptance.test.mjs test/workbench-e2e.test.mjs test/dark-room-integrations.test.mjs`；受控 runner＋HTTP 测从实际整合到发布及业务断言，错误前/后版本、缺/重复场景、错误端点、effectsUnknown、验收失败与 legacy 报告不得错误完成；此证据不替代真实目标 TC-03。
> review: 独立核对能力准入、旧授权不被重算、版本/业务报告归属与集成后真实代码重审。

## P-006 · 工作台与 API 展示有效选择且后端不可绕过

按 D-009 增加项目覆盖、规则与目标编辑、有效来源/状态、准备摘要和交付冻结提示。关闭 Flux 仍可使用通用发布；关闭 loopx 仍展示基础阶段和审查。全局仅本地配置，不让 UI 改可执行入口。旧项目保存调用保留省略字段，显式空值按合同清除。

中性目标查询区分项目预览与交付冻结两种互斥输入；返回明确 DTO，不泄漏完整快照、runner command、凭据或原始上游 JSON。旧 Flux API 保留形状但严格校验有效选择，不转调 command。错误在 owner 边界包装，维持 WorkbenchError 状态及 retryAutomatically=false，已发送协议错误仍保留 unknown。现有配对、Origin/CSRF、请求大小、room 消息/点名及授权确认保持。

> writes: `packages/god-core/http.mjs`、`errors.mjs` 及必要 owner 错误映射；`packages/god-workflow/service.mjs`、`test-delivery.mjs` 中性候选投影、`room/view.mjs`、`room/prepare.mjs`、`room/start.mjs` 投影与启动摘要校验；所属模块内安全投影helper；`packages/god-ui/projects.jsx`、`requirements.jsx`、`release-targets.jsx`、`delivery.jsx`、`room-setup.jsx`、`test-delivery.jsx` 与必要样式；HTTP/UI 测试。
> anchors: AC-03、AC-04、AC-05、AC-06、AC-07、AC-08、AC-10；D-004、D-006、D-007、D-009、D-010；TC-04、TC-05、TC-06、TC-08、TC-11。
> architecture: HTTP/UI 仅输入校验与投影，选择、权限、授权仍回到原 owner；共享项目/交付 revision 不另存客户端真值；用旧客户端和直接 HTTP 调用验证契约，而非只做按钮隐藏测试。
> verify: 基线及变更后运行 `node --test test/workbench-http.test.mjs test/dark-room-http.test.mjs test/dark-room-ui.test.mjs` 及新设置/发布 DTO 测试；`npm run build:ui`；验证三态继承、来源/冻结/缺项、禁用后直接调用、旧请求省略字段、401/403/409/400/502/503、512 KiB 限制和敏感字段缺席，并检查实际页面显示与交互。
> review: 独立核对旧 API 兼容、后端入口守卫、权限/敏感字段投影和授权摘要传递。

## P-007 · 集成候选包无隐藏依赖，回归与使用说明可交付

按下方场景矩阵验证最终整合状态，并使内置材料进入实际应用包；新示例显式关闭两项，说明 legacy 默认、项目覆盖、重启生命周期、旧任务依赖、受信 runner 协议、缺配置及 unknown 的处理。说明不把任意 shell、热更新或第三方加载描述为支持能力。文档沿现有 README/配置说明归属更新，不覆盖 About 的用户修改。

包内和搬迁环境使用隔离 HOME/PATH，不借 checkout 或外部 skills 才成功；保留 Pi worker、原生证据及 reader 能力元数据。原生联调须记录准确后端与测试场景；使用替身只证明宿主契约，不能标成真实原生验证。候选包和本机验证与实际安装分开。

> writes: `config.example.json`、`README.md` 中相关用法；`scripts/build-app.mjs`、`build-ui.mjs`、`test-app.mjs` 必要打包/验证入口；`test/` 集成矩阵和隔离 fixtures；本计划证据记录。生产缺陷回到对应 owner 的限定范围修复，不以测试切片进行跨边界重构。
> anchors: AC-01、AC-02、AC-03、AC-04、AC-05、AC-06、AC-07、AC-08、AC-09、AC-10；D-001、D-002、D-003、D-004、D-005、D-006、D-007、D-008、D-009、D-010；TC-01、TC-02、TC-03、TC-04、TC-05、TC-06、TC-07、TC-08、TC-09、TC-10、TC-11。
> architecture: 继续既有构建/搬迁检查，不加入外部 skills 下载器；生成输出由原构建 owner 管理；最终 diff 检查唯一状态 owner、依赖方向及可删除的局部接口，真实后端/进程测试补齐替身边界。
> verify: `node --test --test-concurrency=2 test/*.test.mjs`、`npm run check`、`npm run build:ui`、`npm run build:app`、`npm run test:app`；运行前检查脚本目标及环境以保护已有产物。按场景检查后运行相关 `test/integration/` 测试，区分替身和原生依赖、跳过与授权阻塞，不盲跑会连接真实服务的整个目录。新增逻辑测试未见失败时依已安装 `tdd/references/mutation-check.md` 检验关键反例检错能力。
> review: 独立审查最终准确差异的安全、发布、公共兼容与迁移风险；Critical/Important 修复后重验并独立复查受影响差异，不能以计划审查代替代码审查。

## P-008 · 经授权的真实目标发布与业务验收证据

使用用户明确授权的非 Flux 项目、目标、准确版本、runner、业务场景及数据保留规则，观察目标身份核实、原授权、实际发布版本和真实 before/after 业务断言。若验收范围包括安装候选应用，须另有准确安装目标与替换授权；不因已有包而覆盖运行中的安装。不为凑场景在真实环境故意注入 unknown 或失败，也不把受控测试的报告复制成真实证据。

原操作不明则只核实原身份，不重发；所需依赖/凭据不可用或业务失败须如实保留证据与阻塞。真实配置不是计划猜出的默认值。此项保留原需求 TC-03 的真实环境证据，没有延期或豁免验收。

> writes: 本计划中的脱敏验收记录和用户授权的既有交付证据位置；仅在准确授权范围内操作既有 runner/目标，不提交秘密、原始环境数据或新增权限配置。
> anchors: AC-03、AC-08、AC-09；D-003、D-007、D-008；TC-03。
> architecture: 原 Releases/Acceptance 持有发布及业务验收事实，执行者不另建完成真值；真实副作用限制在明确目标和授权范围，按原 unknown 核实机制收拢，证据须关联准确候选版本。
> verify: 获授权后记录实际命令、退出状态、候选摘要、版本/目标、原操作 ID、宿主结束证据和真实断言结果的脱敏定位；在目标确定前不编造环境命令。不能以本机 fixture、模型总结或 exit 0 代替。
> review: 执行前核对具体授权与候选内容一致；任何后续安全/兼容代码修改仍须独立代码复核。授权不足仅影响对应外部动作。

## Integration And Final Verification

以下是覆盖索引，不重新定义原需求；执行与最终检查都须重读原需求的期望行为。

| 源场景 | 承担切片 | 最终可观察证据 |
| --- | --- | --- |
| TC-01 / AC-01、AC-02、AC-07 | P-001、P-002、P-003、P-005、P-007 | 均关均未安装，普通与 room 的基础阶段/审查实际推进；无禁用侧读取、探测或工具调用。 |
| TC-02 / AC-01、AC-06、AC-07 | P-001～P-004、P-007 | 四组合按执行组织和适配器能力取样，启用侧失败无降级，其他项目不受牵连。 |
| TC-03 / AC-03、AC-09 | P-004、P-005、P-007、P-008 | 本机协议闭环与真实环境证据分别定位；准确授权、实际部署及业务断言缺一不算完整。 |
| TC-04 / AC-03、AC-06 | P-004～P-007 | 零目标查询与发布阻塞区分；缺项后只可同 provider 首次补齐，旧预览/错 remote/错版本无副作用。 |
| TC-05 / AC-04、AC-05 | P-001、P-003、P-006、P-007 | 两项目隔离，省略/false/空规则、旧客户端与 CAS 行为；全局重启改变新准备不改旧交付。 |
| TC-06 / AC-05、AC-08 | P-001、P-003～P-007 | 普通及 room 重启/继续保持快照/主会话；幂等重放返回原记录，A→B→A 拒绝陈旧准备。 |
| TC-07 / AC-05、AC-06、AC-08 | P-001～P-004、P-007 | 卸载依赖不改 provider/session、不丢产物/占用；未发送明确阻塞，已接受只收拢原事实。 |
| TC-08 / AC-07 | P-003、P-006、P-007 | Codex/Pi 声明与宿主、HTTP 直接调用共同拒绝无效授权，不能用旧工具或旧 Flux API 绕过。 |
| TC-09 / AC-08、AC-09 | P-004、P-005、P-007 | 审批原 ID 一次执行，unknown 原 ID 查询、资源保留，跨 provider 互斥，多目标部分成功不被抹掉。 |
| TC-10 / AC-02、AC-09 | P-002、P-005、P-007 | 无外部 skill 的 room 独立两轴与实际整合检查；自审、旧快照、失败检查不能通过。 |
| TC-11 / AC-06、AC-10 | P-001、P-002、P-004、P-006、P-007 | 字段/路径/规则/数量大小边界有效，材料漂移阻断旧证据，参数按冻结值传递且不泄漏秘密。 |

最终合并检查还须覆盖三类兼容矩阵：旧配置＋新程序、旧数据＋新配置、新数据＋旧 reader；包含 active/approval/unknown、普通原生/非原生和 room，不能只测空库。资源物理键、旧 API 形状、旧 v1 报告、task/v1 上下文、阶段主会话及旧协作/自迭代保持受保护。

命令证据记录于对应切片的简短执行备注（执行时添加），含日期、准确代码/输入范围、命令、退出状态、实际覆盖及失败/跳过。共享状态行为改变需要全量单元测试与 check；UI 和材料打包必须验证实际产物。只在代码、输入、环境变化或具体缺口下重跑；禁止通过删测试、改验收、清理用户工作获取绿色结果。完成以最终状态的命令输出、实际行为和独立代码审查为据。

## Handoff And Residual Risks

- 作者检查：已重读原需求、D-001～D-010 和受保护小黑屋合同，核对 source/owner/现有扩展点及调用方；AC-01～AC-10、TC-01～TC-11 在切片与矩阵中均有行为与证据承接，未设置 deferred-with-rationale，也无授权豁免。依赖图针对共享 Workflow/Agent 接线、Releases/Acceptance/HTTP 状态及生成产物采用串行整合，不以文件不同声称可并行。
- 独立计划审查：2026-11-16，host-native Plan 只读 leaf reviewer（任务 `affc29fbb8dcbf06a`）审阅完整计划、原需求、两份已接受设计、受保护小黑屋合同及启动/存储/能力/工具/发布/验收/打包的相关代码与测试。未发现可确认的实质问题；无待修复项。审查覆盖 P-001～P-008 的权限、公共兼容、reader 先行栅栏、共享状态顺序、发布身份/资源与受控/真实验收区别。未运行测试、构建、原生会话或外部操作；并非全库代码审计，也不代替实现后的准确差异审查。
- 文档校验：YAML、8 个切片与元数据块、无环依赖、源路径、3 个本地链接、AC-01～AC-10 / D-001～D-010 / TC-01～TC-11 覆盖索引及围栏检查通过。作者语义检查与独立审查共同支持计划交接，不构成实现证据。此次仅解除计划审查限制，不代表用户发出实施指令。
- 环境授权阻塞：P-008 尚无具体项目/环境/runner/版本/业务场景及副作用授权；缺少该信息不能真实发布、安装或声称全部验收。不影响本地实现和受控测试，所需真实原生联调若遇外部权限限制，也只阻塞对应验证。
- 剩余风险：受信 runner 的外部身份与观测真实性不能靠宿主 sandbox 保证；须由受控协议反例和实际授权环境共同核对。原生工具刷新能力、构建环境及运行成本以执行时事实为准，不能用替身通过掩盖必要联调缺口。
- 恢复依据：从本计划 frontmatter、原需求和当前树核对实际工作；当前只有需求/设计/计划文档，没有插件化实现测试、构建、安装或部署证据。旧小黑屋记录不作为本期完成依据。

## Execution rules for the consuming agent

- 本次仅交付计划；后续获得实施指令后按 frontmatter 选择工作。已有完成结果先对原需求和新鲜证据核实，不再送回预实施审查。
- 开始切片须整体 ready、该项 pending（或有归属依据的 in_progress 恢复）、依赖满足且必需的独立计划审查覆盖其风险；blocked 不执行。执行进度和依赖只更新 frontmatter，不在正文重复维护。
- 修改前及最终检查重读原需求与相关已接受设计；记录受影响范围的基线失败。局部实现细节自行选择，不重开已接受决策；新的所有权、状态或权限决定才回到 spec/clarify。
- 每个可验证单元后、扩大或重复工作前简短比较目标、证据和下一步必要性；新增行为或缺口必须源于原请求/合同，修正仅限受影响范围。无具体缺口就停止重复调查；不得因此跳过必须验收。
- 每项 verify 和适用独立代码审查完成后才向依赖方交接；高风险差异的重要修复重验并独立复查受影响部分。子代理只做独立 leaf 工作，不再分派；同文件/共享状态顺序整合，不能把各分支通过相加当整合通过。
- 新 helper/测试路径可在已有 owner 和行为范围内补入 writes 并检查重叠；共享状态、生成输出或接口交接即使路径不同也不得擅自并行。保持唯一持久 owner 与单调 revision，不增加自动重试或隐式降级。
- 按 installed working agreement 执行 mutation-check、验证和 Git 纪律；不提交、推送、安装、对外操作或丢弃工作，除非有对应明确授权。
- 仅所有切片 done 且最终集成/真实验收证据成立时标 complete；实现、受控验证、候选包、安装、真实发布及验收分别报告，无法验证的范围和既有失败如实保留。

## Resume · 2026-11-16 Codex 执行

用户通过 `/exec` 授权接续本计划；本地实现按依赖串行执行，P-008 保留原授权阻塞。执行基线 HEAD `a91240bde968720038e94a64ac74c94ac337cf0f`；已有修改仅 About Darwin.md 及未跟踪的本期需求/设计/计划、exports/、ref/，均保留。P-001 worker 返回完整未应用补丁供控制器检查、顺序整合，禁止修改控制器工作区及 Git disposition。

检查点：`/tmp/darwin-optional-exec-20261116/baseline-manifest.json` 记录基线所有 tracked/untracked 文件内容及模式（仅排除本计划状态文件），`baseline.diff` 保存已有 tracked delta。P-001 基线 48/48 通过，exit 0，日志 `/tmp/darwin-optional-p001-baseline.log`。当前候选未整合。

P-001 候选 `/tmp/darwin-p001.patch`（base 同上；隔离副本 `/tmp/darwin-p001-candidate`）已核对范围并整合。检查点 `p001-integrated-manifest.json`（同检查点目录）记录完整内容。整合验证：node --test --test-concurrency=2 test/optional-integrations.test.mjs test/config.test.mjs test/dark-room-store.test.mjs test/dark-room-compat.test.mjs test/app-install.test.mjs test/readonly.test.mjs test/pi.test.mjs test/flux.test.mjs，exit 0，88/88；日志 `/tmp/darwin-p001-integrated.log`。快照不可变 mutation 删除守卫后失败，已恢复（候选日志 `/tmp/p001-mutation.log`）。独立审查进行中，尚未解锁 P-002。

P-001 独立审查确认 4 项 Important：Flux HTTP 绕过临时门禁、prepare 泄漏内部快照/runner argv、审查路径偏离既有查找顺序、releaseTargets.repoPath 未复用实际授权 Git 仓库验证。已交回 leaf worker 成组修复；P-001 仍 in_progress。

四项修复已按增量 `/tmp/darwin-p001-repair.patch` 整合；精确前置状态为原候选。最新完整内容检查点 `p001-repaired-manifest.json`。4 个回归在修复前全部失败；修复后针对 optional-integrations/workbench-http/dark-room-http/config 的整合验证日志 `/tmp/darwin-p001-repair-integrated.log`。独立复审进行中。

P-001 修复整合测试 31/31 通过，exit 0；独立复审四项已解决，无新增 Critical/Important。原 88 项证据与修复后 31 项针对覆盖共同保留，尚无全套/构建结论。P-001 完成，下一步 P-002 方法与原生证据解耦。

P-002 基线：node --test --test-concurrency=2 test/workbench-loopx.test.mjs test/loopx-execution.test.mjs test/loopx-control.test.mjs test/dark-room-reviews.test.mjs test/dark-room-delivery.test.mjs，186/186，exit 0；`/tmp/darwin-p002-baseline.log`。leaf worker 复用已核对 P-001 状态的 `/tmp/darwin-p001-candidate`，仅生成 P-002 增量补丁；控制器仍保持 `p001-repaired-manifest.json` 精确内容。

P-002 增量 `/tmp/darwin-p002.patch` 已核对 `/tmp/darwin-p002-identity.json` 精确基线并整合；完整检查点 `p002-integrated-manifest.json`。候选 212 项测试和 check 通过，schema mutation 能检出错误；整合验证日志 `/tmp/darwin-p002-integrated.log`，独立审查进行中。真实后端/外部平台尚未验证。

恢复核对：服务器重启后 HEAD 和 `p002-integrated-manifest.json` 完全一致，整合 212/212、exit 0 证据继续有效。原审查未完成，恢复后的独立审查报告 `/tmp/darwin-p002-review-recovered.md` 确认 Important：普通审查采用结果时未核对冻结材料摘要，原生检查点/回执同一不变量需一并核对。已派 leaf worker 修复，P-002 仍 in_progress，P-003 未解锁。

P-002 材料认证修复 `/tmp/darwin-p002-repair.patch` 已整合，最新内容检查点 `p002-repaired-manifest.json`，修复报告 `/tmp/darwin-p002-repair-result.md`；整合验证 `/tmp/darwin-p002-repair-integrated.log` 与独立复审 `/tmp/darwin-p002-rereview.md` 待完成，仍不解锁依赖。

P-002 修复整合验证190/190、exit 0；独立复审确认 Important 已解决且无新增重要问题，报告 `/tmp/darwin-p002-rereview.md`。P-002 完成，继续 P-003。

P-003 基线指定 readonly/pi/topics/health/flux 五文件，--test-concurrency=2，101/101，exit 0，`/tmp/darwin-p003-baseline.log`。leaf worker 在隔离副本实现，主工作区源码保持 `p002-repaired-manifest.json`；候选需返回完整增量与身份。

P-003 `/tmp/darwin-p003.patch` 已按 `/tmp/darwin-p003-identity.json` 精确基线核对并整合；最新检查点 `p003-integrated-manifest.json`，整合日志 `/tmp/darwin-p003-integrated.log`。候选报告 `/tmp/darwin-p003-result.md`，独立审查报告 `/tmp/darwin-p003-review.md` 待完成。

P-003 整合115/115、exit 0；仅一行空白修复 `/tmp/darwin-p003-whitespace.patch` 已应用并更新同名内容检查点，不重跑行为测试。真实本地 Pi worker 整合验证日志 `/tmp/darwin-p003-pi-integrated.log`，未访问真实模型/发布平台。

P-003 独立审查 `/tmp/darwin-p003-review.md` 确认1项 Important：升级前已接受且无 toolPolicy 的 legacy 聊天轮次被新门禁拒绝；已交回 leaf worker 补历史运行兼容路径，仍保留活动及身份核验，新格式缺策略应拒绝。P-003 保持 in_progress。

P-003 legacy修复 `/tmp/darwin-p003-repair.patch` 已整合；最新完整检查点 `p003-repaired-manifest.json`。整合验证日志 `/tmp/darwin-p003-repair-integrated.log`，复审 `/tmp/darwin-p003-rereview.md` 进行中。候选122项通过，原缺陷先红后绿。

P-003 legacy修复整合122/122、exit0；复审发现 own undefined 可擦除reader下限，已按 `/tmp/darwin-p003-floor.patch` 修复并更新同名检查点。回归覆盖undefined/null/降低/非整数，修复前失败；整合日志 `/tmp/darwin-p003-floor-integrated.log`，最终局部复审 `/tmp/darwin-p003-floor-review.md` 待完成。

P-003 最终局部复审通过，Important均已解决；整合topics/runs测试退出0，详见日志。P-003 done，下一步P-004通用发布协议。

P-004 基线 workbench-release/flux 指定两文件31/31、exit0，日志 `/tmp/darwin-p004-baseline.log`。leaf worker在隔离候选实现；控制器内容仍为 `p003-repaired-manifest.json`。不执行真实发布。

P-004 `/tmp/darwin-p004.patch` 已按 `/tmp/darwin-p004-identity.json` 精确基线核对整合；最新完整内容检查点 `p004-integrated-manifest.json`。候选报告 `/tmp/darwin-p004-result.md`；整合验证 `/tmp/darwin-p004-integrated.log`，独立审查 `/tmp/darwin-p004-review.md` 进行中。P005/P006门禁仍保留。

P-004 整合77/77、exit0，diff-check通过。独立审查 `/tmp/darwin-p004-review.md` 确认3项Important：未知effects审批仍可写、小黑屋roomBasis遗漏、Flux目标未持久化具体绑定导致重复确认失败。已交回leaf worker成组修复；P004仍in_progress。

P-004修复 `/tmp/darwin-p004-repair.patch` 已整合，最新检查点 `p004-repaired-manifest.json`。候选68项通过，三缺陷先红后绿；整合验证 `/tmp/darwin-p004-repair-integrated.log`，独立复审 `/tmp/darwin-p004-rereview.md` 进行中。

P-004修复整合68/68、exit0，独立复审三项已解决、无新增重要问题。P004 done，开始P005。

P-005 基线指定test-delivery/test-merge/acceptance/e2e/dark-room-integrations五文件101/101、exit0，日志 `/tmp/darwin-p005-baseline.log`。leaf worker开始隔离实现，主工作区仍为 `p004-repaired-manifest.json`。

P-005 `/tmp/darwin-p005.patch` 已按 `/tmp/darwin-p005-identity.json` 核对基线并整合，检查点 `p005-integrated-manifest.json`。候选报告 `/tmp/darwin-p005-result.md`；整合验证 `/tmp/darwin-p005-integrated.log`、独立审查 `/tmp/darwin-p005-review.md` 进行中。完整非原生自动流程与新Flux四组合最终矩阵仍待验证，不将早期准入测试当完整证据。

P005整合118/118、exit0。独立审查 `/tmp/darwin-p005-review.md` 确认2项Important：v2环境外层endpoint未绑定冻结目标；自动发布预览未冻结runner内容摘要导致脚本漂移仍可确认。已交回leaf worker成组修复，P005仍in_progress。

P005修复 `/tmp/darwin-p005-repair.patch` 已整合，最新检查点 `p005-repaired-manifest.json`；整合日志 `/tmp/darwin-p005-repair-integrated.log`，独立复审 `/tmp/darwin-p005-rereview.md` 进行中。候选48+针对5项通过。

P005修复整合49/49、exit0（以日志实际计数为准），独立复审2项解决且无新增Important。P005 done，下一步P006。

P006基线HTTP/room HTTP/UI三文件24/24、exit0，日志 `/tmp/darwin-p006-baseline.log`。实施leaf在隔离候选，控制器仍为 `p005-repaired-manifest.json`。

P006 `/tmp/darwin-p006.patch` 已核对精确基线并整合；完整内容检查点 `p006-integrated-manifest.json`。整合验证 `/tmp/darwin-p006-integrated.log`，独立审查 `/tmp/darwin-p006-review.md` 进行中。受控Chrome已验证表单/读取/勾选与布局；文案改动后UI重新构建和jsdom测试。

P006整合52/52、exit0。独立审查 `/tmp/darwin-p006-review.md` 确认2项Important：稳定running发布缺少UI核实入口；原生loopx缺plan2exec/exec仍显示ready。已派leaf成组修复，P006仍in_progress。

P006修复 `/tmp/darwin-p006-repair.patch` 已整合，检查点 `p006-repaired-manifest.json`；整合日志 `/tmp/darwin-p006-repair-integrated.log`，复审 `/tmp/darwin-p006-rereview.md` 进行中。

P006修复整合52/52、exit0，独立复审2项解决无新增Important。P006 done，开始P007最终集成/包验证；P008授权仍缺。

P007 leaf开始最终矩阵/说明/打包检查准备，控制器内容仍为p006-repaired检查点。P008已向用户询问准确非Flux项目/环境/runner/版本/场景与允许写入范围，等待输入期间继续P007。

P007新矩阵Node26五项通过、受影响旧回归50项通过；Node24主动中止（仅本任务PID41279/41322）。性能缺陷已定位：runnerIdentity经integrationHash对120MiB独立Node二进制JSON.stringify(Buffer)造成展开CPU/内存开销，采样 `/tmp/p007-node24-sample.txt`。P004重开用于原owner字节流哈希修复，P007暂不完成。

P007候选 `/tmp/darwin-p007.patch` 已核对基线并整合；检查点 `p007-integrated-manifest.json`。原P004 owner已接手大二进制字节流摘要修复，修复前不重试Node24矩阵或打包。P007仍in_progress。

原生受控集成：dark-room-native/sessions共18项通过；readonly-codex最初启动超时，查明 ~/.local/bin/codex 包装器覆盖 CODEX_HOME。以PATH=/opt/homebrew/bin:$PATH重跑仅该测试通过1/1、exit0，日志 `/tmp/darwin-final-codex-direct.log`；原日志 `/tmp/darwin-final-native.log` 保留18通过/1环境失败。均用本地模型fixture与隔离配置，无真实平台。

P004字节流摘要修复 `/tmp/darwin-runner-hash-repair.patch` 已整合，最新检查点 `p007-hash-fixed-manifest.json`。候选相关29项、Node24真实矩阵5项通过（21.9秒），整合日志 `/tmp/darwin-runner-hash-integrated.log`，独立审查 `/tmp/darwin-runner-hash-review.md` 待完成。

P004字节流修复整合29/29、exit0，独立复审无Important，P004恢复done。P007全套测试已启动，日志 `/tmp/darwin-optional-full-tests.log`。

最终整体审查 `/tmp/darwin-optional-final-review.md` 确认新Important：FLUX_API_BASE继承值缺少最终语法校验，虚构凭据URL可写新快照。P001重开原owner修复；显式覆盖优先，legacy记录不改。全套测试仍在运行旧最终输入，结果与后续受影响验证分开记录。

首次全套测试exit1，4项失败均在workbench-loopx新增native fixture使用旧v1环境而command现在要求v2；完整日志 `/tmp/darwin-optional-full-tests.log`。已交P005 owner在独立副本核对并修复测试输入，禁止削弱验收。其余通过证据保留，最终再按实际修改覆盖。

最终配置修复与native fixture协议修复均整合，完整检查点 `final-repaired-manifest.json`。配置相关整合exit0；开始最终全套 `/tmp/darwin-optional-full-tests-final.log`，此次输入已修复此前4个失败。独立配置复审 `/tmp/darwin-resolved-config-review.md` 进行中。

最终配置复审通过，P001恢复done；最终整体审查确认的Important均已解决。仍需最终全套/打包新鲜证据和P008授权环境。已再次重读原需求AC01–10/TC01–11，对照最终行为，不将本机受控流程当真实环境验收。

最终全套1695/1695、exit0，日志 `/tmp/darwin-optional-full-tests-final.log`；npm run check语法/类型通过，UI构建 `/tmp/darwin-optional-ui` 通过。候选应用使用现有Node24.22.1和匹配生产依赖（未安装）构建到 `/tmp/darwin-optional-build/Darwin.app` / `Darwin-arm64.zip`，build 2ce04a5037f0；原dist未覆盖。构建日志 `/tmp/darwin-optional-app-build.log`。npm run test:app -- /tmp/darwin-optional-build/Darwin.app 执行中，日志 `/tmp/darwin-optional-app-test.log`。

## 最终交付记录 · 2026-11-17

P-001～P-007 均 done。P-008 仍 blocked，整体 blocked 仅因尚无准确非 Flux 项目、环境、runner、版本、业务场景及允许的副作用范围；已询问且未获输入，未以本机 fixture 替代真实验收。

- 最终源码全套：1695/1695，exit0，无跳过；`/tmp/darwin-optional-full-tests-final.log`。首次1692项中4个旧协议fixture失败已修复，保留原失败日志。
- `npm run check`、`npm run build:ui -- /tmp/darwin-optional-ui` 均exit0。
- 候选应用：`/tmp/darwin-optional-build/Darwin.app`；压缩包：`/tmp/darwin-optional-build/Darwin-arm64.zip`；build `2ce04a5037f0`，Node24.22.1、darwin/arm64。复用原dist中匹配锁文件生产依赖，输出独立目录，未安装或覆盖原应用。
- `npm run test:app -- /tmp/darwin-optional-build/Darwin.app`：791/791，exit0，无跳过；真实搬迁/签名/隔离HOME与PATH/内置运行时/生产依赖/worker/本地Claude-Pi接口与新增矩阵验证通过。日志 `/tmp/darwin-optional-app-test.log`。
- 原生Codex受控验证1/1通过；Claude/小黑屋原生18项通过。初次Codex测试因本机包装器覆盖CODEX_HOME失败，明确改用已安装原始入口后仅补该项；未访问真实模型或平台。
- 独立切片与最终整体审查发现均已修复并复审；最终报告 `/tmp/darwin-optional-final-review.md` 及修复复审 `/tmp/darwin-resolved-config-review.md`，无未解决Critical/Important。
- 最终内容与 `final-repaired-manifest.json` 精确一致（仅计划状态文件排除），`git diff --check`通过。保留原About Darwin.md及既有未跟踪资料；未提交、推送、安装、部署或发送消息。
- 执行采用宿主原生leaf worker，模型/推理配置继承，无显式覆盖；依赖串行整合，关键风险由独立leaf审查。

恢复：从P-008所需准确输入继续；不要重做P-001～P-007或因会话/分支变化重复重编译。代码/测试/环境输入变化才补影响范围。所有补丁、身份与日志路径在上方记录，最新源码内容检查点为 `/tmp/darwin-optional-exec-20261116/final-repaired-manifest.json`。

## Git交付授权 · 2026-11-17

用户明确要求“提交并push代码”。当前main与远端origin/main均为a91240b，已核对最终源码/测试内容与验证检查点一致，复用1695项全套及791项候选包通过证据，不重复构建。本次提交包含插件化实现、测试、README/示例及本期需求/设计/计划；About Darwin.md既有修改、exports/、ref/保持本地。P008真实环境验收仍blocked；提交推送不表示安装或部署。
