---
schema: loopx-plan/v1
source: .loopx/intake/2026-09-20-feishu-codex/requirements.md#AC-50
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
---

# 会话管理与交接实施记录

## Goal And Boundaries

交付用户确认的四项功能及 Q1～Q3，原始需求以 [AC-50～54](../../../.loopx/intake/2026-09-20-feishu-codex/requirements.md#AC-50) 为准，技术合同见[概要](../design/2026-09-20-feishu-codex/概要设计.md#D-029)与[详细设计](../design/2026-09-20-feishu-codex/需求设计文档.md#session-management)。记录用于跨上下文恢复，不增加审批阶段。沿用本人、群范围、只读来源、原生历史、共享项目目录和失败不重放；不配置机器人菜单，不提交、推送、部署或发送真实飞书测试消息。

## P-001 会话目录与整理

实现按授权入口查询及搜索、标题/收藏/归档持久化，保留原生历史和唯一绑定。范围变化与路由原子更新，旧库迁移、重启、CAS 冲突和空白休眠替换可验证。

> writes: `src/store.mjs`, `src/sessions.mjs`, `src/agents/claude.ts`, `src/agents/pi.mjs`, `src/agents/contract.ts`, `test/sessions.test.mjs`
> anchors: AC-50、AC-51、AC-54；D-029、D-030；TC-54、TC-55、TC-58
> architecture: Sessions 读取原 Agent；Store 独占持久化及 routes/metadata 事务，无平行历史库；验证范围与原生历史不变。
> verify: `node --test test/sessions.test.mjs test/agents.test.mjs test/pi.test.mjs test/topics.test.mjs`; `npm run check`
> review: 群范围、迁移回滚、旧卡片版本及只读来源须独立审查。

## P-002 管理卡片与任务面板

交付 /center、/dashboard，管理卡片能新建/继续/查看/整理，任务详情准确控制指定运行并复用补发。卡片 token 绑定原消息，异步工作不阻塞 ACK，原命令行为保持。

> writes: `src/management.mjs`, `src/feishu/cards.mjs`, `src/gateway.mjs`, `src/runs.mjs`, `src/scheduler.mjs`, `test/management.test.mjs`, `test/fixtures/management.mjs`, `test/feishu.test.mjs`, `test/transport.test.mjs`
> anchors: AC-50～52、AC-54；D-029～31；TC-54～56、TC-58
> architecture: Gateway 入口授权/串行执行，Management 呈现，Runs/Scheduler 保留执行与交付所有权，Feishu 仅传输；验证跨入口输出与新轮次隔离。
> verify: `node --test test/management.test.mjs test/feishu.test.mjs test/transport.test.mjs test/runs.test.mjs test/scheduler.test.mjs`; `npm run check`
> review: 回调权限、跨范围正文、重复创建与准确停止。

## P-003 可编辑交接与独立执行

源 Agent 原上下文生成摘要，预览和编辑不启动目标，明确开始后创建独立目标并传入确认内容。保留模式、项目、入口及来源/目标关联；重复、失败、取消及重启不能重复执行。

> writes: `src/handoffs.mjs`, `src/store.mjs`, `src/management.mjs`, `src/gateway.mjs`, `src/feishu/cards.mjs`, `test/handoffs.test.mjs`
> anchors: AC-53、AC-54；D-030、D-032；TC-57、TC-58
> architecture: Handoffs 管理草稿/关联，复用 Gateway/Runs 真实轮次和原 Agent；Store CAS 协调外部效果前后事实，不事务跨网络、不加重试。
> verify: `node --test test/handoffs.test.mjs test/management.test.mjs`; `npm run check`
> review: 来源变化、模式保留、重复启动、未知外部结果和晚到事件。

## P-004 集成、文档与最终验证

按原需求逐项验收四项功能，完成精确差异独立审查及发现修复，更新使用/运维指南和实际证据。新协议使用真实 SDK 与本地模拟接口验证，真实飞书 UI 的限制单独报告。

> writes: `README.md`, `docs/usage.md`, `docs/operations.md`, `test/integration/*.mjs`, 本轮需求/设计/实施记录及审查涉及的既定实现文件
> anchors: AC-50～54；D-029～32；TC-54～58
> architecture: 整体核验 Gateway→Management/Sessions/Handoffs→既有 Store/Agent/Runs 边界，不形成第二执行器、权限源或历史库。
> verify: `npm test`; `npm run check`; `node --test --test-concurrency=1 test/integration/*.test.mjs`; 关键逻辑 mutation check；`git diff --check`；文档链接/锚点核验。
> review: 最终精确差异按安全及公开行为变更独立审查；Critical/Important 修复后增量复审。

## Integration And Final Verification

- AC-50～54 及 TC-54～58 全部覆盖，未授权延后任何功能；现有模型、附件、群成员、只读休眠、来源推送及定时任务回归。
- 保留原生历史与授权范围，独立审查卡片回调、作用域转移、准确轮次控制、交接 CAS 和失败恢复。
- 新条件未先观察到失败时使用安装的 mutation-check 指南在隔离副本验证测试能捕获故障。

最终验证（均为退出码 0）：

| 范围 | 实际结果与证据 |
| --- | --- |
| 全量单元 | `npm test` 291/291，`/tmp/god-session-center-final-tests.log` |
| 语法/类型 | `npm run check` 通过，`/tmp/god-session-center-final-check.log` |
| 真实客户端隔离集成 | `node --test --test-concurrency=1 test/integration/*.test.mjs` 7/7，`/tmp/god-session-center-final-integration.log`。Codex/Claude/pi 均以本地模型 fixture 生成摘要；目标适配器断言编辑后的输入、独立 ID 及关联，既有真实客户端创建/执行回归保留 |
| 卡片协议 | 真实飞书 SDK 对本地 HTTP 服务发送 JSON 2.0 表单；真实 dispatcher 保留 form_value；包含在单元测试中 |
| 测试有效性 | 仓库无变异工具，隔离副本手工变异 8 项：群范围、归档过滤、整理版本、绑定代次、原卡片身份、准确轮次停止、提前创建目标、未知准备状态。killed=8 / surviving=0 / invalid=0；变异前及恢复后相关测试通过，工作区源码哈希未变。报告 `/tmp/god-session-mutation-fn017szx/report.json` |
| 差异与文档 | `git diff --check`、本轮需求/设计/计划链接与显式锚点检查通过；设计图只做语义检查，未渲染 |

## Handoff And Residual Risks

- 基线：`npm test` 254/254；`npm run check`；串行隔离集成 7/7 均通过，退出码 0。输出 `/tmp/god-session-center-baseline-tests.log`、`/tmp/god-session-center-baseline-check.log`、`/tmp/god-session-center-baseline-integration.log`。
- Review：review_session_design 独立只读审查指出旧运行 scope 回填、来源绑定 ABA 和全局入口控制群来源的目的地歧义；已分别改为仅 routes 回填、持久 binding_revision、sourceTarget 决定执行而 previewTarget 决定预览。ready 恢复入口及停放来源先显式继续已补齐；增量复审通过，无剩余 Critical/Important。此结论仅针对设计，不代表实现通过。
- 代码初审：同一独立 reviewer 复现 3 项 Important：Codex preview 非最近回复、交接首次输入可能走 steer、晚到完成造成 preparing 永久阻塞。已新增 4 个先失败回归（`/tmp/god-session-center-review-regressions-red.log`），修正最近回复取数、准确 ID/idle/首次输入预约与目标串行、原生 idle 时交接状态收敛。review_session_design 增量复审通过，无剩余 Critical/Important；其运行 35 项相关测试及 diff 检查通过。非阻塞的空白休眠提示已使用独立 nativeTitle 状态说明并补回归。最终全量及集成在修复后重跑，结果见上表。
- Blockers：无。
- Residual risks：真实飞书 UI/应用权限未验证；本机无 mmdc，设计图未渲染。
- Resume note：四项功能、文档、隔离验证和独立审查已完成。`/center`、`/dashboard`、`/handoff` 为新入口，旧命令保持。后续已按用户新授权提交、推送并在本机加载；部署事实见下节。未发送真实飞书测试消息。

## 2026-10-10 提交与本机部署

用户追加授权“提交并 push，使用最新代码重新部署”。功能提交 `83a0b99` 已推送 `origin/main`。正常停止旧网关 PID 3728 后，将配置、凭据及完整 stateDir 备份到本机 `.state/deploy-backups/20261010T070502Z`，SQLite integrity_check=ok；未改凭据或模型配置。

`npm ci --no-fund` 按原锁文件安装 478 个包。安装后 `npm test` 291/291、串行隔离集成 7/7、`npm run check` 均通过，退出码 0；日志分别为 `/tmp/god-session-deploy-tests.log`、`/tmp/god-session-deploy-integration.log`、`/tmp/god-session-deploy-check.log`。npm 审计报告 8 个依赖漏洞（5 moderate、3 high），本次未变更依赖版本或执行 audit fix。

新网关 PID 56193，ready=true、飞书 connected；`god check` 和 `god doctor --json` 通过。Codex 共享后端仍为 PID 2843。SQLite 新增 session_metadata 7 行、handoffs 0 行，所有现有绑定均获得匹配范围。routes、project_groups、thread_modes、session_models、model_preferences、agent_preferences、group_agent_preferences 的内容摘要与备份一致；配置、凭据和源码哈希未变。原运行状态计数仍为 completed=2、failed=3、unknown=1，没有重放旧任务。

本机核验记录为 `.state/session-management-deployment.json`。真实飞书 UI、消息/资源权限，以及 Claude/pi 模型账号的实际调用仍未验证；没有发送测试消息或调用付费模型。部署记录的后续文档提交不改变运行源码，无需再次重启。

## 后续修订：任务面板更新原卡片

来源 AC-55/TC-59。筛选、上一页、下一页和刷新使用原消息 ID 更新共享卡片；首次打开保留发送行为，运行详情及其他界面未扩展。更新开始前失效原卡片的全部旧按钮，成功后登记新按钮；失败不重试或补发替代面板。复用原 Feishu 队列与超时机制，无数据库迁移。

相关基线 31/31，新行为 4 项先失败（`/tmp/god-dashboard-edit-red.log`）；最终相关 40/40、全量 300/300、check 通过，日志为 `/tmp/god-dashboard-edit-green.log`、`/tmp/god-dashboard-edit-full.log`、`/tmp/god-dashboard-edit-check.log`。真实 SDK PATCH 合同与超时测试包含在相关测试中；本修订未改 Agent 协议，未重复运行模型集成套件。

独立审查 `review_session_design` 未发现 Critical/Important，其执行当时相关 39/39 测试通过，后续补充其他管理界面首次打开的回归后为 40/40。手工变异 3 项均被捕获（shared mode、旧页面兄弟按钮、跨界面入口），killed=3 / surviving=0 / invalid=0；变异前及恢复后测试通过，工作区源码哈希未变。报告 `/tmp/god-dashboard-mutation-ap_kvn4b/report.json`。真实飞书 UI 仍未验收；沿用用户此前同一任务的提交、推送和部署授权更新本机，部署结果随后追加。

本修订已提交为 `d72fc94` 并推送 `origin/main`。停止旧网关后将配置及完整 stateDir 备份至 `.state/deploy-backups/20261010T073107Z`，启动新进程 PID 77071，ready=true、飞书 connected，check/doctor 通过。原路由、项目/权限/模型偏好、整理及交接表内容摘要与备份一致，配置和凭据未改，Codex 后端仍为 PID 2843；无依赖变更，未重复安装依赖。核验记录 `.state/dashboard-update-deployment.json`。重启后的旧按钮失效，用户重新 `/dashboard` 打开后使用原位更新；未代发真实测试消息或验收实际飞书点击。
