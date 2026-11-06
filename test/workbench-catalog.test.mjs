import test from 'node:test';
import assert from 'node:assert/strict';
import { MeegleCatalog } from '../packages/god-integrations/meegle-catalog.mjs';
import { WorkItems } from '../src/workitems.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';
function catalog(f){const provider={requirementLink:async()=>null,requirementContext:async()=>({documents:[],descriptions:[],schedules:[]}),close(){},command:async(_s,args)=>args[0]==='auth'?{authenticated:true,host:'project.feishu.cn'}:{user_key:'owner-key'},authenticate:async()=>({host:'project.feishu.cn',account:'owner-key'}),metadata:async()=>[{field_type:'_work_item_status',option:[{option_id:'open',option_name:'开始'}]}],business:async(_s,resource,method)=>resource==='project'?{projects:[{name:'Space',project_key:'space'}],pagination:{page_num:1,has_more:false}}:{list:[{type_key:'story',name:'需求'}]}};const c=new MeegleCatalog(f.w,{provider,env:{PATH:'/usr/bin',HOME:process.env.HOME,FEISHU_APP_SECRET:'must-not-pass'}});c.binary=()=>process.execPath;return {c,provider};}

test('connection uses authenticated metadata and persists a manual-only source without triggering automatic work',async t=>{
 const f=workbenchFixture(t),{c}=catalog(f);const spaces=await c.spaces('default');assert.equal(spaces.spaces[0].id,'space');assert.equal(c.env.FEISHU_APP_SECRET,undefined);const connected=await c.connect('p',{profile:'default',space:'space',type:'story',states:['open']});assert.equal(f.store.sourceBinding(connected.id).config.manualOnly,true);
 let scanned=0;const old=f.provider.scan;f.provider.scan=async()=>{scanned++;return old();};await f.gateway.workitems.scan(connected.id);assert.equal(scanned,0);
 const restored=new WorkItems({gateway:f.gateway,providers:{meegle:f.provider}});assert.equal(restored.source(connected.id).config.enabled,true);assert.equal(restored.source(connected.id).config.manualOnly,true);restored.close();
});

test('paginated requirement summaries do not fetch full bodies and cursors bind source generation',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f),source={id:'s',bindingRevision:1,authGeneration:1,config:{...f.source,types:['story'],filters:{states:['open']},maxItems:100,maxPages:5}};
 const row=id=>({moql_field_list:[{key:'work_item_id',value:{long_value:id}},{key:'name',value:{string_value:'需求'+id}},{key:'work_item_status',value:{key_label_value_list:[{key:'open',label:'开始'}]}}]});
 provider.business=async(_s,_r,_m,p)=>p.session_id?{list:null,data:{g:[row(51)]}}:{list:[{count:51,group_infos:[{group_id:'g'}]}],session_id:'session',data:{g:Array.from({length:50},(_,i)=>row(i+1))}};
 const first=await c.requirements(source,'');assert.equal(first.items.length,50);assert.ok(first.nextCursor);const second=await c.requirements(source,'',first.nextCursor);assert.equal(second.items[0].id,'51');assert.equal(second.nextCursor,null);
 await assert.rejects(c.requirements({...source,authGeneration:2},'',first.nextCursor),/已变化/);
 provider.business=async()=>({list:[{count:2,group_infos:[{group_id:'g'}]}],session_id:'s',data:{g:[row(1)]}});await assert.rejects(c.requirements(source,''),/不完整/);
});

