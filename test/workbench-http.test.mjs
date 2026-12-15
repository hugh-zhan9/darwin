import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
const raw=(url,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{const r=request(url,{method,headers},res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));});r.on('error',reject);r.end(body);});
async function server(t, options={}){const f=workbenchFixture(t),assets=mkdtempSync('/tmp/god-wb-assets-');writeFileSync(join(assets,'index.html'),'<main>God workbench</main>');const s=new WorkbenchServer({gateway:f.gateway,assets,...options});await s.start();t.after(async()=>{await s.close();rmSync(assets,{recursive:true,force:true});});return {...f,s};}
async function pair(f){const ticket=await raw(f.s.origin+'/api/tickets',{method:'POST',headers:{Authorization:'Bearer '+f.s.bootstrap}});assert.equal(ticket.status,200);const token=new URL(JSON.parse(ticket.text).url).hash.slice('#ticket='.length);const response=await raw(f.s.origin+'/api/pair',{method:'POST',headers:{Origin:f.s.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket:token})});assert.equal(response.status,200);return{token,cookie:response.headers['set-cookie'][0].split(';')[0],csrf:JSON.parse(response.text).csrf};}

test('UI assets contain no credential and APIs require same-service pairing',async t=>{
 const f=await server(t);assert.equal((await raw(f.s.origin+'/')).status,200);assert.equal((await raw(f.s.origin+'/api/projects')).status,401);assert.equal((await raw(f.s.origin+'/api/tickets',{method:'POST'})).status,401);
 const auth=await pair(f),r=await raw(f.s.origin+'/api/projects',{headers:{Cookie:auth.cookie}});assert.equal(r.status,200);assert.equal(JSON.parse(r.text).projects[0].id,'p');assert.doesNotMatch(r.text,new RegExp(f.s.bootstrap));const descriptor=JSON.parse(readFileSync(f.s.file));assert.equal(descriptor.origin,f.s.origin);
});

