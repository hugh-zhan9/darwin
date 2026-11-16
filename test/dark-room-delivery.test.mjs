import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {git} from '../packages/god-core/workspaces.mjs';
import {reviewing,verified,coordinateInput} from './fixtures/dark-room-review.mjs';

const acceptance={reason:'创建后通过实际接口核对业务状态',commands:[{runner:'runner.mjs',interpreter:'node',args:[],environmentFile:'test-targets.json',scenarios:[{id:'created',requirement:'创建成功',expected:{state:'created'}}]}]};
async function pipeline(t,{bad=false,diverged=false,unknown=false}={}){
 const records=new Map(),deployments=[];let commit='not-deployed';
 const server=createServer(async(req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/version'){res.end(JSON.stringify({commit}));return;}const id=req.url.slice(1);records.set(id,{id,state:bad?'wrong':'created'});res.end(JSON.stringify(records.get(id)));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));const endpoint='http://127.0.0.1:'+server.address().port;let target,remote;
 const f=await reviewing(t,{acceptance,setup(f){remote=join(f.dir,'remote.git');git(f.dir,['init','--bare',remote]);git(f.repo,['config','user.name','Fixture']);git(f.repo,['config','user.email','fixture@example.invalid']);git(f.repo,['remote','add','origin',remote]);git(f.repo,['push','origin','HEAD:refs/heads/test']);target={repoIndex:0,repository:f.repo,host:'fixture',tenant:'fixture',environment:'test',job:'api',serviceId:'api-id',gitRemote:remote,endpoint};f.w.releases.adapter={targets:async()=>[target],testTarget:async()=>structuredClone(target),target:async()=>structuredClone(target),deploy:async step=>{deployments.push(step);commit=step.commit;return{state:'deployed',receipt:{status:'done'}};},inspect:async()=>({state:'unknown'}),close(){}};},write(f,a){writeRunner(a.cwd,target);}});
 await verified(f);const sourceWorkspace=f.row().workspaces[0].path,coordinator=f.row().stageSessions.develop.sessionId,developer=f.attempts().find(a=>a.mode==='write').sessionId;
 if(diverged){writeFileSync(join(f.repo,'other.txt'),'independent test change\n');git(f.repo,['add','other.txt']);git(f.repo,['commit','-m','independent test change']);git(f.repo,['push','origin','HEAD:refs/heads/test']);}
 if(unknown){const command=f.w.command;f.w.command=async(argv,options)=>{if(argv.includes('--environment')){options.onSpawn(999999999);throw Object.assign(Error('lost interface effects'),{uncertain:true});}return command(argv,options);};}
 const preview=await f.w.autoRelease.test.preview(f.id,{expectedRevision:f.row().revision});f.w.autoRelease.test.confirm(f.id,{previewId:preview.id,expectedRevision:preview.revision,payloadHash:preview.payloadHash,requestKey:randomUUID()});await f.w.idle();
 return {...f,records,deployments,remote,target,sourceWorkspace,coordinator,developer};
}
function writeRunner(cwd,target){
 writeFileSync(join(cwd,'test-targets.json'),JSON.stringify({environment:'test',targets:[target]}));
 writeFileSync(join(cwd,'runner.mjs'),`import{readFileSync,writeFileSync,renameSync}from'node:fs';const arg=n=>process.argv[process.argv.indexOf(n)+1],env=JSON.parse(readFileSync(arg('--environment'),'utf8')),runId=arg('--run-id'),reportPath=arg('--report'),endpoint=env.targets[0].endpoint;const versions=async()=>{const v=await(await fetch(endpoint+'/version')).json();return env.targets.map(t=>({...t,commit:v.commit,source:endpoint+'/version',observedAt:Date.now()}));};const before=await versions(),url=endpoint+'/'+runId,actual=await(await fetch(url,{method:'POST'})).json();const report={schema:'e2e/v1',runId,environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before,after:await versions()},scenarios:[{id:'created',actual:{state:actual.state},fixtures:[runId],calls:[{protocol:'http',endpoint:url,method:'POST',observedAt:Date.now(),response:actual}]}]};writeFileSync(reportPath+'.tmp',JSON.stringify(report));renameSync(reportPath+'.tmp',reportPath);`);
}
test('room exact test pipeline uses real bare Git and HTTP assertions without loopx executor',async t=>{
 const f=await pipeline(t);assert.equal(f.row().state,'completed',JSON.stringify({error:f.row().error,auto:f.row().autoRelease}));assert.equal(f.records.size,1);assert.equal(f.deployments.length,1);assert.equal(f.row().executor,undefined);assert.equal(f.row().execution,undefined);assert.ok(f.agents.every(a=>!a.capabilities.loopxExec));f.w.acceptance.assertCompleted(f.row());
 assert.equal(git(f.remote,['rev-parse','refs/heads/test']),f.deployments[0].commit);assert.ok(f.attempts().some(a=>a.stage==='acceptance'&&a.backend==='local'));assert.ok(f.attempts().every(a=>a.backend==='local'||a.memberId));
});
test('diverged test integration reuses original coordinator and developer then checks and reviews actual merge',async t=>{
 const f=await pipeline(t,{diverged:true});assert.equal(f.row().stage,'develop',JSON.stringify(f.row().autoRelease));assert.notEqual(f.row().workspaces[0].path,f.sourceWorkspace);assert.equal(f.row().stageSessions.develop.sessionId,f.coordinator);assert.equal(f.deployments.length,0);
 let a=f.active().find(a=>a.purpose==='coordinate');assert.ok(a,f.row().error);await f.finish(a,f.plan([f.writeTask('integration-check',{objective:'核对本次test整合并保留其他改动'})]));
 a=f.active().find(a=>a.mode==='write');assert.ok(a,f.row().error);assert.equal(a.sessionId,f.developer);assert.equal(readFileSync(join(a.cwd,'other.txt'),'utf8'),'independent test change\n');
 await f.finish(a,{...f.writeResult(a),acceptance});a=f.active().find(a=>a.purpose==='coordinate');const candidate=f.candidates().at(-1);await f.finish(a,f.plan([f.request([candidate.id])]));a=f.active().find(a=>a.purpose==='coordinate');await f.finish(a,f.plan([{type:'propose_stage_done',stage:'develop',artifactIds:[],evidenceIds:[]}]));
 await verified(f);await f.w.idle();assert.equal(f.row().state,'completed',JSON.stringify({error:f.row().error,auto:f.row().autoRelease}));assert.equal(f.deployments.length,1);assert.equal(f.records.size,1);assert.equal(f.attempts().filter(a=>a.purpose==='review').length,4);assert.equal(f.row().stageSessions.develop.sessionId,f.coordinator);
});
test('room business assertion failure retains deployment and data without completion',async t=>{const f=await pipeline(t,{bad:true});assert.equal(f.row().state,'blocked',JSON.stringify(f.row().autoRelease));assert.equal(f.records.size,1);assert.equal(f.deployments.length,1);assert.throws(()=>f.w.acceptance.assertCompleted(f.row()),/业务验收/);});
test('room unknown acceptance recovers through local owner without new deployment or interface writes',async t=>{const f=await pipeline(t,{unknown:true});assert.equal(f.row().state,'unknown',JSON.stringify(f.row().autoRelease));const id=f.row().activeAttemptId;f.w.recover();await f.w.idle();assert.equal(f.row().activeAttemptId,id);await assert.rejects(f.w.inspect(f.id),/完整报告/);assert.equal(f.deployments.length,1);assert.equal(f.records.size,0);});

test('review repair: acceptance question preserves unknown local effect identity and later change waits without replay',async t=>{
 const f=await pipeline(t,{unknown:true}),owner=f.row().activeAttemptId,stage=f.row().stage,basis=f.basis();
 f.r.inputs.post(f.id,{requestKey:'acceptance-question',expectedRevision:f.row().revision,text:'原接口是否已经写入？'});await f.w.idle();
 let a=f.active().find(a=>a.purpose==='coordinate');assert.ok(a);assert.equal(a.backend,'codex');assert.equal(f.row().activeAttemptId,owner);assert.equal(f.row().state,'unknown');
 const message=coordinateInput(f).messages.find(m=>m.requestKey==='acceptance-question');await f.finish(a,f.plan([{type:'resolve_message',messageId:message.id,classification:'question',reason:'只读核实进度',affectedTaskIds:[]}]));a=f.active().find(a=>a.purpose==='question');assert.ok(a);await f.finish(a,'原效果仍未知，不能重放。');
 assert.equal(f.row().activeAttemptId,owner);assert.equal(f.row().state,'unknown');assert.equal(f.row().stage,stage);assert.equal(f.deployments.length,1);assert.equal(f.records.size,0);
 f.r.inputs.post(f.id,{requestKey:'acceptance-change',expectedRevision:f.row().revision,text:'新增一个业务要求'});await f.w.idle();a=f.active().find(a=>a.purpose==='coordinate');const change=coordinateInput(f).messages.find(m=>m.requestKey==='acceptance-change');await f.finish(a,f.plan([{type:'resolve_message',messageId:change.id,classification:'change',reason:'影响原实现',affectedTaskIds:['write-one']}]));
 assert.ok(f.row().roomChange);assert.equal(f.basis(),basis);assert.equal(f.row().activeAttemptId,owner);assert.equal(f.deployments.length,1);assert.equal(f.records.size,0);await assert.rejects(f.w.inspect(f.id),/完整报告/);
});