const summaryRow=id=>({moql_field_list:[{key:'work_item_id',value:{long_value:id}},{key:'name',value:{string_value:'需求'+id}},{key:'work_item_status',value:{key_label_value_list:[{key:'open',label:'开始'}]}}]});
function queryProvider(provider){const business=provider.business;provider.business=async(s,r,m,p)=>m==='query'?{list:[{count:1,group_infos:[{group_id:'g'}]}],session_id:'session',data:{g:[summaryRow(42)]}}:business(s,r,m,p);}
test('local Meegle browsing and original text need no engineering project or persisted connection',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();
 f.config.projects={};const before=f.store.sourceBindings().length;
 const page=await c.browse({profile:'default',space:'space',type:'story'});assert.equal(page.items[0].id,'42');assert.ok(page.selectionId);
 const detail=await c.preview(page.selectionId,'42');assert.equal(detail.requirement.body,'明确任务');assert.equal(f.store.sourceBindings().length,before);assert.equal(f.w.db.all('connection').length,0);assert.equal(f.calls.length,0);
 provider.authenticate=async()=>{throw Object.assign(Error('changed'),{code:'identity_changed'});};await assert.rejects(c.preview(page.selectionId,'42'),{code:'identity_changed'});
});
test('catalog selections expire and reject invalid scopes, failed reads never become empty results',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);
 await assert.rejects(c.browse({space:'space`bad',type:'story'}),{code:'invalid_scope'});
 await assert.rejects(c.browse({space:'space',type:'not-a-type'}),{code:'invalid_type'});
 const page=await c.browse({space:'space',type:'story'});c.selections.get(page.selectionId).expiresAt=0;
 await assert.rejects(c.preview(page.selectionId,'42'),{code:'selection_expired'});
 provider.business=async()=>{throw Error('unavailable');};await assert.rejects(c.browse({space:'space',type:'story'}),/unavailable/);
});
test('a project without a source can prepare a selected Meegle requirement and retains duplicate protection',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();f.w.catalog.close();f.w.catalog=c;
 const old=f.w.project('p');const project=f.w.saveProject('p',old.revision,{...old,sourceId:null});assert.equal(project.sourceId,null);
 const page=await c.browse({space:'space',type:'story'});const prepared=await f.w.prepare('p','42','story',undefined,page.selectionId);assert.ok(prepared.sourceId);assert.equal(f.w.project('p').sourceId,null);
 const input={...prepared,objectId:'42',type:'story',requestKey:'catalog-request-1'};const first=await f.w.start(input);await f.w.idle();const second=await f.w.start({...input,requestKey:'catalog-request-2'});await f.w.idle();assert.equal(first.id,second.id);assert.equal(f.calls.filter(c=>c.method==='start').length,1);
 assert.equal((await c.preview(page.selectionId,'42')).existingDeliveryId,first.id);
 f.config.projects.other=f.repo;f.w.saveProject('other',-1,{...project,repositories:[f.repo],sourceId:null});await assert.rejects(f.w.prepare('other','42','story',prepared.sourceId),{code:'source_missing'});
});

test('catalog pagination, search, empty results and identity switching remain scoped to local Meegle',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);const business=provider.business;let query;
 provider.business=async(s,r,m,p)=>{
  if(m!=='query')return business(s,r,m,p);
  query=p.mql??query;
  return p.session_id?{list:null,data:{g:[summaryRow(51)]}}:{list:[{count:51,group_infos:[{group_id:'g'}]}],session_id:'session',data:{g:Array.from({length:50},(_,i)=>summaryRow(i+1))}};
 };
 const first=await c.browse({space:'space',type:'story'});assert.doesNotMatch(query,/WHERE/);const second=await c.browse({selectionId:first.selectionId,cursor:first.nextCursor});assert.equal(second.items[0].id,'51');assert.equal(second.nextCursor,null);
 await assert.rejects(c.browse({selectionId:first.selectionId,query:'other',cursor:first.nextCursor}),{code:'cursor_expired'});
 await c.browse({space:'space',type:'story',query:"a'_100%"});assert.ok(query.includes("a''\\_100\\%"));
 provider.business=async(s,r,m,p)=>m==='query'?{list:null,data:{}}:business(s,r,m,p);assert.deepEqual((await c.browse({space:'space',type:'story'})).items,[]);
 provider.read=async()=>f.fact();provider.command=async(_s,args)=>args[0]==='auth'?{authenticated:true,host:'project.feishu.cn'}:{user_key:'different-user'};
 await assert.rejects(c.deliverySource('p',first.selectionId,'42','story'),{code:'identity_changed'});assert.equal(f.w.db.all('connection').length,0);
});

