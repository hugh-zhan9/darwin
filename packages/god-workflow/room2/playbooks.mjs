export const ROOM2_PLAYBOOKS = [
  {
    id: 'general', name: '通用协作',
    guidance: '根据目标灵活拆分任务，按需邀请成员，汇总结论与证据。',
    completionPolicy: { requireVerifier: false },
    suggestedRoster: []
  },
  {
    id: 'investigate', name: '只读排查',
    guidance: '全员只读排查，不修改代码。沿调用链定位根因，区分已证实的事实和待验证的推断。',
    completionPolicy: { requireVerifier: false },
    suggestedRoster: [
      { name: 'analyst', role: 'worker', workspaceMode: 'inherit', brief: '只读排查根因并给出文件、行号与调用链证据，不修改代码。' }
    ]
  },
  {
    id: 'feature-review', name: '开发 + 独立验收',
    guidance: '开发成员提交并交接后，由协调员合并分支，再邀请独立验收员检查整合结果。',
    completionPolicy: { requireVerifier: true },
    suggestedRoster: [
      { name: 'dev', role: 'worker', workspaceMode: 'worktree', brief: '在独立 worktree 实现改动并提交，附自测结果 handoff 给 @coordinator。' },
      { name: 'verifier', role: 'verifier', workspaceMode: 'inherit', brief: '在整合后工作区独立审查 diff 与测试并发布 kind=verdict 结论。' }
    ]
  },
  {
    id: 'compare-review', name: '双视角评审',
    guidance: '请两位成员先独立评审，再对照证据汇总共识、分歧与建议。',
    completionPolicy: { requireVerifier: false },
    suggestedRoster: [
      { name: 'impl-a', role: 'worker', workspaceMode: 'inherit', brief: '从架构与边界风险角度独立评审方案。' },
      { name: 'impl-b', role: 'worker', workspaceMode: 'inherit', brief: '从最小实现与测试覆盖角度独立评审方案。' }
    ]
  },
  {
    id: 'race', name: '竞速择优（Race）',
    guidance: '多位协作者在各自独立 worktree 中并行实现同一目标并提交自测证据；独立验收员横向对比各分支 diff、边界风险与测试结果，选出最优方案发布 kind=verdict，再由协调员合并胜出分支并清理其余 worktree。',
    completionPolicy: { requireVerifier: true },
    suggestedRoster: [
      { name: 'racer-a', role: 'worker', workspaceMode: 'worktree', brief: '在独立 worktree 实现完整目标并提交自测证据，完成后 handoff 给 @coordinator。' },
      { name: 'racer-b', role: 'worker', workspaceMode: 'worktree', brief: '在独立 worktree 用不同思路或更简洁实现完成同一目标并提交自测证据，完成后 handoff 给 @coordinator。' },
      { name: 'verifier', role: 'verifier', workspaceMode: 'inherit', brief: '独立对比各 racer 分支的 diff、边界处理与实测证据，选出最优实现（或指出均需返工的原因）并发布 kind=verdict 给 @coordinator。' }
    ]
  }
];

export function listPlaybooks() {
  return ROOM2_PLAYBOOKS;
}

export function getPlaybook(id) {
  return ROOM2_PLAYBOOKS.find(playbook => playbook.id === id);
}
