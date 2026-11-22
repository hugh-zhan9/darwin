import { integrationConfig } from '../../packages/god-core/integrations.mjs';
import assert from 'node:assert/strict';
import { workbenchFixture } from './workbench.mjs';
import { RoomStart } from '../../packages/god-workflow/room/start.mjs';
import { defaultMembers } from '../../packages/god-workflow/room/team.mjs';
import { roomBasis } from '../../packages/god-workflow/room/protocol.mjs';

export async function roomFixture(t, { directory = false, directoryRoot = false, members = defaultMembers(), concurrency = 1, integrations, beforeStart } = {}) {
  const f = workbenchFixture(t); if(directoryRoot)f.config.projects.p=f.dir; f.config.maxConcurrentRuns = concurrency; f.config.maxConcurrentPerAgent = concurrency;
  for (const agent of f.agents) {
    agent.configuredModel = async (_cwd, requested) => requested ?? 'frozen-fixture-model'; agent.resolveModel = async (_id, model) => model;
    const start = agent.start;
    agent.start = async (id, input, accepted, model) => { assert.equal(model, 'frozen-fixture-model'); f.threads.get(id).model = model; const turn = await start(id, input, accepted); f.calls.at(-1).model = model; return turn; };
    agent.assertExecutionEnded = async (id, turnId) => { const thread = await agent.read(id, true); assert.equal(thread.status.type, 'idle'); assert.equal(thread.turns.at(-1).id, turnId); assert.ok(['completed','failed','interrupted','cancelled'].includes(thread.turns.at(-1).status)); };
  }
  const request = { projectId: 'p', objectId: '42', type: 'story', templateId: 'default', templateRevision: 0, members, ...(directory ? { directoryMode: true, directory: directoryRoot ? f.dir : f.repo } : {}) };
  if(integrations)f.w.integrationDefaults=integrationConfig({...f.config,integrations});
  if(beforeStart)await beforeStart(f);
  const prepared = await f.w.rooms.prepare(request), result = await new RoomStart(f.w.rooms).start({ ...request, requestKey: 'room-fixture-start', integrationDigest: prepared.integrationDigest, prepareHash: prepared.prepareHash });
  const id = result.deliveryId, r = f.w.roomRunner;
  const row = () => r.row(id), attempts = () => f.w.db.all('attempt').filter(a => a.deliveryId === id), active = () => attempts().filter(a => a.active);
  const plan = (commands = [], a = active().find(a => a.purpose === 'coordinate')) => ({ protocol: 'room-plan/v1', expectedPlanVersion: row().planVersion, basis: a.basis, consumedThroughSeq: a.maxSeq, commands, summary: '安排或等待' });
  const finish = async (a, value, status = 'completed') => {
    const thread = f.threads.get(a.sessionId), turn = thread.turns.at(-1), text = typeof value === 'string' ? value : JSON.stringify(value);
    turn.items = [{ type: 'agentMessage', text }]; turn.status = status; thread.status.type = 'idle';
    const agent = f.gateway.agents.get(a.backend);
    await agent.eventHandler({ type: 'message', sessionId: a.sessionId, runId: a.turnId, text });
    await agent.eventHandler({ type: 'completed', sessionId: a.sessionId, runId: a.turnId, status });
    await f.w.idle();
  };
  const start = async () => { await f.w.schedule(id); await f.w.idle(); return active().find(a => a.purpose === 'coordinate'); };
  const task = (taskId = 'analysis-task', extra = {}) => ({ type: 'put_task', taskId, memberId: 'developer', stage: row().stage, kind: row().stage === 'analyze' ? 'analysis' : 'design', objective: '读取并整理证据', dependencies: [], repoIndex: directory && !row().scopeSelected ? null : 0, expectedArtifacts: ['analysis'], ...extra });
  const memberResult = (a, extra = {}) => ({ protocol: 'room-result/v1', taskId: a.roomTaskId, basis: a.basis, status: 'completed', summary: '完整分析', documents: [{ kind: 'analysis', summary: '分析', document: '# 完整需求分析\n验证范围与来源证据。' }], artifactRefs: [], questions: [], blockers: [], ...extra });
  return { ...f, id, r, row, attempts, active, plan, finish, start, task, memberResult, basis: () => roomBasis(row()) };
}