test('switching local profiles keeps old delivery bindings intact and uses the selected login',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();
 const first=await c.browse({profile:'old',space:'space',type:'story'});const old=await c.deliverySource('p',first.selectionId,'42','story');const oldBinding=f.w.db.get('connection',old.id);
 provider.authenticate=async s=>{if(s.profile==='old')throw Object.assign(Error('old profile logged out'),{code:'identity_unverified'});return {host:'project.feishu.cn',account:'owner-key'};};
 const next=await c.browse({profile:'new',space:'space',type:'story'});const connected=await c.deliverySource('p',next.selectionId,'42','story');assert.notEqual(connected.id,old.id);assert.equal(f.store.sourceBinding(connected.id).config.profile,'new');assert.deepEqual(f.w.db.get('connection',old.id),oldBinding);assert.equal(f.store.sourceBinding(old.id).bindingRevision,1);assert.equal(f.store.sourceBinding(old.id).authGeneration,1);
});

test('completed filtering uses actual per-type status metadata and preserves unfinished states',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);let mql;
 provider.metadata=async()=>[{field_type:'_work_item_status',option:[{option_id:'work',option_name:'未完成'},{option_id:'accept',option_name:'待验收'},{option_id:'custom-complete',option_name:'已完成'},{option_id:'custom-closed',option_name:'已关闭'}]}];
 const business=provider.business;provider.business=async(s,r,m,p)=>{if(m!=='query')return business(s,r,m,p);mql=p.mql;return{list:[{count:1,group_infos:[{group_id:'g'}]}],session_id:'s',data:{g:[summaryRow(42)]}};};
 await c.browse({space:'space',type:'story',excludeCompleted:true});assert.ok(mql.includes("'<id:custom-complete>'"));assert.ok(mql.includes("'<id:custom-closed>'"));assert.match(mql,/NOT IN/);assert.ok(!mql.includes("'<id:work>'"));assert.ok(!mql.includes("'<id:accept>'"));
 await c.browse({space:'space',type:'story'});assert.doesNotMatch(mql,/NOT IN/);
 provider.metadata=async()=>[];await assert.rejects(c.browse({space:'space',type:'story',excludeCompleted:true}),{code:'state_metadata'});
});
test('catalog preferences persist multiple selected types with version conflicts and invalid input rejected',t=>{
 const f=workbenchFixture(t),{c}=catalog(f);const first=c.preferences();assert.equal(first.profile,'default');assert.deepEqual(first.types,[]);
 const saved=c.savePreferences({...first,profile:'work',space:'space',types:['story','issue']});assert.equal(saved.revision,first.revision+1);
 const {c:reopened}=catalog(f);assert.deepEqual(reopened.preferences(),saved);
 assert.throws(()=>c.savePreferences({...first,types:['story']}),{code:'stale_action'});assert.throws(()=>c.savePreferences({...saved,types:['story','story']}),{code:'invalid_preferences'});assert.deepEqual(c.preferences(),saved);
});

test('my work filter binds actual owner and role fields to the authenticated user without creator or watcher expansion',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);let mql;provider.paged=async(_s,_r,m)=>m==='meta-roles'?[{role_id:'server',role_name:'服务端开发'}]:[{field_key:'current_status_operator',field_name:'当前负责人',field_type:'multi-user'}];
 const original=provider.business;provider.business=async(s,r,m,p)=>m==='query'?(mql=p.mql,{list:null,data:{}}):original(s,r,m,p);
 await c.browse({space:'space',type:'story',relatedToMe:true});assert.match(mql,/current_status_operator/);assert.match(mql,/__服务端开发/);assert.match(mql,/<id:owner-key>/);assert.doesNotMatch(mql,/create_by|watchers|all_participate_persons/);
 await c.browse({space:'space',type:'story'});assert.doesNotMatch(mql,/__服务端开发|current_status_operator/);
});

