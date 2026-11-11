import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAcceptance,validateReport} from '../packages/god-workflow/acceptance.mjs';
import {workbenchFixture} from './fixtures/workbench.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {readFileSync,existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';

test('acceptance plans require test identity, a real runner and independent business expectations',t=>{
 const f=workbenchFixture(t);mkdirSync(join(f.repo,'test/e2e'),{recursive:true});writeFileSync(join(f.repo,'test/e2e/run.mjs'),'// runner');writeFileSync(join(f.repo,'test/e2e/test.json'),JSON.stringify({environment:'test',targets:[{host:'p',tenant:'t',environment:'test',job:'j',serviceId:'s',endpoint:'https://test.example'}]}));
 const input={reason:'验证申请状态',commands:[{runner:'test/e2e/run.mjs',interpreter:'node',args:[],environmentFile:'test/e2e/test.json',scenarios:[{id:'apply',requirement:'申请成功',expected:{state:'created'}}]}]};
 const plan=normalizeAcceptance(input,f.repo);assert.equal(plan.dataPolicy,'retain');assert.equal(plan.commands[0].scenarios[0].expected.state,'created');
 assert.throws(()=>normalizeAcceptance({...input,commands:[{...input.commands[0],runner:'../other'}]},f.repo));
 writeFileSync(join(f.repo,'test/e2e/test.json'),JSON.stringify({environment:'qa'}));assert.throws(()=>normalizeAcceptance(input,f.repo));
});
test('CLI success cannot substitute for complete real API and business evidence',()=>{
 const target={host:'platform',tenant:'t',environment:'test',job:'service',serviceId:'s',commit:'abc'},scenario={id:'apply',expected:{state:'created'}},context={runId:'unique',planDigest:'digest',targets:[target],scenarios:[scenario]};
 const observation={...target,source:'GET /version',observedAt:Date.now()},report={schema:'god-e2e/v1',runId:'unique',planDigest:'digest',environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before:[observation],after:[observation]},scenarios:[{id:'apply',actual:{state:'created'},fixtures:['unique-application'],calls:[{protocol:'http',endpoint:'https://test.example/applications',method:'POST',observedAt:Date.now(),response:{id:'unique-application'}}]}]};
 assert.equal(validateReport(report,context).passed,true);
 for(const patch of [{mode:'dry-run'},{environment:'qa'},{scenarios:[]},{versions:{before:[],after:[]}}, {scenarios:[{...report.scenarios[0],calls:[]}]}])assert.throws(()=>validateReport({...report,...patch},context));
 assert.equal(validateReport({...report,scenarios:[{...report.scenarios[0],actual:{state:'rejected'}}]},context).passed,false);
});

