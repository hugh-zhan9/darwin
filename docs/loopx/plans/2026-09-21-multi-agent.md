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
---

# TypeScript 传输与双 Agent

## Goal And Boundaries

按[原始需求](../../../.loopx/intake/2026-09-20-feishu-codex/requirements.md) AC-21～AC-24 完成用户四项要求。持续工作跨传输、后端和路由阶段，需要本计划保存中断恢复进度。[概要](../design/2026-09-20-feishu-codex/概要设计.md#D-014)保留授权和数据边界。现有 AC-01～AC-20 为保护合同，不因抽象而减少权限、共享任务、只读或失败行为。Q1/Q2已由最新裁定解决：本人私聊切换、独立上下文、群保持Codex；详见D-015/D-016。

## P-001 飞书迁移 TypeScript

所有现有传输功能由 Node 调用 TypeScript 模块完成，生产不启动 Python，消息、话题、图片、卡片、回执与失败合同通过等价测试。保留许可证及迁移来源说明。现有 JS 入口保持可用。

> writes: src/feishu.mjs, src/feishu/, src/config.mjs, package.json, package-lock.json, tsconfig.json, test/feishu.test.mjs, test/transport.test.mjs, test/fixtures/, scripts/check.mjs, README.md, docs/loopx/design/2026-09-20-feishu-codex/需求设计文档.md
> anchors: AC-21, TC-25, D-014；保护 AC-03～AC-20 中传输行为
> architecture: 复用 messenger 与原目标队列；传输拥有 SDK 与图片解码，Gateway 拥有权限和去重；无数据库迁移；用原 Python fixture 与真实 Node SDK HTTP 构造验证等价
> verify: npm test; npm run check; npm run test:integration; 迁移前 Python 对照仅用于开发
> review: 图片解码、事件身份/话题标识、卡片、失败不重发、关闭中请求及旧功能兼容

## P-002 Agent 抽象和 Codex 实现

将 Codex 协议、事件和权限映射归入适配器；网关只使用会话/执行/交互的统一合同。现有全部 Codex 场景回归。按D-015/D-016精确合同实施数据绑定。

> writes: src/, test/, docs/, README.md, .loopx/intake/2026-09-20-feishu-codex/requirements.md
> anchors: AC-22, TC-26, D-015, D-016；保护 AC-01～AC-20
> architecture: 原 RPC 和 Store 扩展；后端原生状态归适配器，路由唯一性归 Store；禁止并列状态源或跨后端审批
> verify: npm test; npm run check; npm run test:integration
> review: 数据迁移、只读执行与单次审批、Codex 实时共享兼容

## P-003 Claude 第二实现

使用官方 TypeScript Agent SDK 和本机 Claude 可执行程序，按 D-015 私聊独立会话范围实现会话执行与交互。不得通过复制对话宣称共享活动任务。只读群场景保持Codex；Claude私聊受控工具与单次审批按D-015实施。

> writes: src/agents/, src/config.mjs, src/cli.mjs, test/, package.json, package-lock.json, docs/, README.md, config.example.json
> anchors: AC-23, TC-27, D-015
> architecture: Claude 适配器拥有 SDK 与会话执行；复用通用事件、审批和受限项目查询；后端故障不污染其他会话
> verify: 实际 SDK + 本地模拟模型集成；恢复/中断/审批/只读/图片/故障测试；npm test; npm run check
> review: 工具权限不能被 SDK 默认配置绕过，停止和恢复不得重发未知任务

## P-004 /cc 与最终集成

按D-015/D-016实现私聊命令、帮助和重启恢复；校验不同后端及同群话题隔离。

> writes: src/gateway.mjs, src/store.mjs, test/, docs/, README.md, .loopx/intake/2026-09-20-feishu-codex/requirements.md
> anchors: AC-24, TC-28, D-015, D-016
> architecture: 命令和授权归网关，持久化选择与绑定归 Store；使用原每目标队列和数据库唯一约束；无自动跨 agent 复制上下文
> verify: npm test; npm run check; npm run test:integration; 精确最终差异审查
> review: 切换活动任务、陈旧审批、原会话身份及持久化迁移

## Integration And Final Verification

全部需求原文与受保护场景逐项核对。基线见需求文档，既有集成失败须单列。最终验证以新命令输出为据，源码快照用于无 Git 目录中的精确差异。真实飞书消息/部署未获本次授权，不以模拟测试宣称已上线。

## Handoff And Residual Risks

独立设计/计划审查：2026-09-21 `/root/review_transport_plan` 只读审查 P-001、D-014 与原需求/代码，未发现 Critical/Important，可实施；提醒保持 channel UA、SDK事件形状、图片完整解码/CRC/动画拒绝、SDK无隐含发送重试、关闭中请求拒绝。P-002～P-004 待缺失裁定后审。Q1/Q2 是具体产品决策，非例行审批。恢复时检查当前文件和已记录测试，勿覆盖其他变更。

基线补充：shared-codex 集成单独重跑 1/1 通过（约 7 秒），首次回执断言失败为本轮修改前偶发；最终仍需全量验证，不据重跑结果删除原失败记录。


### P-001 最终证据与恢复点

2026-09-21：90/90 Node 单元、2/2真实Codex集成、JavaScript语法和TypeScript类型检查通过；文档链接/D锚点检查通过。独立审查 `/root/review_transport_plan` 的非法AppID假启动与行内代码分片发现均修复；该审查者独立运行5项受影响回归并复审，无剩余实质发现。修改前后 Gateway、Store、RPC、readonly 和 CLI 字节一致，配置仅移除 pythonBin 运行校验。生产启动不再运行Python；旧源码保留迁移对照并在README明确，终端集成测试仍用Python PTY驱动。

整体尚未完成：Q1 `/cc`切换语义、Q2 Claude活动终端共享要求仍无明确答案，P-002～P-004暂停其依赖部分；没有对用户未回答的选项作默认裁定。下一轮先处理回答并补齐 D-015 / TC-28，再审查受影响设计和实现。未重启服务、未触碰真实状态库/凭据、未发送飞书消息。测试日志在 `/tmp/god-multi-agent-unit.log` 与 `/tmp/god-multi-agent-integration.log`；源码快照路径见原始需求。


### 最新恢复点：用户裁定已收到

Q1/Q2已解决，历史阻塞描述保留作过程记录。D-015/D-016已在实现前补全；P-002～P-004待本次独立风险审查后执行。当前基线90/90单元通过，P-001证据仍有效。

P-002～P-004 独立设计复审完成：无阻断裁定；落实旧事件隔离、共享队列、未知进程状态、后端故障隔离与真实SDK权限验证后进行最终审查。


### 最终交付与证据（2026-09-21）

P-001～P-004均完成，用户最新私聊权限与独立上下文裁定已实现。以原始AC-01～AC-24核对，原Codex共享终端、只读群问答、图片、审批、去重及话题行为保留。

- `npm test`：105/105通过，退出码0；日志 `/tmp/god-final-unit.log`。
- `npm run check`：全部JS语法、TS类型通过，退出码0。
- `npm run test:integration`：3/3通过，退出码0；真实Claude SDK本地Messages fixture与原两项真实Codex后端/CLI测试；日志 `/tmp/god-final-integration.log`。
- CLI `--help`、`--version`均退出码0；README、计划、两份设计文档本地链接验证通过。
- 独立最终审查 `/root/review_transport_plan`：三项发现均修复——启动超时仍可停止、Codex初始化失败关闭连接、失败中断不伪报interrupted。独立复审7项受影响回归和1项真实Claude集成通过，无剩余Critical/Important。

集成时序记录：一次共享Codex测试在立即提交后立即death遇到后端状态尚未一致而安全拒绝解绑；单独重跑通过。测试现显式等待旧轮持久视图及目标活动轮可见，再执行既有断言，未改变运行时停止保护。最终全集成通过。此前修改前的回执数量偶发失败仍保留历史记录，不记为持续失败。

生产运行已不依赖Python；旧Python源码与PTY测试驱动仍保留对照用途。Claude当前只管理本网关的独立私聊会话，不能接管外部活动终端，也不提供实时steer。工具均单次授权，Bash强制沙箱。新增agent通过Agent合同及CLI注册接入，群固定Codex规则不变。

未提交Git、未部署/重启服务、未访问真实状态库或发送飞书测试消息。上线后实际飞书长连接、卡片和图片显示仍需验收；升级须停旧程序并备份stateDir，回滚不能让旧程序直接读取新路由。


### 2026-09-21 多 Agent 部署更新（用户授权“重新部署一下”）

部署前确认旧网关PID63374、共享后端PID89041均已退出，旧socket无人监听；完整备份配置/SQLite后清理对应残留锁和socket，恢复Codex共享后端并启动新版网关。当前网关PID48550，共享后端入口PID48420。飞书认证及机器人身份校验通过，网关存在持续HTTPS长连接；Claude本机已登录。2条原会话均已在原项目恢复为idle，2个群绑定、2条只读来源、68条消息记录及旧metadata逐项摘要一致，config.json和.env字节未变。生产网关没有Python子进程。

备份：`.state/gateway-before-multi-agent-20260921T035134Z.sqlite`及同名前缀`.config.json`，权限0600；部署记录：`.state/restart-multi-agent.json`。依赖检查、JS/TS检查、Codex协议检查均通过。未发送飞书测试消息或发起模型任务；实际`/cc`交互、图片与卡片显示仍待用户端验收。上文多Agent“尚未部署”的陈述为本次部署前状态。
