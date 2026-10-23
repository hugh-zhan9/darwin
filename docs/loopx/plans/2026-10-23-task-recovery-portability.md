---
schema: loopx-plan/v1
source: .loopx/intake/2026-09-20-feishu-codex/requirements.md AC-60～62; docs/loopx/design/2026-09-20-feishu-codex/概要设计.md#D-037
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

# 定时恢复与跨机器安装修复

## Goal And Boundaries

修复已确认的 unknown 永久阻塞及安装可移植性问题，并部署到已授权远端。保留用户未提交 App 工作、凭据、项目、历史及状态身份限制。不重放旧任务、不主动发送测试消息、不提交或推送 Git。主仓库和远端均为 985267b，远端另有未提交 App 构建支持。

## P-001 恢复执行状态与诊断

准备失败不标为不确定；旧未提交任务启动时恢复；本人无需绑定会话即可使用 recover，准确轮次校验与异步状态冲突保护通过回归。状态到期仍展示恢复原因与入口。

> writes: src/scheduler.mjs, src/runs.mjs, src/gateway.mjs, src/agents/pi.mjs, src/agents/pi-mcp.mjs, test/*, docs/usage.md
> anchors: D-037, AC-60～61
> architecture: Scheduler/Runs/Agent/Store 沿用单实例所有权，无旁路数据库写入
> verify: node --test test/scheduler.test.mjs test/pi.test.mjs test/gateway.test.mjs test/runs.test.mjs; npm run check
> review: unknown 收敛不得重发或释放未确认执行；旧快照不得操作新轮次

## P-002 可重复安装与本机依赖

合并远端已验证 App 支持到主工作区，不覆盖用户改动；示例路径可替换、Flux 能力缺失可见且路径可配，服务 PATH 与依赖重装刷新通过隔离测试。

> writes: scripts/*app*, bin/god.mjs, src/service*.mjs, src/cli.mjs, src/health.mjs, src/flux.mjs, config.example.json, package*.json, .gitignore, README.md, docs/operations.md, test/*
> anchors: D-037, AC-62
> architecture: 保留 Service 与 installApp 的安装/备份所有权，Flux 只检查本机能力
> verify: npm run check; node --test --test-concurrency=1 test/*.test.mjs; npm run build:app; npm run test:app
> review: 外部配置/凭据不得进入产物；进程归属和回滚保持

## P-003 集成审查、部署及真实状态验证

复核原始需求和最终差异，独立审查后同步至远端，先备份再安装。检查新进程、健康心跳、模型后端连接、会话数据保留、旧任务已解除占位且下一排程为未来。

> writes: 远端已授权工作区、App、LaunchAgent 与安装状态；本实施记录
> anchors: AC-60～62
> architecture: 通过原安装器部署，旧任务经 Scheduler 恢复，不手改 SQLite
> verify: npm run test:integration; 安装及 doctor/status; SQLite 只读对比备份
> review: 最终精确 diff 独立审查，修正 Important 后复审

## Integration And Final Verification

基线本机 check 通过，388/388 单元通过。证据目录 /var/folders/wv/knzb93b15y3fnkpn7q35ssx40000gn/T/god-recovery-1ytbhb0d。已阅读 AC-26、AC-35、AC-39～45 和 D-025/026 的不重放及未知保留约束。

## Handoff And Residual Risks

远端当前 App PID 66147，构建 ddad4f15f5f6，含原 App 未提交支持；旧 yayarun-daily 为 unknown（pi 会话从未 materialized，无 pid/run_id/session_file）。只验证恢复和未来排程，不立即运行含训练计划写入的旧业务任务。


### 修复与审查证据

最终完整单元 410/410、官方 Codex CLI 路径下集成 9/9、check 通过。首次集成受本机 ~/.local/bin/codex 包装脚本强制覆盖 CODEX_HOME 影响，4 项失败；未修改包装脚本，明确选择官方 CLI 后通过。5 个隔离手工变异全部被断言捕获；关键新行为先看到失败后修复。独立复审发现并修正：升级保留既有身份环境（含缺省）、Codex systemError 下准确失败轮次恢复、MCP 上游裸凭据回显；复审无剩余 Critical/Important。最后环境缺省修正后复验受影响服务/安装集成，并在远端再次跑完整单元。

### 部署完成与最终证据（2026-10-23）

远端完整单元 410/410、check、App 构建和 6/6 产物验证通过；本机 9/9 隔离集成通过，末次身份缺省修正后 22/22 服务/安装及集成复验通过。源码同步逐文件校验部署前哈希，并保留源文件备份。独立最终复审无剩余 Critical/Important，git diff --check 与变更文档链接检查通过。

已部署构建 3dc75085a312，远端新 PID 71801，飞书 connected，doctor ok=true/degraded=false，active=0/unknown=0。旧 yayarun-daily 运行经 Scheduler 启动恢复为 failed，executionEnded=true、recoveryReason=never_submitted、failureCode=preparation_failed；下一次 2026-10-24 07:00 +08:00。运行记录仍为 28 条、交付记录仍为 108 条，无补跑或补发。配置、凭据、任务定义哈希不变；9 条 pi、3 条 Claude 历史及全部路由/模型偏好逐项保留，SQLite quick_check=ok，原共享后端 PID 3230 未重启。

远端已补 Flux 0.11.0 CLI 和 skill；未迁移任何平台凭据，平台登录权限未验证。真实模型账号调用和次日定时报告尚未验证；本次不主动发飞书测试消息、不修改训练计划。备份位于远端 ~/.local/state/god-app-backups/2026-10-23T09-16-11.525Z-HGGJFq，运行/构建证据位于 ~/.local/state/god-repair-3y8ik41b。所有代码与原 App 支持已留在本地主工作区及远端；未 commit/push。
