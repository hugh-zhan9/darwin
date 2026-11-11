---
schema: loopx-plan/v1
source: docs/loopx/design/2026-11-05-unified-workbench/概要设计.md
status: complete
slices:
  - id: P-001
    status: done
    depends: []
  - id: P-002
    status: done
    depends: []
  - id: P-003
    status: done
    depends: [P-001, P-002]
---
# 发布分支重新确认与进度页面

## Goal And Boundaries
依据用户本轮“嗯，另外页面上的效果也改造一下”和D-024：改用已存在test，服务保持，复用原3bac61cb来源回执；进度替代工具日志。保留此前全部脏工作，不提交God，不直接改任务数据库，不重建分支或重复Git效果，不弱化真实业务验收。

## P-001 安全重新确认原目标分支
根代理负责。旧ref消失且仅来源已推送时可预览/确认新既有ref；原记录保持不变；当前/原版本及来源回执不符拒绝；重复确认只一次。
> writes: packages/god-workflow/test-delivery.mjs, packages/god-workflow/auto-release.mjs, packages/god-workflow/service.mjs, packages/god-core/http.mjs, test/workbench-test-delivery.test.mjs
> anchors: D-024 分支变更与来源复用
> architecture: TestDelivery/AutoRelease/WorkflowStore现有所有权与CAS；新授权仅引用原完成来源，后续副作用仍由原模块执行
> verify: node --test test/workbench-test-delivery.test.mjs；retarget正常、旧ref仍在、source/newhead漂移、并发/幂等/后续已开始拒绝；必要Git合同回归
> review: 独立复核授权变更和已完成效果复用，不接受直接更改旧回执

## P-002 面向用户的进度与操作页面
progress_ui叶子负责。默认显示真实已完成、当前卡点和下一步；命令/会话折叠，沿用版本中性显示，分支变更保持准确预览确认。
> writes: packages/god-ui/delivery.jsx, packages/god-ui/test-delivery.jsx, packages/god-ui/styles.css, 新进度组件及独立UI测试
> anchors: D-024 进度呈现与既有明确确认
> architecture: React展示层消费现有delivery/artifacts/releases，使用既有API与Dialog；无虚构进度/新状态存储
> verify: 组件渲染/交互测试覆盖原始命令折叠、错误/历史区别、准确分支确认与等待/完成状态

## P-003 集成、安装和真实接续
根代理集成双方文件后验证，检查权限边界和UI接口，打包安装；配对API执行用户已批准的test分支预览确认，核对原来源提交不重复并保持自动test授权。跟踪真实流程到明确结果，区分恢复推进与业务已验收。
> writes: 既有设计与此执行记录，安装产物，必要集成测试
> anchors: D-024 整体验收
> architecture: 复用现有安装/健康检查、原任务及Git/发布操作，不另造运行状态
> verify: 相关回归、JS/TS、签名/安装健康、已安装API真实目标与来源回执；可用时实际页面视觉核验

## Integration And Final Verification
尚未实施完成。UI与后端通过上述预览数据合同集成，根代理最终核对用户原要求及实际副作用。已有运行/排队任务保留且不盲目重发。

## Handoff And Residual Risks
并行UI仅改其负责文件；后端由根代理修改。平台/远端并发变化继续沿用明确未知状态与核实，不能声称真实验收已通过。

实现与集成证据：backend baseline38/38、UI baseline56/56；新分支恢复回归先红后绿，集成71/71；后端2项与UI2项隔离变异被检出并清理。独立设计及实现复审无未解决重要问题。全量1324/1325，唯一未改service.test的lsof时限失败，准确用例单独复验1/1通过；未修改相关实现或放宽测试。JS/TS与diff检查通过。浏览器host不可用，尚无视觉验收。待安装并执行真实已批准分支确认。

安装与真实接续已核实：构建e30708f4bf0fd04b44354c9ac0028dddd5a07740963c955c10e1507b671701d9，备份~/.local/state/god-app-backups/2026-11-10T14-24-02.763Z-d9hhFn，PID93628、飞书连接正常。实际HTTP200包含进度摘要/折叠详情/中性版本提示/分支确认组件。浏览器host不可用；精确原生应用路径调用亦超时，无视觉验收声明。

真实分支预览965423b7-5e50-4249-b3b1-5da520d5baf6确认旧release/test→test，head0d40ddf8fa930c986437e1a328bb38030a695327，原来源3bac61cb0842b51355488ec320f61a104cdf613f，corporate-action/tx-youfi-test-sg保持。标准test_branch_confirm已返回确认回执，requestKey2a8793c7-34a5-4039-b7f1-477f07f9ebcd，revision128。原sourceGit c67429cb-4690-424a-be57-2262cdfc5a14仍revision8，原始数据规范化hash逐字未变，没有来源重提/重推。原自动流程已创建整合记录2a110d11-fac5-4805-9e5c-8edeedc53705：test非快进，9处冲突在独立detached工作区保留。交付revision134 develop/running，auto status integration_review，targetRef refs/heads/test，仍原session01a1c3f2-1ffd-73c2-9e62-137913512f36，总16不变。

本计划完成的是分支重新确认、页面改造、安装和恢复自动推进。CA当前合并后修复/核对由原控制器继续，尚未平台发布或真实业务验收通过，不能把本计划完成当成CA交付完成。
