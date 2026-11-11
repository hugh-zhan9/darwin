# 自迭代

god 可以复盘本人在可写会话中完成的任务，为 god、loopx 或 Flux 形成有证据的改进，自动执行、验证、独立审查、提交和安装本机更新。

## 配置与启用

默认关闭，保护现有安装。需要不同的 Codex/Claude 分别执行和审查；目标须在 `projects` 中，具有 Git 提交基线和提交身份。Flux 的空 Git 仓库需先建立经过检查的源码基线。

生成本机配方草稿，不会写配置或安装：

```sh
node examples/evolution-config.mjs /absolute/path/to/project > /tmp/god-evolution-config.json
```

将项目条目及 `evolution` 合并到当前安装的 `config.json`，保留原身份、其他项目与凭据。核对实际 CLI、npm prefix、skill 目录和安装配方后启用 `evolution.enabled`，按现有方式重启 god。应用配置通常在 `~/Library/Application Support/darwin/config.json`。

示例假设同一父目录下有三个仓库、god 已安装为 macOS 应用、loopx 使用 npm prefix/bin 布局。自定义宿主 home、Flux 路径和其他布局须修改配方。未知/定制的源文件单元会被拒绝，不自动接管覆盖。扩展新 CLI 或输出布局时，也需补齐完整安装映射。

## 飞书入口

仅本人私聊可用，无需绑定开发会话：

```text
/evolve                         最近改进
/evolve status 编号             来源、提交、安装与错误
/evolve run flux 改进要求        明确发起指定项目改进
/evolve pause                   暂停后续候选和阶段
/evolve resume                  重新核对并继续排程
/evolve recover 编号            只读核实原运行/安装，不重放
/evolve retry 编号              对已核实结束的失败任务新建尝试
/evolve release 编号            安装进程组退出后解除聊天维护，更新结果仍未知
```

自动复盘仅采集有持久化本人输入的可写聊天任务。其他群成员、只读问答、定时任务、交接与自迭代自身不会触发自动写任务。一次复盘最多一项候选，按目标/key 去重；默认冷却一小时，最多 20 个未完成候选，没有明确经验时允许无改进。

配置撤销阻止旧候选发起新写阶段。暂停不会强杀安装进程。已交接且结果未知时，先核实进程；`release` 不执行旧配方、不宣称新版本健康，只在执行方结束后恢复普通聊天。未知更新仍阻止后续自动更新。

## 配方

命令是固定 argv 数组，不经过 shell。支持 `{workspace}`、`{project}`、`{commit}`、`{release}`、`{home}`。构建/安装阶段的 workspace 是审核提交的新工作副本，不是 agent 修改过的目录。命令不继承飞书或模型 API 密钥；Go 构建测试须使用 agent-go。

| 字段 | 合同 |
| --- | --- |
| setup | 准备依赖；建议 npm ci --ignore-scripts，避免提前安装 |
| verify | 至少一条固定检查，由框架真实执行 |
| prepare | 审查并提交后从干净目录构建，先重新 setup/verify |
| install | owner 安装配方；或 `[["god:copy"]]` 原子替换普通文件单元 |
| health | 至少一条安装后检查 |
| rollback | 明确配置才执行一次；文件安装可用 `[["god:restore"]]` |
| files | `{from,to,inputs?}` 完整单元；from 相对构建目录，to 绝对路径，inputs 默认 from |
| files[].block | loopx 托管块 ID；只核对 AGENTS.md/CLAUDE.md 的规则块，保留个人内容 |
| sourceOnly | 仅不安装的文档、示例、测试前缀，不能跳过 src 等功能代码 |

目录核对完整文件清单、权限和残留文件。god 还按现有 builder 算法重算运行代码、锁文件与启动器的 build 哈希；单独替换 build.json 不算成功。loopx 必须通过自身治理安装器更新 skill/working agreement，内置复制拒绝托管块。

内置复制在目标同级保留 `.名称.god-evolution-编号-序号.new|old` 暂存/备份。恢复不覆盖安装后被用户改过的内容；执行后仍需健康核对。owner 的任意安装程序仍必须遵守提供方的原子更新与定制保护合同，argv 配方不是安全沙箱。

## 版本与恢复

改进提交到独立 `god-evolution/<id>` 分支；原项目 HEAD、索引与用户工作保持原样，不自动合并、推送或发布。后续改进沿用已安装提交，主线分叉会暂停自动整合。构建另外创建干净 detached worktree，重装固定依赖并重跑检查。

运行记录区分已提交和已安装；后续普通任务记录当时的 `installedToolVersions`，不将它冒充模型已加载某个 skill。效果仍由回归场景与后续反馈验证。

god 等活动和排队任务结束后进入维护态，交给独立进程组的 installer；新网关继承维护态。请求、PID 和回执放在 stateDir 同级的 `.<state目录名>-evolution-releases/`，不随安装器回滚状态目录。

重启和断线不重发未知操作。recover 必须核实原 agent 或整个命令进程组结束，包含仍存活的命令后代；缺少证明保持 unknown。配方撤销后仍可在安装进程退出后明确 release，恢复聊天而不误报更新成功。

工作副本、构建目录与旧安装备份不会自动删除，应按版本和在用来源核对后清理。模型用量仅记账，不配置 token 或费用上限；运行超时、并发和队列保护仍有效。磁盘按实际占用管理。临时 Git、脚本化 agent 与真实 worker 测试不等同于真实模型、飞书或生产操作验收。

## 用量记录

`/evolve status 编号` 按阶段显示原生用量，重复通知替换同一快照，不重复累计。Codex 的会话累计 token 与 Claude 的本轮主循环 token 分开记录；Claude 还记录包含子代理等 query-pipeline 调用的会话累计统计及后端费用估算。恢复会话可能含旧历史，不能跨运行相加。未知字段明确显示“未知”，不按零或免费处理；费用估算不是账单。数据沿用运行记录的保留周期，过期后不提供永久累计账本。其他未提供用量的后端保持未知。
