import { randomUUID } from 'node:crypto';
import { useProjectTool } from './darwin-chat-tools.mjs';

export const workerActions = ['worker_create','worker_status','worker_follow_up','worker_stop','worker_collect'];
const allowed = new Set(['list','search','read','check','finish','ask']);
const maxSteps = 4;
const now = () => new Date().toISOString();
function fields(args, keys) {
  if (Object.keys(args).length !== keys.length || keys.some(k=>!Object.hasOwn(args,k))) throw new Error('子代理动作参数无效。');
}
function task(text) {
  if(typeof text!=='string'||!text.trim()||text.length>1500||/[\u0000-\u0008\u000b-\u001f]/.test(text))throw new Error('子代理任务必须是简短的只读问题。');
  return text;
}
export const workerSummary = w => w && ({
  id:w.id, revision:w.revision, state:w.state, parentTurnId:w.parentTurnId, task:w.task, startedAt:w.startedAt, finishedAt:w.finishedAt,
  steps:w.steps.map(s=>({ action:s.action,state:s.state,fact:s.fact })),
  ...(w.answer?{ answer:w.answer }:{}),
});

// One local child, correlated to the parent's session and exact dispatch.
// Only its active revision can add a fact. Provider output never reopens it.
export function childManager({record,root,transport,save,parseReply,assertRoot,signal}) {
  let active;
  function stop(state) {
    if(!active)return;
    const job=active;
    active=undefined; // fence before aborting provider call
    job.controller.abort();
    if(record.worker?.revision===job.revision&&record.worker.state==='running') {
      record.worker.state=state;
      record.worker.finishedAt=now();
      save();
    }
  }
  function launch(text,parentTurnId,prior) {
    signal.throwIfAborted();
    const child={ id:prior?.id??randomUUID(), revision:(prior?.revision??0)+1,
      parentSessionId:record.id,parentTurnId,task:text,state:'running',startedAt:now(),steps:[] };
    if(prior)record.workerHistory=[...(record.workerHistory??[]),workerSummary(prior)];
    record.worker=child;
    save(); // persist exact identity and dispatch before any provider activity
    const controller=new AbortController(),deadline=AbortSignal.timeout(30000);
    const job={revision:child.revision,controller};
    active=job;
    const combined=AbortSignal.any([signal,controller.signal,deadline]);
    const current=()=>active===job&&record.worker===child&&!combined.aborted;
    const abort=()=>{if(active===job)stop(deadline.aborted?'timed_out':'cancelled');};
    combined.addEventListener('abort',abort,{once:true});
    job.promise=(async()=>{
      const observations=[];
      try {
        while(current()&&child.steps.length<maxSteps) {
          const reply=parseReply(await transport.decide({
            role:'worker',goal:text,previous:prior&&workerSummary(prior),
            observations:observations.slice(-4),capabilities:[...allowed],
          },combined));
          if(!current())return;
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
          }
          save();
        }
        if(current()&&child.state==='running')child.state='incomplete';
      }catch {if(current())child.state='incomplete';}
      finally {
        combined.removeEventListener('abort',abort);
        if(active===job){active=undefined;child.finishedAt=now();save();}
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
      if(action==='worker_create'){
        fields(args,['task']);
        if(record.worker)throw new Error('一个会话只允许一个子代理，请用追问继续。');
        return status(launch(task(args.task),parentTurnId));
      }
      fields(args,action==='worker_follow_up'?['id','revision','task']:['id','revision']);
      const child=record.worker;
      if(!child||child.parentSessionId!==record.id||child.id!==args.id||child.revision!==args.revision)
        throw new Error('子代理会话或派发版本不匹配。');
      if(action==='worker_status')return status(child);
      if(action==='worker_follow_up') {
        if(child.state==='running'||child.revision>=3)throw new Error('子代理尚未结束或已达到追问上限。');
        return status(launch(task(args.task),parentTurnId,child));
      }
      if(action==='worker_stop') {
        if(child.state==='running')stop('cancelled');
        return status(child);
      }
      if(action==='worker_collect') {
        const job=active;
        if(child.state==='running'&&job?.revision===child.revision) {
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
    close(){stop('cancelled');},
  };
}
