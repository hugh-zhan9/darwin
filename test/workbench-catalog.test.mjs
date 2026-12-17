import test from 'node:test';
import assert from 'node:assert/strict';
import { MeegleCatalog } from '../packages/god-integrations/meegle-catalog.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { WorkflowStore } from '../packages/god-workflow/store.mjs';
import { Store } from '../src/store.mjs';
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

function reopenCatalog(t,f,provider){
 const store=new Store(f.config.stateDir,f.config);
 const other=new MeegleCatalog({g:{store},db:new WorkflowStore(store)},{provider});
 other.binary=()=>process.execPath;
 t.after(()=>{other.close();store.close();});
 return other;
}

test('a new SQLite connection reuses saved detail without another provider detail read',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);provider.read=async()=>f.fact();const first=await c.browse({space:'space',type:'story'});await c.preview(first.selectionId,'42');
 const other=reopenCatalog(t,f,provider);
 provider.read=async()=>{throw Error('must use SQLite');};const next=await other.browse({space:'space',type:'story'});const detail=await other.preview(next.selectionId,'42');assert.equal(detail.cache.hit,true);assert.equal(detail.requirement.body,'明确任务');
});

test('cached browse reuses authenticated summaries, refreshes explicitly and rechecks delivery associations',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);
 const original=provider.business;let queries=0,id=42;provider.business=async(...args)=>{if(args[2]==='query'){queries++;return{list:[{count:1,group_infos:[{group_id:'g'}]}],session_id:'s',data:{g:[summaryRow(id)]}};}return original(...args);};
 const input={space:'space',type:'story',cached:true};
 const first=await c.browse(input);assert.equal(first.cache.hit,false);id=43;
 const warm=await c.browse(input);assert.equal(warm.cache.hit,true);assert.equal(warm.items[0].id,'42');assert.equal(queries,1);
 warm.items[0].title='mutated';assert.notEqual((await c.browse(input)).items[0].title,'mutated');
 const active=f.w.db.active;f.w.db.active=()=>({id:'new-delivery'});assert.equal((await c.browse(input)).items[0].deliveryId,'new-delivery');f.w.db.active=active;
 const fresh=await c.browse({...input,refresh:true});assert.equal(fresh.cache.hit,false);assert.equal(fresh.items[0].id,'43');assert.equal(queries,2);
 provider.business=async()=>{throw Error('offline');};await assert.rejects(c.browse({...input,refresh:true}),/offline/);assert.equal((await c.browse(input)).items[0].id,'43');
 provider.command=async()=>({authenticated:false,host:'project.feishu.cn'});await assert.rejects(c.browse(input),{code:'auth_required'});
});

test('browse cache partitions identity and filters and refuses invalid inputs before warm hits',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);
 const input={space:'space',type:'story',cached:true};await c.browse(input);
 for(const delta of [{query:'new'},{states:['open']},{profile:'other'},{excludeCompleted:true}])assert.equal((await c.browse({...input,...delta})).cache.hit,false);
 provider.command=async(_s,args)=>args[0]==='auth'?{authenticated:true,host:'project.feishu.cn'}:{user_key:'new-owner'};
 await assert.rejects(c.browse({...input,account:'owner-key'}),{code:'identity_changed'});
 assert.equal((await c.browse(input)).cache.hit,false);
 for(const delta of [{states:null},{query:1},{excludeCompleted:'false'},{refresh:'true'}])await assert.rejects(c.browse({...input,...delta}));
 await assert.rejects(c.browse({...input,cursor:'stale'}),{code:'cursor_expired'});
});

