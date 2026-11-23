# Darwin 本机交互 Agent

Darwin 接受自然语言目标，保存自己的会话与步骤，向 pi 的现有模型请求一个结构化的下一步。模型不直接运行工具，Darwin 检查并执行允许的动作，把真实观察结果交还给模型，再决定下一步。旧的交付、渠道、会话和 `darwin agent verify-head` 不变。

## 从源码运行

```sh
node bin/darwin.mjs agent chat --project demo --config /绝对路径/config.json
node bin/darwin.mjs agent chat --project demo --resume <会话ID> --config /绝对路径/config.json
node bin/darwin.mjs agent chat --project demo --status <会话ID> --config /绝对路径/config.json
```

`projects.demo` 指向 Git 工作树根，`stateDir` 需存在且不能位于该项目内。使用 pi 已选的默认模型，或在 Darwin 配置填写 `piProvider`、`piModel`。不需要飞书配置、运行中的 Darwin 服务或新增 SDK。现有已安装命令尚未更新时须从源码入口运行。

每次新开或续接会话都会询问是否向选定模型服务发送问题、近期会话摘要和为完成目标而读取的项目内容。不希望发送的项目不要选用；这里只过滤隐私路径和明显密钥文件名，不是内容级秘密扫描。不会读取 pi 扩展、技能、项目上下文或给模型原生命令工具。模型如果选错格式或请求未开放动作，不能执行该动作。工具结果和模型报告不是授权。

## 能力和边界

- 默认只读。支持列出、字面搜索、分段读取已跟踪的普通文本文件。隐藏目录、符号链接、硬链接及典型密钥路径不开放。输入、单文件大小、搜索量、步数、会话长度、模型等待均有上限。
- 在配置中明确选择一个独立的 Git linked worktree，并加 `--write-worktree`，才能编辑其中已有的已跟踪文本。每次显示原文、替换、行号和当前摘要，需要终端输入 `yes`；确认后旧字节有变化即拒绝。仅改所选工作树，不创建文件、不改索引、不提交、不推送、不发布。请使用自己准备的可丢弃工作树，不与其他进程同时修改。
- 检查工具只会用固定的 Node 语法解析检查 `.mjs` 或 `.cjs` 的确切字节，不执行项目代码。这个证据只证明指定文件、摘要和验证方式，不证明功能、测试或整体目标成功。没有通用命令、项目测试运行、外部工具和网络访问动作；模型传输本身由已配置的提供方承担。
- `/status` 看最近记录，`/quit` 结束，Ctrl-C 取消。正常关闭可按同一 ID 接着聊，复用有限的最近摘要，而不重做工具动作；不等于自动恢复停在半途中或启动后台任务。进程异常退出或未核实写入时不会抢锁、接管或重复写；先用命令行 `--status ID` 只读查看证据并人工核对，必要时另开新会话。会话私有记录不会存工具返回的完整源码，但会保存用户输入、模型答复和精简凭据，请勿把敏感内容写入会话。
- 本版不是七项候选能力的交付。目标级验收、项目测试、后台继续、委托协作、定时触发等仍须另行设计实现。

本地验证：`node --test test/darwin-chat.test.mjs test/agent-goal.test.mjs`；`node --test test/integration/darwin-chat-pi.test.mjs` 使用真实锁版本 pi SDK 和只在本机的合成模型服务，不使用个人账户。

## Agent 管理：限定的只读子代理

运行时加 `--allow-worker`，Darwin 可以为当前对话派一个独立的只读子任务，例如「让一个子代理先查数据格式，我想同时了解调用入口，最后给我它的原始答复」。父 Agent 可以创建、查看状态、停止、对已停止或结束的任务追问、收取准确派发版本的答复。状态查询不冒充结果；只有收取时返回对应版本的答复和步骤。子代理使用同配置模型的独立上下文，不继承父对话原文，只能查看当前项目允许的文件或执行同一个固定语法检查。不会写文件、接入终端或再生成代理。模型选择的任务和读取内容适用上面的发送确认。

默认不开；每会话最多一个子代理，含初次最多三次派发，每次最多四步、30 秒。父会话退出即请求取消，迟到答复不会更改已停止回执；若进程异常退出，只能查看已落盘记录，不接管或重派。此功能不是「茶话」的多视角讨论，也不接入 Herdr 或任意外部活动 Agent。设计参考 [Herdr 的 agents-run-agents](https://github.com/herdrdev/herdr-core/blob/master/README.md#agents-run-agents) 和 [Agent automation](https://herdr.dev/tui/docs/agent-automation/)，不引入依赖。
