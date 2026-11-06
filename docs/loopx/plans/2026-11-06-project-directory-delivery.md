---
schema: loopx-plan/v1
source: .loopx/intake/2026-11-05-unified-workbench/requirements.md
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
# 项目目录、多仓库隔离与自动发布

## Goal And Boundaries

执行用户新裁定与 [D-014](../design/2026-11-05-unified-workbench/概要设计.md#D-014)。只选项目目录与 Agent；自动识别涉及仓库，保留各仓库隔离与统一分支；不要求预填检查或发布目标；自动发布只在用户勾选具体 test/qa 后授权。真实平台发布、提交推送不由本轮开发测试触发，验证使用隔离 fixture 与假适配器。旧交付、原项目修改、人工生产发布与未知操作门禁保留。

## P-001 项目目录与范围分析

目录可为非 Git 父目录，初始分析返回并验证真实受影响仓库。零范围、越界、符号链接、旧映射与重复启动有明确结果；单 Git 项目同样可用。ProjectSettings 与转开发只呈现目录和 Agent。

> writes: `packages/god-core/{workspaces,http}.mjs`, `packages/god-workflow/{service,prompts}.mjs`, `packages/god-ui/{projects,requirements,repositories}.jsx`, `packages/god-desktop/main.m`, targeted tests
> anchors: AC-09, TC-11, D-014
> architecture: core 扩展既有目录 grant；workflow 复用项目/交付 Store 和阶段；新增可选 directoryMode 保留历史行
> verify: workspace/workflow/http/UI focused tests，目录越界与无 Git 父目录先红后绿
> review: 独立核对路径与来源/会话所有权

## P-002 多仓库隔离与自动检查计划

涉及仓库在开发前创建各自工作区，使用相同分支名，原目录已有改动保留。上下文提供其他隔离路径；实现给出检查计划，宿主执行并绑定代码快照；无适用检查明确展示理由。

> writes: `packages/god-core/workspaces.mjs`, `packages/god-workflow/{service,prompts}.mjs`, `packages/god-integrations/git.mjs`, `packages/god-ui/delivery.jsx`, targeted tests
> anchors: AC-09/10, TC-11/12, D-014
> architecture: 沿用 Runs、workbench grants、workspaceSnapshot 与每仓库 artifacts；不新增调度
> verify: 两仓库相同分支/隔离/跨仓库产物、缺检查理由、真实失败与审查后变化测试
> review: 工作区部分失败、原修改保护、跨仓库证据失效

## P-003 发布时目标选择与 test/qa 自动发布

发布页读真实目标，不依赖项目预设。自动勾选含准确授权说明，服务端拒绝生产、歧义和伪造目标；自动编排持久引用现有 Git/Release 动作，结果未知只核实原记录，不重复外部调用。平台完成但无业务验收显示 published。

> writes: `packages/god-workflow/{service,releases,auto-release}.mjs`, `packages/god-integrations/{git,flux}.mjs`, `packages/god-core/http.mjs`, `packages/god-ui/{requirements,delivery,release-targets,components}.jsx`, targeted tests
> anchors: AC-11/12, TC-13/14, D-014
> architecture: workflow 编排既有 GitChanges/Releases 并保存 ID 与 CAS；Flux adapter 核验远端事实，原 unknown 占用保持
> verify: fake Flux/Git 两仓库 test/qa、prod拒绝、歧义无写、幂等/重启/断线不重发、published不冒充completed
> review: 自动发布授权范围、环境/版本/目标绑定、重启未知与原 Git 操作

## P-004 集成、文档与安装

新旧交付完整路径回归，独立审查精确 diff；检查通过后资源限流串行打包、验证并更新本机应用。清理旧应用包无需重复询问，保留配置/状态及最新完整回滚。

> writes: docs/usage.md, design/intake evidence, scripts/test-app.mjs, focused/integration tests
> anchors: AC-01/03/05/06, TC-02～09，AC-09～12/TC-11～14 集成，D-014
> architecture: 同一原应用安装/回退与 Store，兼容旧字段；无提交/推送本工作区
> verify: syntax/types、受影响调用方、必要全套、signed artifact、installed readonly API 与桌面目录/Agent入口

## Integration And Final Verification

复用输入未变的 583356674752 验证；此后新逻辑先基线，再聚焦与整合。每次本机重验证前实际 guard 可用空间 ≥5GiB，串行、nice10、GOMAXPROCS2。最终核对用户原文，不把阶段 JSON 或平台 done 当业务验收。

## Handoff And Residual Risks

设计/计划独立审查已通过；原生 CUA 最后已 completion_summary 结束，用户在实际界面选了 youfi，原仓库限制报错，新增目录模式解决此问题。当前安装仍 583356674752；新裁定已实现，正在全量与打包验证。最近磁盘约7.5GiB，打包前须重查；最新完整回滚 `2026-11-06T08-54-17.771Z-biuxgl` 内64f570a1dda3。不得将父目录自身误当 Git 仓库，也不复制或清理原项目。

当前证据：完整 Node 892 项通过（/tmp/god-directory-full.log），随后目录/自动发布18项通过（/tmp/god-directory-final-focused.log）。独立代码审查的自动Git写前授权、整组检查快照先后两项Important均已修正并复核无新增Critical/Important；隔离副本三项定向变异（队列自动授权、整组检查前冻结、test/qa输入限制）由回归检测，原工作区源码未改写。尚待本轮应用打包、内置环境测试、安装与桌面入口确认。

最终补充：首个候选453ce5a15a7a通过内置环境177项后，验收发现同方案审查修复会错误关闭auto意图。新增先红后绿回归并修正，补上任务页真实auto进度；最终相关51项通过（/tmp/god-directory-review-final.log）。该候选已精确清理，当前正在重打最终候选，未把旧候选的验证冒充新候选。

恢复入口补充：独立审查发现 error=null 的 prepared 崩溃窗口缺 UI 继续入口，新增两项先红回归后修正。recover 仅标记 needs_inspection 与提示，不执行外部写；UI 对有原操作ID的未完成auto任务提供原操作继续。最终相关62项通过（/tmp/god-directory-prepared-final.log），独立复核无新增Critical/Important；中间候选6f60fa39a467已精确删除，当前重打的是包含恢复入口修正的最终候选。


交付完成（2026-11-06）：最终签名应用29c5db135012已安装，飞书健康检查通过，安装/回退日志 `/tmp/god-directory-install.log`。最终内置环境178项通过（`/tmp/god-directory-reviewed-test-app.log`），安装版本与dist manifest相同，HTTP实际app.js与最终产物字节相同。已对真实youfi目录只读核实：自身不是Git根，/directories/validate接受，项目设置revision未改；没有启动真实需求开发或真实服务发布。桌面已退出旧外壳并重新打开新版，本机已连接。用户正在操作需求页，因此停止页面切换，未在新版实点Finder选择窗口；native已编译/来源审查，目录与取消/过期选择逻辑由接口与受控回归覆盖。

最新完整回滚 `2026-11-06T09-56-51.773Z-ke1yVE` 保存583356674752及配置、状态；按用户“不用审批清理旧包”的持续授权，只删除更早备份中的64f570a1dda3应用包，保留目录中的配置/状态。最终磁盘约6.97GiB。没有提交或推送本工作区。当前无未解决Critical/Important，独立审查已复核所有修正。