test('one-time ticket, exact Host/Origin and CSRF reject replay, DNS rebinding and cross-site writes',async t=>{
 const f=await server(t),auth=await pair(f);
 const replay=await raw(f.s.origin+'/api/pair',{method:'POST',headers:{Origin:f.s.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket:auth.token})});assert.equal(replay.status,401);
 assert.equal((await raw(f.s.origin+'/api/projects',{headers:{Host:'attacker.example',Cookie:auth.cookie}})).status,403);
 for(const headers of [{Origin:'https://attacker.example','X-God-Csrf':auth.csrf},{Origin:f.s.origin},{'X-God-Csrf':auth.csrf},{Origin:f.s.origin,'X-God-Csrf':auth.csrf,'Sec-Fetch-Site':'cross-site'}]){
  const r=await raw(f.s.origin+'/api/requirements',{method:'POST',headers:{Cookie:auth.cookie,'Content-Type':'application/json',...headers},body:JSON.stringify({projectId:'p'})});assert.equal(r.status,403);
 }
 const allowed=await raw(f.s.origin+'/api/requirements',{method:'POST',headers:{Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'},body:JSON.stringify({projectId:'p'})});assert.equal(allowed.status,200);assert.equal(JSON.parse(allowed.text).items[0].id,'42');
});

test('invalid body and unknown static files fail closed, empty source differs from source failure',async t=>{
 const f=await server(t),auth=await pair(f),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'};
 assert.equal((await raw(f.s.origin+'/api/requirements',{method:'POST',headers,body:'{bad'})).status,400);assert.equal((await raw(f.s.origin+'/../config.json')).status,404);
 f.provider.scan=async()=>({complete:true,items:[]});const empty=await raw(f.s.origin+'/api/requirements',{method:'POST',headers,body:'{"projectId":"p"}'});assert.equal(empty.status,200);assert.deepEqual(JSON.parse(empty.text).items,[]);
 f.provider.scan=async()=>{throw Error('source unavailable');};const failed=await raw(f.s.origin+'/api/requirements',{method:'POST',headers,body:'{"projectId":"p"}'});assert.equal(failed.status,500);assert.equal(JSON.parse(failed.text).error.retryAutomatically,false);
});

test('pairing expiry and separate server instances do not share sessions',async t=>{
 const f=await server(t),auth=await pair(f);f.s.now=()=>Date.now()+13*3600000;assert.equal((await raw(f.s.origin+'/api/session',{headers:{Cookie:auth.cookie}})).status,401);
 const g=await server(t);assert.equal((await raw(g.s.origin+'/api/session',{headers:{Cookie:auth.cookie}})).status,401);
});

test('API activity renews the paired session until it has been idle for 12 hours', async t => {
  const hour = 3600000;
  let now = 0;
  const f = await server(t, { now: () => now });
  const auth = await pair(f);
  const headers = { Cookie: auth.cookie };
  now = 10 * hour;
  assert.equal((await raw(f.s.origin + '/api/projects', { headers })).status, 200);
  now = 13 * hour;
  assert.equal((await raw(f.s.origin + '/api/session', { headers })).status, 200);
  now = 26 * hour;
  assert.equal((await raw(f.s.origin + '/api/session', { headers })).status, 401);
});

test('SSE heartbeats renew a live session and leave an expired session expired', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const hour = 3600000;
  let now = 0;
  const f = await server(t, { now: () => now, heartbeatMs: 20 });
  const auth = await pair(f);
  const session = f.s.sessions.get(auth.cookie.split('=')[1]);
  const headers = { Cookie: auth.cookie };
  const response = await fetch(f.s.origin + '/api/events', { headers, signal: AbortSignal.timeout(3000) });
  try {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    now = 10 * hour;
    t.mock.timers.tick(19);
    assert.equal(session.expiresAt, 12 * hour);
    t.mock.timers.tick(1);
    assert.equal(session.expiresAt, 22 * hour);

    now = session.expiresAt;
    t.mock.timers.tick(20);
    assert.equal(session.expiresAt, now);
    assert.equal((await raw(f.s.origin + '/api/session', { headers })).status, 401);
  } finally {
    await response.body.cancel();
  }
});

test('local client receives a one-time URL without accepting a remote bootstrap descriptor',async t=>{
 const {workbenchURL}=await import('../packages/god-core/client.mjs');const f=await server(t);const url=await workbenchURL(f.config.stateDir,{deliveryId:'01950000-0000-7000-8000-000000000001'});assert.equal(new URL(url).origin,f.s.origin);assert.match(new URL(url).hash,/^#ticket=/);assert.equal(new URL(url).searchParams.get('delivery'),'01950000-0000-7000-8000-000000000001');
 const original=readFileSync(f.s.file,'utf8');writeFileSync(f.s.file,JSON.stringify({...JSON.parse(original),origin:'https://attacker.example'}));await assert.rejects(workbenchURL(f.config.stateDir),/描述无效/);writeFileSync(f.s.file,original);
});

test('catalog routes browse and preview without a local project and keep the same pairing boundary',async t=>{
 const f=await server(t),auth=await pair(f),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'};
 f.config.projects={};let requested;
 f.w.catalog.browse=async input=>{requested=input;return {selectionId:'local-selection',items:[{id:'42',title:'本机需求'}],nextCursor:null};};
 f.w.catalog.preview=async(selectionId,objectId)=>({selectionId,objectId,requirement:{title:'本机需求',body:'原文'}});
 const listed=await raw(f.s.origin+'/api/catalog/requirements',{method:'POST',headers,body:JSON.stringify({profile:'default',space:'space',type:'story'})});assert.equal(listed.status,200);assert.equal(requested.projectId,undefined);assert.equal(JSON.parse(listed.text).items[0].id,'42');
 const detail=await raw(f.s.origin+'/api/catalog/requirement',{method:'POST',headers,body:JSON.stringify({selectionId:'local-selection',objectId:'42'})});assert.equal(detail.status,200);assert.equal(JSON.parse(detail.text).requirement.body,'原文');
 const rejected=await raw(f.s.origin+'/api/catalog/requirements',{method:'POST',headers:{...headers,'X-God-Csrf':'invalid'},body:'{}'});assert.equal(rejected.status,403);
});

test('paired desktop and browser share persisted catalog selections and stale saves cannot overwrite',async t=>{
 const f=await server(t),a=await pair(f),b=await pair(f);
 const initial=await raw(f.s.origin+'/api/catalog/preferences',{headers:{Cookie:a.cookie}});assert.equal(initial.status,200);const prefs=JSON.parse(initial.text);
 const response=await raw(f.s.origin+'/api/catalog/preferences',{method:'POST',headers:{Origin:f.s.origin,Cookie:a.cookie,'X-God-Csrf':a.csrf,'Content-Type':'application/json'},body:JSON.stringify({...prefs,space:'space',types:['story','issue']})});assert.equal(response.status,200);
 const shared=await raw(f.s.origin+'/api/catalog/preferences',{headers:{Cookie:b.cookie}});assert.deepEqual(JSON.parse(shared.text).types,['story','issue']);
 const stale=await raw(f.s.origin+'/api/catalog/preferences',{method:'POST',headers:{Origin:f.s.origin,Cookie:b.cookie,'X-God-Csrf':b.csrf,'Content-Type':'application/json'},body:JSON.stringify({...prefs,space:'other',types:['story']})});assert.equal(stale.status,409);assert.equal(f.w.catalog.preferences().space,'space');
});

test('paired schedule POST routes prepare and save, while GET and missing CSRF cannot write',async t=>{
 const f=await server(t),auth=await pair(f),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'};let writes=0;
 let snapshot={objectId:'42',type:'story',nodeId:'dev',nodeName:'研发',personId:f.source.account,personName:'本人',start:null,end:null,points:2,ownersDigest:'owners',othersDigest:'others',version:'version-before'};
 f.w.catalog.selection=async()=>({config:f.source});f.w.catalog.provider.readPersonalSchedule=async()=>structuredClone(snapshot);f.w.catalog.provider.writePersonalSchedule=async(_s,_b,d,guard)=>{guard();writes++;snapshot={...snapshot,start:d.start,end:d.end,version:'version-after'};};
 const prepared=await raw(f.s.origin+'/api/catalog/schedule/prepare',{method:'POST',headers,body:JSON.stringify({selectionId:'s',objectId:'42',nodeId:'dev'})});assert.equal(prepared.status,200);
 const body=JSON.stringify({selectionId:'s',objectId:'42',nodeId:'dev',expectedVersion:JSON.parse(prepared.text).version,startDate:'2026-11-09',endDate:'2026-11-10',requestKey:'http-schedule-save'});
 assert.equal((await raw(f.s.origin+'/api/catalog/schedule/save',{headers})).status,404);assert.equal((await raw(f.s.origin+'/api/catalog/schedule/save',{method:'POST',headers:{...headers,'X-God-Csrf':'wrong'},body})).status,403);assert.equal(writes,0);
 const result=await raw(f.s.origin+'/api/catalog/schedule/save',{method:'POST',headers,body});assert.equal(result.status,200);assert.equal(JSON.parse(result.text).state,'saved');assert.equal(writes,1);
});

test('paired repository discovery and directory validation enforce the selected project root',async t=>{
 const f=await server(t),auth=await pair(f),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'};
 const {cpSync,symlinkSync}=await import('node:fs');const outside=join(f.dir,'outside');cpSync(f.repo,outside,{recursive:true});symlinkSync(outside,join(f.repo,'escape'),'dir');
 const post=(path,body)=>raw(f.s.origin+path,{method:'POST',headers,body:JSON.stringify(body)});
 const found=await post('/api/repositories',{projectId:'p'});assert.equal(found.status,200);assert.equal(JSON.parse(found.text).repositories[0].path,f.repo);
 assert.equal((await post('/api/repositories/validate',{projectId:'p',path:f.repo})).status,200);
 assert.equal((await post('/api/repositories/validate',{projectId:'p',path:f.dir})).status,400);
 for(const path of [outside,join(f.repo,'escape')])assert.equal((await post('/api/repositories/validate',{projectId:'p',path})).status,400);
 assert.equal((await post('/api/repositories',{projectId:'missing'})).status,404);
 const d=await f.start(),view=await raw(f.s.origin+'/api/deliveries/'+d.id,{headers:{Cookie:auth.cookie}}),value=JSON.parse(view.text);
 assert.equal(value.attempt.sessionId,f.w.db.get('attempt',d.activeAttemptId).sessionId);assert.equal(value.sessions[0].sessionId,value.attempt.sessionId);
});

test('directory API accepts a non-Git parent, enforces its authorization root and carries it through prepare/start/session views',async t=>{
 const f=await server(t);f.config.projects.p=f.dir;const auth=await pair(f),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'},post=(path,body)=>raw(f.s.origin+path,{method:'POST',headers,body:JSON.stringify(body)});
 let response=await post('/api/directories/validate',{projectId:'p',path:f.dir});assert.equal(response.status,200);assert.equal(JSON.parse(response.text).path,f.dir);
 assert.equal((await post('/api/directories/validate',{projectId:'p',path:'/tmp'})).status,400);
 response=await post('/api/requirements/prepare',{projectId:'p',objectId:'42',type:'story',directoryMode:true,directory:f.dir});assert.equal(response.status,200);const prepared=JSON.parse(response.text);assert.equal(prepared.directoryMode,true);assert.deepEqual(prepared.repositories,[]);
 response=await post('/api/deliveries',{projectId:'p',objectId:'42',type:'story',sourceId:prepared.sourceId,directoryMode:true,directory:prepared.directory,mappingRevision:prepared.mappingRevision,snapshotId:prepared.snapshotId,requestKey:'directory-http-start'});assert.equal(response.status,200);await f.w.idle();const delivery=await raw(f.s.origin+'/api/deliveries/'+JSON.parse(response.text).id,{headers:{Cookie:auth.cookie}}),view=JSON.parse(delivery.text);assert.equal(view.directory,f.dir);assert.equal(view.directoryMode,true);assert.equal(view.attempt.sessionId,f.w.db.get('attempt',f.w.row(view.id).activeAttemptId).sessionId);
});

test('per-delivery notification preferences use paired POST and reject stale or invalid switches',async t=>{
 const f=await server(t),auth=await pair(f),d=await f.start(),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'},post=body=>raw(f.s.origin+'/api/deliveries/'+d.id+'/actions',{method:'POST',headers,body:JSON.stringify(body)});
 const changed=await post({action:'notifications',expectedRevision:d.revision,enabled:true});assert.equal(changed.status,200);assert.equal(JSON.parse(changed.text).notifyFeishu,true);
 assert.equal((await post({action:'notifications',expectedRevision:d.revision,enabled:false})).status,409);assert.equal((await post({action:'notifications',expectedRevision:f.w.row(d.id).revision,enabled:'yes'})).status,400);assert.equal(f.w.view(d.id).notifyFeishu,true);
});

test('session settings use read-only native metadata, including old attempts, without changing task state',async t=>{
 const f=await server(t),auth=await pair(f);let d=await f.start();
 const first=d.attempt.sessionId;Object.assign(f.threads.get(first),{model:'gpt-example',reasoningEffort:'high'});
 d=await f.finish(d.id);const current=d.attempt.sessionId;Object.assign(f.threads.get(current),{model:'gpt-other',reasoningEffort:'low'});
 const path=f.s.origin+'/api/deliveries/'+d.id+'/sessions';
 assert.equal((await raw(path)).status,401);
 const before=f.calls.length,reads=[],read=f.agents[0].read;
 f.agents[0].read=async(id,includeTurns)=>{reads.push([id,includeTurns]);return read(id);};
 const response=await raw(path,{headers:{Cookie:auth.cookie}});assert.equal(response.status,200);
 const rows=JSON.parse(response.text).sessions;
 assert.deepEqual(rows.map(r=>[r.sessionId,r.model,r.reasoningEffort,r.metadataState]),[[first,'gpt-example','high','available'],[current,'gpt-other','low','available']]);
 assert.deepEqual(reads,[[first,false],[current,false]]);assert.equal(f.calls.length,before);assert.equal(f.w.row(d.id).revision,d.revision);
 f.agents[0].read=async id=>{if(id===first)throw Error('offline');return{...await read(id),model:null,reasoningEffort:null};};
 const unavailable=JSON.parse((await raw(path,{headers:{Cookie:auth.cookie}})).text).sessions;
 assert.equal(unavailable[0].metadataState,'unavailable');assert.equal(unavailable[1].metadataState,'available');assert.equal(unavailable[1].model,null);
 assert.equal((await raw(f.s.origin+'/api/deliveries/missing/sessions',{headers:{Cookie:auth.cookie}})).status,404);
});

test('source pin action requires paired CSRF, exact displayed basis and records a decision without starting work',async t=>{
 const f=await server(t),auth=await pair(f);let d=await f.start();d=await f.finish(d.id,{questions:[{id:'scope',text:'选择规则',options:[]}]});const next=f.fact();next.body='changed';next.facts[0].text=next.body;f.setFact(next);d=await f.w.refreshSource(d.id);
 const body={action:'keep_source',expectedRevision:d.revision,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,issueId:d.sourceIssue.id,requestKey:'keep-source-http'},path=f.s.origin+'/api/deliveries/'+d.id+'/actions';
 const headers={Origin:f.s.origin,Cookie:auth.cookie,'Content-Type':'application/json'};assert.equal((await raw(path,{method:'POST',headers,body:JSON.stringify(body)})).status,403);headers['X-God-Csrf']=auth.csrf;
 const before=f.calls.length,response=await raw(path,{method:'POST',headers,body:JSON.stringify(body)});assert.equal(response.status,200);const view=JSON.parse(response.text);assert.equal(view.sourcePinned,true);assert.equal(view.canKeepSource,false);assert.equal(f.calls.length,before);assert.equal(view.state,'needs_decision');
 assert.equal((await raw(path,{method:'POST',headers,body:JSON.stringify(body)})).status,200);assert.equal(f.w.row(d.id).decisions.filter(r=>r.kind==='source_pin').length,1);
});

test('paired local recovery resumes the exact held chat input once with original session and CSRF',async t=>{
 const f=await server(t),auth=await pair(f),g=f.gateway,session=await f.agents[0].create(f.repo,'write');f.store.bind('dm',session.id);g.config.maxConcurrentPerAgent=1;
 const blocker=g.runs.create({source:'task',project:'p',backend:'codex',cwd:f.repo});await g.runs.schedule(blocker,async()=>{}).done;
 const messageId='held-original';g.inputs.claim({messageId,senderId:'owner',text:'保留原输入'},'dm');await g.submitInput('dm','保留原输入',{messageId});const input=f.store.input(messageId),runId=input.runId;
 assert.equal(input.phase,'queued');const {holdUnsubmittedInputs}=await import('../src/inputs.mjs');holdUnsubmittedInputs(f.store);g.runs.cancel(runId);g.runs.finish(blocker.id,'completed');await g.idle();
 const path='/api/runs/'+runId;assert.equal((await raw(f.s.origin+path+'/input')).status,401);
 const read=await raw(f.s.origin+path+'/input',{headers:{Cookie:auth.cookie}});assert.equal(read.status,200);const held=JSON.parse(read.text);assert.equal(held.phase,'awaiting_resume');assert.equal(held.payload,undefined);
 const headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'},body=JSON.stringify({expectedRevision:held.revision});
 assert.equal((await raw(f.s.origin+path+'/resume-input',{method:'POST',headers:{...headers,'X-God-Csrf':'wrong'},body})).status,403);
 assert.equal((await raw(f.s.origin+path+'/resume-input',{method:'POST',headers,body:JSON.stringify({expectedRevision:held.revision-1})})).status,409);
 const response=await raw(f.s.origin+path+'/resume-input',{method:'POST',headers,body});assert.equal(response.status,200,response.text);assert.equal(JSON.parse(response.text).phase,'accepted');
 const calls=f.calls.filter(c=>c.method==='start');assert.equal(calls.length,1);assert.equal(calls[0].id,session.id);assert.equal(calls[0].input[0].text,'保留原输入');
 assert.equal((await raw(f.s.origin+path+'/resume-input',{method:'POST',headers,body})).status,409);assert.equal(f.calls.filter(c=>c.method==='start').length,1);
});

test('channel enrollment uses Workbench session and CSRF, with no credential echo',async t=>{
 const f=await server(t),auth=await pair(f),headers={Origin:f.s.origin,Cookie:auth.cookie,'X-God-Csrf':auth.csrf,'Content-Type':'application/json'};
 let writes=0;
 const report={feishu:{status:'connected'},telegram:{status:'disconnected'},wechat:{status:'disconnected'}};
 f.gateway.channelConnections={report:()=>report,enroll:async(kind,body)=>{assert.equal(kind,'telegram');assert.equal(body.token,'mock-private');writes++;return {...report,telegram:{status:'waiting_for_owner',pairCode:'example'}};},disconnect:kind=>{assert.equal(kind,'telegram');writes++;return report;}};
 const get=(suffix='',opts={})=>raw(f.s.origin+'/api/channels'+suffix,opts);
 const start=(h=headers)=>get('/telegram/start',{method:'POST',headers:h,body:'{"token":"mock-private"}'});
 assert.equal((await get()).status,401);
 assert.equal((await get('',{headers:{Cookie:auth.cookie}})).status,200);
 assert.equal((await start({...headers,'X-God-Csrf':'wrong'})).status,403);
 assert.equal(writes,0);
 const enrolled=await start();
 assert.equal(enrolled.status,200);assert.equal(JSON.parse(enrolled.text).telegram.status,'waiting_for_owner');
 assert.doesNotMatch(enrolled.text,/mock-private/);assert.equal(enrolled.headers['cache-control'],'no-store');
 assert.equal((await get('/telegram/disconnect',{method:'POST',headers,body:'{"token":"unexpected"}'})).status,400);
 assert.equal((await get('/telegram/disconnect',{method:'POST',headers,body:'{}'})).status,200);
 assert.equal(writes,2);
});
