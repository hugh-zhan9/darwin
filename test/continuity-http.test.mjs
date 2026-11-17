import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,appendFileSync,utimesSync} from 'node:fs';
import {join} from 'node:path';
import {WorkbenchServer} from '../packages/god-core/http.mjs';
import {WorkbenchError} from '../packages/god-core/errors.mjs';
import {workbenchFixture} from './fixtures/workbench.mjs';
async function fixture(t){
 const f=workbenchFixture(t),s=new WorkbenchServer({gateway:f.gateway,assets:f.dir});await s.start();t.after(()=>s.close());
 const ticket=await fetch(s.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+s.bootstrap}}),url=(await ticket.json()).url;
 const pair=await fetch(s.origin+'/api/pair',{method:'POST',headers:{Origin:s.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket:new URL(url).hash.slice(8)})}),cookie=pair.headers.get('set-cookie').split(';')[0],csrf=(await pair.json()).csrf;
 const call=async(path,body,headers={})=>{const res=await fetch(s.origin+'/api'+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,...(body===undefined?{}:{Origin:s.origin,'Content-Type':'application/json','X-God-Csrf':csrf}),...headers},...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})});return {status:res.status,value:await res.json()};};
 return {...f,s,call};
}
function history(f,count=3){const profile=join(f.dir,'external'),folder=join(profile,'sessions','p');mkdirSync(folder,{recursive:true});const file=join(folder,'native.jsonl'),rows=[{type:'session',id:'external',cwd:f.repo},...Array.from({length:count},(_,i)=>({type:'message',message:{role:i%2?'assistant':'user',content:[{type:'text',text:'BODY_SENTINEL '+i+' x'.repeat(80)}]}}))];writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');f.gateway.management.sessions.discovery.instances.set('fixture-instance',{id:'fixture-instance',backend:'pi',kind:'sdk',profileRoot:profile,profileVerified:true,version:null,selected:true,installed:'installed',connection:'ready',authentication:'unverified',capabilities:{history:{status:'supported',reason:'metadata_only_reader'}}});return file;}
function facade(f){const row={selector:{ownerKey:'PRIVATE_SELECTOR'},ownerKind:'room',logicalId:null,revision:'opaque-revision',owner:{kind:'room',project:'p',backend:'codex',model:'fixed',mode:'read',deliveryId:'delivery',memberId:'reviewer',cwd:'/PRIVATE_PATH'},policy:{schema:'darwin-continuity/v1',mode:'notify',thresholdPercent:80},contextHealth:{quality:'unknown',usedTokens:null,limitTokens:null,ratio:null,sessionId:'NATIVE_PRIVATE'},segments:[{epoch:0,nativeSessionId:'NATIVE_PRIVATE',state:'active'}],operation:{id:'op',state:'unknown',reason:'creation_unknown',raw:'BODY_SENTINEL'},allowedActions:['enable'],reason:null};const calls=[];f.gateway.continuityOwners={entries:async(s,filter)=>{calls.push({method:'entries',scope:s,filter});return [row];},describe:async(s,id)=>{if(id==='missing')throw new WorkbenchError('not_found','missing',404);return {...row,logicalId:id,allowedActions:['inspect']};},enableHistorical:async(s,input)=>{calls.push({method:'enable',scope:s,input});if(!input.selector)throw new WorkbenchError('stale_action','unknown ref');return {...row,intentId:'persisted',state:'deferred',deferred:true};},action:async(s,input)=>{calls.push({method:'action',scope:s,input});return {...row,logicalId:input.logicalId,allowedActions:['inspect']};}};return {row,calls};}

test('D009 preserves pairing, Origin, CSRF and 512KiB limits before any owner calls',async t=>{
 const f=await fixture(t);facade(f);assert.equal((await f.call('/agents/discovery',undefined,{Cookie:''})).status,401);
 for(const headers of [{Origin:'https://evil.invalid'},{'X-God-Csrf':'wrong'},{Origin:''},{'Sec-Fetch-Site':'cross-site'}])assert.equal((await f.call('/agents/discovery/refresh',{},headers)).status,403);
 assert.equal((await f.call('/sessions/analyze',{padding:'x'.repeat(513*1024)})).status,413);
 assert.equal((await f.call('/sessions/resume',{nativeId:'takeover',path:'/tmp/a',groupId:'group'})).status,400);
 assert.equal((await f.call('/continuity/l/actions',{action:'retry',requestKey:'request-key',expectedRevision:'v'})).status,400);
 assert.equal((await f.call('/continuity/missing')).status,404);
});
test('installation lists whitelist nested capabilities and refresh errors never leak paths',async t=>{
 const f=await fixture(t),d=f.gateway.management.sessions.discovery;d.list=()=>[{id:'instance',backend:'pi',kind:'sdk',source:'bundled',selected:true,version:null,installed:'installed',connection:'ready',authentication:'unverified',profileRoot:'/PRIVATE_PATH',raw:'BODY_SENTINEL',capabilities:{history:{status:'supported',reason:'metadata_only_reader',secret:'PRIVATE_SECRET'},execution:{status:'unverified',reason:'not_probed'}}}];d.refresh=async()=>d.list();
 const list=await f.call('/agents/discovery');assert.equal(list.status,200);assert.equal(list.value.instances[0].version,null);assert.equal(list.value.instances[0].capabilities.resume.status,'unverified');assert.doesNotMatch(JSON.stringify(list.value),/PRIVATE_|BODY_SENTINEL/);
 const refreshed=await f.call('/agents/discovery/refresh',{});assert.equal(refreshed.status,200);assert.ok(refreshed.value.observedAt);
 d.refresh=async()=>{throw Error('/PRIVATE_PATH secret=PRIVATE_SECRET');};const failed=await f.call('/agents/discovery/refresh',{});assert.equal(failed.status,503);assert.equal(failed.value.error.retryAutomatically,false);assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_/);
});
test('HTTP history lists stay body-free, selected pages retain version/source and changed files return 409',async t=>{
 const f=await fixture(t),file=history(f,1800);writeFileSync(join(f.dir,'external/sessions/p/second.jsonl'),JSON.stringify({type:'session',id:'second',cwd:f.repo})+'\n');utimesSync(join(f.dir,'external/sessions/p/second.jsonl'),1,1);const listed=await f.call('/sessions/discover',{projectId:'p',instanceId:'fixture-instance',limit:1});assert.equal(listed.status,200);assert.equal(listed.value.data.length,1);assert.ok(listed.value.nextCursor);const second=await f.call('/sessions/discover',{projectId:'p',instanceId:'fixture-instance',limit:1,cursor:listed.value.nextCursor});assert.equal(second.value.data.length,1);assert.equal(second.value.nextCursor,null);assert.notEqual(second.value.data[0].sessionRef,listed.value.data[0].sessionRef);assert.doesNotMatch(JSON.stringify(listed),/BODY_SENTINEL|external\/sessions|nativeId/);
 const sessionRef=listed.value.data[0].sessionRef,page=await f.call('/sessions/read',{sessionRef});assert.equal(page.status,200);assert.equal(page.value.coverage.state,'partial');assert.ok(page.value.nextCursor);assert.match(JSON.stringify(page.value.messages),/BODY_SENTINEL/);assert.ok(page.value.messages.every(m=>m.sourceRef.startsWith('byte:')));assert.equal((await f.call('/sessions/read',{sessionRef,expectedVersion:'not-the-selected-version'})).status,409);assert.ok(Buffer.byteLength(JSON.stringify(page.value))<=256*1024);
 const next=await f.call('/sessions/read',{sessionRef,expectedVersion:page.value.bodyVersion,cursor:page.value.nextCursor});assert.equal(next.status,200);assert.equal(next.value.coverage.start,page.value.coverage.end);assert.equal(next.value.bodyVersion,page.value.bodyVersion);
 appendFileSync(file,'{}\n');assert.equal((await f.call('/sessions/read',{sessionRef,expectedVersion:page.value.bodyVersion})).status,409);
 assert.equal((await f.call('/sessions/discover',{projectId:'foreign',instanceId:'fixture-instance'})).status,403);
 assert.equal((await f.call('/sessions/discover',{projectId:'p',instanceId:'missing'})).status,404);
 assert.equal((await f.call('/sessions/discover',{projectId:'p',instanceId:'fixture-instance',limit:101})).status,400);
});
test('selected analysis persists Runs result and replays exact key even after selection expiry',async t=>{
 const f=await fixture(t);history(f);const list=(await f.call('/sessions/discover',{projectId:'p',instanceId:'fixture-instance'})).value,sessionRef=list.data[0].sessionRef,page=(await f.call('/sessions/read',{sessionRef})).value;assert.equal(f.store.runRecords().filter(r=>r.source==='history').length,0);
 const input={sessionRef,bodyVersion:page.bodyVersion,range:{start:0,end:page.coverage.end},requestKey:'analysis-http-key'},created=await f.call('/sessions/analyze',input);assert.equal(created.status,200);await f.gateway.idle();const run=f.store.runRecord(created.value.runId);assert.equal(run.access,'inspect');assert.equal(run.historyVersion,page.bodyVersion);assert.deepEqual(run.historyRefs,page.messages.map(m=>m.sourceRef));
 const result={...Object.fromEntries(['goals','decisions','progress','changes','checks','openQuestions','nextSteps'].map(k=>[k,[]])),sourceRefs:run.historyRefs,coverage:run.historyCoverage};result.goals=[{kind:'fact',text:'Actual source goal',sourceRefs:[run.historyRefs[0]]}];
 await f.agents[0].eventHandler({type:'message',sessionId:run.sessionId,runId:run.turnId,text:JSON.stringify(result)});await f.agents[0].eventHandler({type:'completed',sessionId:run.sessionId,runId:run.turnId,status:'completed'});
 const read=await f.call('/runs/'+run.id);assert.equal(read.status,200);assert.equal(read.value.state,'completed');assert.deepEqual(read.value.result,result);assert.doesNotMatch(JSON.stringify(read.value),/historyOutput|historyOwner|cwd/);
 f.gateway.management.sessions.discovery.refs.clear();assert.equal((await f.call('/sessions/analyze',input)).value.runId,run.id);assert.equal((await f.call('/sessions/analyze',{...input,range:{start:1,end:2}})).status,409);
 assert.equal((await f.call('/runs/absent')).status,404);const foreign=f.gateway.runs.create({source:'history',project:'p',historyOwner:'other',backend:'codex'});assert.equal((await f.call('/runs/'+foreign.id)).status,403);
});
test('resume uses server-issued current private entry and never turns unverified external history into success',async t=>{
 const f=await fixture(t);history(f);assert.deepEqual((await f.call('/sessions/entries')).value,{entries:[]});const a=await f.agents[0].create(f.repo,'write');f.store.bind(f.store.target('owner'),a.id);
 const entry=(await f.call('/sessions/entries')).value.entries[0],sessionRef=(await f.call('/sessions/discover',{projectId:'p',instanceId:'fixture-instance'})).value.data[0].sessionRef,page=(await f.call('/sessions/read',{sessionRef})).value;
 const input={sessionRef,bodyVersion:page.bodyVersion,entryRef:entry.entryRef,expectedBindingRevision:entry.expectedBindingRevision,requestKey:'resume-http-key'},before=f.calls.length;
 assert.equal((await f.call('/sessions/resume',{...input,entryRef:'forged'})).status,409);
 const result=await f.call('/sessions/resume',input);assert.equal(result.status,409);assert.equal(result.value.error.code,'external_resume_unverified');assert.equal(f.calls.length,before);assert.equal(f.store.binding('owner'),a.id);
 f.store.bind(f.store.target('owner'),'changed-binding');assert.equal((await f.call('/sessions/resume',input)).status,409);
});
test('local entry refs select existing private receipt targets, excluding groups and foreign accounts',async t=>{
 const f=await fixture(t);history(f);const a=await f.agents[0].create(f.repo,'write'),target=f.store.target('actual-private-receipt');f.store.bind(target,a.id);
 const group=await f.agents[0].create(f.repo,'write');f.store.bindGroup('group','p');const groupTarget={...f.store.target('group','group'),topicId:'group-topic',rootMessageId:'root'};f.store.createTopic(groupTarget,'write','codex');f.store.bind(groupTarget,group.id);
 const foreign=await f.agents[0].create(f.repo,'write');f.store.bind({...target,accountId:'foreign'},foreign.id);
 const response=await f.call('/sessions/entries');assert.equal(response.status,200);assert.equal(response.value.entries.length,1);const entry=response.value.entries[0];assert.doesNotMatch(JSON.stringify(entry),/actual-private-receipt|native|target|accountId/);
 const sessionRef=(await f.call('/sessions/discover',{projectId:'p',instanceId:'fixture-instance'})).value.data[0].sessionRef,page=(await f.call('/sessions/read',{sessionRef})).value;
 const input={sessionRef,bodyVersion:page.bodyVersion,entryRef:entry.entryRef,expectedBindingRevision:entry.expectedBindingRevision,requestKey:'receipt-target-resume'},result=await f.call('/sessions/resume',input);assert.equal(result.status,409);assert.equal(result.value.error.code,'external_resume_unverified');assert.equal(f.store.binding(target),a.id);
 const h=f.gateway.management.history,local={type:'private',target:f.store.target('owner')};assert.throws(()=>h.entry(local,groupTarget),e=>e.status===403);assert.throws(()=>h.entry(local,{...target,accountId:'foreign'}),e=>e.status===403);
 assert.throws(()=>h.entry({type:'private',target:f.store.target('another-private')},target),e=>e.status===403);
 await assert.rejects(h.resume({type:'private',target},input),e=>e.code==='history_reference');
 f.store.advanceBinding(a.id,target);assert.equal((await f.call('/sessions/resume',input)).value.error.code,'stale_action');
 const renewed=(await f.call('/sessions/entries')).value.entries[0];f.store.bind(target,'replacement-private-native');assert.equal((await f.call('/sessions/resume',{...input,entryRef:renewed.entryRef,expectedBindingRevision:renewed.expectedBindingRevision})).value.error.code,'stale_action');
});
test('three-owner facade projection, enable and action preserve opaque identities and owner errors',async t=>{
 const f=await fixture(t),{calls}=facade(f);const entries=(await f.call('/sessions/continuity')).value.entries;assert.ok(entries[0].ownerRef);assert.doesNotMatch(JSON.stringify(entries),/NATIVE_PRIVATE|PRIVATE_|BODY_SENTINEL|selector/);
 const enabled=await f.call('/continuity/enable',{ownerRef:entries[0].ownerRef,policy:{mode:'auto',thresholdPercent:80},expectedRevision:entries[0].revision,requestKey:'enable-http-key'});assert.equal(enabled.status,200);assert.equal(enabled.value.state,'deferred');assert.equal(enabled.value.deferred,true);assert.deepEqual(calls.at(-1).input.selector,{ownerKey:'PRIVATE_SELECTOR'});
 const details=await f.call('/continuity/logical');assert.equal(details.value.segments[0].nativeSessionId,'NATIVE_PRIVATE');assert.deepEqual(details.value.allowedActions,['inspect']);assert.equal(details.value.operation.state,'unknown');assert.doesNotMatch(JSON.stringify(details),/PRIVATE_PATH|BODY_SENTINEL|selector/);
 const action={action:'inspect',expectedRevision:'opaque-revision',requestKey:'inspect-http-key'};assert.equal((await f.call('/continuity/logical/actions',action)).status,200);assert.deepEqual(calls.at(-1).input,{logicalId:'logical',...action});assert.equal(calls.at(-1).scope.target.chatId,'owner');
 for(const status of [403,409,502,503]){f.gateway.continuityOwners.action=async()=>{throw new WorkbenchError('owner_failure','/PRIVATE_PATH secret',status);};const response=await f.call('/continuity/logical/actions',action);assert.equal(response.status,status);assert.equal(response.value.error.retryAutomatically,false);assert.doesNotMatch(JSON.stringify(response),/PRIVATE_PATH/);}
 delete f.gateway.continuityOwners;assert.equal((await f.call('/continuity/logical')).status,503);
});