test('expired selections rehydrate, expired caches reload, simultaneous cold reads coalesce and close rejects late results',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);const input={space:'space',type:'story',cached:true};
 const first=await c.browse(input);c.selections.get(first.selectionId).expiresAt=0;
 const restored=await c.browse(input);assert.equal(restored.cache.hit,true);assert.notEqual(restored.selectionId,first.selectionId);
 assert.equal((await c.browse(input)).selectionId,restored.selectionId);
 c.browseCache.clear();f.store.db.prepare('UPDATE wb_catalog_cache SET expires_at=0').run();
 assert.equal((await c.browse(input)).cache.hit,false);
 for(const row of c.browseCache.values())row.syncedAt=0;
 const original=provider.business;
 provider.business=async()=>{throw Error('offline');};
 await assert.rejects(c.browse(input),/offline/);
 assert.equal(c.browseCache.size,0);assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM wb_catalog_cache').get().n,0);
 provider.business=original;
 assert.equal((await c.browse(input)).cache.hit,false);
 let unblock,reads=0;provider.business=async(...args)=>{if(args[2]==='query'){reads++;await new Promise(r=>{unblock=r;});}return original(...args);};
 const a=c.browse({...input,refresh:true}),b=c.browse({...input,refresh:true});await new Promise(r=>setImmediate(r));assert.equal(reads,1);unblock();assert.deepEqual(await a,await b);
 const late=c.browse({...input,refresh:true});await new Promise(r=>setImmediate(r));c.close();unblock();await assert.rejects(late,{code:'cancelled'});assert.equal(c.browseCache.size,0);
});

test('metadata cache is authenticated, bounded, and manual refresh reads current types',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);let reads=0;const original=provider.business;provider.business=async(...args)=>{reads++;return original(...args);};
 await c.spaces('default',{cached:true});await c.types('default','space',{cached:true});const count=reads;
 await c.spaces('default',{cached:true});await c.types('default','space',{cached:true});assert.equal(reads,count);
 await c.types('default','space',{cached:true,refresh:true});assert.equal(reads,count+1);
 provider.command=async()=>({authenticated:false,host:'project.feishu.cn'});await assert.rejects(c.spaces('default',{cached:true}),{code:'auth_required'});
 const db=f.store.db;
 db.prepare('UPDATE wb_catalog_cache SET expires_at=0').run();
 for(let i=0;i<105;i++)await c.cachedRead('key'+i,false,async()=>i);assert.equal(c.browseCache.size,100);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wb_catalog_cache').get().n,100);
 assert.equal(db.prepare("SELECT 1 FROM wb_catalog_cache WHERE expires_at=0 OR cache_key='key0'").get(),undefined);
 for(let i=0;i<10;i++)await c.cachedRead('large'+i,false,async()=> 'x'.repeat(1900000));assert.ok([...c.browseCache.values()].reduce((n,r)=>n+r.bytes,0)<=16*1024*1024);
 assert.ok(db.prepare('SELECT SUM(bytes) AS n FROM wb_catalog_cache').get().n<=16*1024*1024);
 await c.cachedRead('large9',true,async()=> 'x'.repeat(2*1024*1024));
 assert.equal(c.browseCache.has('large9'),false);
 assert.equal(db.prepare("SELECT 1 FROM wb_catalog_cache WHERE cache_key='large9'").get(),undefined);
});

test('personal and completed filters reuse the same complete field metadata read',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);let fields=0;
 provider.metadata=async()=>{throw Error('duplicate metadata read');};
 provider.paged=async(_s,_r,method)=>method==='meta-roles'?[]:(fields++, [
  {field_key:'description',field_type:'multi-text'}, {field_key:'name',field_type:'_name'},
  {field_key:'work_item_status',field_type:'_work_item_status',option:[{option_id:'closed',option_name:'已关闭'}]},
  {field_key:'owner',field_name:'负责人',field_type:'user'}
 ]);
 assert.equal((await c.browse({space:'space',type:'story',relatedToMe:true,excludeCompleted:true,cached:true})).items.length,1);assert.equal(fields,1);
});

