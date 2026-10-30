import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../../src/store.mjs';
import { Runs } from '../../src/runs.mjs';
import { WorkItems } from '../../src/workitems.mjs';
const [dir,phase]=process.argv.slice(2),project=join(dir,'project');mkdirSync(project,{recursive:true});
const source={id:'g',provider:'github',enabled:true,host:'fake.test',account:'actor',profile:'fake',container:'org/repo',types:['issue'],cliPath:'/fake/gh',project:'demo',agent:'codex',mode:'write',initialSync:'enqueue',trustedActors:['trusted'],filters:{states:['open']},pollIntervalSeconds:60,maxPages:1,maxItems:5};
const config={ownerOpenId:'owner',projects:{demo:project},sources:[source]},store=new Store(join(dir,'state'),config),runs=new Runs({store,config,messenger:{send:async()=>{}},log(){}});
const fact={id:'1',type:'issue',version:1,title:'fix',body:'details',state:'open',facts:[{id:'body',version:1,kind:'body',actor:'trusted',text:'details'}]};
let calls=0;const g={config,store,runs,agents:new Map([['codex',{id:'codex',available:true,capabilities:{inspect:true},create:async cwd=>({id:'new-session',cwd}),resume:async id=>({id,cwd:project,status:{type:'idle'}}),start:async(_id,_input,accept)=>{calls++;accept('new-turn');}}]]),submissions:new Map(),activeTurn:()=>undefined,project:()=>project,collaborations:{observeProject:async()=>{}},submitTurn:async(id,op,_pub,run)=>op(turn=>store.atomic(()=>{runs.accepted(run.id,id,turn);work.accepted(run,id,turn);}))};
const work=new WorkItems({gateway:g,providers:{github:{authenticate:async()=>({host:source.host,account:source.account}),scan:async()=>({complete:true,items:[fact]}),read:async()=>fact}}});
if(phase==='seed'){await work.scan(source.id);console.log(JSON.stringify({calls,items:store.workItemRecords().length}));}
else {runs.recover();work.recover();await work.scan(source.id);const item=store.workItemRecords()[0];await work.dispatch(item.id);const before=calls;await work.resume(item.id,item.revision);await work.idle();console.log(JSON.stringify({before,after:calls,attempts:store.workAttempts().length,session:store.workAttempts()[0].sessionId}));}
work.close();runs.close();store.close();
