const memberStatus = members => members.map(member => `- ${member.name}（${member.role}）: ${member.state}`).join('\n');
const unread = messages => messages.map(message => `[#${message.seq}] ${message.senderName} (${message.kind}): ${message.body}`).join('\n');

export function buildInitialPrompt({ room, member, members, messages }) {
  return `你在小黑屋「${room.title}」中，与其它成员共同完成下列目标。
房间目标：${room.goal}
当前成员：${member.name}（${member.role}）
工作目录：${member.workspace_path}
分支：${member.branch ?? members.find(m => m.role === 'coordinator')?.branch ?? '无指定分支'}
交付目录：${room.directory}
仓库：${room.repoRoots.join('、') || '无'}

成员状态
${memberStatus(members)}

协作工具
- board_post(text, kind?, mentions?)：在公开板发消息。用 @成员名 唤醒需要行动的人。只确认收到、不需要对方再行动时，不要 @ 对方。
- board_read(afterSeq?, limit?)：按序号读取公开板消息。
- member_add(name, brief, role?, backend?, model?, workspaceMode?)：按需邀请成员。并行改代码用 worktree，调研或验收用 inherit。
- member_kill(name, reason?, force?)：移除成员及其私有工作区。
- room_status()：查看房间和成员状态。

交付约定
- coordinator 收到 handoff 后，在交付工作区直接 git merge 对应分支。整合后用 member_add 拉起独立 verifier 检查整合后的代码和测试。
- worktree worker 完工前先 git commit，再用 board_post 发 kind=handoff，附分支名与自测结果并 @coordinator。
- verifier 核验整合后工作区的 diff 和测试，用 board_post 发 kind=verdict，明确给出 PASS 或 REJECT 及问题清单并 @coordinator。

未读消息
${unread(messages)}`;
}

export function buildWakeupPrompt({ messages, members }) {
  return `新增未读消息
${unread(messages)}

当前成员状态
${memberStatus(members)}

如需回复或请其他成员行动，用 board_post 在公开板沟通。`;
}
