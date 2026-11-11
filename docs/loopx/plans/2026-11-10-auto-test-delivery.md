---
schema: loopx-plan/v1
source: ../design/2026-11-05-unified-workbench/概要设计.md#D-020
status: ready
slices:
  - id: P-001
    status: done
    depends: []
  - id: P-002
    status: done
    depends: [P-001]
  - id: P-003
    status: done
    depends: []
  - id: P-004
    status: in_progress
    depends: [P-002, P-003]
---
# 自动 test 合并、发布与真实验收

## Goal And Boundaries

落实用户[AC-24～29](../../../.loopx/intake/2026-11-05-unified-workbench/requirements.md)和[D-020](../design/2026-11-05-unified-workbench/概要设计.md#D-020)：一次明确授权后串联 test 合并、发布及真实业务验证。UI 自动准备准确目标/变更说明，修复字段间距。保留 D-018/D-019 与本工作区已验证的启动状态提示修复；不丢 exports/ref 和业务工作区，不自动合并 main、不强推、不把模拟发布当成真实业务验收。

当前本地有4个启动提示修改文件，已通过115相关检查，尚未安装；CSS标签间距已作独立小修。当前 CA 任务为 legacy verified/release，代码未提交，自动发布关闭，无 release 记录；这只作为兼容验收事实，不是对任意目标执行部署的授权。

## P-001 可恢复的 test Git 整合

在 GitChanges owner 内增加 test 合并/快进能力，保护已审查来源和远端 test 历史；提供独立步骤记录与严格 ref/快照/资源归属检查。分叉在新隔离区准备，原生 exec 验证前不推送 test。结果未知不自动重放；部分仓库成功仍保存。

> writes: `packages/god-integrations/git.mjs`, `packages/god-integrations/test-merge.mjs`, `test/workbench-test-merge.test.mjs`
> anchors: AC-25/26/28, TC-27/28/30, D-020
> architecture: GitChanges/现有 wb_releases 与 Runs 拥有本机和远端Git写入；TestMerge 是内部能力模块，不新增调度器；以本地bare远端核对并发/恢复
> verify: 新增Git整合测试、现有git/auto-release测试；先失败后修复，必要状态分支定向变异
> review: 对准确ref、普通push、快照、部分成功和未知操作做独立只读审查

## P-002 自动接续与真实验证门禁

复用 AutoRelease/Workflow/Releases/Acceptance。实现新授权、准确preview/confirm、旧任务自动补齐runner、分叉整合回exec验证，以及真正test部署/业务完成衔接。保留旧权限语义，正确处理暂停/重启/版本变化和在途效果。

> writes: `packages/god-workflow/auto-release.mjs`, `packages/god-workflow/test-delivery.mjs`, `packages/god-workflow/service.mjs`, `packages/god-workflow/loopx-prompt.mjs`, `packages/god-workflow/releases.mjs`, `packages/god-workflow/acceptance.mjs`, `packages/god-integrations/flux.mjs`, `packages/god-core/http.mjs`, `test/workbench-test-delivery.test.mjs`, `test/workbench-auto-release.test.mjs`
> anchors: AC-24～28, TC-26～30, D-020
> architecture: 唯一交付owner不变；准确Git、发布、验收记录是事实，AutoRelease只串联；不新建模型执行入口/重试循环
> verify: HTTP+真实bare Git+受控发布+真实HTTP业务断言纵向用例；错误/未知/重复确认/旧授权拒绝/旧任务补齐/原验证复用/暂停恢复
> review: 新授权与跨模块状态边界独立审查

## P-003 一次确认入口与表单间距

增加自动交付到 test 的入口、自动目标准备与说明、准确授权预览和进度。新选择明确test合并，旧已启用直接发布不被静默升级；目标歧义才需要选择。控件间距用现有样式统一，桌面/窄屏保持可读。

> writes: `packages/god-ui/delivery.jsx`, `packages/god-ui/release-targets.jsx`, `packages/god-ui/styles.css`, `packages/god-ui/requirements.jsx`, `packages/god-ui/test-delivery.jsx`, `packages/god-feishu/workbench-decisions.mjs`, `test/workbench-feishu-decisions.test.mjs`, `test/workbench-ui.test.mjs`, `test/workbench-test-delivery-ui.test.mjs`
> anchors: AC-24/25/29, TC-26/27/31, D-020
> architecture: 只调用D020已固定API并投影现有状态；不在UI复制调度/授权判断；与P002通过HTTP集成验证
> verify: 界面组件测试、build-ui与实际浏览器渲染检查；确认scope、旧授权、按钮条件、自动读取/说明和控件间距

## P-004 集成、打包与工作台更新

阅读原需求，对照最终合并/test发布/真实验收语义验证全部受影响调用方及全套。按实际输入复用既有构建证据，包含之前启动提示修改。新app更新保留运行与数据。当前真实任务如需外部操作，仅通过可审阅的准确目标授权；不宣称测试fixture即真实部署成功。

> writes: `scripts/test-app.mjs`, `docs/usage.md`, `docs/loopx/design/2026-11-05-unified-workbench/`, 当前计划及本任务dist产物
> anchors: AC-24～29, TC-26～31
> architecture: 使用原打包/安装/备份，不另建发布器；最终产品/数据状态仍从原服务核实
> verify: 全量Node/check、包内运行时、签名、桌面页面；独立whole-diff安全复核，实际环境结果单独记录
> review: 全部合并/外部授权/重启恢复风险的最终集成审查

## Integration And Final Verification

无有效新授权不得merge/push test；无完整整合验证不得发布；全部目标推送后才部署；无真实业务断言不得完成；已延期范围明确；来源身份/内容、unknown、原代码和旧权限行为保留。样式和启动文案改变不改变这些门禁。

## Handoff And Residual Risks

P-001～003 已集成。Git 副作用与授权边界由 review_display 独立只读审查；并发确认、未启动恢复、同树分叉拓扑、暂停最后写入窗口和精确确认回显的问题均已修复并复审，无未解决 Important。既有启动提示修改已保留。补充飞书设计确认范围文案，不改变 token、signature、CAS 或旧模式语义，不发送真实消息。

验证证据：

- 全量 Node 1245/1245 通过，退出 0：`/tmp/god-auto-test-full.log`。覆盖 P1 最后写入窗口、P2 早期意向和 P3 确认回显的最终状态；此后只增加飞书范围文案及两条回归。
- 飞书增量 7/7 通过，退出 0：`/tmp/god-feishu-test-scope-integrated.log`，新增用例在修改前失败。准确文案 diff 独立复审通过。
- 最终 JavaScript/TypeScript 检查及 `git diff --check` 通过：`/tmp/god-auto-test-check.log`。
- Firefox 实际渲染核对桌面表单间距、自动 test 入口和完整确认页，以及 390px 窄屏布局。使用本机模拟 API，无外部写入；预览窗口及服务器已关闭。
- 真实 bare Git 加受控平台/真实本机 HTTP 业务断言验证完整编排；这不代表真实 CA 环境已部署或验收。

P-004 应用包构建 `5eda4481a675` 已完成：后端和 UI 使用最终代码重新打包；原生源码及生产依赖锁未变，复用已验证原生程序和依赖。完整包内运行时/搬迁检查进行中，不因打包阶段改变重跑同一业务全套。

实际 CA 任务仍为 legacy verified/release、revision 78，无 active attempt，自动发布关闭，尚无 release 记录；没有提交、推送、合并或发布真实业务仓库。最初只核对字面 `test` 导致误判，现已根据项目约定及远端确认已有 `release/test`；使用该分支，不再要求用户选择新分支或迁移。实际环境交付仍通过准确目标授权。

Flux service inspect 只读实测 22.6 秒；原 15 秒读取预算会误超时，新 test 流程仅精查 test 候选，使用 60 秒有界读取，不新增重试。外部 test 分支和平台仍可能被他人操作，不能许诺跨系统原子性；未知效果保留原记录、不盲目重发。已发布后修复代码不复用旧发布记录自动开启下一轮。


2026-11-10 用户澄清后已查明实际 test 阶段为已有 release/test（youfi/AGENTS.md:159，实时远端SHA 39c0b698465c734e64e4b9db26499064aebce096）。此前“需要选新分支或迁移”的判断撤销。D-020 已在修改前修订精确 per-repo targetRef 合同；P1/P2/P3 对应增量重新进行中，禁止外部真实写入。

应用包 5eda4481a675 的搬迁/内置运行时478/478通过，但安装健康检查失败后已恢复69037d00e847。具体原因：配置的共享 Codex socket 符号链接指向已不存在的 /private/tmp/codex-daemon-501 目录，旧版 doctor 同样连接失败。daemon start 退出1，现有共享进程仍在，不重启/杀死活跃会话，不弱化安装检查。备份为 ~/.local/state/god-app-backups/2026-11-10T04-15-17.042Z-ndhKJ7；新代码尚未安装成功。


既有阶段分支修正已集成并分段独立复审通过，无 Critical/Important：P1 patch SHA1795f53c44180078b3d98929820efb3bf704db802b607e92e88ccf45203b6e26；UI SHA f1fd27db318dab77a5385ea986de3941694c6135567bc827513492dca239c53b，附样式复用小补丁8c44d747fce6545e072faae6e0068f199cb952f07cbde4a26a1cb77cbd8eb063；P2 SHA4596afe9db168cc6c414b0d876fbba846fc99a254c517c9727c211eb844d7da4。P1每repo ref+detached、UI缺候选拒绝/完整选择、P2新hash与旧fixed边界均已覆盖新回归；根最终全量进行中，日志 /tmp/god-existing-test-final-full.log。

只读复核当前真实任务已进入补齐 test 验收脚本：revision80、develop/blocked，error“所选 Agent 当前不可用，原任务已保留”，自动发布仍关闭且release数0。未手工回退该任务状态，也未自动重复提交该操作；阻塞原因仍是共享 Codex socket 消失。源HEAD已由并行工作推进至cd9bb47（daemon启动修正），本任务保留该改动，未替代提交或推送。


最终源验证：`/tmp/god-existing-test-final-full.log` 在系统 Node26.8.2 下1270/1271通过、退出1；唯一失败为未修改的 test/workitems.test.mjs:448（1秒等待writer PID超时），该文件单独复验77/78，同样失败。src/workitems、GitHub/source-cli、Runs及对应测试无本次diff。应用自带 Node24 对该准确用例单独复验1/1通过、退出0（/tmp/god-existing-test-writer-runtime.log），不因此声称系统Node26全量通过。无遗留writer进程。最终syntax/TypeScript检查通过、退出0（/tmp/god-existing-test-final-check.log）。未降低断言、未扩展无关修复。


最终应用包：`dist/God Gateway.app`，构建 bd39420d08da。codesign 验证及包内搬迁/内置运行时/生产依赖/子进程全套498/498通过、退出0（/tmp/god-existing-test-final-app.log）；源语法/类型检查通过。最终UI仍复用已视觉验证的控件与间距，新增分支选项复用test-target-group/test-target-choice防止窄屏溢出。最终diff检查通过，独立审查无未解决重要问题。

安装尚未完成：当前安装仍69037d00e847；不在共享socket条件未恢复时重试安装。已向用户明确询问保留包等待其他会话结束，或授权重启共享Codex daemon后再安装；重启会影响当前及共享会话，未擅自执行。最新只读文件核对socket仍缺失。业务代码没有由本次操作提交、推送、合并、部署或发飞书消息。God代码改动保持未提交；exports/ref及并行cd9bb47改动保留。P-004剩余仅连接恢复后的安装与实际运行核验，不能将包内fixture通过声明为实际CA交付完成。
