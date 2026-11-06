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
    depends: [P-002, P-003]
  - id: P-005
    status: done
    depends: [P-004]
  - id: P-006
    status: done
    depends: [P-005]
---
# God 本机研发工作台实施计划

## Goal And Boundaries

按[已接受概要](../design/2026-11-05-unified-workbench/概要设计.md)、[运行合同](../design/2026-11-05-unified-workbench/需求设计文档.md)和[界面设计](../design/2026-11-05-unified-workbench/界面设计.md)实现任务工作台默认布局。覆盖浏览器/桌面共用服务、选择飞书需求、交付分析到开发验证、准确授权与恢复、发布及环境验收记录。保留飞书普通聊天、既有工作项、定时任务和当前未提交工作。

不迁移 roundtable 旧库，不复制第二套调度；不自动提交/推送、不操作真实生产部署或平台回写。开发验收使用临时状态库、临时 Git 仓库及真实适配边界的可控后端。平台连接/配置缺失必须可见，不用演示数据充当真实需求。当前服务不被开发代码就地替换。

## P-001 交付存储与原子所有权

实现同一 Store 内的交付、快照、产物、决定、操作及资源占用，支持版本比较与重启保留。WorkItems 与 workflow 在同一事务边界竞争 canonical source owner；未知运行不放开。升级的新库被旧二进制明确拒绝，保留现有数据。

> writes: `packages/god-workflow/store.mjs`, `packages/god-core/index.mjs`, `src/store.mjs`, `src/workitems.mjs`, `src/runs.mjs`, `test/workbench-store.test.mjs`, `test/workitems.test.mjs`
> anchors: AC-02/03/06/07; D-001/002/005/009/010; TC-02/06/07/08
> architecture: Store 是唯一持久化入口，Runs 唯一调度；新增业务表由 workflow 拥有，来源执行准入由共同 store 原语保护；验证并发赢家、ABA和旧库兼容。
> verify: `nice -n 10 node --test --test-concurrency=1 test/workbench-store.test.mjs test/workitems.test.mjs test/runs.test.mjs`
> review: schema兼容屏障、原子准入、unknown占用及旧数据保留。

## P-002 来源、工作区与阶段执行

在现有来源适配器上实现可选择需求及项目映射；采用明确快照开始分析，重复选择返回原交付。隔离工作区/受版本约束的产物关联执行到现有 Runs 和原生 Agent；决定、停止、继续及需求更新均核对原尝试。阶段产物通过宿主解析和检查，不能仅凭自然语言宣告验证成功。

> writes: `packages/god-workflow/`, `packages/god-core/`, `packages/god-integrations/`, `src/gateway.mjs`, `src/config.mjs`, `src/sessions.mjs`, `src/evolution-command.mjs`, `test/workbench-workflow.test.mjs`, `test/fixtures/workbench.mjs`
> anchors: AC-02/03/04/05/06/07; D-002/004/005/006/007/009; TC-01/02/03/04/05/06/08/10
> architecture: workflow 拥有交付阶段，core桥接现有Agent/Runs，integrations只转换外部事实；工作区白名单精确授权，现有事件路由先分流workflow会话。
> verify: 工作区隔离、阶段/决定真实模拟回执、过期结果不推进、登录失败和原运行核实、临时Git回归；`node --test --test-concurrency=1 test/workbench-workflow.test.mjs`
> review: 原生创建/提交未知与阶段推进时的版本竞争、full access声明准确。

## P-003 发布准备、资源保护与结果核实

形成准确环境/服务/提交的发布候选；确认一次后预留冲突资源，再调用 Flux 适配器。记录审批、进行中、部署完成、验收及失败/未知，支持核实原发布；平台回写沿用原动作预览与确认，不由页面绕过。

> writes: `packages/god-workflow/releases.mjs`, `packages/god-integrations/flux.mjs`, `packages/god-integrations/git.mjs`, `packages/god-workflow/service.mjs`, `src/workitems.mjs`, `src/sources/cli.mjs`, `test/workbench-release.test.mjs`
> anchors: AC-03/05/06; D-004/005/006/007/008/009; TC-06/07/09
> architecture: release owner位于workflow，Flux仅返回可信解析事实，资源claim与动作记录同事务；未知状态不重发且跨交付冲突有效。
> verify: 临时适配器/子进程fixture模拟受理后失联、平台审批、多服务部分结果、验收证据、旧授权、冲突资源、回写仅预览。
> review: 精确授权载荷、平台状态不夸大、资源释放条件与重复外部副作用。

