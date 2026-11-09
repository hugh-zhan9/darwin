import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {checkBuildDisk,MIN_GO_BUILD_DISK} from '../packages/god-core/build-budget.mjs';
import {workbenchFixture} from './fixtures/workbench.mjs';
test('low disk blocks only named Go heavy commands, exact threshold is allowed and lightweight commands remain available',()=>{
 for(const command of ['build','test','vet'])for(const bin of ['/Users/test/.local/bin/agent-go','agent-go']){assert.throws(()=>checkBuildDisk([bin,command,'./...'],'/repo',()=>MIN_GO_BUILD_DISK-1n),{code:'build_disk_low'});assert.doesNotThrow(()=>checkBuildDisk([bin,command,'./...'],'/repo',()=>MIN_GO_BUILD_DISK));}
 for(const command of ['build','test','vet'])assert.throws(()=>checkBuildDisk(['go',command],'/repo',()=>MIN_GO_BUILD_DISK),{code:'go_entry_required'});
 for(const argv of [['git','diff','--check'],['go','version'],['node','check.mjs']])checkBuildDisk(argv,'/repo',()=>{throw Error('lightweight check must not require disk admission');});
});
test('development continues under low disk and completed implementation waits at verification without executing Go or claiming success',async t=>{
 const f=workbenchFixture(t);let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);f.w.availableDisk=()=>0n;
 await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'确认方案',requestKey:randomUUID()});await f.w.idle();d=f.w.view(d.id);assert.equal(d.stage,'develop');assert.equal(d.state,'running');
 const prompt=f.calls.findLast(c=>c.method==='start').input[0].text;assert.match(prompt,/不因此停止读代码、编写业务实现/);assert.match(prompt,/不得因为磁盘不足把应执行的 checks 清空/);
 f.w.update(d.id,{verificationCommands:[['/test/agent-go','test','./...']]});let checks=0;f.w.command=async()=>{checks++;return{code:0,stdout:'passed',stderr:''};};d=await f.finish(d.id,{document:'业务实现完成；Go 测试因空间不足未执行'});
 assert.equal(d.stage,'verify');assert.equal(d.state,'blocked');assert.equal(d.errorCode,'build_disk_low');assert.equal(checks,0);assert.ok(!d.artifacts.some(a=>a.stage==='verify'&&a.valid));assert.ok(d.artifacts.some(a=>a.stage==='develop'&&a.valid));
 const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[['/test/agent-go','test','./...']]});f.w.availableDisk=()=>MIN_GO_BUILD_DISK;
 await f.w.continue(d.id,d.revision);await f.w.idle();d=f.w.view(d.id);assert.equal(d.stage,'verify');assert.equal(d.state,'running');assert.equal(checks,1);assert.equal(d.checkEvidence[0][0].code,0);
});
