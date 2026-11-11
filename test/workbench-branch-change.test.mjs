import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {pipelineFixture} from './fixtures/test-delivery.mjs';
import {git} from '../packages/god-core/workspaces.mjs';
async function missingBranch(t){
 const f=await pipelineFixture(t,{branchesByRepo:[['release/test']]});await f.finishExec();
 const confirm=f.w.gitChanges.confirm.bind(f.w.gitChanges);let moved=false,pushes=0;const remote=f.w.testMerge.remote;
 f.w.testMerge.remote=async(cwd,args)=>{if(args[0]==='push'&&args.at(-1).includes('god-delivery/'))pushes++;return remote(cwd,args);};
 f.w.gitChanges.confirm=async(id,input)=>{const row=await confirm(id,input);if(row.operation==='test_source'&&!moved){moved=true;const old=git(f.remotes[0],['rev-parse','refs/heads/release/test']);git(f.remotes[0],['update-ref','refs/heads/test',old]);git(f.remotes[0],['update-ref','-d','refs/heads/release/test']);}return row;};
 await f.authorize();const d=f.w.row(f.id);assert.equal(d.autoRelease.status,'needs_inspection');assert.equal(f.deployments.length,0);
 return{...f,pushes:()=>pushes,source:structuredClone(f.w.db.get('release',d.autoRelease.sourceGitId))};
}
test('explicit branch replacement reuses immutable pushed source and continues real acceptance exactly once',async t=>{
 const f=await missingBranch(t),p=await f.w.autoRelease.test.branchPreview(f.id,{expectedRevision:f.w.row(f.id).revision,branches:[{repoIndex:0,targetBranch:'test'}]});
 assert.equal(p.sourceAlreadyPushed,true);assert.equal(p.repositories[0].targetBranch,'test');assert.equal(p.previousTargetBranches[0].targetBranch,'release/test');
 const input={previewId:p.id,expectedRevision:p.revision,payloadHash:p.payloadHash,requestKey:randomUUID()};await f.w.autoRelease.test.branchConfirm(f.id,input);await f.w.idle();
 const d=f.w.row(f.id);assert.equal(d.state,'completed',JSON.stringify(d.autoRelease));assert.equal(d.autoRelease.sourceGitId,f.source.id);assert.deepEqual(f.w.db.get('release',f.source.id),f.source);assert.equal(f.pushes(),1);assert.equal(f.deployments.length,1);assert.equal(f.deployments[0].branch,'test');assert.equal(f.records.size,1);
 await f.w.autoRelease.test.branchConfirm(f.id,input);await f.w.idle();assert.equal(f.pushes(),1);assert.equal(f.deployments.length,1);
});
test('branch confirmation rejects target/source drift and preserves prior authorization',async t=>{
 for(const drift of ['target','target_advance','source','revision','integration','platform'])await t.test(drift,async t=>{
 const f=await missingBranch(t),before=structuredClone(f.w.row(f.id).autoRelease.authorization),p=await f.w.autoRelease.test.branchPreview(f.id,{expectedRevision:f.w.row(f.id).revision,branches:[{repoIndex:0,targetBranch:'test'}]});
 if(drift==='target')git(f.remotes[0],['update-ref','-d','refs/heads/test']);
 if(drift==='target_advance')git(f.remotes[0],['update-ref','refs/heads/test',f.source.steps[0].commit]);
 if(drift==='platform')f.w.releases.adapter.target=async()=>({...f.targets[0],serviceId:'different-service'});
 if(drift==='source')git(f.remotes[0],['update-ref','refs/heads/'+f.w.row(f.id).branchName,git(f.repo,['rev-parse','HEAD'])]);
 if(drift==='revision')f.w.update(f.id,{notifyFeishu:true});
 if(drift==='integration')f.w.db.create('release',{deliveryId:f.id,kind:'test-integration',state:'prepared'});
 await assert.rejects(f.w.autoRelease.test.branchConfirm(f.id,{previewId:p.id,expectedRevision:p.revision,payloadHash:p.payloadHash,requestKey:randomUUID()}));assert.deepEqual(f.w.row(f.id).autoRelease.authorization,before);assert.equal(f.deployments.length,0);assert.equal(f.pushes(),1);
 });
});
test('existing original branch and non-test replacement cannot use missing-branch recovery',async t=>{
 const f=await missingBranch(t);await assert.rejects(f.w.autoRelease.test.branchPreview(f.id,{expectedRevision:f.w.row(f.id).revision,branches:[{repoIndex:0,targetBranch:'main'}]}));
 git(f.remotes[0],['update-ref','refs/heads/release/test',git(f.remotes[0],['rev-parse','refs/heads/test'])]);await assert.rejects(f.w.autoRelease.test.branchPreview(f.id,{expectedRevision:f.w.row(f.id).revision,branches:[{repoIndex:0,targetBranch:'test'}]}));assert.equal(f.pushes(),1);
});