test('SQLite reuses authenticated metadata and lists after restart and restores a private, usable selection',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);
 const input={profile:'work',space:'space',type:'story',cached:true,host:'project.feishu.cn',account:'owner-key'};
 const spaces=await c.spaces('work',input),types=await c.types('work','space',input),first=await c.browse(input);
 assert.deepEqual(Object.keys(first).sort(),['cache','items','nextCursor','selectionId','total']);
 const saved=f.store.db.prepare('SELECT * FROM wb_catalog_cache').all();
 assert.equal(saved.length,3);
 for(const row of saved){
  assert.equal(row.expires_at-row.synced_at,7*86400000);
  assert.equal(row.bytes,Buffer.byteLength(row.data));
 }
 c.close();
 const other=reopenCatalog(t,f,provider);
 provider.business=async()=>assert.fail('cache hit must not query Meegle');
 assert.deepEqual(await other.spaces('work',input),spaces);
 assert.deepEqual(await other.types('work','space',input),types);
 const next=await other.browse(input);
 assert.notEqual(next.selectionId,first.selectionId);
 assert.deepEqual(next,{...first,selectionId:next.selectionId,cache:{hit:true,syncedAt:first.cache.syncedAt}});
 provider.read=async config=>{assert.equal(config.profile,'work');return f.fact();};
 assert.equal((await other.preview(next.selectionId,'42')).requirement.body,'明确任务');
 await assert.rejects(other.browse({...input,account:'different'}),{code:'identity_changed'});
 const list=saved.find(row=>JSON.parse(row.data).source);
 for(const field of ['host','account','profile']){
  const value=JSON.parse(list.data);value.source.config[field]='different';
  f.store.db.prepare('UPDATE wb_catalog_cache SET data=? WHERE cache_key=?').run(JSON.stringify(value),list.cache_key);
  other.browseCache.clear();other.selections.clear();
  await assert.rejects(other.browse(input),{code:'identity_changed'});
  assert.equal(other.selections.size,0);
 }
 provider.command=async()=>({authenticated:false});
 await assert.rejects(other.browse(input),{code:'auth_required'});
 await assert.rejects(other.types('work','space',input),{code:'auth_required'});
});

test('cursor pages merge by sourceKey in memory and SQLite, while cursor tokens remain local',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f),business=provider.business;
 provider.business=async(s,r,m,p)=>{
  if(m!=='query')return business(s,r,m,p);
  const page=p.group_pagination_list?.[0].page_num??1;
  const data=page===3?[summaryRow(100)]:Array.from({length:50},(_,i)=>summaryRow((page-1)*49+i+1));
  return {list:[{count:101,group_infos:[{group_id:'g'}]}],session_id:'session',data:{g:data}};
 };
 const input={space:'space',type:'story',cached:true},first=await c.browse(input);
 assert.ok(first.nextCursor);assert.equal((await c.browse(input)).nextCursor,first.nextCursor);
 const second=await c.browse({selectionId:first.selectionId,cursor:first.nextCursor});
 assert.equal(second.items.length,50);assert.ok(second.nextCursor);assert.equal('source' in second,false);
 const merged=await c.browse(input);
 assert.equal(merged.items.length,99);assert.equal(merged.nextCursor,second.nextCursor);assert.equal(merged.total,101);
 const other=reopenCatalog(t,f,{...provider,business:async()=>assert.fail('unexpected provider query')});
 const restored=await other.browse(input);
 assert.deepEqual(restored.items,merged.items);assert.equal(restored.nextCursor,null);
 const last=await c.browse({selectionId:first.selectionId,cursor:second.nextCursor});
 assert.equal(last.nextCursor,null);
 other.browseCache.clear();
 const all=await other.browse(input);
 assert.deepEqual(all.items.map(r=>r.id),Array.from({length:100},(_,i)=>String(i+1)));
 assert.equal(all.nextCursor,null);assert.equal(all.total,101);
});

test('ignore and unignore persist independently of cached summaries and update live and cached results',async t=>{
 const f=workbenchFixture(t),{c,provider}=catalog(f);queryProvider(provider);
 const input={space:'space',type:'story',cached:true};
 const [item]=(await c.browse(input)).items;
 assert.equal(item.ignored,false);assert.equal(item.ignoredAt,null);assert.equal(item.deliveryId,null);
 const {sourceKey,id,title,type,platformState}=item,entry={sourceKey,id,title,type,platformState,space:'space'};
 const ignored=c.ignore(entry);
 assert.ok(ignored.ignoredAt>0);assert.deepEqual(ignored,{sourceKey,ignored:true,ignoredAt:ignored.ignoredAt});
 assert.deepEqual((await c.browse(input)).items,[{...item,ignored:true,ignoredAt:ignored.ignoredAt}]);
 c.close();
 const other=reopenCatalog(t,f,provider);
 assert.deepEqual(other.listIgnored(),{items:[{...entry,profile:'default',ignoredAt:ignored.ignoredAt}]});
 const warm=await other.browse(input);assert.equal(warm.cache.hit,true);assert.equal(warm.items[0].ignored,true);
 assert.equal((await other.browseLive(input)).items[0].ignoredAt,ignored.ignoredAt);
 const updated=other.ignore({...entry,title:'updated'});
 assert.deepEqual(other.listIgnored({space:'space'}).items,[{...entry,title:'updated',profile:'default',ignoredAt:updated.ignoredAt}]);
 assert.deepEqual(other.unignore({sourceKey}),{sourceKey,ignored:false});
 assert.deepEqual((await other.browse(input)).items,[item]);
 assert.deepEqual((await other.browse({...input,cached:false})).items,[item]);
 assert.deepEqual(catalog(f).c.listIgnored(),{items:[]});
});

