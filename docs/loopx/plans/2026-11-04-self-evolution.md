---
schema: loopx-plan/v1
source: .loopx/intake/2026-11-04-self-evolution/requirements.md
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

# god 自迭代实施记录

## Goal And Boundaries

执行用户已接受的[需求](../../../.loopx/intake/2026-11-04-self-evolution/requirements.md)、[概要](../design/2026-11-04-self-evolution/概要设计.md)和[详细合同](../design/2026-11-04-self-evolution/需求设计文档.md)。god 拥有机制，三个项目均可被改进；自动提交到专用分支并安装本机，不推送/合并/生产操作。普通会话、用户工作与 loopx docs-first 保持。

## P-001 可恢复的候选与执行闭环

实现可信证据采集、配置、候选去重、私聊入口、专用工作副本，复用 Store/Runs/Collaborations，验证自动发现到执行及独立审查。

> writes: `src/evolution*.mjs`, `src/config.mjs`, `src/store.mjs`, `src/gateway.mjs`, `src/collaborations.mjs`, `src/agents/*`, `src/usage.ts`, `test/evolution*.test.mjs`, `test/usage.test.mjs`
> anchors: AC-01, AC-02, AC-03, AC-05, TC-01, TC-02, TC-04, D-001, D-002, D-003, D-004, D-007, D-008, D-010
> architecture: Store CAS owns candidate state; Runs remains scheduler; Collaborations owns agent sessions; exact worktree cwd registration extends existing allowlist.
> verify: `node --test --test-concurrency=1 test/evolution*.test.mjs`; existing affected collaboration/config suites.
> review: candidate authorization, arbitrary cwd/command injection, unknown or duplicate native submission, user work preservation.

## P-002 提交、安装与自身更新

实现版本绑定的专用分支提交、独立 worker、文件指纹与健康核对、维护态、失败/未知回执；验证三类目标及跨进程场景。

> writes: `src/evolution*.mjs`, `src/runs.mjs`, `src/gateway.mjs`, `scripts/build-app.mjs`, `test/evolution*.test.mjs`, `test/integration/evolution*.mjs`
> anchors: AC-02, AC-03, AC-04, AC-05, TC-01, TC-02, TC-03, TC-04, TC-05, D-004, D-005, D-006, D-008, D-009
> architecture: existing installer owns app replacement/recovery; detached worker owns one install effect and external receipt; shared Runs maintenance barrier fences new starts.
> verify: focused real Git/worker/installation tests, `npm run check`, `npm test`, relevant integration tests.
> review: commit/build/install identity, restart interruption, maintenance fencing, rollback metadata and no unsafe replay.

## P-003 集成、文档与最终验收

补充显式配方示例与运维说明，构建应用并检查 worker 打包，核对原始验收与最终 diff，完成独立安全审查与必要修正。

> writes: `README.md`, `docs/evolution.md`, `config.example.json`, `examples/evolution*`, `docs/loopx/design/2026-11-04-self-evolution/*`, `docs/loopx/plans/2026-11-04-self-evolution.md`
> anchors: AC-01, AC-02, AC-03, AC-04, AC-05, TC-01, TC-02, TC-03, TC-04, TC-05, D-001, D-002, D-003, D-004, D-005, D-006, D-007, D-008, D-009, D-010
> architecture: documentation and recipe source remain in god; providers receive no new runtime. Existing install governance remains authoritative.
> verify: fresh focused/full checks and app build/test, links, exact final-diff independent review.
> review: security-sensitive integrated diff; fixture evidence must not be presented as live production or model validation.

## Integration And Final Verification

基线：2026-11-04 `npm run check` 通过，`npm test` 692/692 通过。用户既有未跟踪 exports/、ref/ 保留；本功能需求/概要为上一轮新增文件。Go 重任务只通过 agent-go 串行执行；本轮不在无需求时跑提供方业务全套。

测试需要失败证据；新逻辑如无先行失败，按 mutation-check 验证关键保护。最终执行独立只读审查并复验修正，不做未授权推送/合并或将本轮开发提交混同于未来系统自动提交能力。

## 最终验收证据（2026-11-04）

- `npm run check`：最终源码 JavaScript 语法与 TypeScript 通过。
- App 内置官方 Node v24.22.1：`node --test --test-concurrency=2 test/*.test.mjs`，736/736 通过，0 失败/取消/跳过；实际 evolution 命令执行器的过滤环境再次执行同一集合，退出码 0。相对原基线增加 44 项（含子场景）。
- `build:app`：退出码 0；`test:app`：退出码 0，验证搬迁、签名、完整包内容、生产依赖、已打包自迭代 worker、Claude/pi 与新增用量行为。应用 build 为 `12e141ef395f3c9971515b74e2ce1f8041ed6b5346cd6881f7bffe35f324a1bf`。
- 隔离的 `test/integration/app-install.test.mjs`：1/1 通过，真实安装器及失败恢复使用临时 HOME 和独立 LaunchAgent，未替换现有 god。安装器实现此后未变，复用该证据。
- 关键保护在独立副本进行 6 项手工 mutation 检查，全部被有效测试捕获；用量增量再做 2 项（晚到 usage gate、query-pipeline token 计算），2 killed、0 survived、0 invalid。未知值、身份归属、快照替换等有先行失败证据。
- 配方生成及 evolutionSettings 校验通过，目标 god/loopx/flux，默认 disabled；文档本地链接、围栏及 `git diff --check` 通过。
- 首次扩大到 App Node 时，8 个既有单元测试因夹具 shebang 中 Node 路径含空格而不能启动；修正两处夹具为临时无空格 symlink，完整集合已重新通过，没有弱化产品断言。

独立只读审查：review_evolution_design 的三个合同 Important 已修正复核；review_evolution_code 对集成实现逐项复审，随后对用量增量复核，发现晚到 Codex usage 被 active gate 丢弃，已修正并补回归；最终无剩余 Critical/Important。review_flux_git_init 对 `.gitignore` 和待入库文件检查无 Critical/Important。审查结论不能替代上述命令证据。

## Handoff And Residual Risks

P-001/P-002/P-003 已完成；用量规则按用户裁定只记账，不设 token 或费用额度门禁。实现入口为 `src/evolution.mjs`，用量为 `src/usage.ts`，操作说明见 `docs/evolution.md`。

上述实现验收结束时尚未提交、推送、安装或启用；用户随后明确要求提交、push 和本机安装。发布从提交后的干净工作副本构建，安装结果以实际安装器和健康检查为据；此前 dist 的 dirty=true 开发包不作为发布版本。用户原有 exports/、ref/ 保留。loopx 源码未修改；Flux 仅按授权初始化 Git 和忽略规则，尚无初始源码提交。

真实模型驱动、真实飞书及生产 god 自身更新没有演练。启用前需有目标 Git 基线、提交身份和核对过的 owner 安装配方；不是额外模型额度限制。运行记录沿用保留周期，非永久账单。工作副本、构建目录与安装备份需按实际使用清理。
