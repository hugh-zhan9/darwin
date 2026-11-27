// A generic chat-based goal keeps its own owner-reviewed outcome; it does not inherit chat permissions.
import { randomUUID } from 'node:crypto';
import { assertDarwinModelBinding, inspectChatReceipt, runDarwinChat } from './darwin-chat.mjs';

const idPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const safe=(v,n)=>typeof v==='string'&&!!v.trim()&&v.length<=n&&
  !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(v);
const fail=message=>{throw new Error(message);};

function ownGoal(state,id,scope) {
  const row=state.chatGoals?.[id];
  if(!idPattern.test(id??'')||!row||row.id!==id||row.scope.project!==scope.project||row.scope.root!==scope.root)
    fail('该着落目标不属于当前项目。');
  return row;
}
function expect(row,revision) {
  if(!Number.isSafeInteger(revision)||row.revision!==revision)fail('着落目标版本已变化。');
}
function bump(row,t) {row.revision++;row.updatedAt=t;return row;}
function settled(receipt) {
  if(receipt.writerPresent||receipt.state==='running'||receipt.state==='unknown')
    fail('原会话仍运行或有未确认动作。此操作不会接管或重放。');
  return receipt.lastTurn??null;
}
function artifactReceipts(turn) {
  return (turn.verifiedArtifacts??[]).filter(a=>safe(a.path,500)&&/^[a-f0-9]{64}$/.test(a.digest??'')&&a.profile==='node-syntax/v1')
    .slice(0,8).map(({path,digest,profile})=>({path,digest,profile}));
}

export class ChatGoalBridge {
  constructor(store,{inspect=inspectChatReceipt}={}) {this.store=store;this.inspect=inspect;}
  receipt(session) {
    if(!idPattern.test(session??''))fail('须提供精确的 Darwin 会话 ID。');
    const {root,scope,stateDir}=this.store;
    return this.inspect({root,stateDir},scope.project,session);
  }
  get(id) {return structuredClone(ownGoal(this.store.read(),id,this.store.scope));}
  list() {
    const {scope}=this.store;
    return structuredClone(Object.values(this.store.read().chatGoals??{}).filter(x=>x.scope.project===scope.project&&x.scope.root===scope.root));
  }
  bind({session,goal,acceptance}) {
    if(!safe(goal,1000)||!safe(acceptance,750))fail('请说明目标和由人明确确认的验收条件。');
    const start=settled(this.receipt(session));
    return this.store.write((s,t)=>{
      s.chatGoals??={};
      const id=randomUUID();
      return s.chatGoals[id]={id,scope:this.store.scope,session,revision:1,state:'ready',createdAt:t,updatedAt:t,
        contract:{goal,acceptance,kind:'owner-review/v1',permissions:'no-authority-transfer'},
        startingTurn:start?.id??null, steps:[]};
    });
  }
  handoff(id,revision) {
    const row=this.get(id);expect(row,revision);
    const last=row.steps.at(-1);
    let needsReconciliation=row.state==='unknown'||row.state==='awaiting_user_turn';
    if(row.state==='awaiting_review') {
      const head=this.receipt(row.session);
      needsReconciliation=head.writerPresent||head.state!=='ready'||head.lastTurn?.id!==last?.turnId;
    }
    // This is a transportable audit snapshot, not a dispatch or source of authorization.
    // Do not export prompts, model answers, private history or owner evidence prose.
    return {
      format:'darwin-goal-handoff/v1',
      goal:{id:row.id,revision:row.revision,project:row.scope.project,session:row.session,
        intent:row.contract.goal,acceptance:row.contract.acceptance,state:row.state},
      lastCaptured:last?{turnId:last.turnId,state:last.receiptState,observedAt:last.at,artifacts:last.artifacts}:null,
      acceptedByOwner:row.ownerAcceptance?{at:row.ownerAcceptance.at,turnId:row.ownerAcceptance.turnId}:null,
      next:needsReconciliation?'reconcile-only':row.state==='accepted_by_user'?'complete':row.state==='awaiting_review'?'owner-review':'fresh-scoped-follow-up',
      permissions:'none',
    };
  }
  prepare(id,revision,note,{readOnly=false}={}) {
    if(!safe(note,430))fail('续接必须是简短的新情况、证据或下一步，不能自动重放原请求。');
    const current=this.get(id);
    const prior=settled(this.receipt(current.session));
    return this.store.write((s,t)=>{
      const row=ownGoal(s,id,this.store.scope);expect(row,revision);
      if(!['ready','awaiting_review','blocked'].includes(row.state)||row.steps.length>=16)fail('当前状态不可发起续接，或已达次序上限。');
      const token=randomUUID(), prefix='[Darwin goal '+row.id+' '+token+']';
      if(note===row.contract.goal)fail('请填写新的证据或下一步，不要重放原请求。');
      const prompt=prefix+' 继续同一个目标：'+row.contract.goal+'；验收条件：'+row.contract.acceptance+'；新情况或下一步：'+note;
      row.pending={prefix,prompt,priorTurn:prior?.id??null,at:t,...(readOnly?{mode:"read-only/v1"}:{})};
      row.state='awaiting_user_turn';bump(row,t);
      return {id,revision:row.revision,session:row.session,prompt,priorTurn:row.pending.priorTurn,
        next:'在同一项目使用 darwin agent chat --resume SESSION，通过现有权限流程发送这条新续接提示。此命令未调用模型。'};
    });
  }
  capture(id,revision) {
    const current=this.get(id),turn=settled(this.receipt(current.session));
    return this.store.write((s,t)=>{
      const row=ownGoal(s,id,this.store.scope);expect(row,revision);
      if(row.state!=='awaiting_user_turn'||!turn||turn.id===row.pending.priorTurn||row.steps.some(x=>x.turnId===turn.id)||
         turn.prompt!==row.pending.prompt||!idPattern.test(turn.id??''))
        fail('尚无这次续接请求对应的精确新回执。');
      const step={turnId:turn.id,receiptState:turn.state,at:t,artifacts:artifactReceipts(turn)};
      row.steps.push(step);delete row.pending;
      row.state=turn.state==='answered'?'awaiting_review':'blocked';
      bump(row,t);return row;
    });
  }
  accept(id,revision,evidence) {
    if(!safe(evidence,800))fail('由你确认时须简述满足验收条件的依据。');
    const current=this.get(id),turn=settled(this.receipt(current.session));
    return this.store.write((s,t)=>{
      const row=ownGoal(s,id,this.store.scope);expect(row,revision);
      const accepted=row.steps.at(-1);
      if(row.state!=='awaiting_review'||!turn||turn.state!=='answered'||turn.id!==accepted?.turnId)
        fail('没有可审核的精确当前回执，不能确认完成。');
      row.ownerAcceptance={at:t,turnId:turn.id,evidence};
      row.state='accepted_by_user';bump(row,t);return row;
    });
  }
  abandon(id,revision) {
    return this.store.write((s,t)=>{
      const row=ownGoal(s,id,this.store.scope);expect(row,revision);
      if(row.state!=='awaiting_user_turn')fail('当前没有待认领的续接。');
      row.state='unknown';
      row.unconfirmed={prefix:row.pending.prefix,at:t};delete row.pending;
      bump(row,t);return row;
    });
  }
}

