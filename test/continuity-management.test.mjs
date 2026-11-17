import test from 'node:test';
import assert from 'node:assert/strict';
import {ContinuityManagement} from '../src/continuity-management.mjs';
import {normalizeTarget} from '../src/target.mjs';
import {managementFixture} from './fixtures/management.mjs';
const scope={type:'private',chatId:'owner',target:normalizeTarget('owner')};
function fixture(){
 const calls=[];const historical={selector:{kind:'chat',secret:'PRIVATE_SELECTOR'},ownerKind:'chat',logicalId:null,revision:'opaque-v1',owner:{kind:'chat',project:'p',backend:'codex',model:'model',mode:'read',cwd:'/PRIVATE_PATH'},policy:{schema:'darwin-continuity/v1',mode:'notify',thresholdPercent:80},contextHealth:{quality:'unknown',usedTokens:null,limitTokens:null,sessionId:'PRIVATE_NATIVE'},segments:[{epoch:0,nativeSessionId:'PRIVATE_NATIVE',state:'active'}],operation:null,allowedActions:['enable'],reason:null,raw:'PRIVATE_BODY'};
 const g={config:{ownerOpenId:'owner'},store:{target:normalizeTarget},continuityOwners:{entries:async(s,f)=>{calls.push(['entries',s,f]);return [historical];},describe:async()=>({...historical,logicalId:'logical',allowedActions:['inspect'],operation:{id:'op',state:'unknown',reason:'creation_unknown',raw:'PRIVATE_BODY'}}),enableHistorical:async(s,i)=>{calls.push(['enable',s,i]);return {...historical,state:'deferred',intentId:'intent'};},action:async(s,i)=>{calls.push(['action',s,i]);return {...historical,logicalId:'logical',allowedActions:['inspect']};}}};
 const m={g,now:()=>0,sessions:{get:async()=>{}},validScope:()=>true};return {helper:new ContinuityManagement(m),g,calls,historical,m};
}
test('continuity entries whitelist nested fields and issue opaque scope-bound owner refs',async()=>{
 const {helper,calls}=fixture();const rows=await helper.entries(scope,{});assert.equal(rows.length,1);assert.ok(rows[0].ownerRef);assert.equal(rows[0].logicalId,null);assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_|selector|nativeSessionId/);
 await helper.enable(scope,{ownerRef:rows[0].ownerRef,policy:{mode:'auto',thresholdPercent:80},expectedRevision:'opaque-v1',requestKey:'enable-1'});
 assert.deepEqual(calls.at(-1)[2].selector,{kind:'chat',secret:'PRIVATE_SELECTOR'});
 await assert.rejects(helper.enable({...scope,chatId:'other',target:normalizeTarget('other')},{ownerRef:rows[0].ownerRef,policy:{mode:'auto',thresholdPercent:80},expectedRevision:'opaque-v1',requestKey:'enable-2'}),e=>e.status===403);
});
test('expired owner ref reaches durable admission without a newly resolved selector',async()=>{
 const {helper,calls,m}=fixture(),[row]=await helper.entries(scope,{});m.now=()=>31*60*1000;
 await helper.enable(scope,{ownerRef:row.ownerRef,policy:{mode:'auto',thresholdPercent:80},expectedRevision:row.revision,requestKey:'same-key'});
 assert.equal(calls.at(-1)[2].selector,undefined);assert.equal(calls.at(-1)[2].ownerRef,row.ownerRef);
});
test('continuity details and actions delegate exact revision and key; no owner means unavailable',async()=>{
 const {helper,calls,g}=fixture();const d=await helper.describe(scope,'logical');assert.equal(d.segments[0].nativeSessionId,'PRIVATE_NATIVE');assert.equal(d.operation.state,'unknown');assert.doesNotMatch(JSON.stringify(d),/PRIVATE_PATH|PRIVATE_BODY|selector/);
 await helper.action(scope,'logical',{action:'inspect',expectedRevision:'opaque-v1',requestKey:'inspect-1'});assert.deepEqual(calls.at(-1)[2],{logicalId:'logical',action:'inspect',expectedRevision:'opaque-v1',requestKey:'inspect-1'});
 for(const bad of [{action:'retry',expectedRevision:'v',requestKey:'long-key'},{action:'inspect',expectedRevision:1,requestKey:'long-key'},{action:'configure',expectedRevision:'v',requestKey:'long-key',policy:{mode:'auto',thresholdPercent:null}},{action:'inspect',expectedRevision:'v',requestKey:'long-key',nativeId:'takeover'}])await assert.rejects(helper.action(scope,'logical',bad),e=>e.status===400);
 delete g.continuityOwners;await assert.rejects(helper.describe(scope,'logical'),e=>e.status===503);
});
test('Feishu owner cards expose discovery and continuity through scoped server actions',async t=>{
 const f=managementFixture(t),contract=fixture();Object.assign(f.gateway.continuityOwners,contract.g.continuityOwners); // Keep real startup/lifecycle methods on the facade.
 f.gateway.management.sessions.discovery.list=()=>[{id:'instance',backend:'pi',kind:'sdk',version:null,selected:true,installed:'installed',connection:'unverified',authentication:'unverified',capabilities:{history:{status:'supported',reason:'metadata_only_reader'}}}];
 await f.input('/center');await f.click('Agent 安装与历史');assert.match(JSON.stringify(f.card().card),/版本 未知/);assert.match(JSON.stringify(f.card().card),/未核实|unverified/);
 await f.input('/center');await f.click('上下文续接管理');assert.doesNotMatch(JSON.stringify(f.card().card),/PRIVATE_/);await f.click('查看策略与分段');assert.match(JSON.stringify(f.card().card),/历史未启用/);
 const old=f.card();await f.click('显式启用此历史任务',{mode:'auto',thresholdPercent:'80'},old,{operator:{open_id:'other'}});assert.equal(contract.calls.filter(c=>c[0]==='enable').length,0);
 const event=await f.click('显式启用此历史任务',{mode:'auto',thresholdPercent:'80'},old);await f.gateway.receiveCard(event);await f.gateway.idle();assert.equal(contract.calls.filter(c=>c[0]==='enable').length,1);assert.equal(contract.calls.at(-1)[1].target.chatId,'dm');assert.ok(contract.calls.at(-1)[2].requestKey);
 await assert.rejects(f.gateway.management.continuityManagement.discovery(f.groupScope),e=>e.status===403);
 await assert.rejects(f.gateway.management.continuityManagement.entries({...f.dmScope,target:{...f.dmScope.target,accountId:'another'}},{}),e=>e.status===403);
});
