// Owner-only projection. No writes, dispatch, approval tokens, or transcripts.
import { ContinuityStore } from './darwin-continuity.mjs';

const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ID=/^[a-f0-9]{64}$/;
const MAX_LOOKUPS=48, MAX_ITEMS=100;
const validId=id=>typeof id==='string'&&(UUID.test(id)||ID.test(id));
const revision=n=>Number.isSafeInteger(n)&&n>0;
function refs(values) {
  return Object.fromEntries(Object.entries(values).filter(([,value])=>validId(value)));
}

function ownRows(state,scope,name) {
  return Object.values(state[name]??{}).filter(row=>row?.scope?.project===scope.project&&row.scope.root===scope.root);
}

// Keep the durable task identity even if a new attempt or chat turn arrives.
// An index entry is not an acceptance receipt and never creates/claims work.
export function readTaskIndex({config,project,clock=Date.now}) {
  const store=new ContinuityStore({...config,project,clock}),state=store.read();
  const entries=[];
  for(const [group,kind,inspect] of [
    ['chatGoals','chat-goal','continuity chat-status'],
    ['goals','syntax-goal','continuity status'],
    ['repairGoals','repair','continuity repair-status'],
  ]){
    for(const row of ownRows(state,store.scope,group)){
      if(!validId(row.id)||!revision(row.revision)||typeof row.state!=='string'||!/^[a-z_]{2,30}$/.test(row.state))continue;
      entries.push({
        taskId:row.id,kind,state:row.state,revision:row.revision,inspect,
        updatedAt:Number.isSafeInteger(row.updatedAt)?row.updatedAt:null,
        ...refs({sessionId:row.session, turnId:row.steps?.at(-1)?.turnId,
          attemptId:row.attempt?.id??row.attempts?.at(-1)?.id, scheduleId:row.schedule?.id, dependencyId:row.dependency?.id}),
      });
    }
  }
  entries.sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0)||a.taskId.localeCompare(b.taskId)||a.kind.localeCompare(b.kind));
  return {project,count:entries.length,tasks:entries.slice(0,MAX_ITEMS),truncated:entries.length>MAX_ITEMS};
}

export function readDecisionInbox({records,config,project,inspectSession,clock=Date.now}) {
  const store=new ContinuityStore({...config,project,clock}), state=store.read(), now=store.now();
  const groups={waitingForOwner:[],review:[],inProgress:[],reconciliation:[]};
  const diagnostics={uninspectedSessions:0};
  function add(bucket,source,row,reason,inspect,extra={}) {
    if(!validId(row.id)||!revision(row.revision))return;
    groups[bucket].push({item:{source,id:row.id,revision:row.revision,state:row.state??row.status,reason,inspect,...extra},
      at:typeof row.updatedAt==='number'?row.updatedAt:Date.parse(row.updates?.at(-1)?.at??row.createdAt)||0});
  }
  for(const row of records.list()) {
    if(row.kind==='objection'&&row.status==='pending')add('waitingForOwner','objection',row,'decision-not-recorded','records show',{
      ...refs({decisionId:row.data.decisionId}),
    });
    if(row.kind==='rapport'&&row.status==='provisional')add('review','rapport',row,'preference-proposed','records show');
  }
  const inspected=new Map();
  function head(session) {
    if(!UUID.test(session??'')||typeof inspectSession!=='function'){diagnostics.uninspectedSessions++;return null;}
    if(inspected.has(session))return inspected.get(session);
    if(inspected.size>=MAX_LOOKUPS){diagnostics.uninspectedSessions++;return null;}
    let read=null;
    try {
      const observed=inspectSession(config,project,session);
      if(observed?.id===session)read=observed;
    } catch { /* A missing/invalid receipt is not owner authorization. */ }
    inspected.set(session,read);
    return read;
  }
  for(const row of ownRows(state,store.scope,'chatGoals')) {
    const extra=refs({sessionId:row.session,turnId:row.steps?.at(-1)?.turnId});
    const item=(bucket,reason)=>add(bucket,'chat-goal',row,reason,'continuity chat-status',extra);
    if(row.state==='unknown'){item('reconciliation','goal-outcome-unknown');continue;}
    if(!['awaiting_user_turn','awaiting_review'].includes(row.state))continue;
    const receipt=head(row.session);
    if(!receipt||receipt.state==='unknown'){item('reconciliation','session-unconfirmed');continue;}
    if(receipt.writerPresent||receipt.state==='running'){item('inProgress','session-active-or-unconfirmed');continue;}
    if(receipt.state!=='ready'){item('reconciliation','session-not-ready');continue;}
    if(row.state==='awaiting_user_turn'){
      if(!row.pending||row.pending.mode||(receipt.lastTurn?.id??null)!==row.pending.priorTurn)
        item('reconciliation','continuation-not-confirmed');
      else item('waitingForOwner','manual-continuation-not-submitted');
      continue;
    }
    const captured=row.steps?.at(-1);
    if(captured?.turnId&&receipt.lastTurn?.id===captured.turnId&&receipt.lastTurn.state==='answered')
      item('review','captured-turn-needs-acceptance');
    else item('reconciliation','captured-turn-no-longer-current');
  }
  for(const row of ownRows(state,store.scope,'schedules')) {
    if(row.state==='draft'&&Number.isSafeInteger(row.confirmBefore)&&now<row.confirmBefore)
      add('waitingForOwner','schedule',row,'unexpired-preview','continuity schedules',{confirmBefore:row.confirmBefore});
  }
  for(const row of ownRows(state,store.scope,'repairGoals')) {
    const extra=refs({attemptId:row.attempt?.id});
    if(row.state==='draft')add('waitingForOwner','repair',row,'repair-preview','continuity repair-status');
    else if(row.state==='written')add('review','repair',row,'write-receipt-needs-verification','continuity repair-status',extra);
    else if(row.state==='applying')add('reconciliation','repair',row,'write-outcome-unconfirmed','continuity repair-status',extra);
  }
  for(const row of ownRows(state,store.scope,'goals')) {
    const extra=refs({attemptId:row.attempts?.at(-1)?.id,scheduleId:row.schedule?.id,dependencyId:row.dependency?.id});
    if(row.state==='running')add('inProgress','syntax-goal',row,'claimed-without-final-receipt','continuity status',extra);
    if(row.state==='unknown')add('reconciliation','syntax-goal',row,'attempt-outcome-unknown','continuity status',extra);
  }
  const counts={};
  for(const [key,items] of Object.entries(groups)) {
    counts[key]=items.length;
    groups[key]=items.sort((a,b)=>b.at-a.at||a.item.id.localeCompare(b.item.id)).slice(0,MAX_ITEMS).map(x=>x.item);
  }
  return {project,counts,...groups,diagnostics};
}
