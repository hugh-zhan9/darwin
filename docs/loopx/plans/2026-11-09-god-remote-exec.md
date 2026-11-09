---
schema: loopx-plan/v1
source: ../design/2026-11-05-unified-workbench/概要设计.md
status: complete
slices:
  - id: P-001
    status: done
    depends: []
  - id: P-002
    status: done
    depends: []
  - id: P-004
    status: done
    depends: []
  - id: P-005
    status: done
    depends: [P-002, P-004]
  - id: P-003
    status: done
    depends: [P-001, P-005]
---
# God 飞书决定与 loopx 执行接入

## Goal And Boundaries

落实用户已批准 D-017、D-019。复用本人飞书入口、本机 workflow/Store 与 Codex 原生代理能力；不新增调度器，不扩大提交/发布/回写授权，不触发真实资金操作。保护当前工作区已有改动和 exports/ref。

## P-001 手机决定与长提交恢复

飞书问答/设计/修改意见、原操作控制可用；网页保存不等远端来源，原执行前校验保留；空会话后的未提交失败不误报执行未知。已实现并有针对性测试和独立复审，待 P-003 整体打包。

> writes: `packages/god-feishu/`, `src/management.mjs`, `src/sources/meegle.mjs`, `packages/god-ui/`, `packages/god-workflow/service.mjs`, `test/workbench-*`, `docs/`
> anchors: D-017；用户手机决策及长时间处理中反馈
> architecture: 复用 Management 回执 token 与 Workflow 决定；channel 仅映射输入，不自建业务状态
> verify: 卡片 owner/消息绑定、旧版本、重复回调、分页完整性、网页未知超时、原生未提交失败测试
> review: 本人权限、重放及来源门禁已独立审查

## P-002 原生 exec 事实回执模块

独立实现 LoopxExecution prepare/checkpoint/complete/accept；核对计划、真实命令和两路独立原生审查，不执行命令或发布。验收以稳定代码与真实父子会话为依据。

> writes: `packages/god-workflow/loopx-execution.mjs`, `test/loopx-execution.test.mjs`
> anchors: D-019；批准后连续执行，真实证据准入
> architecture: 复用 WorkflowStore/workspaceSnapshot，唯一交付 owner 不变
> acceptance: 伪造、过期、跨目录、不完整和并发修改证据均不可通过
> verify: 独立模块正常和拒绝边界测试及定向变异
> review: 信任边界独立审查

## P-004 原生证据读取与本机 CLI

扩展 Codex 只读证据接口及已配对 HTTP/CLI，供回执模块调用。只支持当前有原生委派能力的 Codex，不改变其他适配器行为。

> writes: `src/agents/codex.mjs`, `src/agents/contract.ts`, `packages/god-core/client.mjs`, `packages/god-core/http.mjs`, `bin/god.mjs`, `test/loopx-control.test.mjs`
> anchors: D-019
> architecture: 复用现有 RPC、配对与 CSRF；没有新执行调度器
> acceptance: 父子会话真实归属、完整分页、严格本机参数，无法越过认证
> verify: RPC 分页/身份与 CLI 配对/参数测试
> review: 新本机入口与身份边界独立审查

## P-005 执行工作流接入

使用已集成 P-002/P-004，将原生 exec 负责的全过程投影到现有 Workflow。保留已完成的 D-018 双轴审查和 test 业务验收合同；exec 回执满足双轴事实后不重复 host 审查。没有真实问题的未完成结果不得显示需要决定。

> writes: `packages/god-workflow/service.mjs`, `packages/god-workflow/prompts.mjs`, `packages/god-workflow/loopx-prompt.mjs`, `packages/god-workflow/loopx-result.mjs`, `src/workspace.mjs`（仅复用敏感路径判定，保持快照身份兼容）, `test/workbench-loopx.test.mjs`, `test/workbench-workflow.test.mjs`
> anchors: D-019、D-018 的兼容
> architecture: 原生 controller 执行，Workflow 只采用事实；release/acceptance 及外部授权仍由原模块所有
> acceptance: 完整回执直接 verified，缺失不通过；暂停/来源变化保留；旧任务无问题可恢复；原业务验收不被跳过
> verify: 启动、完整收拢、过期回执、暂停竞态、无问题未完成与原发布门禁测试
> review: 状态与外部授权独立审查

