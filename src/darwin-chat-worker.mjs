import { randomUUID } from 'node:crypto';
import { useProjectTool } from './darwin-chat-tools.mjs';

export const workerActions = ['worker_create','worker_list','worker_status','worker_follow_up','worker_stop','worker_collect'];
const allowed = new Set(['list','search','read','check','finish','ask']);
const maxSteps = 4;
const maxWorkers = 3;
const maxConcurrent = 2;
const now = () => new Date().toISOString();
function fields(args, keys) {
  if (Object.keys(args).length !== keys.length || keys.some(k=>!Object.hasOwn(args,k))) throw new Error('子代理动作参数无效。');
}
function task(text) {
  if(typeof text!=='string'||!text.trim()||text.length>1500||/[\u0000-\u0008\u000b-\u001f]/.test(text))throw new Error('子代理任务必须是简短的只读问题。');
  return text;
}
export const workerSummary = w => w && ({
  id:w.id, revision:w.revision, role:w.role??'research', parentSessionId:w.parentSessionId, state:w.state, parentTurnId:w.parentTurnId, task:w.task, startedAt:w.startedAt, finishedAt:w.finishedAt,
  steps:w.steps.map(s=>({ action:s.action,state:s.state,fact:s.fact })),
  ...(w.answer?{ answer:w.answer }:{}),
});

// Legacy version-one journals retain their worker; promote only on the next dispatch.
export const currentWorkers = record => record.workers ?? (record.worker ? [record.worker] : []);
export const historicalWorkers = record => record.workerDispatches ?? record.workerHistory ?? [];