// Executes one explicitly authorized, newly scoped chat turn. A failed or interrupted
// attempt leaves the reservation available for capture or abandonment, never dispatch again.
export async function continueReadOnly(bridge,{id,revision,note,transport,signal=new AbortController().signal}) {
  if(typeof transport?.decide!=='function')fail('缺少已授权的模型连接。');
  signal.throwIfAborted();
  if(transport.binding)assertDarwinModelBinding(bridge.receipt(bridge.get(id).session),transport);
  const pending=bridge.prepare(id,revision,note,{readOnly:true});
  const {root,stateDir,scope:{project}}=bridge.store;
  let sent=false;
  await runDarwinChat({config:{root,stateDir},options:{project,resume:pending.session,write:false,worker:false},signal,
    transport:{selection:transport.selection,binding:transport.binding,decide(input,turnSignal,beforeDispatch) {
      return transport.decide({...input,capabilities:input.capabilities.filter(x=>x!=='edit')},turnSignal,beforeDispatch);
    }},
    io:{async question() {
      if(sent||signal.aborted)return null;
      // The chat writer lock is held here: an intervening session turn must not change the task's context.
      const head=bridge.receipt(pending.session);
      const goal=bridge.get(id);
      if(head.state!=='ready'||(head.lastTurn?.id??null)!==pending.priorTurn||
         goal.revision!==pending.revision||goal.pending?.prompt!==pending.prompt)
        fail('会话或目标已变化；未发送续接请求。');
      sent=true;
      return pending.prompt;
    },progress(){},answer(){},async confirm(){return false;}}});
  const goal=bridge.capture(id,pending.revision);
  // When a later chat turn exists, never present its answer as this goal's outcome.
  const last=bridge.receipt(pending.session).lastTurn;
  return {goal,...(last?.id===goal.steps.at(-1)?.turnId&&last.answer?{answer:last.answer}:{})};
}