test('simultaneous identical branch confirmations share one receipt and one pipeline',async t=>{
 const f=await missingBranch(t),p=await f.w.autoRelease.test.branchPreview(f.id,{expectedRevision:f.w.row(f.id).revision});const input={previewId:p.id,expectedRevision:p.revision,payloadHash:p.payloadHash,requestKey:randomUUID()};
 await Promise.all([f.w.autoRelease.test.branchConfirm(f.id,input),f.w.autoRelease.test.branchConfirm(f.id,input)]);await f.w.idle();assert.equal(f.w.row(f.id).state,'completed');assert.equal(f.deployments.length,1);assert.equal(f.pushes(),1);
 await assert.rejects(f.w.autoRelease.test.branchConfirm(f.id,{...input,payloadHash:'changed'}),/同一操作标识/);
});
test('adopted source receipt tampering cannot authorize subsequent writes',async t=>{
 const f=await missingBranch(t),p=await f.w.autoRelease.test.branchPreview(f.id,{expectedRevision:f.w.row(f.id).revision});const run=f.w.autoRelease.run.bind(f.w.autoRelease);f.w.autoRelease.run=async()=>f.w.view(f.id);
 await f.w.autoRelease.test.branchConfirm(f.id,{previewId:p.id,expectedRevision:p.revision,payloadHash:p.payloadHash,requestKey:randomUUID()});await f.w.idle();
 const source=f.w.db.get('release',f.source.id);f.w.db.update('release',source.id,source.revision,{message:'altered receipt'});assert.throws(()=>f.w.autoRelease.test.guard(f.w.row(f.id)),/来源提交回执/);f.w.autoRelease.run=run;assert.equal(f.deployments.length,0);
});

test('paired branch recovery API exposes exact preserved source and rejects missing CSRF',async t=>{
 const {WorkbenchServer}=await import('../packages/god-core/http.mjs');const f=await missingBranch(t),server=new WorkbenchServer({gateway:f.gateway,assets:f.dir});await server.start();t.after(()=>server.close());
 const ticketResult=await fetch(server.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+server.bootstrap}}),ticket=new URL((await ticketResult.json()).url).hash.slice('#ticket='.length);
 const paired=await fetch(server.origin+'/api/pair',{method:'POST',headers:{Origin:server.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket})}),session=await paired.json(),headers={Cookie:paired.headers.get('set-cookie').split(';')[0],Origin:server.origin,'Content-Type':'application/json','X-God-Csrf':session.csrf};
 const view=await(await fetch(server.origin+'/api/deliveries/'+f.id,{headers})).json();assert.equal(view.canChangeTestBranch,true);
 const post=(body,h=headers)=>fetch(server.origin+'/api/deliveries/'+f.id+'/actions',{method:'POST',headers:h,body:JSON.stringify(body)});
 const response=await post({action:'test_branch_preview',expectedRevision:view.revision});assert.equal(response.status,200);const p=await response.json();assert.equal(p.sourceCommits[0].commit,f.source.steps[0].commit);assert.equal(p.previousTargetBranches[0].targetBranch,'release/test');
 const body={action:'test_branch_confirm',previewId:p.id,expectedRevision:p.revision,payloadHash:p.payloadHash,requestKey:randomUUID()};assert.equal((await post(body,{...headers,'X-God-Csrf':'wrong'})).status,403);assert.equal(f.deployments.length,0);
 const confirmed=await post(body);assert.equal(confirmed.status,200);await f.w.idle();assert.equal(f.w.row(f.id).state,'completed');assert.equal(f.pushes(),1);
});
