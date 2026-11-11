---
schema: loopx-plan/v1
source: ../design/2026-11-11-darwin-rename/概要设计.md
status: complete
slices:
  - id: P-001
    status: done
    depends: []
  - id: P-002
    status: done
    depends: [P-001]
---
# Darwin 更名与本机迁移

## Goal And Boundaries

按当前用户明确授权完成产品、命令、安装/数据与工程路径迁移。保留未提交修改、会话和既有 unknown 记录。设计规则见来源 D-001/D-002。

## P-001 名称、入口与可回退安装

界面和文案使用 Darwin（达尔文），新命令/应用产物可构建；旧安装可核验后迁移，失败恢复旧状态。

> writes: src/service.mjs、bin、scripts、packages/god-desktop、packages/god-ui、名称文案、测试与文档
> anchors: D-001、D-002；Darwin 产品和命令
> architecture: 复用 Service/installApp 唯一后台及回退，不改历史业务状态格式
> verify: 聚焦测试、npm run check、npm run build:app、npm run test:app；迁移边界独立审查
> review: 安装所有权、回退、旧数据与命令兼容

## P-002 本机迁移和验收

目标工程目录不存在才 rename；旧路径链接保护历史引用。安装 Darwin.app，原配置和数据库继续可用，Darwin CLI status/doctor 与桌面验证通过。

> writes: 已授权本机 project/god→project/darwin、应用/数据目录、命令链接和服务描述
> anchors: D-001、D-002；完整本机更名
> architecture: 停止旧服务后迁移，复用现有安装与健康验证、保留备份
> verify: 原工作区文件哈希、darwin status/doctor、原历史记录数量及 unknown、应用标题
> review: 依赖 P-001 审查与安装验证

## Integration And Final Verification

目录、命令、应用名称一致；未提交文件保留；旧任务及登录状态保留；无重复服务。复用等价构建证据，目录移动本身不重编译。

## Handoff And Residual Risks

初始运行 PID 31474，active=0 queued=0 unknown=1，飞书 connected。本次禁止清空状态、提交或推送。原开发目录 /Users/zhangyukun/project/god，安装 /Users/zhangyukun/Applications/God Gateway.app，数据 /Users/zhangyukun/Library/Application Support/god；业务状态目录仍为 /Users/zhangyukun/.local/state/feishu-codex-gateway。


## 完成证据（2026-11-11）

- 新工程 `/Users/zhangyukun/project/darwin`，原路径为兼容 symlink。移动前后 inode 和 298 项文件哈希一致；源配置的项目路径随后按授权更新。未提交、推送或修改远端。
- 已安装 `/Users/zhangyukun/Applications/Darwin.app`，数据 `/Users/zhangyukun/Library/Application Support/darwin`，主命令 darwin/.darwin，旧 god/.god 指向同一新程序。桌面实际窗口为“Darwin · 研发工作台”。
- 已安装构建 `225f58c9ed40`，PID 96464，ready=true、飞书 connected，Codex/Claude/pi 均 available。113 条运行、2 条 Pi 会话、3 条 Claude 会话、1 条交付、24 条尝试、2 条快照、1 项既有 unknown 与迁移前一致；无 active/queued。
- 全量测试 1376 项：1373 项通过，3 处旧文件名/URI断言更新后相关 70 项复查通过。应用测试 549 项：548 项通过，打包回执路径遗漏修复后定向应用搬迁/完整性与 64 项 Loopx 测试通过，复用未受影响范围。安装器最终 11 项检查通过，覆盖真实 launchctl 回退、项目/数据 alias 失败、scope 校验及 foreign 路径拒绝。语法/TypeScript 与 diff 检查通过。
- 独立审查确认的旧源码入口、数据和工程回退顺序等 Important 均修复并复核。首次真实迁移被 Store.scope 正确拦截，已恢复原状态；补充精确 scope 迁移后第二次成功。Store 启动安全校验未放宽。该改动仅安装脚本，复用已有应用构建证据。
- 安装备份 `/Users/zhangyukun/.local/state/god-app-backups/2026-11-11T11-49-58.397Z-LMo96N`；工程差异、配置和完整性记录 `/Users/zhangyukun/.local/state/darwin-rename-20261111`。旧路径兼容链接需保留，历史项目 ID god 和内部协议不重写。
