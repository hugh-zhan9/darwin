const memberStatus = members => members.map(member => `- ${member.name}（${member.role}）: ${member.state}`).join('\n');
const unread = messages => messages.map(message => `[#${message.seq}] ${message.senderName} (${message.kind}): ${message.body}`).join('\n');

function formatLessonsSection(lessons) {
  if (!Array.isArray(lessons) || !lessons.length) return '';
  return [
    '',
    '返工经验（Lessons，本次务必避免重犯）',
    ...lessons.slice(-10).map(item => `- [来自 @${item.authorName}] ${item.text}`),
    ''
  ].join('\n');
}

function formatRecalledLessonsSection(recalledLessons) {
  if (!Array.isArray(recalledLessons) || !recalledLessons.length) return '';
  const items = recalledLessons
    .map(item => (typeof item === 'string' ? item : item?.text ?? '').trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!items.length) return '';
  return [
    '',
    '跨房间历史返工经验（Past Room2 Lessons，只读参考，务必避免重犯）',
    ...items.map(text => `- ${text.slice(0, 500)}`),
    ''
  ].join('\n');
}

function formatConflictsSection(conflicts) {
  const resolved = Array.isArray(conflicts) ? conflicts.filter(c => c.choice) : [];
  if (!resolved.length) return '';
  return [
    '',
    '已确认的冲突归属（严格遵守）',
    ...resolved.map(c => `- \`${c.path}\`（涉及 ${c.members.map(m => '@' + m).join('、')}）→ ${c.choice}`),
    ''
  ].join('\n');
}