## P-003 集成验证与本机更新

完成两个路径的回归、包验证、安装健康检查；当前真实任务仅在没有未决业务问题/未知在途操作时按已批准范围恢复，不替用户决定财务规则。

> writes: `scripts/test-app.mjs`, `docs/`, 本任务 dist 产物
> anchors: D-017、D-019 的最终闭环
> architecture: 复用现有打包/安装与备份，运行时依赖按实际变化验证
> verify: 受影响测试、必要全套回归、内置运行时、签名、安装服务与当前任务接口

## Integration And Final Verification

核对原始用户要求及 D-017/018；没有业务问题时不显示 needs_decision；真实证据缺失不得通过；手机提交不串到普通私聊；原提交发布仍守原授权。

## Handoff And Residual Risks

所有切片已完成，独立复审无未解决的 Critical / Important。保留共享工作树的 D-018 双轴审查和 test 业务验收，未降低原外部授权门槛；旧任务不自动升级业务验收合同。

- 最终源码：`nice -n 10 node --test --test-concurrency=1 test/*.test.mjs`，1146/1146，通过；日志 `/tmp/god-remote-exec-full.log`。
- `npm run check`：JavaScript/TypeScript 通过；日志 `/tmp/god-remote-exec-check.log`。最终仅补使用文档与本记录，不改变已验证代码输入。
- 内置 Node 24 应用搬迁/依赖/工作流验证：415/415，通过；日志 `/tmp/god-remote-exec-app-tests.log`。
- P-002、P-004、P-005 的失败先行与定向变异均捕获相关拒绝条件；P-005 的 13 个变异无存活。P-005 后续 47 项已在共享集成树验证并包含于全套。
- 本机安装 build `be4beef7f414`，签名、安装及飞书连接检查通过；日志 `/tmp/god-remote-exec-install.log`。备份 `2026-11-09T09-17-00.651Z-bW3cfs` 保留。
- 已按既有授权清理三个旧应用包，保留配置、任务数据和最近可回退版本。未清理共享编译缓存。
- 原任务 `a8e9d0d1-ca2b-4602-87d9-a7d9af7b1e14` 从空问题的 needs_decision 迁为 paused，随后通过正常 actions/continue 恢复；当前实际原生会话 `01a1bf9a-c75a-7eb3-b21b-c1f04f1b89c4` 为 inProgress，模型 gpt-6-astra/high。直接读取原生输入确认完整 plan2exec/exec/code-review 均已传入。
- 分红业务实现仍由原生执行器继续推进；本记录不宣称其业务实现、远端发布或 test 环境验收已完成。飞书卡片交互通过受控测试，未代用户提交新的真实业务决定。

原生执行回执不构成 OS 沙箱；其他适配器继续原路径。真实未决业务问题、无法确认的在途操作和外部授权仍可暂停交付。

## 2026-11-09 实际运行修正

首次真实会话完成基线核对后，误将提示中的 commandExecution 当成必须存在的可调用工具，因此报告执行能力不足。实际 exec_command(cmd:string, workdir) 已产生合法 commandExecution 记录，宿主校验器也已支持其自动 shell 启动包装。修正仅明确实际工具及 shell 引用后的调用示例，保留精确 argv/cwd、退出码、独立审查及外部授权要求。回归先失败，修正后相关 155 项通过；先前全套中未变的范围复用已有通过证据。

提交前同时保留前一个 D-018 提交中的已确认空闲审查会话恢复修复、测试和提交记录，避免从旧工作区快照回退该修复；审查/业务验证的 UI 回归按新的分阶段导航保持覆盖。

本次修正版 build `69037d00e847` 已安装，服务及飞书连接正常；内置 Node 24 针对执行、审查恢复和回执的 138 项打包检查通过。未受影响的 415 项整包验证范围复用上一版本证据。日志 `/tmp/god-exec-tool-fix-app.log`、`/tmp/god-exec-tool-fix-install.log`。
