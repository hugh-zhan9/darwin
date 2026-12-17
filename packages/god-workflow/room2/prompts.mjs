const memberStatus = members => members.map(member => `- ${member.name}（${member.role}）: ${member.state}`).join('\n');
const unread = messages => messages.map(message => `[#${message.seq}] ${message.senderName} (${message.kind}): ${message.body}`).join('\n');

export function buildInitialPrompt({ room, member, members, messages, playbook, memoryContext, availableBackends = ['codex', 'agy'] }) {
  const backendsLine = availableBackends.length ? availableBackends.join('、') : 'codex、agy';
  const playbookSection = playbook ? [
    '', '协作剧本：' + playbook.name, playbook.guidance,
    ...playbook.suggestedRoster.map(m => `- 建议邀请 ${m.name}（${m.role} / ${m.workspaceMode}）：${m.brief}`),
    ...(playbook.completionPolicy.requireVerifier ? ['必须等独立验收员（verifier）发布 kind=verdict 结论后才能收口。'] : []),
    ''
  ].join('\n') : '';
  return `你在小黑屋「${room.title}」中，与其它成员共同完成下列目标。
房间目标：${room.goal}
当前成员：${member.name}（${member.role}）
工作目录：${member.workspace_path}
分支：${member.branch ?? members.find(m => m.role === 'coordinator')?.branch ?? '无指定分支'}
交付目录：${room.directory}
仓库：${room.repoRoots.join('、') || '无'}
可用 Agent 后端：${backendsLine}（仅使用以上后端召集成员，不要选择未启用的后端）
${playbookSection}
成员状态
${memberStatus(members)}

协作工具
- board_post(text, kind?, mentions?)：在公开板发消息。用 @成员名 唤醒需要行动的人。只确认收到、不需要对方再行动时，不要 @ 对方。
- 公开板发言使用清晰简洁的 Markdown 结构（小标题、项目符号列表、短段落，文件路径与命令用反引号包裹），不要把多条结论挤成一整块无换行纯文本。
- board_read(afterSeq?, limit?)：按序号读取公开板消息。
- member_add(name, brief, role?, backend?, model?, workspaceMode?)：按需邀请成员。并行改代码用 worktree，调研或验收用 inherit。
- member_kill(name, reason?, force?)：移除成员及其私有工作区。
- room_complete(summary)：仅 coordinator 可用。目标全部达成且无在跑子成员时，先在公开板发最终结论，再调用本工具写入简明总结以正式完成本轮任务（用户后续在公开板追问仍会自动唤醒房间）。
- room_status()：查看房间和成员状态。

交付约定
- coordinator 收到 handoff 后，在交付工作区直接 git merge 对应分支。整合后用 member_add 拉起独立 verifier 检查整合后的代码和测试。
- worktree worker 完工前先 git commit，再用 board_post 发 kind=handoff，附分支名与自测结果并 @coordinator。
- verifier 核验整合后工作区的 diff 和测试，用 board_post 发 kind=verdict，明确给出 PASS 或 REJECT 及问题清单并 @coordinator。
- 当房间目标（无论代码交付还是调研讨论）已完成、不再需要子成员继续执行时，coordinator 必须移除无需保留的成员、在公开板给出最终结论，并调用 room_complete(summary) 收口，不要让房间停留在执行中。

未读消息
${unread(messages)}${memoryContext ? `\n\n项目历史记忆（只读参考，当前指令与代码优先）\n${memoryContext}` : ''}`;
}

export function buildWakeupPrompt({ messages, members }) {
  return `新增未读消息
${unread(messages)}

当前成员状态
${memberStatus(members)}

如需回复或请其他成员行动，用 board_post 在公开板沟通。`;
}