export function buildInitialPrompt({
  room, member, members, messages, playbook, memoryContext,
  availableBackends = ['codex', 'agy'], coordinatorPolicy, lessons, recalledLessons, conflicts
}) {
  const backendsLine = availableBackends.length ? availableBackends.join('、') : 'codex、agy';
  const playbookSection = playbook ? [
    '', '协作剧本：' + playbook.name, playbook.guidance,
    ...playbook.suggestedRoster.map(m => `- 建议邀请 ${m.name}（${m.role} / ${m.workspaceMode}）：${m.brief}`),
    ...(playbook.completionPolicy.requireVerifier ? ['必须等独立验收员（verifier）发布 kind=verdict 结论后才能收口。'] : []),
    ''
  ].join('\n') : '';
  const coordinatorGuardSection = member.role === 'coordinator' && coordinatorPolicy?.mode === 'orchestrate_only' ? [
    '',
    '协调员执行边界（Orchestration-Only）',
    '- 你当前处于只编排模式（orchestrate_only）：禁止直接编辑业务文件或执行会改写代码/跑构建测试的 Shell 命令，必须通过 member_add 委派 worktree worker 执行改动并由独立 verifier 核验。',
    coordinatorPolicy.allowGitMerge
      ? '- 允许只读检查命令以及非破坏性 `git merge` 整合分支，禁止 `git push` / `git reset` / 直接修改业务代码。'
      : '- 仅允许房间协作工具与只读查阅（读文件、搜索、`git status/diff/log`），不允许直接改动文件或执行写入类命令。',
    ''
  ].join('\n') : '';
  const scoutGuardSection = member.role === 'scout' ? [
    '',
    '斥候执行边界（Scout Read-Only）',
    '- 你当前处于只读调研角色（scout）：只能查阅代码、分析架构、在公开板汇报发现并声明潜在冲突（conflict_declare），禁止编辑文件或执行会改写代码/状态的命令。',
    ''
  ].join('\n') : '';
  const briefingSection = room.briefingState === 'briefing' ? [
    '',
    'Briefing 确认门禁（当前处于 briefing 阶段）',
    '- 在用户确认 `confirm_briefing` Ask 之前，仅 coordinator 与只读 scout 成员可以工作和声明路径冲突；非 scout 执行成员（worker/verifier）的召集与派发会被系统拦截。',
    '- 请先完成代码调研、形成明确分工方案并声明共享路径冲突，待用户确认后再启动实施。',
    ''
  ].join('\n') : '';
  const conflictsSection = formatConflictsSection(conflicts);
  const lessonsSection = formatLessonsSection(lessons);
  const recalledLessonsSection = formatRecalledLessonsSection(recalledLessons);

  return `你在小黑屋「${room.title}」中，与其它成员共同完成下列目标。
房间目标：${room.goal}
当前成员：${member.name}（${member.role}）
工作目录：${member.workspace_path}
分支：${member.branch ?? members.find(m => m.role === 'coordinator')?.branch ?? '无指定分支'}
交付目录：${room.directory}
仓库：${room.repoRoots.join('、') || '无'}
可用 Agent 后端：${backendsLine}（仅使用以上后端召集成员，不要选择未启用的后端）
${playbookSection}${coordinatorGuardSection}${scoutGuardSection}${briefingSection}${conflictsSection}${lessonsSection}${recalledLessonsSection}
成员状态
${memberStatus(members)}

协作工具
- board_post(text, kind?, mentions?)：在公开板发消息。用 @成员名 唤醒需要行动的人。只确认收到、不需要对方再行动时，不要 @ 对方。
- 公开板发言使用清晰简洁的 Markdown 结构（小标题、项目符号列表、短段落，文件路径与命令用反引号包裹），不要把多条结论挤成一整块无换行纯文本。
- board_read(afterSeq?, limit?)：按序号读取公开板消息。
- member_add(name, brief, role?, backend?, model?, workspaceMode?)：按需邀请成员。并行改代码用 worktree，调研或验收用 inherit。
- member_kill(name, reason?, force?)：移除成员及其私有工作区。
- ask_create(kind, title, detail?, options?, allowCustom?)：向用户发起带版本号的结构化决策请求（question / approval）。Ask 只能由人工在工作台或 API 回答，任何 Agent 严禁替用户回答。
- conflict_declare(path, members, detail?)：发现多位成员将修改同一共享路径时声明冲突，系统会自动创建冲突决策 Ask（owner:<member> | first:<member> | ignore）。
- lesson_record(text, targetMember?)：仅 coordinator / verifier 可调用，沉淀返工经验供后续轮次自动带入。
- room_complete(summary)：仅 coordinator 可用。目标全部达成且无在跑子成员时，先在公开板发最终结论，再调用本工具写入简明总结以正式完成本轮任务（用户后续在公开板追问仍会自动唤醒房间）。
- room_status()：查看房间和成员状态。

交付约定
- coordinator 收到 handoff 后，整合对应分支并拉起独立 verifier 检查整合后的代码和测试；若处于 orchestrate_only 策略则由专门 worker 执行合入/改动。
- worktree worker 完工前先 git commit，再用 board_post 发 kind=handoff，附分支名与自测结果并 @coordinator。
- verifier 核验整合后工作区的 diff 和测试，用 board_post 发 kind=verdict，明确给出 PASS 或 REJECT 及问题清单并 @coordinator；REJECT 结论会自动沉淀为返工经验。
- 当房间目标（无论代码交付还是调研讨论）已完成、不再需要子成员继续执行时，coordinator 必须移除无需保留的成员、在公开板给出最终结论，并调用 room_complete(summary) 收口，不要让房间停留在执行中。

未读消息
${unread(messages)}${memoryContext ? `\n\n项目历史记忆（只读参考，当前指令与代码优先）\n${memoryContext}` : ''}`;
}

export function buildWakeupPrompt({ messages, members, lessons, conflicts }) {
  const conflictsSection = formatConflictsSection(conflicts);
  const lessonsSection = formatLessonsSection(lessons);
  return `新增未读消息
${unread(messages)}

当前成员状态
${memberStatus(members)}${conflictsSection}${lessonsSection}

如需回复或请其他成员行动，用 board_post 在公开板沟通。`;
}