## P-004 本机认证与共享任务工作台

提供安全本机应用接口与React任务工作台，首页、需求选择、工作区、决定、产物、异常和发布视图使用真实服务数据。配对与会话按D-010处理，空/失败/无权限分开；不能通过URL请求任意文件或命令。界面从availableActions取得可执行操作，后台复核。

> writes: `packages/god-ui/`, `packages/god-core/http.mjs`, `src/cli.mjs`, `bin/god.mjs`, `package.json`, `package-lock.json`, `scripts/build-ui.mjs`, `test/workbench-http.test.mjs`, `test/workbench-ui.test.mjs`
> anchors: AC-01/02/04/05/06/08; D-001/004/006/007/010; TC-01/02/03/04/05/06/07/08/10
> architecture: 传输层调用workflow用例；UI无平台凭据、不直接操作存储，服务内一个owner；使用现有esbuild。
> verify: HTTP真请求验证Host/Origin/cookie/CSRF/票据重放、错误与空列表区分、失联不重放、界面关键路径和构建检查。
> review: 本机入口认证和跨站写入边界、响应敏感字段控制、客户端旧动作保护。

## P-005 桌面、飞书入口与应用打包

同一服务由桌面窗口/浏览器/飞书打开同一交付；桌面关闭不终止任务。现有CLI使用保持，新增本机工作台打开入口；构建包携带UI和桌面外壳，迁移/回退机制与现有安装器衔接。

> writes: `packages/god-desktop/`, `packages/god-feishu/`, `scripts/app-launcher.c`, `scripts/build-app.mjs`, `scripts/test-app.mjs`, `scripts/install-app.mjs`, `examples/evolution-config.mjs`, `src/evolution-release.mjs`, `src/management.mjs`, `bin/god.mjs`, `src/service.mjs`, `test/workbench-entry.test.mjs`, `test/app*.test.mjs`
> anchors: AC-01/04/06/07; D-001/003/004/007/010; TC-07/08
> architecture: 桌面仅薄壳，飞书沿用本人校验与卡片回执；两者通过应用用例而非直接启动另一Agent/数据库。
> verify: 桌面clang单进程编译；入口CLI、恶意导航、两入口同交付及应用搬迁/自包含测试；重编译串行限流。
> review: 本机凭据生命周期、外站导航和已有命令兼容、旧应用拒绝新库。

## P-006 整体验收与交付

把原始TC走成可重复的完整路径，在临时库/仓库/可控原生适配器上证明交付能到环境验收，且未知操作不重发。完成必需检查、独立精确diff审查、修正、应用构建及使用文档。实际平台不可用项如实标注，不能报告真实上线已验收。

> writes: `test/workbench-e2e.test.mjs`, `test/workbench-build.test.mjs`, `test/fixtures/store-schema2.mjs`, `docs/usage.md`, `docs/operations.md`, `README.md`, `docs/loopx/plans/2026-11-05-unified-workbench.md`
> anchors: AC-01～08; D-001～010; TC-01～10
> architecture: 验证模块集成而非另建演示引擎；核对所有状态来自同一运行与证据，保留源范围和既有合同。
> verify: `npm run check`; `nice -n 10 node --test --test-concurrency=1 test/*.test.mjs`; 限流串行 `build:app`/`test:app`，必要集成测试；相关变异验证和浏览器实际检查。
> review: 精确集成diff的安全、兼容、状态/授权与重复副作用风险。

## Integration And Final Verification

新增包的语法/类型/构建检查纳入既有命令。新UI不显示样稿内容冒充真实来源；未配置平台时能从连接页看见可执行修复。服务、账号和环境不同的结果不得混用。所有AC/D/TC均由上述切片和最终路径覆盖，无已授权延期项。

## Handoff And Residual Risks

