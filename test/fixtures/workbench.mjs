import {MeegleSource} from '../../src/sources/meegle.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Store } from '../../src/store.mjs';
import { Gateway } from '../../src/gateway.mjs';
export function workbenchFixture(t) {
  const dir=realpathSync(mkdtempSync('/tmp/god-workbench-')),repo=join(dir,'repo'),state=join(dir,'state'),skills=join(dir,'skills');mkdirSync(repo);mkdirSync(state);
  for(const skill of ['clarify','spec']){mkdirSync(join(skills,skill),{recursive:true});writeFileSync(join(skills,skill,'SKILL.md'),'检查需求与证据。');}
  const git=args=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git(['init','-q']);writeFileSync(join(repo,'main.txt'),'baseline\n');git(['add','main.txt']);git(['commit','-qm','fixture']);
  const source={id:'meegle',provider:'meegle',enabled:false,operatorPaused:false,host:'project.feishu.cn',account:'owner-key',profile:'fixture',container:'space',types:['story'],project:'p',agent:'codex',mode:'inspect',initialSync:'baseline',trustedActors:['owner-key'],filters:{states:['open']},cliPath:'/fake/meegle',pollIntervalSeconds:60,maxPages:2,maxItems:20};
  const config={ownerOpenId:'owner',botOpenId:'bot',projects:{p:repo},stateDir:state,sources:[source],workbench:{skillRoot:skills},maxConcurrentRuns:2,maxConcurrentPerAgent:1};
  let fact={id:'42',type:'story',title:'需求',body:'明确任务',version:1,state:'open',facts:[{id:'body',kind:'body',text:'明确任务',actor:'owner-key',version:1}]};
  const provider={requirementContext:async()=>({documents:[],descriptions:[],schedules:[]}),authenticate:async()=>({host:source.host,account:source.account}),scan:async()=>({complete:true,items:[fact]}),read:async s=>MeegleSource.prototype.withRequirementContext.call(provider,s,fact.id,fact.type,structuredClone(fact))};
  const store=new Store(state,config),threads=new Map(),calls=[],output=[];
  const agents=['codex','claude'].map(backend=>({id:backend,label:backend,available:true,capabilities:{inspect:true,readOnly:true,steer:true},
    create:async(cwd,mode)=>{const id=(backend==='codex'?'':'claude:')+randomUUID(),row={id,cwd,status:{type:'idle'},turns:[]};threads.set(id,row);calls.push({method:'create',id,cwd,mode});if(mode==='inspect')store.markInspectThread(id);return row;},
    resume:async id=>{const row=threads.get(id);return {...row,turns:row.turns.slice(-1)};},read:async id=>{const row=threads.get(id);return {...row,turns:row.turns.slice(-1)};},list:async()=>({data:[]}),
    start:async(id,input,accepted)=>{const thread=threads.get(id),cwd=gateway.agents.get(backend).context(id).executionCwd,turn={id:randomUUID(),status:'inProgress',items:[]};thread.turns.push(turn);thread.status.type='active';calls.push({method:'start',id,input});accepted(turn.id);if(cwd){thread.cwd=cwd;accepted(turn.id,'cwd-confirmed');}return turn;},
    interrupt:async(id,turnId)=>{calls.push({method:'interrupt',id,turnId});},respond:async(id,value)=>calls.push({method:'respond',id,value}),forget(){},unsubscribe:async()=>{},close(){} }));
  const messenger={send:async(target,text)=>{output.push(text);return{messageId:randomUUID(),receiptTarget:store.target(target)};},card:async(target)=>({messageId:randomUUID(),receiptTarget:store.target(target)}),finish:async()=>{},progress:async()=>{},acknowledge:async()=>{}};
  const gateway=new Gateway({config,store,agents,messenger,sourceProviders:{meegle:provider},log(){}}),w=gateway.workflow;
  const startModern=w.start.bind(w);w.start=async input=>{const d=await startModern(input);w.update(d.id,{workflowContractVersion:1,executionProtocol:null,...(d.directoryMode?{branchName:"god-delivery/"+d.id.slice(0,12)}:{})});return w.view(d.id);};
  w.saveProject('p',-1,{sourceId:'meegle',repositories:[repo],executor:'codex',reviewer:'claude',verificationCommands:[[process.execPath,'-e','process.stdout.write("checked")']],environments:[]});
  const start=async()=>{const p=await w.prepare('p','42','story');const d=await w.start({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID()});await w.idle();return w.view(d.id);};
  const finish=async(id,{verdict='pass',questions=[],status='completed',error,document='完整产物',summary='阶段完成',extra={}}={})=>{const d=w.row(id),a=w.db.get('attempt',d.activeAttemptId),agent=gateway.agents.get(a.backend),thread=threads.get(a.sessionId),turn=thread.turns.at(-1);const text=JSON.stringify({summary,document,verdict,questions,...extra});turn.items=[{type:'agentMessage',text}];await agent.eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text});thread.status.type='idle';turn.status=status;await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status,error});await w.idle();return w.view(id);};
  t.after(async()=>{gateway.runs.close();await gateway.close();await gateway.idle();store.close();rmSync(dir,{recursive:true,force:true});});
  return{dir,repo,config,store,threads,calls,agents,gateway,w,provider,source,git,start,startModern,finish,setFact(next){fact=next;},fact:()=>structuredClone(fact)};
}
