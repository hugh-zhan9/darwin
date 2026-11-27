import { requireValue } from '../../god-core/errors.mjs';
import { hash } from '../store.mjs';

export class RoomSessions {
  constructor(runner) { this.r = runner; this.db = runner.db; this.store = this.db.store; }
  key(a) { return hash([a.deliveryId, a.memberId, a.stage, a.repoIndex, a.purpose,...(a.purpose==='review'?[a.reviewRoundId,a.axis]:[])]); }
  get(a) { return this.store.db.prepare('SELECT * FROM wb_room_sessions WHERE binding_key=?').get(this.key(a)); }
  async prepare(a, cwd) {
    const r = this.r, agent = r.agent(a), saved = this.get(a);
    if (a.purpose === 'coordinate') {
      const main = r.row(a.deliveryId).stageSessions?.[a.stage];
      requireValue(saved ? main?.sessionId === saved.session_id && main.memberId === a.memberId && main.backend === a.backend && main.mode === a.mode && main.model === a.model && main.cwd === saved.cwd : !main, 'session_unavailable', '阶段主会话登记不匹配，未创建替代会话。');
    }
    if (saved) {
      requireValue(saved.delivery_id === a.deliveryId && saved.member_id === a.memberId && saved.stage === a.stage && saved.repo_index === a.repoIndex && saved.purpose === a.purpose && saved.mode === a.mode && saved.model === a.model && saved.cwd === cwd, 'session_unavailable', '原成员会话用途或工作区不匹配，未创建替代会话。');
      const prior = this.db.session(saved.session_id), old = prior && this.db.get('attempt', prior.attempt_id), run = old && this.store.runRecord(old.runId);
      requireValue(old && old.backend === a.backend && !old.active && old.memberId === a.memberId && run?.executionEnded, 'session_unavailable', '原成员运行尚未确认结束。');
      const ready = await agent.resume(saved.session_id);
      requireValue(r.valid(a.id), 'stale_action', '会话准备期间任务已变化。');
      requireValue(ready?.id === saved.session_id && ready.cwd === cwd && ready.status?.type === 'idle' && (!ready.model || ready.model === a.model) && !r.g.activeTurn(ready), 'session_unavailable', '原生会话缺失或未确认空闲，未创建替代会话。');
      this.db.atomic(() => {
        requireValue(r.valid(a.id), 'stale_action', '会话准备期间任务已变化。');
        this.db.reuseSession(saved.session_id, a.id, a.mode);
        a = this.db.update('attempt', a.id, this.db.get('attempt', a.id).revision, { state: 'preparing', sessionId: saved.session_id, cwd, previousExecutionAttemptId: old.turnId ? old.id : old.previousExecutionAttemptId ?? null });
        this.store.updateRun(a.runId, { sessionId: saved.session_id,...r.continuity.runBinding(saved.session_id) });
      });
      return a;
    }
    const earlier = this.db.all('attempt').find(old => old.id !== a.id && this.key(old) === this.key(a) && (old.sessionId || old.state === 'creating' || old.state === 'unknown'));
    requireValue(!earlier, 'session_unavailable', '原会话创建身份尚未核实，不能新建替代会话。');
    a = this.db.update('attempt', a.id, a.revision, { state: 'creating', cwd });
    const session = await agent.create(cwd, a.mode, {model:a.model});
    // Even if the epoch changed while create was in flight, retain the returned
    // native identity. It is evidence to inspect, not permission to submit.
    this.db.atomic(() => {
      const current = this.db.get('attempt', a.id);
      requireValue(current?.active && current.state === 'creating', 'session_unavailable', '创建返回对应的意图已变化，保留原身份等待核实。');
      requireValue(session?.id && session.cwd === cwd && !this.store.route(session.id) && !this.store.workSession(session.id) && !this.store.collaborationMember(session.id), 'session_unavailable', '新会话身份或目录不匹配。');
      this.db.addSession(session.id, a.id, a.mode);
      this.store.db.prepare('INSERT INTO wb_room_sessions VALUES (?,?,?,?,?,?,?,?,?,?)').run(this.key(a), session.id, a.deliveryId, a.memberId, a.stage, a.repoIndex, a.purpose, a.mode, a.model, cwd);
      a = this.db.update('attempt', a.id, current.revision, { state: 'preparing', sessionId: session.id });
      // Native creation is not a submitted Run; bind its Run after epoch-zero adoption.
      if (a.purpose === 'coordinate') {
        const d = r.row(a.deliveryId);
        requireValue(!d.stageSessions?.[a.stage], 'session_unavailable', '阶段主会话已存在。');
        r.update(d.id, { stageSessions: { ...d.stageSessions, [a.stage]: { sessionId: session.id, memberId: a.memberId, backend: a.backend, mode: a.mode, model: a.model, cwd } } });
      }
    });
    const ready = await agent.resume(session.id);
    requireValue(r.valid(a.id), 'stale_action', '会话准备期间任务已变化。');
    requireValue(ready?.id === session.id && ready.cwd === cwd && ready.status?.type === 'idle' && !r.g.activeTurn(ready), 'session_unavailable', '新会话未确认空闲，未提交任务。');
    const binding=await r.continuity.enable(a,ready,{fresh:true});this.store.updateRun(a.runId,{sessionId:session.id,...binding,contextModelRevision:this.store.sessionMetadata(session.id)?.model_revision??0});
    return a;
  }
}
