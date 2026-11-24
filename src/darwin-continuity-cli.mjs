import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { ContinuityStore, watchContinuity } from './darwin-continuity.mjs';
import { serveDarwinSchedules } from './darwin-schedule-service.mjs';
import { RepairGoalDriver } from './darwin-continuity-repair.mjs';
import { ChatGoalBridge, continueReadOnly } from './darwin-continuity-chat.mjs';

const usage='darwin agent continuity <chat-bind|chat-goals|chat-status|chat-handoff|chat-continue|chat-run-read-only|chat-capture|chat-accept|chat-abandon|repair-preview|repair-approve|repair-cancel|repair-status|repair-apply|repair-verify|repair-run|goal-create|goals|status|run|pause|resume|defer|resolve|cancel|unknown|schedule-preview|schedule-confirm|schedule-cancel|schedules|tick|watch|serve|notices|ack> --project NAME [--config PATH]';
const operationFlags={
  'chat-bind':['session','goal','acceptance'], 'chat-goals':[], 'chat-status':['id'], 'chat-handoff':['id','revision'],
  'chat-continue':['id','revision','note'], 'chat-run-read-only':['id','revision','note'], 'chat-capture':['id','revision'],
  'chat-accept':['id','revision','evidence'], 'chat-abandon':['id','revision'],
  'repair-preview':['path','pointer','value'], 'repair-status':['id'], 'repair-approve':['id','revision'], 'repair-cancel':['id','revision'],
  'repair-apply':['id','revision'], 'repair-verify':['id','revision'], 'repair-run':['id','revision'],
  'goal-create':['goal','path'], goals:[], status:['id'], run:['id','revision'], pause:['id','revision'],
  resume:['id','revision'], defer:['id','revision','reason'], resolve:['id','revision','dependency','evidence'],
  cancel:['id','revision'], unknown:['id','revision','attempt'],
  'schedule-preview':['when','goal','path'], 'schedule-confirm':['id','revision'],
  'schedule-cancel':['id','revision'], schedules:[], tick:[], watch:[], serve:[], notices:[], ack:['id'],
};
const own=(x,k)=>Object.hasOwn(x,k);
const optionalFlags={'schedule-preview':['notify','grace-minutes']};

export function parseContinuityArgs(args) {
  const [operation,...flags]=args;
  if(!own(operationFlags,operation))throw new Error(usage);
  const opts={operation};
  const allowed=['project','config',...operationFlags[operation],...(optionalFlags[operation]??[])];
  for(let i=0;i<flags.length;i++){
    if(operation==='chat-run-read-only'&&flags[i]==='--allow-provider'&&!opts.allowProvider){opts.allowProvider=true;continue;}
    if(operation==='tick'&&flags[i]==='--check'&&!opts.check){opts.check=true;continue;}
    const key=flags[i].startsWith('--')?flags[i].slice(2):null;
    const value=flags[++i];
    if(!allowed.includes(key)||own(opts,key)||!value||value.startsWith('--'))throw new Error(usage);
    opts[key]=value;
  }
  if(!/^[\w-]{1,128}$/.test(opts.project??'')||operationFlags[operation].some(k=>!own(opts,k)))throw new Error(usage);
  if(opts.revision!==undefined){
    if(!/^\d{1,12}$/.test(opts.revision)||Number(opts.revision)<1)throw new Error('记录版本须为正整数。');
    opts.revision=Number(opts.revision);
  }
  if(own(opts,'grace-minutes')&&!/^\d{1,6}$/.test(opts['grace-minutes']))throw new Error('补跑期限须为正整数分钟。');
  if(operation==='chat-run-read-only'&&!opts.allowProvider)throw new Error('此命令会把续接提示、近期摘要与项目内读取结果发送给已配置模型。请明确提供 --allow-provider。');
  return opts;
}

