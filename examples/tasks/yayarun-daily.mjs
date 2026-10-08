// 定时任务示例：每天通过跑鸭（yayarun）MCP 读取跑步数据并生成训练计划。
// 示例目录不会自动加载；按需复制到本机 tasks/，修改项目、模型和调度后使用。
// 任务接口说明见 docs/operations.md「定时任务」一节。
// 凭证通过环境变量 YAYARUN_AUTHORIZATION 注入（写在项目 .env，不要提交到 Git）。
const authorization = process.env.YAYARUN_AUTHORIZATION;

export default {
  id: 'yayarun-daily',
  enabled: Boolean(authorization),
  agent: 'pi',
  piProvider: 'codex',
  piModel: 'gpt-6-astra',
  project: 'god',
  schedule: '0 7 * * *', // 每天 07:00（本机时区）
  timeoutMinutes: 20,
  // god 为 pi 注入 MCP；凭证保留在 god 进程，不传入模型或子进程参数。
  mcpServers: authorization
    ? { yayarun: { type: 'http', url: 'https://yayarun.cn/mcp', headers: { Authorization: authorization } } }
    : {},
  tools: ['mcp__yayarun__runyay_get_*'],
  requireMcpResult: true,
  async prompt({ lastRunAt, now = new Date() }) {
    return [
      '你是我的跑步教练。请通过 yayarun MCP 工具读取我最近的跑步数据（近 7-14 天的跑步记录、跑量、配速、心率等）。',
      `当前时间是 ${now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）。请以当前日期查询近期记录并安排未来七天的计划；最新跑步记录若已过时，请明确指出，不要把记录日期当作今天。`,
      lastRunAt ? `上次生成报告的时间是 ${lastRunAt.toLocaleString('zh-CN')}，本次重点关注之后的变化。` : '这是第一份报告，请总结当前的整体训练状态。',
      '请输出一份报告，包含：',
      '1. 最近跑步数据概览（关键数字，简洁）',
      '2. 训练负荷与身体状态分析（疲劳积累、进步、风险点）',
      '3. 下一步训练计划（具体到每天安排，明确恢复日）',
      '直接输出最终报告正文（Markdown），用中文，不要提问。报告会以飞书卡片推送给我。',
    ].join('\n');
  },
};
