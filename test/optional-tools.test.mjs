import test from 'node:test';
import assert from 'node:assert/strict';
import {policyFor,assertPolicyRun,policyFlux} from '../src/tool-policy.mjs';
import {integrationConfig,resolveIntegrations} from '../packages/god-core/integrations.mjs';
import {doctor} from '../src/health.mjs';
import {Flux} from '../src/flux.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('policy belongs to active project/session/turn and frozen delivery; parameter clients isolate',()=>{
 const global=integrationConfig({integrations:{schema:'darwin-integrations/v1',flux:{enabled:true,bin:'/fixed/flux',skillPath:'/fixed/skill'}}});
 const projects={a:{},b:{integrations:{flux:{enabled:false}}}};const w={config:{projects:{a:'/a',b:'/b'}},project:id=>projects[id],effectiveIntegrations:p=>resolveIntegrations(global,p),readable:()=>({project:'a'})};
 const p=policyFor(w,{project:'a',cwd:'/a'}),q=policyFor(w,{project:'b',cwd:'/b'});assert.equal(p.fluxEnabled,true);assert.equal(q.fluxEnabled,false);assert.equal(policyFor(w,{project:'a',access:'inspect'}).fluxEnabled,false);assert.equal(policyFor(w,{workflowId:'legacy',access:'read'}).flux,null);
 const run={toolPolicy:p,project:'a',cwd:'/a',sessionId:'s',turnId:'t',state:'running'};assert.equal(assertPolicyRun(run,'s','t','/a','read'),p);
 for(const patch of [{project:'b'},{sessionId:'x'},{turnId:'x'},{state:'completed'},{executionEnded:true},{toolPolicy:q}])assert.throws(()=>assertPolicyRun({...run,...patch},'s','t','/a','read'));
 assert.throws(()=>assertPolicyRun(run,'s','t','/a','inspect'));
 const base=new Flux(),clients=policyFlux(base),selected=clients.forPolicy(p);assert.notEqual(selected,base);assert.equal(selected.bin,'/fixed/flux');assert.equal(selected.skillPath,'/fixed/skill');assert.notEqual(clients.forPolicy({...p,flux:{...p.flux,bin:'/other'}}),selected);clients.close();
});
test('disabled doctor never probes Flux and labels both integrations disabled',async t=>{
 const root=mkdtempSync(join(tmpdir(),'optional-doctor-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const old=Flux.prototype.inspect;Flux.prototype.inspect=()=>assert.fail('disabled probe');t.after(()=>Flux.prototype.inspect=old);
 const report=await doctor({projects:{p:root},stateDir:root,integrations:{schema:'darwin-integrations/v1'}},{env:{HOME:root,PATH:'/missing'},rpcFactory:()=>({initialize:async()=>{},close(){}}),probeFeishu:async()=>{},snapshot:()=>({state:'unknown'})});
 assert.equal(report.checks.find(x=>x.name==='Flux 本机工具').state,'disabled');assert.equal(report.checks.find(x=>x.name==='loopx 方法').state,'disabled');
});