- 独立计划审查：review_chat_recovery 已只读审查计划、设计与关键代码，未发现阻止实施的 Critical/Important。复核了schema屏障、共同准入、发布资源保护、HTTP配对和桌面生命周期；真实环境验收与可控后端证据必须分别报告。
- 基线：2026-11-05 当前工作区全套761/761通过（`/tmp/god-workbench-baseline.log`），已有上一轮未提交修改保留。
- 技术收口：D-010记录配对、React/esbuild、原生桌面薄壳和当前Agent权限边界；没有替换现有授权。
- 运行版本：实现验收期间保留上一轮应用；用户随后明确要求本地安装，已按文末记录完成升级。真实业务部署和外部回写仍需具体目标授权。
- 恢复：从frontmatter第一个未完成切片继续，核对实际文件与新鲜输出，不依据状态标签跳过验证。

P-001 验证：93/93相关测试通过（/tmp/god-wb-p001-final.log）；旧Store真实升级与旧版拒绝新库、失败迁移完整恢复通过。隔离副本移除当前owner和旧active attempt保护各产生相关失败，2项变异均检出。运行中数据库未迁移。

P-002 验证：9项交付主线测试通过（/tmp/god-wb-p002-final.log），包括实际临时Git工作区与真实Node检查命令、独立审查版本保护。全套774项通过时发现1项旧GitHub来源无provider回调兼容回归，已修正并通过169项受影响测试（/tmp/god-wb-p002-focused.log）。3项隔离变异（来源变化、未知提交、审查快照）均检出。最终全套会在集成后重跑。

P-003 验证：17/17发布相关测试通过（/tmp/god-wb-p003-final.log），包含临时Git真实提交、准确载荷、平台审批、排队失效、多服务部分结果、unknown资源、验收子进程存活、原子收尾和原动作账本回写。payload授权变异被检出；审查发现的排队TOCTOU、检查进程证明和finalizing窗口已修复并加回归，最新局部复核进行中，不替代P006最终独立审查。已核对本机Flux真实help/源码接口；未操作真实发布。Flux缺少无申请ID的原任务查询时必须保留unknown，不用最新任务替代。

P-004 验证：8项本机HTTP/来源目录/实际React组件检查通过（/tmp/god-wb-p004-final.log），Host/CSRF/一次性票据3项变异均检出。Safari真实访问隔离服务，完成配对→需求列表→原文预览→分析/设计→明确开发授权→实际Node检查证据查看；模型为fixture且没有调用业务部署。新版MeegleCatalog在真实本机登录下只读验证2个空间、12种类型、状态元数据、27条started摘要及一条详情，未保存真实连接或启动真实需求。独立P004安全审查无Critical/Important。

P-005 验证：原生 Cocoa/WKWebView 通过 clang `-Wall -Wextra -Werror`；真实隔离 App 与 Safari 打开同一交付，关闭窗口后 Cmd+0 保留原任务。故障注入令首次页面不可达，菜单重开重新配对并回到任务列表；页面配对后不留 ticket。桌面导航政策、CLI/飞书本人入口、通知去重、安装失败恢复由自动测试覆盖。未开启真实系统通知权限，未发送真实飞书消息。

P-006 最终证据（2026-11-05）：

- `npm run check` 语法及 TypeScript 通过，日志 `/tmp/god-wb-final-check.log`；后续修改的测试脚本及冻结兼容 fixture 单独通过语法检查，最终 JSX 通过组件检查和应用构建。
- 串行 Node 全套 **820/820** 通过，真实退出码 0（`/tmp/god-wb-final-suite.log`）。随后将旧 Store 测试固定为有来源提交的 schema2 fixture，避免未来提交改变 HEAD 使兼容性测试失效；该迁移及真实 LaunchAgent 安装失败恢复 **6/6** 通过（`/tmp/god-wb-final-migration.log`）。
- HTTP E2E 和构建身份 **2/2** 通过（`/tmp/god-wb-e2e.log`）：两个配对客户端选择同一需求、原交付回答问题、拒绝旧批准、真实临时 Git 工作区和提交、真实 Node 检查、可控独立审查/部署、实际检查验收、重连后核实未知发布且不重发。去掉构建哈希校验的隔离变异被检出（`/tmp/god-wb-manifest-mutation.log`）。
- 最终原生应用构建退出码 0（`/tmp/god-wb-build-app-final.log`）；搬迁后的自包含应用、内置 Node、真实 SDK/worker 边界及工作台 HTTP E2E **100/100** 通过（`/tmp/god-wb-test-app-final.log`），签名验证和产物一致性通过。
- 产物：`dist/God Gateway.app`、`dist/God-Gateway-arm64.zip`；构建格式 2，Node v24.22.1，build `c87caf05da159a7861661d86af22fd9a06045f3e51b66b8206240fe8e27925aa`。这是包含保留工作区修改的 dirty 构建，没有新增 Git 提交。
- 最终文档引用和 `git diff --check` 通过；隔离预览服务、App 及临时工作区已清理。

