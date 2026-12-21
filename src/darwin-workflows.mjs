import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export function clarifyPrompt(input) {
  return `请分轮澄清以下需求，不修改代码。先用只读工具核对代码库和现有规格，能自行查到的事实不要问用户。
把需求视为决策树，每轮只问前置条件已确定、当前必须决定的关键问题，覆盖相关的目标、范围、边界、验收、权限和兼容性。每题给出具体推荐方案及主要取舍，让用户回答“是”即可采纳。将未决项标为 [PENDING]，不要替用户做决定。

需求或问题：${input}`;
}

export function splitPrompt(input) {
  return `请拆分以下需求，不写实施计划、不改代码、不派子代理。按可验证交付物与单执行者上下文边界拆分，不按技术层或文件数机械拆分。
每个子任务写清可观测交付物和范围、输入输出与共享契约、依赖类型（契约依赖、代码依赖或集成验证依赖）、局部未决问题，以及需求级集成验收责任人。

大需求或目标：${input}`;
}

export function specPrompt(input) {
  return `请基于源码证据给出精炼技术方案，不修改生产代码，不发明业务规则。若缺少关键业务规则，提示先用 /clarify 澄清。
优先复用现有模块并保持深模块边界，只明确最少的公开测试接缝（test seams）。列出关键 D-* 设计决策与取舍，标明适用的异常、并发、兼容和回滚边界。如有被否决的重大备选方案，可建议用 darwin_history 记录。

已明确的需求或主题：${input}`;
}

export function planModeGuidance(planPath) {
  return `当前处于 Plan 规划模式：对业务代码和命令保持只读，禁止修改项目文件或执行有副作用的命令。仅可用 write / edit 维护本会话专属计划文件：${planPath}。
先只读调研相关代码。若有影响架构、范围或行为的实质歧义，先分轮澄清，每题给出推荐与取舍，确认后再落盘计划。
计划写清目标与范围、已定关键决策、垂直切片列表和最终集成验证。切片必须端到端可独立验证，按 P-001、P-002… 编号，每片注明 status: pending|in_progress|done|blocked、depends 前置切片、writes 允许改动文件边界、acceptance 验收点、verify 精确验证命令。省略大段代码片段和工时估算。
写入 ${planPath} 后，回复简明摘要和计划路径，等待用户确认。确认后可用 /exec 按计划执行，或按 Shift+Tab 退出 Plan 模式。`;
}

export function resolveExecTarget({ value = '', cwd, planPath }) {
  const trimmed = value.trim();
  if (!trimmed) {
    if (planPath && existsSync(planPath)) return { targetPath: planPath, note: '' };
    throw new Error('未找到当前会话的计划文件，请先使用 /plan 生成计划，或指定路径：/exec <计划文件路径>');
  }
  const [firstToken, rest = ''] = trimmed.split(/\s+(.+)/s, 2);
  const home = process.env.HOME ?? process.env.USERPROFILE;
  const targetPath = firstToken.startsWith('~/') && home ? resolve(home, firstToken.slice(2)) : resolve(cwd, firstToken);
  if (existsSync(targetPath) && statSync(targetPath).isFile()) return { targetPath, note: rest };
  if (planPath && existsSync(planPath)) return { targetPath: planPath, note: trimmed };
  throw new Error(`找不到计划文件：${firstToken}，请先使用 /plan 生成计划或传入有效计划文件路径。`);
}

export function execPrompt({ targetPath, note = '' }) {
  return `请按计划协调执行。先用 read 读取计划文件 ${targetPath}，再检查 git status 基线，保留无关改动。
按 depends 计算当前前沿，只选择前置依赖均为 done 的 pending 切片，不执行 blocked 或 done 切片。
通过 darwin_subagent 派发可写的叶节点子代理。给每个子代理上下文指针、acceptance 验收标准、writes 文件边界和精确的 verify 命令，禁止它再派子代理、越界改文件或修改计划文件。仅当前沿切片彼此 depends 独立、writes 互不重叠且没有共享生成或配置文件冲突时，才用 background: true 并行派发并等待完成，否则串行推进。
每片完成后由主线程检查实际 diff 是否符合 writes 和验收标准，并运行 verify。通过后才在计划文件中标记为 done，再推进下一批前沿。
全部切片完成后重跑最终集成验证，依据实测结果汇报改动文件、验证输出和剩余风险。除非用户明确要求，不要自行 git commit 或 git push。${note ? `\n\n用户补充说明：${note}` : ''}`;
}

const planStatusMap = {
  pending: 'pending',
  in_progress: 'in_progress',
  done: 'done',
  blocked: 'failed',
  failed: 'failed',
  skipped: 'skipped',
};

export function parsePlanSteps(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const slices = [];
  const checkboxes = [];
  let inFence = false;
  let current = null;
  for (const raw of lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const sliceHeader = /^\s*(?:#{1,6}\s+|[-*+]\s+|\|\s*)?(?:\*\*)?(P-\d{2,4})(?:\*\*)?\s*(?:[:：|—–-]\s*|\s+)(.+?)\s*\|?\s*$/.exec(raw);
    if (sliceHeader) {
      let title = sliceHeader[2].replace(/\*\*/g, '').trim();
      let status = 'pending';
      const inlineStatus = /\bstatus\s*[:：=]\s*(pending|in_progress|done|blocked|failed|skipped)\b/i.exec(title);
      if (inlineStatus) {
        status = planStatusMap[inlineStatus[1].toLowerCase()] ?? 'pending';
        title = title.replace(/\s*[（(]?\s*\bstatus\s*[:：=]\s*(?:pending|in_progress|done|blocked|failed|skipped)\b\s*[)）]?\s*/gi, ' ').trim();
      } else if (raw.trimStart().startsWith('|')) {
        const cols = raw.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        const statusCol = cols.find(c => Object.hasOwn(planStatusMap, c.toLowerCase()));
        if (statusCol) status = planStatusMap[statusCol.toLowerCase()];
        title = (cols[1] ?? title).replace(/\*\*/g, '').trim();
      }
      title = title.replace(/^[—–:\-：|]+\s*/, '').replace(/\s*[—–:\-：|]+$/, '').trim();
      current = { id: sliceHeader[1], title: title || sliceHeader[1], status };
      slices.push(current);
      continue;
    }
    if (current) {
      if (/^\s*#{1,6}\s+/.test(raw)) {
        current = null;
      } else {
        const statusLine = /\bstatus\s*[:：=]\s*`?(pending|in_progress|done|blocked|failed|skipped)`?/i.exec(raw);
        if (statusLine) current.status = planStatusMap[statusLine[1].toLowerCase()] ?? current.status;
      }
    }
    const checkbox = /^\s*[-*+]\s+\[([ xX~!>-])\]\s+(.+?)\s*$/.exec(raw);
    if (checkbox) {
      const mark = checkbox[1].toLowerCase();
      const status = mark === 'x' ? 'done' : mark === '~' || mark === '>' ? 'in_progress' : mark === '!' ? 'failed' : mark === '-' ? 'skipped' : 'pending';
      checkboxes.push({ title: checkbox[2].replace(/\*\*/g, '').trim(), status });
    }
  }
  const list = slices.length ? slices.map(({ id, title, status }) => ({ title: `${id} ${title}`.trim(), status })) : checkboxes;
  return list.slice(0, 12);
}