test('SQLite detail cache survives a catalog restart, force refresh updates it and identity checks guard warm reads',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);let reads=0;provider.read=async()=>{reads++;return f.fact();};
 const page=await c.browse({space:'space',type:'story'}),first=await c.preview(page.selectionId,'42');assert.equal(first.cache.hit,false);assert.equal(reads,1);
 const warm=await c.preview(page.selectionId,'42');assert.equal(warm.cache.hit,true);assert.equal(reads,1);assert.equal(warm.cache.syncedAt,first.cache.syncedAt);
 const reopened=new MeegleCatalog(f.w,{provider,env:{PATH:'/usr/bin'}});reopened.binary=()=>process.execPath;const next=await reopened.browse({space:'space',type:'story'});assert.equal((await reopened.preview(next.selectionId,'42')).cache.hit,true);assert.equal(reads,1);
 const updated=f.fact();updated.body='新正文';f.setFact(updated);assert.equal((await reopened.preview(next.selectionId,'42',true)).requirement.body,'新正文');assert.equal(reads,2);
 provider.read=async()=>{throw Error('remote failure');};await assert.rejects(reopened.preview(next.selectionId,'42',true),/remote failure/);assert.equal((await reopened.preview(next.selectionId,'42')).requirement.body,'新正文');
 provider.authenticate=async()=>{throw Object.assign(Error('identity changed'),{code:'identity_changed'});};await assert.rejects(reopened.preview(next.selectionId,'42'),{code:'identity_changed'});
});
test('cold detail reads coalesce, expired cache reloads and a closed catalog cannot save a late response',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);let reads=0,resolve;
 const page=await c.browse({space:'space',type:'story'});provider.read=()=>{reads++;return new Promise(r=>{resolve=r;});};
 const a=c.preview(page.selectionId,'42'),b=c.preview(page.selectionId,'42');await new Promise(r=>setImmediate(r));assert.equal(reads,1);resolve(f.fact());await Promise.all([a,b]);
 f.store.db.prepare('UPDATE wb_catalog_details SET expires_at=0').run();provider.read=async()=>{reads++;return f.fact();};assert.equal((await c.preview(page.selectionId,'42')).cache.hit,false);assert.equal(reads,2);
 const other=await c.browse({profile:'other',space:'space',type:'story'});provider.read=()=>new Promise(r=>{resolve=r;});const late=c.preview(other.selectionId,'42');await new Promise(r=>setImmediate(r));c.close();resolve(f.fact());await assert.rejects(late,{code:'cancelled'});assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM wb_catalog_details').get().n,1);
});

test('cached text never supplies delivery preparation and another login profile cannot borrow the cached object',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();f.w.catalog.close();f.w.catalog=c;
 const page=await c.browse({space:'space',type:'story'});await c.preview(page.selectionId,'42');const next=f.fact();next.body='新版本正文';f.setFact(next);
 assert.equal((await c.preview(page.selectionId,'42')).requirement.body,'明确任务');assert.equal((await f.w.prepare('p','42','story',undefined,page.selectionId)).requirement.body,'新版本正文');
 const other=await c.browse({profile:'other',space:'space',type:'story'});const different=await c.preview(other.selectionId,'42');assert.equal(different.cache.hit,false);assert.equal(different.requirement.body,'新版本正文');
});
test('detail cache evicts expired, excess and over-budget rows within the same save transaction',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();const db=f.store.db,insert=db.prepare('INSERT INTO wb_catalog_details(cache_key,data,synced_at,expires_at,bytes) VALUES (?,?,?,?,?)'),now=Date.now();
 for(let i=0;i<201;i++)insert.run('old-'+i,'{}',now-1000,now+86400000,2);
 insert.run('expired','{}',now-1000,0,2);const page=await c.browse({space:'space',type:'story'});await c.preview(page.selectionId,'42');assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wb_catalog_details').get().n,200);assert.equal(db.prepare("SELECT cache_key FROM wb_catalog_details WHERE cache_key='expired'").get(),undefined);
 insert.run('large-old','{}',now-1000,now+86400000,64*1024*1024);await c.preview(page.selectionId,'42',true);assert.ok(db.prepare('SELECT SUM(bytes) AS n FROM wb_catalog_details').get().n<=64*1024*1024);assert.equal(db.prepare("SELECT cache_key FROM wb_catalog_details WHERE cache_key='large-old'").get(),undefined);
});

test('a new SQLite connection reuses saved detail without another provider detail read',async t=>{
 const {Store}=await import('../src/store.mjs');const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();const first=await c.browse({space:'space',type:'story'});await c.preview(first.selectionId,'42');
 const disk=new Store(f.config.stateDir,f.config),other=new MeegleCatalog({g:{store:disk},db:{active:()=>null,atomic:fn=>disk.atomic(fn)}},{provider});other.binary=()=>process.execPath;t.after(()=>{other.close();disk.close();});
 provider.read=async()=>{throw Error('must use SQLite');};const next=await other.browse({space:'space',type:'story'});const detail=await other.preview(next.selectionId,'42');assert.equal(detail.cache.hit,true);assert.equal(detail.requirement.body,'明确任务');
});
