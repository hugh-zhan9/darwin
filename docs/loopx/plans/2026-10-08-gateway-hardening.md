---
schema: loopx-plan/v1
source: .loopx/intake/2026-09-20-feishu-codex/requirements.md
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
---
# 网关补强实施计划

## Goal And Boundaries

交付用户已确认的卡片修复及六项网关能力。来源与验收见 AC-39～45；架构和安全边界见[概要 D-025/026](../design/2026-09-20-feishu-codex/概要设计.md#D-025)与[详细合同](../design/2026-09-20-feishu-codex/网关补强.md)。保留原 full access、Flux、后端历史和精确目标，不重放未知任务，不内置个人业务任务。已有 tasks 示例迁移为本轮前置未提交工作，须保留。没有提交、推送、部署和真实消息发送授权。

## P-001 卡片渲染

默认报告使用 JSON 2.0，正文不再每 900 字切断，UTF-8 大小受控且超长有提示。已完成 31 项调度/传输/飞书测试及 npm run check；未验证真实飞书 UI。

> writes: `src/scheduler.mjs, src/feishu/transport.ts, test/scheduler.test.mjs, test/transport.test.mjs`
> anchors: `AC-39, TC-43, D-025`
> architecture: `复用原卡片构造/SDK；无持久状态变化；原目的地和错误行为保持`
> verify: `node --test test/scheduler.test.mjs test/transport.test.mjs test/feishu.test.mjs; npm run check`

## P-002 运行记录、缓存和补发

在原 SQLite 持久化运行与交付项，保存完整结果和可交付快照；本人查询和显式补发只发原目标，重启后不自动发送。默认保留期和容量满足裁定，原生历史不清理。运行记录为后续容量和调度管理的复用点。

> writes: `src/store.mjs, src/config.mjs, src/runs.mjs, src/cache.mjs, src/gateway.mjs, src/cli.mjs, test/*runs*, test/*cache*, test/store.test.mjs, test/gateway.test.mjs, test/config.test.mjs`
> anchors: `AC-40, AC-45, TC-44, TC-49, D-025`
> architecture: `Gateway 授权→运行协调→Store/Feishu；唯一 SQLite 状态源；缓存先安全落盘再引用，网络不入事务`
> verify: `新增运行/缓存测试及 Store/Gateway/配置测试；重启和部分失败 fixture`
> review: `补发授权、文件快照、缓存清理、迁移和重复发送`

## P-003 附件输入

有界下载、隔离解析并提交原会话，三后端支持；只读群话题不获得缓存路径或扩大工具权限。解析失败不提交模型。

> writes: `src/attachments.mjs, src/attachment-worker.mjs, src/cache.mjs, src/feishu.mjs, src/feishu/messages.ts, src/feishu/transport.ts, src/gateway.mjs, package.json, package-lock.json, test/*attachment*, test/transport.test.mjs, test/gateway.test.mjs, test/fixtures/*`
> anchors: `AC-41, TC-45, D-025`
> architecture: `复用文本 AgentInput 和缓存；平台层下载，worker 解析；只读获得有界数据而非文件系统能力`
> verify: `正常 PDF/DOCX/XLSX/CSV/日志 fixtures、无效/超限/超时、跨会话/路由失效和输入授权测试`
> review: `不可信附件、解析资源界限、路径泄漏和只读权限`

## P-004 调度管理及执行生命周期

新增校验/重载、暂停/恢复/停止和历史；迁入原 Store，首次等待下一排程、默认不补跑、可配置仅补一次。准备阶段计时，中断结果如实记录，并复用附件交付。

> writes: `src/scheduler.mjs, src/runs.mjs, src/store.mjs, src/gateway.mjs, src/cli.mjs, test/scheduler.test.mjs, test/gateway.test.mjs`
> anchors: `AC-43, TC-47, AC-40, D-025, D-026`
> architecture: `Scheduler 继续拥有任务定义和排程；Store 唯一持久状态，运行/交付复用；未知状态不自动执行`
> verify: `假时钟排程、迁移幂等、重载失败、超时晚到启动、停止未确认、附件测试`
> review: `旧状态导入、首次/错过语义、超时取消竞态和重复执行`

## P-005 有界并发与排队

交互/定时任务共享可配置容量；有界公平排队、可取消、开始前重验绑定；状态/审批/停止不等待模型槽位。

> writes: `src/runs.mjs, src/gateway.mjs, src/scheduler.mjs, src/config.mjs, src/feishu.mjs, test/*runs*, test/gateway.test.mjs, test/scheduler.test.mjs, test/feishu.test.mjs`
> anchors: `AC-44, TC-48, D-026`
> architecture: `同进程运行协调器单一准入所有者；不限制外部终端任务；unknown 不提前释放容量`
> verify: `容量边界、公平性、取消/解绑、未知结果、控制命令、退出测试`
> review: `排队输入授权、迟到事件及重复释放`

## P-006 诊断、运行总览与整体验收

doctor 分开报告依赖及实时连接，过期/未验证状态明确；本人统一查看运行编号、项目/Agent/模型/耗时及等待或交付错误。操作说明保持简洁。

> writes: `src/health.mjs, src/cli.mjs, src/service.mjs, bin/god.mjs, src/feishu.mjs, src/feishu/transport.ts, src/gateway.mjs, src/runs.mjs, README.md, docs/operations.md, config.example.json, test/*health*, test/cli.test.mjs, test/service.test.mjs, test/gateway.test.mjs, test/transport.test.mjs`
> anchors: `AC-42, AC-45, TC-46, TC-49, D-026`
> architecture: `原实例产生私有无敏感运行快照，CLI 只读诊断；不另开服务或付费探测`
> verify: `doctor fixtures、过期状态、身份边界、全量 npm test、npm run check、可用隔离集成`
> review: `快照/日志脱敏、运行详情授权、共享合同最终差异`

## Integration And Final Verification

复核原始 AC-39～45 全部场景，执行全量 Node 单测、类型/语法检查、相关集成；review 最终 diff 的权限、迁移、资源和副作用边界。基线：卡片改动后 202 单测，200 通过，2 个已有服务安装用例因 PATH 无 codex 失败；记录 `/tmp/god-hardening-baseline.log`。这些失败不得冒充本轮回归或未经验证称已修复。

## Final Evidence And Residual Risks

2026-10-08 完成 AC-39～45。最新状态验证：`npm test` 239/239、`npm run check` JavaScript/TypeScript、`npm run test:integration` 7/7，均退出 0。证据日志分别为 `/tmp/god-hardening-verified-unit.log`、`/tmp/god-hardening-verified-check.log`、`/tmp/god-hardening-verified-integration.log`。未提交、推送、重启生产服务或发送真实飞书测试消息。

卡片与文件目标使用真实飞书 SDK、本地 HTTP fixture 验证；三后端使用本地模拟模型服务。附件包含实际生成的 CSV、PDF、DOCX、XLSX、超限 ZIP、超时及取消测试。补发覆盖 SQLite 关闭重开、部分失败、未知交付、期限/容量、权限和重复输出；缓存使用子进程在 fsync 后登记前退出的故障注入验证孤儿回收。输入附件覆盖三后端、排队和补充当前轮次的关联。调度覆盖旧 JSON 一次迁移、首次/错过、暂停、重载、启动/准备超时、迟到确认、停止未知及清理。

独立审查 `review_hardening_plan`、`review_runtime_hardening` 的 Important 均已修复并复核通过，最终无 Critical/Important。修复包括：报告发送前持久化正文/附件、定时附件 open_id 目标、外部轮次登记、未知启动槽位核实、准备超时清理、重载实例更新、全部自有后端关闭、输入附件保留期、孤儿缓存恢复、查询时清理过期错误正文、重复输出不隐式重发。

此前服务测试的 PATH/lsof 环境失败未修改生产逻辑，最新全量已通过。共享 Codex 集成曾在 turn/start 确认后立刻恢复尚为空的 rollout；测试现在先等待首轮结果和空闲，再验证历史恢复，后续活动任务控制断言保留。路由隔离测试显式提高并发限额，默认有界队列由专门测试覆盖。

尚未验证真实飞书客户端的卡片视觉效果，也未验证生产凭据与真实模型服务。`npm audit --json` 退出 1，报告 8 个受影响包（3 high、5 moderate）：既有 high 为 MCP SDK、sharp、pi 的 brace-expansion；新解析依赖的间接 moderate 为 mammoth/argparse/sprintf-js 和 exceljs/uuid。解析路径保留 worker、时间、堆和解压限制，没有自动执行 audit fix 或顺带升级既有后端依赖。审计证据 `/tmp/god-hardening-final-audit.json`；不将测试通过表述为依赖审计无告警。

## 追加：帮助与系统通知卡片

AC-46 / D-027：帮助和有界控制通知复用公共卡片构造，保留完整结果与审批说明。用户已授权本轮完成后提交并 push，因此前文“未授权提交”的边界仅描述此前阶段；生产重启和真实消息测试仍未执行。

新增呈现回归与全量单元 241/241、隔离集成 7/7、语法/类型检查通过。独立审查 review_hardening_plan 无 Critical/Important，相关定向测试 6/6 通过。日志为 `/tmp/god-notices-unit.log`、`/tmp/god-notices-integration.log`、`/tmp/god-notices-check.log`；真实飞书界面未验证。