// Each local child is correlated to the parent's session and exact dispatch.
// Only its active revision can add a fact. Provider output never reopens it.
export function childManager({record,root,transport,save,parseReply,assertRoot,signal,diagnostic,visible=()=>true,guard=()=>{}}) {
  const active=new Map();
  const slots=new Set(); // retain a slot until a cancelled provider call actually settles
  function stop(job,state) {
    if(active.get(job.child.id)!==job)return;
    active.delete(job.child.id); // fence before aborting provider call
    job.controller.abort();
    if(currentWorkers(record).includes(job.child)&&job.child.state==='running') {
      job.child.state=state;
      job.child.finishedAt=now();
      save();
    }
  }
  function launch(text,parentTurnId,prior,role) {
    signal.throwIfAborted();
    if(slots.size>=maxConcurrent)throw new Error('同时运行的子代理已达上限。');
    const existing=currentWorkers(record);
    const child={ id:prior?.id??randomUUID(), revision:(prior?.revision??0)+1,
      parentSessionId:record.id,parentTurnId,role,task:text,state:'running',startedAt:now(),steps:[] };
    record.workerDispatches=prior ? [...historicalWorkers(record),workerSummary(prior)] : historicalWorkers(record);
    record.version=2;
    record.workers=prior ? existing.map(w=>w===prior?child:w) : [...existing,child];
    delete record.worker;
    delete record.workerHistory;
    save(); // persist exact identity and dispatch before any provider activity
    const controller=new AbortController(),deadline=AbortSignal.timeout(30000);
    const job={child,controller};
    active.set(child.id,job);
    slots.add(job);
    const combined=AbortSignal.any([signal,controller.signal,deadline]);
    const current=()=>active.get(child.id)===job&&currentWorkers(record).includes(child)&&!combined.aborted;
    const abort=()=>{if(active.get(child.id)===job)stop(job,deadline.aborted?'timed_out':'cancelled');};
    combined.addEventListener('abort',abort,{once:true});
    job.promise=(async()=>{
      const observations=[];
      try {
        while(current()&&child.steps.length<maxSteps) {
          guard(child);
          const output=await transport.decide({
            role:'worker',workerRole:role,goal:text,previous:prior&&workerSummary(prior),
            observations:observations.slice(-4),capabilities:[...allowed],
          },combined,()=>guard(child),parentTurnId);
          if(!current())return;
          guard(child);
          const reply=parseReply(output);
          const step={id:randomUUID(),action:reply.action,state:'proposed',at:now()};
          child.steps.push(step);save();
          if(!allowed.has(reply.action)) {
            step.state='rejected';
            child.state='blocked';
            break;
          }
          if(reply.action==='finish'||reply.action==='ask') {
            fields(reply.args,['text']);
            child.answer=task(reply.args.text);
            step.state='returned';
            child.state=reply.action==='ask'?'waiting':'answered';
            break;
          }
          const toolStart=Date.now();
          diagnostic?.('tool-start',{turnId:parentTurnId,phase:'worker',action:reply.action});
          try{
            assertRoot();
            const tool=await useProjectTool(root,reply.action,reply.args,{signal:combined,allowWrite:false});
            if(!current())return;
            step.state='observed';step.fact=tool.fact;
            observations.push({action:reply.action,result:tool.result});
          }catch{
            if(!current())return;
            step.state='rejected';
            observations.push({action:reply.action,result:{outcome:'rejected',reason:'只读工具或路径未核实。'}});
          }finally{
            diagnostic?.('tool-end',{turnId:parentTurnId,phase:'worker',action:reply.action,
              outcome:step.state,errorCode:step.state==='rejected'?'policy_denied':undefined,durationMs:Date.now()-toolStart});
          }
          save();
        }
        if(current()&&child.state==='running')child.state='incomplete';
      }catch {if(current())child.state='incomplete';}
      finally {
        slots.delete(job);
        combined.removeEventListener('abort',abort);
        if(active.get(child.id)===job){active.delete(child.id);child.finishedAt=now();save();}
      }
    })();
    // Store fail-closed state when possible; never resurrect this dispatch.
    void job.promise.catch(()=>{});
    return child;
  }
  function status(child,collect=false){
    const {answer,...summary}=workerSummary(child);
    return { fact:{childId:child.id,revision:child.revision,outcome:child.state},
      result:collect&&answer!==undefined?{...summary,answer}:summary };
  }
  return {
    async action(action,args,parentTurnId,actionSignal){
      actionSignal.throwIfAborted();
      if(action==='worker_list'){
        fields(args,[]);
        const workers=currentWorkers(record).filter(w=>w.parentSessionId===record.id&&visible(w));
        return {fact:{outcome:'listed',count:workers.length},result:{workers:workers.map(w=>status(w).result)}};
      }
      if(action==='worker_create'){
        const named=Object.hasOwn(args,'role');
        fields(args,named?['task','role']:['task']);
        const role=named?args.role:'research';
        if(typeof role!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(role))throw new Error('子代理角色无效。');
        const workers=currentWorkers(record);
        if(workers.length>=maxWorkers)throw new Error('本会话的子代理已达上限。');
        if(workers.some(w=>visible(w)&&(w.role??'research')===role))throw new Error('子代理角色已存在，请指定不同角色或追问。');
        return status(launch(task(args.task),parentTurnId,undefined,role));
      }
      fields(args,action==='worker_follow_up'?['id','revision','task']:['id','revision']);
      const child=currentWorkers(record).find(w=>w.id===args.id&&visible(w));
      if(!child||child.parentSessionId!==record.id||child.id!==args.id||child.revision!==args.revision)
        throw new Error('子代理会话或派发版本不匹配。');
      if(action==='worker_status')return status(child);
      if(action==='worker_follow_up') {
        if(child.state==='running'||child.revision>=3)throw new Error('子代理尚未结束或已达到追问上限。');
        return status(launch(task(args.task),parentTurnId,child,child.role??'research'));
      }
      if(action==='worker_stop') {
        if(child.state==='running'&&active.has(child.id))stop(active.get(child.id),'cancelled');
        return status(child);
      }
      if(action==='worker_collect') {
        const job=active.get(child.id);
        if(child.state==='running'&&job?.child===child) {
          let finish;
          const aborted=new Promise(resolve=>{finish=resolve;});
          actionSignal.addEventListener('abort',finish,{once:true});
          job.controller.signal.addEventListener('abort',finish,{once:true});
          try {
            if(!actionSignal.aborted&&!job.controller.signal.aborted)await Promise.race([job.promise,aborted]);
          } finally {
            actionSignal.removeEventListener('abort',finish);
            job.controller.signal.removeEventListener('abort',finish);
          }
          actionSignal.throwIfAborted();
        }
        return status(child,true);
      }
      throw new Error('子代理动作未开放。');
    },
    cancelTurn(turnId){for(const job of active.values())if(job.child.parentTurnId===turnId)stop(job,'cancelled');},
    close(){for(const job of active.values())stop(job,'cancelled');},
  };
}
