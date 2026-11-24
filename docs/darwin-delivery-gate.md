# Darwin：交付把关

借鉴 [Kiln 的合并队列](https://github.com/hewenyu/kilnflow.dev/blob/master/internal/server/mergequeue/mergequeue.go)、[审查证据规则](https://github.com/hewenyu/kilnflow.dev/blob/master/.kiln/agent/review.md)和[验证输入指纹](https://github.com/hewenyu/kilnflow.dev/blob/master/internal/actionkey/actionkey.go)。复用 Darwin 已有的 GitHub CI 与真实终端测试，不搬运 Kiln、Runner 或发布流程。

## 只读交付查询

```sh
darwin agent delivery check --repo OWNER/REPO --pr 42 --head <完整 SHA>
```

使用本机已认证的 GitHub CLI 对 github.com 发起只读请求。第一版只支持目标为 `main` 的同仓 PR 和 Darwin 的平台工作流；查询不到、证据不完整、fork PR 或更改了工作流，不会给出通过。通过时退出码为 0，阻塞或等待时为 2。它不提交 review、不改 GitHub 保护规则、不合并或发布。

- **CI 与端到端证据**：核对 PR 的 head、当前 base、最新可信工作流及其尝试。在 Linux/macOS 两边，CI 先用 Git 的提交父信息核对实际 checkout 是对应 PR、base 和 head 的合成提交，并把所核对的绑定写入成功的步骤名称。旧运行或缺少此步骤的运行不能放行。Ubuntu 与 macOS 均需要运行 JavaScript/TypeScript 检查、实际 Unix socket 探针以及包含终端验收的 Agent 测试步骤。任一缺失、排队、跳过、取消或失败均不算通过。工作流内容要与目标分支一致。返回前重读，发现同时更新则不通过。以前的 CI 和审查不复用为当前放行。
- **独立审查**：必须有来自可信仓库关联身份、不是 PR 作者的当前提交审批。读取每个审查者最新有约束力的决定；旧审批、撤销、拒绝或证据不明不视为通过。报告账户类型、提交与 review ID，不把 GitHub 账户类别当成背后是谁审的证明。
- 此为时间点证据，不是 GitHub 的原子合并保护或部署回执。真正改变目标分支前仍应由 GitHub 保护规则和最新 head 检查拦截变更；这里只提供可供交付流程消费的拒绝状态。

## 可复用的确定性验证

```sh
darwin agent syntax-preview path/to/file.mjs
```

本机只接受当前 Git 项目中受支持的已跟踪普通 JavaScript 文件（`.mjs` / `.cjs`）。只做语法解析，不执行源文件。仅当源码字节、解析器和运行库、固定参数、环境等指纹相同时，才复用曾成功的结果。输出标记 `cached-preview` 或 `fresh-parse`，都带 `liveGate: false`；平台无法安全核对指纹时重新解析。模型现场验收也不读该缓存，缓存不用于 CI、审查、发布、推送、安装或发送动作。
