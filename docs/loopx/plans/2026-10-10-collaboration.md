---
schema: loopx-plan/v1
source: .loopx/intake/2026-09-20-feishu-codex/requirements.md#multi-agent-collaboration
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
---
# 多 Agent 协作实施记录

## Goal And Boundaries

落实[已确认需求](../../../.loopx/intake/2026-09-20-feishu-codex/requirements.md#multi-agent-collaboration)及[概要 D-033～36](../design/2026-09-20-feishu-codex/概要设计.md#D-033)。记录供跨上下文恢复；执行由当前主代理顺序完成。保持原会话、共享目录和 Flux 例外，不自动提交、推送、部署或发生产消息。

## P-001 成员归属、角色权限和项目调度

新增 Store 协作/CAS/成员约束、固定 inspect 模式和 Workspace 版本证据；扩展原 Runs 项目资格，普通及定时任务共享容量和项目门禁。拒绝接管成员会话，未知不释放占用。

> writes: `src/store.mjs`, `src/runs.mjs`, `src/readonly.mjs`, `src/agents/*`, `src/workspace.mjs`, `test/*collaboration*`, `test/*agent*`, `test/integration/*`
> anchors: AC-57/59, D-033/035/036, TC-61/63
> architecture: Store 仍唯一状态 owner；Runs 仍唯一调度 owner；固定角色通过原适配器执行；Workspace 为本地证据采集，不创建第二工作区。
> verify: node --test test/collaboration-foundation.test.mjs；相关适配器/Runs 回归与 npm run check；真实客户端严格只读集成。
> review: 独立设计及最终差异审查角色扩权、成员接管、项目启动竞争与未知占用。

## P-002 协作流程与飞书交互

实现独立首轮、交流与方案汇总，用户确认后单写入者执行、版本绑定审查及三次修复上限。私聊/群独立话题，原位状态面板；本人干预、问题回答、指定只读答复、暂停与恢复。所有外部运行先登记，准确轮次完成才能推进；重启不重放。Gateway.steer 与已观察外部轮次在此接入 P-001 的项目守卫，覆盖同目录别名及父子目录。

> writes: `src/collaborations.mjs`, `src/gateway.mjs`, `src/management.mjs`, `src/sessions.mjs`, `src/presentation.mjs`, `test/*collaboration*`, `test/fixtures/*`, `test/integration/*`
> anchors: AC-56～59, D-033～036, TC-60～63
> architecture: Collaborations 只拥有阶段；Gateway 复用认证及事件入口；Management 复用原 token/卡片；执行/持久化仍向 Runs/Store 调用。
> verify: node --test test/collaboration*.test.mjs；相关 Gateway/Management 回归；真实客户端协作协议；npm run check。
> review: 独立审查重复/迟到事件、旧卡片、跨群、暂停/完成与创建/提交竞态。

## P-003 整体证据、使用说明及审查修正

对原需求完成正常/失败/空回复/限额/部分成功走查，补说明与集成回归，关键状态和权限测试作变异验证，独立审查发现修正后重新验证受影响部分。

> writes: `test/*`, `docs/usage.md`, `docs/operations.md`, `README.md`, `.loopx/intake/2026-09-20-feishu-codex/requirements.md`, `docs/loopx/design/2026-09-20-feishu-codex/*`, `docs/loopx/plans/2026-10-10-collaboration.md`，以及审查修正的受影响源码
> anchors: AC-56～59, D-033～036, TC-60～63
> architecture: 不增加运行服务或生产状态副本；按原模块修正并核查集成依赖。
> verify: npm test；npm run check；node --test --test-concurrency=1 test/integration/*.test.mjs；git diff --check；必要变异。
> review: 精确整体差异，Critical/Important 修复后增量复审。

## Integration And Final Verification

基线 300/300 单元、7/7 串行集成及 check 通过；输出 `/tmp/god-collaboration-baseline-{test,integration}.log`。最终已对照原需求 AC-56～59 / TC-60～63 核验。新功能和原入口的证据见下方验收记录。

## Handoff And Residual Risks

- Review：安全权限、公开路由和共享项目调度需独立只读审查；设计及计划已由 review_session_design 独立审查，3 项 Important 已修订且复审无剩余 Critical/Important；实现独立审查发现 6 项 Important（含在途启动的迟到快照分支），均已修正并增量复审，无剩余 Critical/Important。
- Blockers：无待回答产品选择。
- Residual risks：外部进程不受项目门禁控制；按内容版本使旧审查结论失效。真实飞书客户端 UI、账号授权不在隔离测试证据中。
- Resume note：P-001～003 已完成，代码尚未提交、推送或部署；没有未回答的产品问题或未关闭的 Important。

P-001：Store/CAS/归属、项目资格及版本快照已实现；6 项基础回归、全量 306/306 单元及 check 通过。真实 Claude SDK 的 inspect MCP 可读项目，Write/Bash 与越界查询被阻断；原 full access 与问答集成保持。真实 Codex inspect 初建/恢复也通过，Flux/通用工具不在该角色工具列表；旧 /ask Flux 回归保持。


## 最终验收记录（2026-10-10）

| 范围 | 实际证据 |
| --- | --- |
| AC-56 / TC-60 | 独立首轮不含对方意见，双方交换同一轮公开意见，五个讨论/汇总子运行后等待确认；重新讨论使用新讨论会话；空输出及重复完成不推进 |
| AC-57 / TC-61 | 确认前零 write 创建；两种执行/审查分工、完整长方案、实际代码差异和验证报告、snapshotId 精确匹配、三次修复上限；凭据/链接变化和无效审查证据阻止通过 |
| AC-58 / TC-62 | 本人私聊/群、其他成员拒绝、原话题身份、原卡片刷新/分页、完整方案查看后控制仍有效、补充需求、指定回答、准确轮次暂停、在途创建/提交晚到身份 |
| AC-59 / TC-63 | Store 原子迁移回滚/幂等/CAS、成员不能接管、同目录别名/嵌套项目、普通/后台共享排队、steer 拒绝、外部/未知占用、读取前后运行版本、断线/重启不重放、阶段完成通知缺失明确暂停、原功能回归 |

最终 `npm test` **330/330**、`npm run check`（JavaScript 语法及 TypeScript）、`node --test --test-concurrency=1 test/integration/*.test.mjs` **7/7** 均以 exit 0 结束。协作基础和流程专项 **30/30** 包含在 330 项中。输出：`/tmp/collaboration-final-unit.log`、`/tmp/collaboration-final-integration.log`。早期分页测试错误选择了最后新增列表卡片，后已按持久 panelMessageId 定位原状态卡片；最终证据为修正后的完整测试输出，不把此测试错误归为既有失败。

真实 Codex、Claude 客户端分别连接本地模拟模型接口，验证 inspect 权限、连续独立会话、确认后执行、另一方审查和原卡片身份；每轮对端由隔离适配器提供。两个真实客户端均分别验证了执行者与审查者角色。原 Feishu SDK HTTP、文件交付、定时/排队、后端恢复及 service 隔离集成一并通过。没有调用真实付费模型、发送生产飞书消息或验证真实客户端 UI；这不是对模型方案质量的评估。

独立 reviewer `review_session_design`：设计阶段的共享目录/在途启动/快照覆盖问题在编码前修订；实现阶段查出的在途启动误释放、敏感凭据明文、旧取消误停后续阶段、查看方案废掉控制、迟到 idle 误释放、查询吞掉完成通知 6 项 Important 均有修正与回归，最终增量复审无剩余 Critical/Important。先完整审查后只复核修正和受影响机制，未重开已认可的产品决定。

仓库未配置变异工具，按既定 mutation-check 使用隔离副本手工破坏关键逻辑：成员接管、项目 owner、路径别名、凭据内容、审查版本、修复上限、完整方案按钮、读取前后运行版本、Codex inspect 工具、Claude inspect 工具。**10 killed / 0 surviving / 0 invalid**，每项由行为断言捕获；隔离副本基线及恢复后 30 项测试均通过，哈希确认工作区 src 未被变异修改。报告 `/tmp/collaboration-mutations.json`，日志目录 `/var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/god-collaboration-mutations-mv_t30on`。不是全仓库变异覆盖率声明。

最终差异检查覆盖新增模块的复用边界及所有权，无第二调度器、额外服务、数据库业务锁、自动重试或自动 worktree。文档链接与唯一决策锚点已检查；Mermaid 仅作语义和结构检查，本机未渲染。生产配置、凭据和 SQLite 未修改，未提交、推送或部署。

## 后续文案更新：五种 /help（2026-10-10）

用户要求补齐 `/help` 并使用 humanize-doc 优化。已完整检查私聊、项目群、可写话题、只读问答话题和协作话题五种正文，按开始使用、日常操作、问题处理重排；补齐协作的方案确认、分工、暂停、继续、指定回答及材料范围。命令、权限、文件大小和数量、五分钟休眠、三次修复上限保持原实现。

删改记录：

- `src/gateway.mjs` 的 `PRIVATE_HELP`：将“复制完整 UUID”改为完整复制显示出的会话 ID 并保留前缀。依据 `src/agents/identity.mjs::displayId`，pi 历史显示 `pi:` 前缀，不能指导用户丢掉它。
- `src/gateway.mjs` 的 `APPROVAL_HELP`：将“回答 Codex 问题”改为回答当前任务的问题。依据统一 `Gateway.answer` 及 Claude 的问题交互，帮助应覆盖各受支持 Agent。
- `INPUT_HELP` 中执行时补充的说明移到对应入口，私聊明确 Codex/pi 与 Claude 的差异；其余仅合并重复说明、展开难以照抄的子命令，未删除命令或权限规则。协作原单行帮助展开为独立段落，明确 `/stop` 暂停协作、普通文字会补充需求并暂停。

验证：修改前帮助专项 4/4；最终 Gateway、Topics、Collaboration 相关回归 **143/143** 及 `npm run check` 通过。用真实 Gateway/卡片构造和隔离 messenger 生成五种正文，均为 JSON 2.0、未截断，最大请求正文 3776 字节；查看协作帮助没有调用 Agent 或改变协作状态。预览 `/tmp/god-help-preview.md`，回归输出 `/tmp/god-help-regression.log`。与修改前副本比较，两个模块除帮助正文及本地 HELP 常量引用外完全相同。没有新增业务行为测试、运行模型集成、发送飞书消息或部署；真实客户端排版未验收。


## 提交与本机部署（2026-10-10）

用户明确授权“提交并 push，使用最新代码重新部署”。本次包含协作能力、五种帮助文案及相应文档和测试。提交前核对远端 main，没有新增远端提交；当前运行网关 PID 77071，ready=true、飞书 connected，active=0、queued=0、unknown=1（已有未确认记录）。部署先正常停止、备份配置及完整 stateDir，再按锁文件安装、验证并启动新版；部署结果在完成后补记。

部署完成：功能及帮助更新提交 `ec97a1f1cb7d1a7a707bc88253612761fd6ad997` 已推送 `origin/main`。旧网关正常停止后，将 `config.json`、`.env` 和完整 stateDir 备份到 `.state/deploy-backups/20261010T084452Z`；备份与原库内容摘要一致，SQLite integrity_check=ok。按现有锁文件执行 `npm ci --no-fund`，安装 478 个包，依赖版本未变；审计仍报告原有 8 个漏洞（5 moderate、3 high），未执行 audit fix。npm 另提示 4 个安装脚本尚未由 allowScripts 覆盖，未额外批准执行；后续真实客户端隔离集成通过。

初次同时运行单元、类型检查和集成套件时，单元为 329/330，Flux 测试在 800 ms 执行超时后未等到 fixture 子进程标记；集成为 6/7，shared-codex 测试在已有回复时未满足回执数量断言。两处源码均不在本次改动中，分别单独复核后 Flux 7/7、shared-codex 1/1 通过。未修改业务代码或测试断言；随后不再重叠运行两套测试，完整 `npm test` **330/330**、串行隔离集成 **7/7** 通过，`npm run check` 通过，退出码均为 0。首次失败和复验输出分别保留在 `/tmp/god-collaboration-deploy-{unit,integration}.log`、`/tmp/god-collaboration-deploy-{flux,codex}-recheck.log`、`/tmp/god-collaboration-deploy-{unit,integration}-recheck.log`，未将首次失败记录覆盖成成功。

新网关 PID **66717**，ready=true、飞书 connected，三个 Agent available=true；`god check`、`god doctor --json` 通过。原 Codex 共享后端仍为 PID **2843**。本机只读核验确认 routes（7 条）、project_groups、thread_modes、各模型/Agent 偏好、session_metadata、handoffs 及原 metadata 的内容摘要与备份一致；配置、凭据及运行源码哈希未变。新增 collaborations、collaboration_members、inspection_sessions 均创建成功且为空。原运行计数仍为 completed=2、failed=3、unknown=1，没有重放未确认任务。

部署核验报告 `.state/collaboration-deployment.json`，原始备份及报告均留在本机忽略目录中。未发送真实飞书测试消息或调用付费模型；真实 UI、消息/资源权限和模型账号调用仍未验收。当前协作及新版 `/help` 已在本机网关加载；重启前旧卡片令牌失效，重新发送 `/help`、`/collab` 或 `/dashboard` 可打开新版入口。后续部署记录提交只改文档，运行源码相同，无需再次重启。
