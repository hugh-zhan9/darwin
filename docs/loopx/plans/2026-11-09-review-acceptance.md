---
schema: loopx-plan/v1
source: ../design/2026-11-05-unified-workbench/概要设计.md#D-018
status: complete
slices:
  - id: P-001
    status: done
    depends: []
---

# 代码审查与 test 业务验证

## Goal And Boundaries

用户已同意 D-018，原需求见[AC-19～23](../../../.loopx/intake/2026-11-05-unified-workbench/requirements.md)。以独立双轴代码审查和 test 部署后真实接口断言取代混合“验证”语义。隔离数据保留，不清理；现有修改、历史任务、发布授权及 unknown 恢复保留。无 Git 提交、安装应用、具体服务部署授权。

## P-001 完整交付路径与证据

完整读取 skill，并在原 Runs 中调度两路 inspect 子尝试，分别呈现规范和需求结论；父组不占执行槽，逐路持久化和恢复。开发输出经审查的 E2E 计划；test 发布齐备后在同一资源所有权内执行，完整断言报告才可完成。失败、暂停和未知结果不丢数据、不重复写接口。新合同版本化，历史结果不自动升级；所有入口同步阶段语义。

> writes: `src/store.mjs`, `src/config.mjs`, `packages/god-workflow/`, `packages/god-core/commands.mjs`, `packages/god-core/http.mjs`, `packages/god-integrations/`, `packages/god-ui/`, `packages/god-feishu/`, `test/workbench-*`, `test/fixtures/workbench.mjs`, `test/fixtures/store-schema3.mjs.gz`, `test/workitems.test.mjs`, `README.md`, `docs/usage.md`, `docs/loopx/design/2026-11-05-unified-workbench/`, `.loopx/intake/2026-11-05-unified-workbench/requirements.md`
> anchors: AC-19～23, D-018, TC-21～25
> architecture: workflow 是唯一交付 owner；复用 Runs/WorkflowStore/ownership/command，Agent 仍 inspect；review 与 acceptance 在 workflow 内分模块，外部执行不进入数据库事务；通过原运行身份/CAS/恢复测试检验维护边界。
> verify: `nice -n 10 node --test --test-concurrency=1 test/workbench-*.test.mjs`；最终 `npm run check` 与串行完整 Node 测试；针对计算/状态分支保留失败先行证据；真实环境验收需具体服务，不能用 mock 结果冒充。
> review: 独立核对新增阶段、资源所有权交接、未知写入恢复、版本绑定及历史合同兼容；最终独立精确 diff 审查。

## Integration And Final Verification

- 对照原需求覆盖完整 skill/双轴隔离、未提交差异、test 身份、真实调用/业务断言、保留数据、失败/重启/晚到结果与平台回写。
- 审查检查不能提前写 completed；外部写入未知时不得重复执行。
- 记录有效命令范围和结果；真实服务未指定时明确区分编排验证与业务环境验收。

## Handoff And Residual Risks

- Review: boundary_review 与 acceptance_review 分别审查精确新增差异；修正父组槽位、双问题投影、单轴恢复、升级竞态、环境绑定、验收原子收拢、来源变化、部分续跑、QA 后续发布与修复入口。最终受影响复核无 Critical / Important；最后两处事务修正也经独立复核。
- Baseline: 86 项相关基线通过；新增双轴测试三项曾因缺少子尝试失败。
- Resume: P-001 实现与本机验证完成，未提交、安装或部署。初始副本 /var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/god-d018-before-q5cacv9t。工作区已有大量用户修改，最终审查使用本轮开始时的文件副本作基线，不能把旧差异当成本轮新增。
- Residual risks: 原生 write 和宿主脚本不是 OS 沙箱；实际 test 凭据与服务场景由具体交付提供。

## 最终证据（2026-11-09）

- 相关基线：86 项通过；双路审查最初三项因缺少子尝试失败，随后通过。
- `GOMAXPROCS=2 UV_THREADPOOL_SIZE=2 NODE_OPTIONS=--max-old-space-size=2048 nice -n 10 node --test --test-concurrency=1 test/*.test.mjs`：1007/1007 通过，退出 0，日志 `/tmp/god-d018-full.log`。
- 全量后仅为 Reviews 暂停收拢加事务，以及 Acceptance 续跑在外层事务提交后再调度。其最终代码再次执行 `test/workbench-review-group.test.mjs test/workbench-acceptance.test.mjs`：19/19 通过，退出 0，日志 `/tmp/god-d018-final-focused.log`。其余代码、依赖、测试输入未改变，复用全量证据；未机械重跑全套。
- `npm run check`：JavaScript / TypeScript 均通过。最后两处 JS 局部修正再次 `node --check` 通过。
- `node scripts/build-ui.mjs /tmp/god-d018-ui.pQkR8Y`：最终前端构建通过，未替换安装目录。
- 隔离副本定向变异：把错误业务结果判为通过、删除目标身份匹配、把双轴全部通过改为任一通过；三项均被对应测试捕获，存活 0、无效 0，原工作区未被变异。
- HTTP 纵向测试实际启动本机可控服务，通过独立进程 runner 真实发送请求，验证数据保留、业务状态断言、未知结果不重放、部分续跑及来源变更收拢。Agent/发布平台使用可控适配器；不是具体业务服务的远端 test 验收。
- 未指定具体业务服务或真实发布目标，本轮未进行实际 test 发布/造数、应用安装或 Git 提交。

## 提交范围拆分与复验

用户明确要求仅提交 D-018，保留工作区其他改动。本次从 `96430014a0cd6559352791973feeed7905e123ce` 建立隔离提交副本，只提取代码审查与 test 业务验证。磁盘预算、基线恢复、整体 UI 调整、飞书手机决定以及 D-019 loopx 接入均不包含；相关文件的未提交内容仍留在原工作区。UI 使用已提交版布局接入审查/业务结果/报告页，不依赖未提交的阶段导航。

隔离版本与此前完整工作区的输入不同，因此单独验证：

- 完整 Node 测试 980/980 通过，退出 0，日志 `/tmp/god-d018-submit-full.log`。
- 隔离暴露已确认 sessionId、空闲且未提交的子审查仍可能被当成创建未知；新增回归先失败，再将未知条件限制为缺少 sessionId 的创建状态。修正后的 review-group/workflow 32/32 通过，退出 0，日志 `/tmp/god-d018-submit-recovery.log`。其余代码未变，复用上述全量结果。
- 最终 `npm run check` 的 JavaScript/TypeScript 检查通过；前端在 `/tmp/god-d018-submit-ui.nPrjOu` 构建通过。
- boundary_review 对隔离集成路径及上述局部修正独立复核，无 Critical / Important。原工作区文件未被隔离操作覆盖。
