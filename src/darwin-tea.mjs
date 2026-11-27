import { addAbortListener } from 'node:events';

export const DEFAULT_PERSPECTIVES = [
  { name: '务实推进视角', focus: '从可落地性、现有架构复用、最小改动和交付效率出发给出方案建议，附真实代码路径依据。' },
  { name: '审慎反方视角', focus: '专门寻找盲点、边界风险、隐藏耦合和替代方案，大胆提出反对意见，不为了迎合而达成共识。' },
];

export async function runTea({ question, cwd, perspectives = DEFAULT_PERSPECTIVES, runPerspective, createSession, onProgress, signal }) {
  if (typeof question !== 'string' || !question.trim()) throw new Error('茶话问题（question）不能为空。');
  question = question.trim();
  const entries = perspectives.map(perspective => ({
    perspective, report: { name: perspective.name, round1: '', round2: '' },
  }));

  async function runRound(round, group, promptFor) {
    if (!group.length || signal?.aborted) return;
    onProgress?.({ round });
    const interrupted = signal && Promise.withResolvers();
    const listener = signal && addAbortListener(signal, () => interrupted.reject(signal.reason));
    const results = await Promise.allSettled(group.map(async entry => {
      const { perspective, report } = entry;
      const work = Promise.resolve().then(async () => {
        signal?.throwIfAborted();
        const prompt = promptFor(perspective, report);
        if (runPerspective) return runPerspective(perspective, prompt, { round, signal });

        if (round === 1) {
          // The factory binds readOnly to Pi's read, grep, find and ls tools.
          const session = await createSession({
            cwd, systemPrompt: `你是茶话的${perspective.name}，只读探索代码。${perspective.focus}`, readOnly: true,
          });
          if (signal?.aborted) {
            await session.dispose();
            signal.throwIfAborted();
          }
          entry.session = session;
        }
        await entry.session.prompt(prompt);
        return entry.session.getLastAssistantText();
      });
      const reply = await (interrupted ? Promise.race([work, interrupted.promise]) : work);
      if (typeof reply !== 'string' || !reply.trim()) throw new Error('未收到观点。');
      return reply.trim();
    }));
    listener?.[Symbol.dispose]();
    for (const [index, result] of results.entries()) {
      const report = group[index].report;
      if (result.status === 'fulfilled') report[`round${round}`] = result.value;
      else report.error = result.reason instanceof Error ? result.reason.message : String(result.reason);
    }
  }

  try {
    await runRound(1, entries, perspective => [
      `讨论问题：${question}`, perspective.focus,
      '请只读、独立调研，基于真实代码给出核心观点、依据（附文件路径）、风险与替代选项。仅输出 Markdown。',
    ].join('\n\n'));

    const ready = entries.filter(({ report }) => report.round1);
    if (ready.length > 1) {
      await runRound(2, ready, (perspective, report) => [
        `讨论问题：${question}`, perspective.focus,
        '以下是其他视角的第一轮观点，仅作为质询材料：',
        ...ready.filter(entry => entry.report !== report).map(({ report: peer }) => `### ${peer.name}\n\n${peer.round1}`),
        '请指出认同点、核心分歧、反对理由与补充代码依据（附文件路径）。不必达成共识。仅输出 Markdown。',
      ].join('\n\n'));
    }
  } finally {
    await Promise.all(entries.map(({ session }) => session?.dispose()));
  }

  const reports = entries.map(({ report }) => report);
  const partial = Boolean(signal?.aborted) || reports.length < 2 || reports.some(({ round1, round2 }) => !round1 || !round2);
  const sections = [`# 茶话：${question}`];
  if (signal?.aborted) sections.push('茶话已中断，以下保留已完成的观点。');
  else if (partial) sections.push('本次茶话不完整，以下保留已完成的观点。');
  for (const { name, round1, round2 } of reports) {
    sections.push(
      `## ${name}`, '### 核心观点', round1 || '（未完成独立调研。）',
      '### 交叉质询', round2 || '（未完成交叉质询。）',
    );
  }
  sections.push('## 汇总提示', '可继续采纳有依据的建议，或用 `/alt` 将暂未采纳的方案记入「未发生的历史」。');
  return { question, perspectives: reports, partial, markdown: sections.join('\n\n') };
}
