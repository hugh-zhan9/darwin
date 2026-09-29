# 飞书传输来源

`messages.ts` 的规范化、Markdown 行构造及分片行为移植自 Hermes Agent
提交 `593aa74c6182ce2e5e23bc102daaaae71710c05d` 的飞书适配器与消息工具。
原始抽取清单位于 `python/god_feishu/vendor/manifest.json`；本目录保留 MIT 许可。
TypeScript 实现调用官方 `@larksuiteoapi/node-sdk`，不运行 Hermes 或 Python。
