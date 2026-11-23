# Darwin 原生目标：首个只读切片

Darwin 自己记录目标、选择下一步、核验证据并报告结果。外部执行器只提供限定事实。本切片仅有一个结构化本机目标，不提供自然语言任务、通用 Agent、后台续跑或新增审批权限；不接管现有交付、自迭代、聊天或其他 Agent 会话。

## 验证某个项目的本机 Git HEAD

```sh
darwin agent verify-head --project my-project --commit <完整提交SHA>
darwin agent status <运行ID>
```

源码工作树试用时，把 `darwin` 替换为 `node bin/darwin.mjs`，必要时在两条命令末尾加 `--config /绝对路径/config.json`。目标必须是配置中已经存在的项目，且其目录本身是 Git 工作树根；`stateDir` 必须已经存在。无需启动网关、登录渠道或提供模型密钥。

Darwin 先记录目标与运行 ID，再观测 HEAD。匹配时验证本地对象确为提交并重新观测 HEAD；不匹配时诊断目标对象在不在本地，给出下一步但不会切换或拉取。检查期间 HEAD 变化、项目目录替换、证据缺失或动作未得到最终回执时，不确认成功。结果只描述**本次观测**的本地 Git HEAD，不意味着文件无改动、测试通过、远端已同步或上线。

运行 ID 先写到标准错误，最终 JSON 写到标准输出。运行返回码 `0` 为核实，`2` 为阻塞或未核实，`1` 为参数、配置或记录错误。结论、已观测证据和待检查动作记录在 `stateDir/agent-goals-v1` 的当前用户私有目录；不更改现有数据库，不自动清理或重放。进程中止后用 `status` 检查保留的状态和证据。是否另开一次检查由用户决定；查询结果不会继续旧动作，也不会查询现在的 HEAD。

## 后续候选的接入点

| 候选 | 可以怎样复用这条边界（本次未实现） |
| --- | --- |
| 未发生的历史 | 在决策旁记录未选路径、推迟理由及足以重开的新证据。 |
| 默契 | 把情境偏好作为选择输入，与动作授权分开。 |
| 离席 | 从运行回执交代已做、已证实、未知和下一步。 |
| 且慢 | 有重要反证或须由用户决定时停住，说明依据。 |
| 着落 | 保存依赖或暂停状态，让可信触发在已授权范围内继续，直到实证结果。 |
| 茶话 | 收集多个独立、只读的建议与分歧，再由 Darwin 汇总，不直接执行。 |
| 约定 | 由约清频率、条件和边界的时间触发创建或检查目标。 |

参考思路，不引入外部框架或依赖：[LangGraph 的运行检查点](https://docs.langchain.com/oss/python/langgraph/persistence)区分运行状态和长期记忆；[Codex 的 turn 实现](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs)以执行结果决定继续还是结束；[OpenAI Agents SDK 的人工批准](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/)将待批准状态绑定到可保存的运行，作为将来扩展参考。
