# 自迭代与交付自进化

本页前半部分说明旧版 `/evolve` 和 `evolution` 配方。普通交付及小黑屋发现软件问题的配置见[交付自进化](#交付自进化)。两项能力分别启用和授权。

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

## 交付自进化

在配对工作台打开普通交付或小黑屋，进入「交付问题记录」。首次出现可核实的失败就会留下步骤、预期、实际和证据引用。默认 `deliveryEvolution.enabled` 为 `false`，观察、归因摘要外发、修复、推送和指定实例升级分别配置。已有 `evolution.enabled`、`/evolve run` 和本机安装配方不会授权交付写入。业务缺陷由原验收分流，只有明确授权的 `test` 或 `qa` 目标可以接收业务修复，生产不在范围内。

### 先启用观察，再授权工具修复

1. 使用当前部署的配置文件，保持 `appId`、`ownerOpenId`、`botOpenId` 和 `stateDir` 对应原实例。`projects` 中须已有交付来源 `sourceProject` 和工具代码所属 `project`，二者可以相同。`ownerOpenId`、项目路径、目标和动作范围共同绑定权限。变更 owner、替换仓库或更改范围后，要重新审核授权；同名仓库不能继承旧绑定。
2. 将下例保存为 `target.json`，替换示例路径、项目键和目标标识。`repositoryRoot` 是权威 Git 根目录。`allowedPaths` 仅列必要的仓库内相对路径。`attributionOrigin` 可省略，此时只配置本地观察。

   ```json
   {
     "sourceProject": "work",
     "project": "tools",
     "targetId": "helper",
     "type": "plugin",
     "repositoryRoot": "/absolute/path/to/tools",
     "allowedPaths": ["helper.cjs"],
     "attributionOrigin": "http://127.0.0.1:8042"
   }
   ```

3. 在同版本源码目录使用 Node 24 或更新版本，将 `CONFIG` 设为当前部署配置文件的绝对路径。将生成的 `deliveryEvolution` 字段按需合并到部署配置，保留此前独立的目标。脚本读取本地输入并打印草稿，默认无写入权限。`repositoryDigest` 由规范化工作树根、Git common dir 和该目录的文件系统身份计算。更换 checkout、搬迁或重建 Git 仓库后，用目标宿主重新生成。

   ```sh
   node examples/delivery-evolution-config.mjs target "$CONFIG" target.json
   ```

4. 核对 `observeProjects` 后设置 `deliveryEvolution.enabled: true`，按部署方式重新启动网关。若需要自动归因，先由 owner 审核接收方，再将生成的 `attributionScope` 加入 `deliveryEvolution.egress`。接收方使用精确 HTTPS origin 或显式 `127.0.0.1` HTTP origin，实现 `POST /v1/attribution`，返回 `{"suggestion":"business"}`、`{"suggestion":"tool"}` 或 `{"suggestion":"unknown"}`。只发送 `stage`、`expected`、`actual` 三种获准摘要字段；日志、源码和凭据留在宿主。归因建议由宿主复核原证据，例如用宿主实际执行的 `node --check` 核对范围内的 JavaScript 文件及原解析错误。只有退出码或模型建议时，仍需确认原因。
5. 要授权走 GitHub 流程的工具修复，先按下一节登记 `formalPublication`。在 owner 批准推送前，目标的 `publications` 保持为空。由部署者安装独立的 `executor` 和 `reviewer`，在对应目标填入两份 `{ "kind": "macos-seatbelt/v1", "entry": "绝对可执行路径", "sha256": "入口文件 SHA-256", "scratchRoot": "绝对私有暂存路径" }`，审核 `allowedPaths` 后将 `repair` 改为 `true`。入口文件用 `shasum -a 256` 读取摘要。两个角色须有不同路径和不同摘要，使用工作区外的受保护文件及本用户私有的暂存目录（如模式 `0700`）。隔离执行器接收限定文件，在宿主核准的阶段返回 `delivery-candidate/v1`；独立审查器以 `delivery-review/v1` 绑定同一快照。部署者应独立审核两个入口，凭据只交给负责对应外部动作的宿主角色。当前隔离执行器要求非 root 的 macOS。审核通过后，宿主在专用修复分支提交，并从干净工作树复验原断言。

### 授权推送到一个 GitHub 分支

先在 owner 控制的环境核对批准的仓库、分支、分支保护和 Git 身份。`remote` 使用 `https://github.com/<组织>/<仓库>.git` 或 `ssh://git@github.com/<组织>/<仓库>.git`。生产传输禁用交互、全局 Git 配置、跳转和用户 hooks；macOS HTTPS 使用系统钥匙串助手，SSH 使用宿主的 agent 和已核验的主机密钥。执行器、审查器和草稿脚本无需这些凭据。配置文件和远端地址中只填身份及路径，凭据由部署者在宿主侧保管。

将 `targetId`、`sourceProject`、批准的 `remote`、完整 `releaseRef`（如 `refs/heads/formal`）和完整 `expectedOldHead` 写入 `binding.json`。旧头由 owner 从目标分支的可信读回取得，例如在已获准接触该远端时执行 `git ls-remote --exit-code --heads --refs -- "$APPROVED_REMOTE" "$APPROVED_REF"`，与权威仓库的修复基线核对。发布器只允许已审提交在冻结旧头上前进，远端分支被推进、删除或拒绝时保留原结果。需要变更绑定时，先核对原操作并由 owner 重新批准，尤其不要为结果未知的推送改填旧头。

```sh
node examples/delivery-evolution-config.mjs push binding.json
```

先将审核过的 `formalPublication` 放入 `deliveryEvolution.formalPublications`，供工具修复选择 GitHub 流程。owner 单独批准推送时，才把 `publicationScope` 放入对应目标的 `publications`。该 scope 用 `bindingDigest` 绑定完整推送配置，仅适用于指定 GitHub 仓库、分支及冻结旧头。应用配置后检查同一证据项的进度。本地提交显示「已提交」；只有远端实际接收并读回审查提交后显示「已推送」。首个工具 Git 推送只依赖经复验和审查的 Git 提交、原分支旧头、推送及读回凭证。GitHub Release、签名 ZIP、分发渠道和虚拟机均非这一阶段的前置条件。

### 可选的指定实例授权

推送完成时，如果实例仍运行旧版本，工作台显示「已推送」及「实例未验证」。实例授权需要同一次已核实推送的 `pushOperationId`、`commit` 和 `receiptDigest`。从工作台复制「问题编号」到 `$FINDING_ID`，在部署者本机使用对应的 `$CONFIG`。示例以只读方式查询同一状态库的 `push` 操作，并核对操作、分支、提交和回执摘要。只提交、被拒绝或推送结果待核实时无可用回执。

```sh
node examples/delivery-evolution-config.mjs receipt "$CONFIG" "$FINDING_ID"
node examples/delivery-evolution-config.mjs instance "$CONFIG" "$FINDING_ID" deployment.json
```

`deployment.json` 由部署者填写以下字段。脚本用真实回执补齐三项推送身份并生成独立的 `github-instance` scope。

| 字段 | 填写内容 |
| --- | --- |
| `instanceId`、`version` | 唯一的目标实例标识、拟部署版本（如 `v1.2.3`）。 |
| `builder` | 受保护的 `macos-seatbelt/v1` 部署描述，字段与修复执行器相同。构建角色与审查、实例操作入口隔离。 |
| `buildInputs` | 从该推送提交取出的完整构建输入，相对路径，包含原故障断言输入。 |
| `instance` | 受保护的 `entry`、入口 `sha256`、绝对安装 `destination` 和相对 `assertionPath`。Darwin 应用另填 `launcher`、`codeRoot`、`runtime` 相对路径及 `serviceId`。 |

部署构建器从绑定提交的输入生成固定产物 `package`。Darwin 应用实例还需部署者提供完整构建输入、可核验的应用 ZIP 和 `formal-bundle` 的独立归档参考；指定插件可以使用固定文件产物。实例入口以 `activate` 执行部署；`inspect` 和 `assert` 则依据实际加载文件、服务健康和原断言，在各自的 `receipt.json` 中写出 `delivery-formal-receipt/v1`。入口互不代领权限，实例配方由部署者单独审核。服务健康但原断言失败、实例身份不同或运行文件不符，均保留已推送事实和未结案状态。

经 owner 审批后，把生成的 `deployment` 放入同一条 `formalPublication.deployment`，保持原推送绑定不变。只授予实例时，可用新的 `publicationScope` 替换该目标原 Git 推送 scope。保留修复、审查及原证据授权以供复核，重新启动同一状态的网关。等待运行队列空闲后，宿主接管一次部署并核对实例真正加载该提交、服务恢复且原断言通过，工作台随之显示「已解决」。

### 暂停、撤权和恢复

- owner 在本人私聊使用 `/evolve pause` 暂停后续正式推送和实例动作，使用 `/evolve resume` 恢复排程。这是共享的发布暂停，观察和已授权的本地交付修复有各自的配置开关。需要停用新观察和新本地修复时，移除相应观察或修复授权，或将 `deliveryEvolution.enabled` 设为 `false`；按部署方式重新加载配置。
- 撤销推送或升级时，从对应目标的 `publications` 移除相关 scope。宿主重新核对当前 owner 文件，已发出的操作仍按原仓库或实例身份读取证据。推送超时、断线或撤权后的恢复沿用冻结信息，只读核实，既有未决操作不会自动重发。撤销后续升级权限应覆盖相应的 `github-instance` scope。
- 重新启动同一状态目录、使用能读取 Git 日志的 reader 7 运行时，网关会继续核实原操作。保留原分支、工作台证据及回执目录（`stateDir` 同级的 `.<state目录名>-evolution-releases/`）。读取证据不足时，工作台保留「推送结果待核实」或「指定实例升级结果待核实」。`/evolve recover 编号`、`retry`、`release` 操作旧自迭代记录；新交付问题从原交付页面查看，交付发布器自行核实原操作。

### 私有验收

下列命令使用临时 Git bare 仓库、脚本模型和 loopback，验证真实网关、发布读回、配对工作台、指定插件进程以及草稿脚本。实际 GitHub 账号、真实部署和替换宿主属于另行授权的运维操作。

```sh
node --test --test-concurrency=2 test/delivery-evolution-e2e.test.mjs
```

| 场景 | 可重复检查 |
| --- | --- |
| TC-01、TC-03、TC-06 | `test/delivery-evolution-sources-e2e.test.mjs` 检查普通交付首证据、无授权的小黑屋和业务责任分流。 |
| TC-02、TC-04 | `test/delivery-evolution-e2e.test.mjs` 检查小黑屋工具修复、Git 回读、旧实例与配对页面，以及获准部署后的运行版本和原断言。 |
| TC-05 | `test/delivery-evolution-business.test.mjs` 检查获准的非生产验证和业务生产禁令。 |
| 未结案及只读恢复 | `test/delivery-evolution-git.test.mjs` 检查实例或提交不符、原断言失败、推送未知，以及撤权或更改绑定后的原目标回读。`test/delivery-findings-view.test.mjs` 检查这些状态的呈现。 |