test('catalog ignore routes enforce pairing, origin, CSRF, validation and profile/space filters',async t=>{
 const f=workbenchFixture(t),server=new WorkbenchServer({gateway:f.gateway});
 const origin=await server.start();t.after(()=>server.close());
 const ticket=await fetch(origin+'/api/tickets',{method:'POST',headers:{authorization:'Bearer '+server.bootstrap}});
 const token=new URL((await ticket.json()).url).hash.slice('#ticket='.length);
 const pair=await fetch(origin+'/api/pair',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({ticket:token})});
 assert.equal(pair.status,200);
 const cookie=pair.headers.get('set-cookie').split(';')[0],{csrf}=await pair.json();
 async function request(path,body,status=200,headers={}){
  const response=await fetch(origin+'/api/catalog/'+path,{
   method:body?'POST':'GET',headers:{cookie,origin,'content-type':'application/json','x-god-csrf':csrf,...headers},body:JSON.stringify(body)
  });
  const result=await response.json();
  assert.equal(response.status,status,JSON.stringify(result));
  return result;
 }
 const entry={sourceKey:'key',space:'space',type:'story',id:'42',title:'需求'};
 for(const [path,body] of [['ignore',entry],['unignore',{sourceKey:'key'}],['ignored',undefined]]){
  assert.equal((await request(path,body,401,{cookie:''})).error.code,'pair_required');
  assert.equal((await request(path,body,403,{origin:'https://other.invalid'})).error.code,'invalid_origin');
  if(body)assert.equal((await request(path,body,403,{'x-god-csrf':''})).error.code,'csrf');
 }
 for(const patch of [{sourceKey:''},{sourceKey:42},{sourceKey:'x'.repeat(501)},{profile:null},{profile:'bad/'},{profile:'a'.repeat(81)},
  {space:''},{space:1},{space:'a.b'},{type:'bad/'},{type:null},{id:42},{id:'0'},{id:'01'},{title:'  '},{title:'x'.repeat(501)},
  {platformState:1},{platformState:' '},{platformState:'x'.repeat(201)}])await request('ignore',{...entry,...patch},400);
 for(const sourceKey of [' ',null,123,'x'.repeat(501)])await request('unignore',{sourceKey},400);
 for(const query of ['profile=','profile=bad/','space=bad.'])await request('ignored?'+query,undefined,400);
 assert.deepEqual(await request('ignored'),{items:[]});
 const first=await request('ignore',entry);assert.equal(first.ignored,true);
 assert.deepEqual(await request('ignored'),{items:[{...entry,profile:'default',platformState:'',ignoredAt:first.ignoredAt}]});
 f.store.db.prepare('UPDATE wb_catalog_ignored SET ignored_at=1').run();
 await request('ignore',{...entry,sourceKey:'next',space:'another'});
 await request('ignore',{...entry,sourceKey:'work',profile:'work'});
 assert.deepEqual((await request('ignored')).items.map(r=>r.sourceKey),['next','key']);
 assert.deepEqual((await request('ignored?space=space')).items.map(r=>r.sourceKey),['key']);
 assert.deepEqual((await request('ignored?profile=work&space=space')).items.map(r=>r.sourceKey),['work']);
 assert.deepEqual(await request('unignore',{sourceKey:'key'}),{sourceKey:'key',ignored:false});
 assert.deepEqual(await request('ignored?space=space'),{items:[]});
 f.w.catalog.savePreferences({profile:'default',space:'space',types:['story'],revision:0});
 f.w.catalog.rememberSpaceNames('default',[{id:'space',name:'QS项目空间'}]);
 assert.equal((await request('preferences')).spaceName,'QS项目空间');
});