async function released(t,{bad=false,unknown=false,sourceChanged=false,wrongTarget=false,pausePreflight=false,partial=false,nonzero=false}={}){
 const f=workbenchFixture(t);f.config.maxConcurrentPerAgent=2;
 const skill=join(f.config.workbench.skillRoot,'review.md');writeFileSync(skill,'Complete Standards and Spec skill');f.config.workbench.reviewSkillPath=skill;
 const records=new Map();let commit='not-deployed',deploys=0;
 const server=createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/version'){res.end(JSON.stringify({commit}));return;}const id=req.url.slice(1);if(req.method==='POST')records.set(id,{id,state:bad?'wrong':'created'});res.end(JSON.stringify(records.get(id)??{}));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const endpoint='http://127.0.0.1:'+server.address().port;
 const p=await f.w.prepare('p','42','story');let d=await f.startModern({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID()});await f.w.idle();assert.equal(f.w.row(d.id).workflowContractVersion,2);
 d=await f.finish(d.id);d=await f.finish(d.id);await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'同意',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);
 const cwd=d.workspaces[0].path;mkdirSync(join(cwd,'test/e2e'),{recursive:true});writeFileSync(join(cwd,'test/e2e/test.json'),JSON.stringify({environment:'test',endpoint,targets:[{host:'platform',tenant:'tenant',environment:'test',job:'service',serviceId:'s',endpoint}]}));
 writeFileSync(join(cwd,'test/e2e/runner.mjs'),`import {readFileSync,writeFileSync,renameSync} from 'node:fs';
 const arg=name=>process.argv[process.argv.indexOf(name)+1],env=JSON.parse(readFileSync(arg('--environment'),'utf8'));
 const c={runId:arg('--run-id'),reportPath:arg('--report'),targets:env.targets};
 if(process.argv.includes('--god-context'))throw Error('platform context leaked');
 const versions=async()=>{const actual=await (await fetch(env.endpoint+'/version')).json();return c.targets.map(t=>({...t,commit:actual.commit,source:env.endpoint+'/version',observedAt:Date.now()}));};
 const before=await versions();const url=env.endpoint+'/'+c.runId;const response=await (await fetch(url,{method:'POST'})).json();
 const report={schema:'e2e/v1',runId:c.runId,environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before,after:await versions()},scenarios:[{id:'create',actual:{state:response.state},fixtures:[c.runId],calls:[{protocol:'http',endpoint:url,method:'POST',observedAt:Date.now(),response}]}]};
 writeFileSync(c.reportPath+'.tmp',JSON.stringify(report));renameSync(c.reportPath+'.tmp',c.reportPath);
 `);
 if(wrongTarget){const config=JSON.parse(readFileSync(join(cwd,'test/e2e/test.json'),'utf8'));config.targets[0].job='other';writeFileSync(join(cwd,'test/e2e/test.json'),JSON.stringify(config));}
 const acceptance={reason:'创建后查询业务状态',commands:[{runner:'test/e2e/runner.mjs',interpreter:'node',args:[],environmentFile:'test/e2e/test.json',scenarios:[{id:'create',requirement:'创建成功',expected:{state:'created'}}]}]};
 if(partial)acceptance.commands.push(structuredClone(acceptance.commands[0]));
 d=await f.finish(d.id,{extra:{acceptance}});const children=f.w.db.all('attempt').filter(a=>a.parentAttemptId===d.activeAttemptId);assert.equal(children.length,2);
 for(const a of children){const agent=f.gateway.agents.get(a.backend),thread=f.threads.get(a.sessionId),turn=thread.turns.at(-1),text=JSON.stringify({summary:a.axis,document:'Reviewed scripts '+a.axis,verdict:'pass',questions:[]});turn.items=[{type:'agentMessage',text}];turn.status='completed';thread.status.type='idle';await agent.eventHandler({type:'message',sessionId:a.sessionId,runId:a.turnId,text});await agent.eventHandler({type:'completed',sessionId:a.sessionId,runId:a.turnId,status:'completed'});}
 await f.w.idle();d=f.w.view(d.id);assert.equal(d.state,'verified');f.git(['config','user.name','Fixture']);f.git(['config','user.email','fixture@example.invalid']);
 const preview=f.w.gitChanges.prepare(d.id,{expectedRevision:d.revision,message:'reviewed fixture',push:false});await f.w.gitChanges.confirm(preview.id,{expectedRevision:preview.revision,payloadHash:preview.payloadHash});
 const project=f.w.project('p'),target={id:'test',host:'platform',tenant:'tenant',environment:'test',job:'service',serviceId:'s',repoIndex:0,healthCommands:[[process.execPath,'-e','process.exit(0)']],rollback:'previous version'};f.w.saveProject('p',project.revision,{...project,environments:[target]});
 let paused=false,failObservation=false;
 f.w.releases.adapter={target:async()=>{if(failObservation){failObservation=false;throw Error('temporary observation interruption');}if(pausePreflight&&!paused&&f.w.row(d.id).stage==='acceptance'){paused=true;await f.w.pause(d.id,f.w.row(d.id).revision);}return target;},deploy:async step=>{deploys++;commit=step.commit;return {state:'deployed',receipt:{status:'done'}};},close(){}};
 if(sourceChanged||partial||nonzero){const original=f.w.command;let calls=0;f.w.command=async(argv,options)=>{const result=await original(argv,options);if(argv.includes('--environment')){calls++;if(sourceChanged){const fact=f.fact();fact.body='new requirement';f.setFact(fact);}if(partial&&calls===1)failObservation=true;if(nonzero)throw Object.assign(Error('assertion process failure'),{evidence:{...result,code:1}});}return result;};}
 if(unknown){const original=f.w.command;f.w.command=async(argv,options)=>{if(argv.includes('--environment')){options.onSpawn?.(999999999);throw Object.assign(Error('lost response'),{uncertain:true});}return original(argv,options);};}
 const release=await f.w.releases.prepare(d.id,{expectedRevision:f.w.row(d.id).revision,environmentIds:['test'],changeContent:'test fixture'});
 await f.w.releases.confirm(release.id,{expectedRevision:release.revision,payloadHash:release.payloadHash});await f.w.idle();
 return {...f,id:d.id,releaseId:release.id,records,deploys:()=>deploys};
}
test('default new workflow reaches completion only after real HTTP business assertions, retaining data',async t=>{
 const f=await released(t),d=f.w.view(f.id),row=f.w.releases.row(f.releaseId);
 assert.equal(d.state,'completed',d.error);assert.equal(d.stage,'acceptance');assert.equal(row.acceptanceState,'passed');assert.equal(f.records.size,1);assert.equal(f.deploys(),1);f.w.acceptance.assertCompleted(d);
 const a=f.w.db.get('attempt',row.acceptanceAttemptId);assert.equal(f.w.acceptance.evidence(a)[0].report.scenarios[0].passed,true);assert.ok(row.owners.every(o=>!f.w.db.ownership.get(o.resource_key).active));
});
test('HTTP 200 with incorrect business state cannot complete and retains fixture data',async t=>{
 const f=await released(t,{bad:true});assert.equal(f.w.row(f.id).state,'needs_decision');assert.equal(f.w.releases.row(f.releaseId).acceptanceState,'failed');assert.equal(f.records.size,1);assert.equal(f.deploys(),1);
});
test('unknown API execution survives recovery without redeploying or reseeding',async t=>{
 const f=await released(t,{unknown:true}),row=f.w.releases.row(f.releaseId);assert.equal(f.w.row(f.id).state,'unknown');assert.ok(row.owners.every(o=>f.w.db.ownership.get(o.resource_key).active));
 f.w.recover();await assert.rejects(f.w.inspect(f.id),/原运行的完整报告/);assert.equal(f.deploys(),1);assert.equal(f.records.size,0);assert.equal(f.w.row(f.id).state,'unknown');
});
test('runner target mismatch is rejected before any real data mutation',async t=>{
 const f=await released(t,{wrongTarget:true});assert.notEqual(f.w.row(f.id).state,'completed');assert.equal(f.records.size,0);assert.equal(f.deploys(),1);assert.equal(f.w.releases.row(f.releaseId).acceptanceState,'blocked');
 const d=f.w.view(f.id);assert.equal(d.availableActions[0].id,'decide');await f.w.decide(f.id,{expectedRevision:d.revision,note:'修正 test 目标配置并重新审查',requestKey:randomUUID()});await f.w.idle();assert.equal(f.w.row(f.id).stage,'develop');assert.equal(f.w.row(f.id).state,'running');assert.equal(f.deploys(),1);
});
test('pause during awaited environment observation cannot dispatch a writer',async t=>{
 const f=await released(t,{pausePreflight:true});assert.equal(f.w.row(f.id).state,'paused');assert.equal(f.records.size,0);
 await f.w.continue(f.id,f.w.row(f.id).revision);await f.w.idle();assert.equal(f.records.size,1);assert.equal(f.w.row(f.id).state,'completed');assert.equal(f.deploys(),1);
});
test('known effects are settled before asking for a changed requirement decision',async t=>{
 const f=await released(t,{sourceChanged:true}),d=f.w.row(f.id);assert.equal(d.state,'blocked');assert.equal(d.activeAttemptId,null);assert.equal(d.sourceChanged,true);assert.equal(f.records.size,1);
 await f.w.keepSource(f.id,{expectedRevision:d.revision,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,issueId:d.sourceIssue.id,requestKey:randomUUID()});
 await f.w.continue(f.id,f.w.row(f.id).revision);assert.equal(f.w.row(f.id).state,'completed');assert.equal(f.records.size,1);assert.equal(f.deploys(),1);
});
test('known partial results can explicitly continue only remaining commands',async t=>{
 const f=await released(t,{partial:true});assert.equal(f.w.row(f.id).state,'unknown');assert.equal(f.records.size,1);const first=[...f.records.keys()][0];
 await f.w.inspect(f.id);assert.equal(f.w.row(f.id).state,'paused');await f.w.continue(f.id,f.w.row(f.id).revision);await f.w.idle();assert.equal(f.w.row(f.id).state,'completed');assert.equal(f.records.size,2);assert.ok(f.records.has(first));assert.equal(f.deploys(),1);
});
test('nonzero process cannot pass even with a positive report and known effects are retained',async t=>{
 const f=await released(t,{nonzero:true});assert.equal(f.w.row(f.id).state,'needs_decision');assert.equal(f.w.releases.row(f.releaseId).acceptanceState,'failed');assert.equal(f.records.size,1);
});
test('completed test acceptance preserves preparation of further authorized environments',async t=>{
 const f=await released(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,environments:[...p.environments,{...p.environments[0],id:'qa',environment:'qa'}]});
 f.w.releases.adapter.target=async t=>t;const next=await f.w.releases.prepare(f.id,{expectedRevision:f.w.row(f.id).revision,environmentIds:['qa'],changeContent:'QA publication'});assert.equal(next.state,'prepared');assert.equal(next.steps[0].target.environment,'qa');assert.equal(f.deploys(),1);
 await f.w.releases.confirm(next.id,{expectedRevision:next.revision,payloadHash:next.payloadHash});await f.w.idle();assert.equal(f.w.row(f.id).state,'completed');f.w.acceptance.assertCompleted(f.w.row(f.id));assert.equal(f.deploys(),2);assert.equal(f.records.size,1);
 assert.equal((await f.w.releases.prepare(f.id,{expectedRevision:f.w.row(f.id).revision,environmentIds:['qa'],changeContent:'next preview'})).state,'prepared');
});
