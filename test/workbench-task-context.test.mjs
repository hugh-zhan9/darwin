import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {stagePrompt} from '../packages/god-workflow/prompts.mjs';
import {validateReport} from '../packages/god-workflow/acceptance.mjs';
import {workbenchFixture} from './fixtures/workbench.mjs';

test('all non-native stage inputs project business facts without internal receipts and retain review changes',t=>{
 const f=workbenchFixture(t),snapshot={id:'snapshot',fact:{title:'Business title',body:'Keep approved behavior'}};
 const d={executionProtocol:'task/v1',workflowContractVersion:2,project:'business',repositories:[f.repo],workspaces:[{root:f.repo,path:f.repo}],snapshotId:'snapshot',decisions:[{kind:'source_pin',text:'God internal source pin',snapshotId:'internal'},{stage:'design',text:'User business decision',implementationAuthorized:true,snapshotId:'internal'}],checkEvidence:{0:[{argv:['node','check'],code:0,stdout:'ok',stderr:'',executionReceiptId:'internal-receipt'}]}};
 const artifacts=['design','changes','execution-receipt','execution-checkpoint','review-axis'].map(stage=>({stage,valid:true,snapshotId:'snapshot',repoIndex:0,text:['design','changes'].includes(stage)?'Business '+stage:'God internal control'}));
 for(const stage of ['analyze','design','develop','verify']){
  const prompt=stagePrompt(d,snapshot,artifacts,stage,0,f.config.workbench.skillRoot);
  assert.doesNotMatch(prompt,/God|god-e2e|god_checks|--god-context|internal-receipt|internal control|source_pin/);
  assert.match(prompt,/User business decision/);assert.match(prompt,/Business changes/);
  assert.match(prompt,/Keep approved behavior/);
 }
});
test('new directory tasks create a neutral branch and retain the selected execution contract',async t=>{
 const f=workbenchFixture(t),p=await f.w.prepare('p','42','story',undefined,undefined,{directoryMode:true,directory:f.repo});
 let d=await f.startModern({projectId:'p',objectId:'42',type:'story',snapshotId:p.snapshotId,mappingRevision:p.mappingRevision,requestKey:randomUUID(),directoryMode:true,directory:f.repo});
 await f.w.idle();assert.equal(d.executionProtocol,'task/v1');assert.equal(d.branchName,'task/'+d.id.slice(0,12));
 d=await f.finish(d.id,{extra:{repositories:['.']}});d=await f.finish(d.id);
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'approved',requestKey:randomUUID()});await f.w.idle();
 d=f.w.row(d.id);assert.equal(d.state,'running',d.error);assert.equal(d.workspaces[0].branch,d.branchName);assert.equal(f.w.testMerge.sourceBranch(d),d.branchName);
 assert.throws(()=>f.w.testMerge.sourceBranch({...d,branchName:'task/another'}),/身份/);
});
test('standalone reports cannot supply internal plan identity or bypass run and effects validation',()=>{
 const context={runnerProtocol:'e2e/v1',runId:'run',planDigest:'private-digest',targets:[],scenarios:[]};
 const report={schema:'e2e/v1',runId:'run',environment:'test',dataPolicy:'retain',mode:'execute',effectsKnown:true,versions:{before:[],after:[]},scenarios:[]};
 assert.equal(validateReport(report,context).planDigest,'private-digest');assert.equal(report.planDigest,undefined);
 for(const patch of [{planDigest:'forged'},{runId:'old'},{effectsKnown:false},{schema:'god-e2e/v1'}])assert.throws(()=>validateReport({...report,...patch},context));
});

test('task protocol preserves automatic source push, test publication and real business acceptance',async t=>{
 const {pipelineFixture}=await import('./fixtures/test-delivery.mjs');
 const f=await pipelineFixture(t,{task:true,automatic:true});
 await f.finishExec();await f.w.idle();
 const d=f.w.row(f.id);assert.equal(d.state,'completed',JSON.stringify({error:d.error,auto:d.autoRelease}));
 assert.equal(d.branchName,'task/'+d.id.slice(0,12));assert.equal(f.deployments.length,1);assert.equal(f.records.size,1);
 assert.equal(d.acceptancePlans[0].runnerProtocol,'e2e/v1');f.w.acceptance.assertCompleted(d);
});