function configured(path,project) {
  const fd=openSync(resolve(path),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let c;
  try {
    const info=fstatSync(fd);
    if(!info.isFile()||info.uid!==process.getuid()||info.size>64*1024)throw new Error('计划配置无效。');
    c=JSON.parse(readFileSync(fd,'utf8'));
  } finally {closeSync(fd);}
  if(!c.projects||!own(c.projects,project))throw new Error('未配置该项目。');
  const full=value=>{
    if(typeof value!=='string')throw new Error('项目或状态路径无效。');
    if(value.startsWith('~/'))return join(homedir(),value.slice(2));
    if(isAbsolute(value))return value;
    throw new Error('项目或状态路径须为绝对路径。');
  };
  return {project,root:full(c.projects[project]),stateDir:full(c.stateDir??'~/.local/state/feishu-codex-gateway'),modelProviders:c.modelProviders,defaultModel:c.defaultModel};
}

export async function runContinuityCli(args,defaultConfig,{emit=record=>console.log(JSON.stringify(record)),clock=Date.now,createTransport,announce=message=>console.error(message)}={}) {
  if(args.length===1&&args[0]==='--help'){emit({usage,flags:operationFlags,optionalFlags,notificationRules:{changed:'结果变化（默认）',problem:'仅失败或未确认',always:'每次有回执',never:'不通知'},providerConsent:'chat-run-read-only requires --allow-provider; goals remain owner-reviewed',example:'schedule-preview --project NAME --when "每隔 30 分钟共 3 次" --goal "确认模块语法" --path "src/example.mjs"'});return;}
  const o=parseContinuityArgs(args);
  const config=configured(o.config??defaultConfig,o.project);
  const store=new ContinuityStore({...config,clock});
  const {id,revision}=o;
  const bridge=new ChatGoalBridge(store);
  const repair=new RepairGoalDriver(store);
  let result;
  switch(o.operation) {
    case 'chat-bind':result=bridge.bind(o);break;
    case 'chat-goals':result=bridge.list();break;
    case 'chat-status':result=bridge.get(id);break;
    case 'chat-handoff':result=bridge.handoff(id,revision);break;
    case 'chat-continue':result=bridge.prepare(id,revision,o.note);break;
    case 'chat-run-read-only': {
      const controller=new AbortController(), stop=()=>controller.abort();
      process.once('SIGINT',stop);process.once('SIGTERM',stop);
      let transport;
      try {
        if(createTransport)transport=await createTransport(config);
        else {
          const {createDarwinTransport,describeDarwinModel}=await import('./darwin-chat-http.mjs');
          const target=describeDarwinModel(config);
          announce('已显式允许 Darwin 向 '+JSON.stringify(target.selection.provider+'/'+target.selection.id)+
            ' '+JSON.stringify(target.destination)+' 发送该会话的续接。');
          transport=await createDarwinTransport(config);
        }
        result=await continueReadOnly(bridge,{id,revision,note:o.note,transport,signal:controller.signal});
      } finally {
        process.off('SIGINT',stop);process.off('SIGTERM',stop);
        await transport?.close?.();
      }
      break;
    }
    case 'chat-capture':result=bridge.capture(id,revision);break;
    case 'chat-accept':result=bridge.accept(id,revision,o.evidence);break;
    case 'chat-abandon':result=bridge.abandon(id,revision);break;
    case 'repair-preview':result=await repair.preview(o);break;
    case 'repair-status':result=repair.status(id);break;
    case 'repair-approve':result=repair.approve(id,revision);break;
    case 'repair-cancel':result=repair.cancel(id,revision);break;
    case 'repair-apply':result=await repair.apply(id,revision);break;
    case 'repair-verify':result=repair.verify(id,revision);break;
    case 'repair-run':result=await repair.run(id,revision);break;
    case 'goal-create':result=store.createGoal({goal:o.goal,path:o.path});break;
    case 'goals':result=store.goals();break;
    case 'status':result=store.goal(id);break;
    case 'run':result=await store.runCheck(id,revision);break;
    case 'pause':result=store.pause(id,revision);break;
    case 'resume':result=store.resume(id,revision);break;
    case 'defer':result=store.block(id,revision,o.reason);break;
    case 'resolve':result=store.resolveDependency(id,revision,o.dependency,o.evidence);break;
    case 'cancel':result=store.cancel(id,revision);break;
    case 'unknown':result=store.markUnknown(id,revision,o.attempt);break;
    case 'schedule-preview':result=store.previewSchedule({phrase:o.when,goal:o.goal,path:o.path,notify:o.notify,graceMinutes:own(o,'grace-minutes')?Number(o['grace-minutes']):undefined});break;
    case 'schedule-confirm':result=store.confirmSchedule(id,revision);break;
    case 'schedule-cancel':result=store.cancelSchedule(id,revision);break;
    case 'schedules':result=store.schedules();break;
    case 'notices':result=store.notices();break;
    case 'ack':result=store.acknowledgeNotice(id);break;
    case 'serve':return await serveDarwinSchedules(store,{emit});
    case 'watch': {
      const controller=new AbortController();
      const stop=()=>controller.abort();
      process.once('SIGINT',stop);process.once('SIGTERM',stop);
      try {return await watchContinuity(store,{signal:controller.signal,emit});}
      finally {process.off('SIGINT',stop);process.off('SIGTERM',stop);}
    }
    case 'tick':{
      if(o.check) {
        // Share claim and recovery semantics with the foreground watcher. A previous
        // tick may have recorded a still-valid slot without reaching its check.
        const {due,checks}=await store.runDueChecks();
        result={due,checks};
      } else result={due:store.tick(),checks:[]};
      break;
    }
  }
  emit(result);
  return result;
}