最终独立审查：`review_chat_recovery` 审查集成状态/授权/恢复，发现并推动修复终态 attempt 与 Run 收尾窗口、Git 未执行队列占用、旧需求快照 Git 授权；随后复核发布排队、验收取消及重启收尾。对应回归先失败后 **38/38** 通过（`/tmp/god-wb-release-queue-green.log`），精确复核无剩余 Critical/Important。`review_desktop_package` 审查桌面/HTTP/Feishu/打包安装，发现首屏加载失败的重开缺口；修复并通过真实 GUI 故障注入后，精确复核无剩余 Critical/Important。此前 P004 审查结论继续适用；最终预览补齐提交说明及发布平台/组织/服务/变更说明，只增加准确展示。

| 验收覆盖 | 可重复证据 |
| --- | --- |
| AC-01/02，TC-01/02/07/08 | HTTP E2E 双客户端共用交付，Store CAS/唯一占用，真实 Safari/桌面关闭重开 |
| AC-03/04/05，TC-03/04/09 | workflow 阶段/问题/方案批准/来源采纳，release 精确目标/平台审批/验收/原动作账本 |
| AC-06，TC-05/06/08 | 来源重新授权、原生提交未知、活检查进程、Run 终态恢复、Git/发布队列取消、不可重放 |
| AC-07 | 同 Store/Runs 的 WorkItems/workflow 共同所有权、schema2→3 与旧版拒绝/安装回滚 |
| AC-08，TC-10 | 两种已接受样稿、生产任务布局、真实空/失败区分、UI 构建/组件与 GUI 验收 |

实现交付时的边界：实现与受控验收完成时尚未安装；当时保留上一轮聊天体验构建 `1f1adf754c0bd8b9cd537e3fbecf7760d3031f9ca637ecc775467bdac31c7f58`，状态库未由开发代码迁移。真实 Meegle 仅做读取验证；没有执行真实需求的模型开发、业务环境发布、Git 推送或平台回写。真实业务上线结果不属于这些 fixture 的证明范围。后续本地安装单独记录如下。

## 后续本地安装（2026-11-05）

用户明确追加“给我本地安装一下”。确认 active=0、queued=0，唯一历史 unknown 已有 executionEnded 标记后，通过 `scripts/install-app.mjs` 完成备份、应用替换、状态升级和服务重启，退出码 0（`/tmp/god-workbench-install.log`）。

- 已安装：`~/Applications/God Gateway.app`，build `c87caf05da159a7861661d86af22fd9a06045f3e51b66b8206240fe8e27925aa`。
- 完整备份：`~/.local/state/god-app-backups/2026-11-05T13-56-30.892Z-i461FV`。
- 新后台 PID 75147，ready=true、飞书 connected、Codex/Claude/pi 后端可用；`doctor` ok=true，保留原历史 unknown 的 warning，未额外调用模型或发送消息。
- 数据库 workitem_schema 从 2 升至 3；原 routes=8、run_records=60、collaborations=2 等计数保持，新增 12 张 wb 表。配对描述权限 0600。
- 通过原生 UI 打开正式安装的 God，看到“本机已连接”和真实空工作台，配对完成后 URL 不含 ticket；首次项目映射仍需按实际需求配置，未替用户开启通知或执行需求。

本地安装已完成；没有 Git 提交/推送或真实业务环境发布。
