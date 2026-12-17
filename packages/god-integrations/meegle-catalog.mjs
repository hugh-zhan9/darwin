import { accessSync, constants, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MeegleSource } from '../../src/sources/meegle.mjs';
import { sourceConfig } from '../../src/config.mjs';
import { sourceObjectKey } from '../god-core/ownership.mjs';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { hash } from '../god-workflow/store.mjs';

const cacheTTL=7*86400000,cacheRows=100,cacheBytes=16*1024*1024;
const validProfile=value=>typeof value==='string'&&/^[\w.-]{1,80}$/.test(value);
const validScope=value=>typeof value==='string'&&value.length<=200&&/^[\w-]+$/.test(value);
const validText=(value,limit=500)=>typeof value==='string'&&value.length<=limit&&value.trim().length>0;

export class MeegleCatalog {
  browseCache=new Map();
  browseReads=new Map();
  cacheKey(s,scope){return hash([s.host,s.account,s.profile,...scope]);}
  rememberCache(key,row){
    this.browseCache.delete(key);this.browseCache.set(key,row);
    let bytes=[...this.browseCache.values()].reduce((n,r)=>n+r.bytes,0);
    for(const [k,r] of this.browseCache){
      if(this.browseCache.size<=cacheRows&&bytes<=cacheBytes)break;
      this.browseCache.delete(k);bytes-=r.bytes;
    }
  }
  deleteCache(key){
    this.w.g.store.db.prepare('DELETE FROM wb_catalog_cache WHERE cache_key=?').run(key);
    this.browseCache.delete(key);
  }
  cacheEntry(key,refresh=false){
    const row=this.browseCache.get(key),db=this.w.g.store.db,now=Date.now();
    if(row&&row.syncedAt+cacheTTL<=now){
      this.deleteCache(key);
      return;
    }
    if(refresh)return;
    if(row)return row;
    const saved=db.prepare('SELECT data,synced_at,bytes FROM wb_catalog_cache WHERE cache_key=? AND expires_at>?').get(key,now);
    if(saved){
      const entry={value:JSON.parse(saved.data),syncedAt:saved.synced_at,bytes:saved.bytes};
      this.rememberCache(key,entry);
      return entry;
    }
  }
  saveCache(key,value){
    requireValue(!this.closed,'cancelled','读取已取消。');
    const data=JSON.stringify(value),bytes=Buffer.byteLength(data),syncedAt=Date.now(),row={value,syncedAt,bytes};
    const db=this.w.g.store.db;
    if(bytes>2*1024*1024){
      this.deleteCache(key);
      return row;
    }
    const evicted=this.w.db.atomic(()=>{
      db.prepare('DELETE FROM wb_catalog_cache WHERE expires_at<=?').run(syncedAt);
      db.prepare(`INSERT INTO wb_catalog_cache(cache_key,data,synced_at,expires_at,bytes) VALUES (?,?,?,?,?)
        ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,synced_at=excluded.synced_at,expires_at=excluded.expires_at,bytes=excluded.bytes`)
        .run(key,data,syncedAt,syncedAt+cacheTTL,bytes);
      const removed=[];
      let count=0,total=0;
      for(const r of db.prepare('SELECT cache_key,bytes FROM wb_catalog_cache ORDER BY synced_at DESC,rowid DESC').all()){
        if(++count>cacheRows||total+r.bytes>cacheBytes){
          db.prepare('DELETE FROM wb_catalog_cache WHERE cache_key=?').run(r.cache_key);
          removed.push(r.cache_key);
        }else total+=r.bytes;
      }
      return removed;
    });
    this.rememberCache(key,row);
    for(const k of evicted)this.browseCache.delete(k);
    return row;
  }
  async cachedRead(key,refresh,read){
    requireValue(!this.closed,'cancelled','读取已取消。');
    const cached=this.cacheEntry(key,refresh);
    if(cached)return {...cached,hit:true};
    let pending=this.browseReads.get(key);
    if(!pending){
      pending=(async()=>this.saveCache(key,await read()))()
        .finally(()=>{if(this.browseReads.get(key)===pending)this.browseReads.delete(key);});
      this.browseReads.set(key,pending);
    }
    return {...await pending,hit:false};
  }
  checkIdentity(identity,input){requireValue((input.account===undefined||input.account===identity.account)&&(input.host===undefined||input.host===identity.host),'identity_changed','Meegle 登录身份已变化，请重新读取需求。');}
  cacheOptions(input){for(const key of ['cached','refresh'])requireValue(input[key]===undefined||typeof input[key]==='boolean','invalid_query','缓存参数无效。',400);}
  constructor(workflow,{provider,env=process.env}={}){this.w=workflow;this.env=Object.fromEntries(Object.entries(env).filter(([k])=>['HOME','PATH','TMPDIR','LANG','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY'].includes(k)||k.startsWith('MEEGLE_')));this.provider=provider??new MeegleSource({env:this.env});this.pages=new Map();this.selections=new Map();this.detailReads=new Map();this.detailEpochs=new Map();this.closed=false;}
  close(){this.closed=true;this.browseCache.clear();this.browseReads.clear();this.detailReads.clear();this.detailEpochs.clear();this.provider.close();this.pages.clear();this.selections.clear();}
  preferences() {
    const value=this.w.g.store.db.prepare("SELECT value FROM metadata WHERE key='workbench_meegle_preferences'").get()?.value;
    return value?JSON.parse(value):{profile:'default',space:'',types:[],revision:0};
  }
  savePreferences(input) {
    requireValue(input&&typeof input.profile==='string'&&/^[\w.-]{1,80}$/.test(input.profile)&&typeof input.space==='string'&&/^[\w-]*$/.test(input.space)&&Array.isArray(input.types)&&input.types.length<=20&&input.types.every(t=>typeof t==='string'&&/^[\w-]+$/.test(t))&&new Set(input.types).size===input.types.length,'invalid_preferences','Meegle 配置、空间或类型选择无效。',400);
    return this.w.db.atomic(()=>{
      const current=this.preferences();requireValue(current.revision===input.revision,'stale_action','需求浏览设置已在另一窗口更新，请重新进入页面。');
      const next={profile:input.profile,space:input.space,types:input.types,revision:current.revision+1};
      this.w.g.store.db.prepare("INSERT INTO metadata(key,value) VALUES ('workbench_meegle_preferences',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(next));return next;
    });
  }
  listIgnored({profile='default',space=''}={}){
    requireValue(validProfile(profile)&&(space===''||validScope(space)),'invalid_scope','登录配置或空间无效。',400);
    const items=this.w.g.store.db.prepare(`SELECT source_key AS sourceKey,profile,space,work_item_type AS type,
      object_id AS id,title,platform_state AS platformState,ignored_at AS ignoredAt FROM wb_catalog_ignored
      WHERE profile=? AND (?='' OR space=?) ORDER BY ignored_at DESC`).all(profile,space,space);
    return {items:items.map(row=>({...row}))};
  }
  ignore(input){
    const {sourceKey,profile='default',space,type,id,title,platformState=''}=input??{};
    requireValue(validText(sourceKey)&&validProfile(profile)&&validScope(space)&&validScope(type)&&
      typeof id==='string'&&id.length<=200&&/^[1-9][0-9]*$/.test(id)&&validText(title)&&
      (platformState===''||validText(platformState,200)),'invalid_query','忽略需求的参数无效。',400);
    const ignoredAt=Date.now();
    this.w.g.store.db.prepare(`INSERT INTO wb_catalog_ignored(source_key,profile,space,work_item_type,object_id,title,platform_state,ignored_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO UPDATE SET profile=excluded.profile,space=excluded.space,
      work_item_type=excluded.work_item_type,object_id=excluded.object_id,title=excluded.title,
      platform_state=excluded.platform_state,ignored_at=excluded.ignored_at`).run(sourceKey,profile,space,type,id,title,platformState,ignoredAt);
    return {sourceKey,ignored:true,ignoredAt};
  }
  unignore(input){
    const sourceKey=input?.sourceKey;
    requireValue(validText(sourceKey),'invalid_query','需求标识无效。',400);
    this.w.g.store.db.prepare('DELETE FROM wb_catalog_ignored WHERE source_key=?').run(sourceKey);
    return {sourceKey,ignored:false};
  }
  binary(){for(const dir of (this.env.PATH??'').split(delimiter).filter(isAbsolute)){try{const file=realpathSync(join(dir,'meegle'));accessSync(file,constants.X_OK);return file;}catch{}}throw new WorkbenchError('meegle_missing','本机尚未安装 Meegle CLI。',503);}
  async identity(profile='default'){
    requireValue(validProfile(profile),'invalid_profile','登录配置名称无效。',400);
    const s={cliPath:this.binary(),profile,host:'project.feishu.cn',container:'catalog',types:['story'],maxPages:20,maxItems:1000};
    const status=await this.provider.command(s,['auth','status']);requireValue(status?.authenticated===true&&typeof status.host==='string','auth_required','请先完成本机 Meegle 登录，再检查连接。',401);
    requireValue(['project.feishu.cn','meegle.com','project.larksuite.com'].includes(status.host.toLowerCase()),'invalid_host','当前 Meegle 登录站点不在支持范围内。');s.host=status.host;
    const user=await this.provider.command(s,['user','me']);requireValue(typeof user?.user_key==='string','identity_unverified','未取得飞书项目登录身份。');return {...s,account:user.user_key};
  }
  async metadataRead(profile,scope,options,read){
    this.cacheOptions(options);const identity=await this.identity(profile);this.checkIdentity(identity,options);
    const load=async()=>{const value=await read(identity);await this.provider.authenticate(identity);return value;};
    if(!options.cached)return load();
    return structuredClone((await this.cachedRead(this.cacheKey(identity,scope),options.refresh,load)).value);
  }
  rememberSpaceNames(profile,rows){
    if(!Array.isArray(rows)||!rows.length)return;
    const db=this.w.g.store.db;
    const saved=db.prepare("SELECT value FROM metadata WHERE key='workbench_meegle_space_names'").get()?.value;
    const map=saved?JSON.parse(saved):{};
    for(const row of rows)if(typeof row?.id==='string'&&typeof row?.name==='string'&&row.name.trim())map[`${profile}:${row.id}`]=row.name.trim();
    db.prepare("INSERT INTO metadata(key,value) VALUES ('workbench_meegle_space_names',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(map));
  }
  spaceName(profile,spaceId){
    if(typeof spaceId!=='string'||!spaceId)return '';
    const db=this.w.g.store.db,key=`${profile}:${spaceId}`;
    const saved=db.prepare("SELECT value FROM metadata WHERE key='workbench_meegle_space_names'").get()?.value;
    if(saved){const name=JSON.parse(saved)[key];if(name)return name;}
    for(const row of db.prepare('SELECT data FROM wb_catalog_cache ORDER BY synced_at DESC LIMIT 20').all()){
      try{
        const parsed=JSON.parse(row.data);
        if(parsed?.profile===profile&&Array.isArray(parsed?.spaces)){
          const hit=parsed.spaces.find(s=>s?.id===spaceId&&typeof s.name==='string'&&s.name.trim());
          if(hit){this.rememberSpaceNames(profile,parsed.spaces);return hit.name.trim();}
        }
      }catch{}
    }
    return '';
  }
  async spaces(profile='default',options={}){
    const result=await this.metadataRead(profile,['spaces'],options,async s=>{
      const rows=[];for(let page=1;page<=20;page++){const r=await this.provider.business(s,'project','search',{page_num:page});requireValue(Array.isArray(r?.projects)&&r.pagination?.page_num===page&&typeof r.pagination.has_more==='boolean','source_invalid','飞书空间列表响应无效。',502);rows.push(...r.projects.map(p=>({id:p.project_key,name:p.name})));if(!r.pagination.has_more)return{host:s.host,profile:s.profile,account:s.account,spaces:rows};}throw new WorkbenchError('source_limit','可见空间超过读取预算，请缩小登录配置范围。');
    });
    if(result?.spaces)this.rememberSpaceNames(result.profile??profile,result.spaces);
    return result;
  }
  async readTypes(identity,space){const s={...identity,container:space};const r=await this.provider.business(s,'workitem','meta-types',{project_key:space});requireValue(Array.isArray(r?.list),'source_invalid','需求类型响应无效。',502);return r.list.map(t=>({id:t.type_key,name:t.name}));}
  async types(profile,space,options={}){return this.metadataRead(profile,['types',space],options,s=>this.readTypes(s,space));}
  async states(profile,space,type){const s={...await this.identity(profile),container:space,types:[type]};const fields=await this.provider.metadata(s,type),status=fields.find(f=>f.field_type==='_work_item_status');return (status?.option??[]).map(o=>({id:o.option_id,name:o.option_name??o.label??o.option_id}));}
  async browse(input={}) {
    this.cacheOptions(input);
    if(!input.cached||input.selectionId)return this.browseLive(input);
    requireValue(!input.cursor,'cursor_expired','请重新读取需求列表。');
    requireValue(typeof input.space==='string'&&/^[\w-]+$/.test(input.space)&&typeof input.type==='string'&&/^[\w-]+$/.test(input.type),'invalid_scope','请选择飞书空间和需求类型。',400);
    requireValue(typeof (input.query??'')==='string'&&(input.query??'').length<=200,'invalid_query','搜索词过长。',400);
    for(const flag of ['excludeCompleted','relatedToMe'])requireValue(input[flag]===undefined||typeof input[flag]==='boolean','invalid_query','筛选参数无效。',400);
    requireValue(input.states===undefined||(Array.isArray(input.states)&&input.states.length<=100&&input.states.every(s=>typeof s==='string'&&/^[\w.-]+$/.test(s))),'invalid_states','需求状态无效。',400);
    const identity=await this.identity(input.profile);this.checkIdentity(identity,input);
    const key=this.cacheKey(identity,['list',input.space,input.type,input.states??[],input.query??'',input.excludeCompleted??false,input.relatedToMe??false]);
    const row=await this.cachedRead(key,input.refresh,()=>this.readBrowse(input,identity,key));
    const cached=row.value,{source}=cached;
    requireValue(source.config.host===identity.host&&source.config.account===identity.account&&source.config.profile===identity.profile,
      'identity_changed','Meegle 登录身份已变化，请重新读取需求。');
    const selection=this.selections.get(cached.selectionId);
    if(!selection||selection.expiresAt<=Date.now()){
      source.config.cliPath=identity.cliPath;
      cached.selectionId=this.openSelection(source,key);
    }
    return {...this.browseResult(cached),cache:{hit:row.hit,syncedAt:row.syncedAt}};
  }
  openSelection(source,cacheKey){
    const now=Date.now();
    for(const [key,row] of this.selections)if(row.expiresAt<=now)this.selections.delete(key);
    requireValue(this.selections.size<100,'source_limit','打开的需求范围过多，请稍后重新读取。');
    const selectionId=randomUUID();
    this.selections.set(selectionId,{source,cacheKey,expiresAt:now+600000});
    return selectionId;
  }
  browseResult({items,total,nextCursor,selectionId}){
    const ignored=this.w.g.store.db.prepare('SELECT source_key,ignored_at FROM wb_catalog_ignored WHERE source_key IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(items.map(r=>r.sourceKey)));
    const ignoredMap=new Map(ignored.map(r=>[r.source_key,r.ignored_at]));
    return {total,nextCursor:this.pages.get(nextCursor)?.expiresAt>Date.now()?nextCursor:null,selectionId,items:items.map(r=>({...r,deliveryId:this.w.db.active(r.sourceKey)?.id??null,
      ignored:Boolean(ignoredMap.get(r.sourceKey)),ignoredAt:ignoredMap.get(r.sourceKey)??null}))};
  }
  async browseLive(input={},verifiedIdentity) {
    const page=await this.readBrowse(input,verifiedIdentity);
    const key=this.selections.get(page.selectionId)?.cacheKey;
    if(key&&input.cursor){
      const cached=this.cacheEntry(key)?.value;
      if(cached?.selectionId===page.selectionId&&cached.nextCursor===input.cursor){
        const items=new Map(cached.items.map(r=>[r.sourceKey,r]));
        for(const item of page.items)items.set(item.sourceKey,item);
        this.saveCache(key,{...page,items:[...items.values()]});
      }
    }
    return this.browseResult(page);
  }
  async readBrowse(input,verifiedIdentity,cacheKey) {
    let selectionId=input.selectionId, source;
    if(selectionId) source=await this.selection(selectionId);
    else {
      requireValue(!input.cursor,'cursor_expired','请重新读取需求列表。');
      requireValue(typeof input.space==='string'&&/^[\w-]+$/.test(input.space)&&typeof input.type==='string'&&/^[\w-]+$/.test(input.type),'invalid_scope','请选择飞书空间和需求类型。',400);
      const states=input.states??[];
      requireValue(Array.isArray(states)&&states.length<=100&&states.every(s=>typeof s==='string'&&/^[\w.-]+$/.test(s)),'invalid_states','需求状态无效。',400);
      const identity=verifiedIdentity??await this.identity(input.profile),types=await this.readTypes(identity,input.space);
      requireValue(types.some(t=>t.id===input.type),'invalid_type','请选择当前空间的实际需求类型。',400);
      requireValue(input.excludeCompleted===undefined||typeof input.excludeCompleted==='boolean','invalid_query','完成状态筛选无效。',400);
      requireValue(input.relatedToMe===undefined||typeof input.relatedToMe==='boolean','invalid_query','人员范围无效。',400);
      const scope={...identity,container:input.space,types:[input.type]};
      const personFields=input.relatedToMe?await this.provider.paged(scope,'workitem','meta-fields',{project_key:input.space,work_item_type:input.type},'list'):null;
      let excludedStates=[];
      if(input.excludeCompleted){
        const fields=personFields??await this.provider.metadata(scope,input.type),status=fields.find(f=>f.field_type==='_work_item_status');
        if(personFields)requireValue(new Set(fields.map(f=>f.field_key)).size===fields.length&&fields.some(f=>f.field_key==='description'&&f.field_type==='multi-text')&&fields.some(f=>f.field_key==='name'&&f.field_type==='_name'),'field_metadata','需求字段元数据无效。',502);
        requireValue(Array.isArray(status?.option)&&status.option.length>0,'state_metadata','平台未提供此类型的状态选项，无法确认完成项过滤。',502);
        const terminal=/^(已完成|已结束|已关闭|已终止|已修复|已解决|完成|结束|关闭|终止|done|closed|completed|finished|resolved|cancelled|canceled)$/i;
        excludedStates=status.option.filter(o=>terminal.test(o.option_name??o.label??'')).map(o=>o.option_id);
        requireValue(excludedStates.every(id=>typeof id==='string'&&id.length>0&&!/[\u0000-\u001f]/.test(id)),'state_metadata','平台状态标识无效。',502);
      }
      const config={...identity,provider:'meegle',container:input.space,types:[input.type],filters:{states},excludedStates};
      if(input.relatedToMe){
        const params={project_key:config.container,work_item_type:input.type};
        const fields=personFields,roles=await this.provider.paged(config,'workitem','meta-roles',params,'list');
        const quote=v=>{requireValue(typeof v==='string'&&v.length>0&&!/[`\u0000-\u001f]/.test(v),'person_metadata','人员字段或角色元数据无效。',502);return '`'+v+'`';};
        requireValue(/^[\w-]+$/.test(config.account),'identity_unverified','登录账号身份无效。');
        const member="'<id:"+config.account+">'";
        config.personalPredicates=fields.filter(f=>['user','multi-user'].includes(f.field_type)&&/负责人|处理人|责任人|^owner$/i.test(f.field_name??'')).map(f=>f.field_type==='multi-user'?`array_contains(${quote(f.field_key)}, ${member})`:`${quote(f.field_key)} = ${member}`);
        for(const role of roles){requireValue(typeof role.role_name==='string'&&role.role_name.length>0&&typeof role.role_id==='string'&&role.role_id.length>0,'person_metadata','角色元数据无效。',502);const collision=fields.some(f=>f.field_name===role.role_name)||roles.filter(r=>r.role_name===role.role_name).length>1;const column=collision?'__role_'+config.container+'_'+input.type+'_'+role.role_id:'__'+role.role_name;config.personalPredicates.push(`array_contains(${quote(column)}, ${member})`);}
        requireValue(config.personalPredicates.length>0,'person_metadata','平台未提供可核对本人的人员字段或角色，未读取全空间。',502);
      }

      source={id:'catalog-'+hash([config.host,config.account,config.container,config.types,states,excludedStates,config.personalPredicates??[]]),bindingRevision:1,authGeneration:1,config};
    }
    const result=await this.readPage(source,input.query??'',input.cursor);
    await this.provider.authenticate(source.config);
    requireValue(!this.closed,'cancelled','读取已取消。');
    if(!selectionId)selectionId=this.openSelection(source,cacheKey);
    return {...result,selectionId,source};
  }
  async selection(id) {
    const row=this.selections.get(id);
    requireValue(row&&row.expiresAt>Date.now(),'selection_expired','需求列表已过期，请重新读取。');
    await this.provider.authenticate(row.source.config);return row.source;
  }
  async selectedFact(selectionId,objectId) {
    const source=await this.selection(selectionId),fact=await this.provider.read(source.config,objectId,source.config.types[0]);
    requireValue(fact&&fact.id===objectId&&fact.type===source.config.types[0]&&typeof fact.title==='string'&&typeof fact.body==='string','source_invalid','需求响应身份或正文无效。',502);
    await this.provider.authenticate(source.config);return {source,fact};
  }
  detailKey(source,objectId) {
    const c=source.config;
    return hash(['preview-v2',c.provider,c.host,c.account,c.profile,c.container,c.types[0],objectId]);
  }
  invalidateDetail(source,objectId) {
    const key=this.detailKey(source,objectId);this.detailEpochs.set(key,(this.detailEpochs.get(key)??0)+1);this.detailReads.delete(key);
    this.w.g.store.db.prepare('DELETE FROM wb_catalog_details WHERE cache_key=?').run(key);
  }
  saveDetail(key,value) {
    requireValue(!this.closed,'cancelled','读取已取消。');
    const data=JSON.stringify(value),bytes=Buffer.byteLength(data),now=Date.now();
    requireValue(bytes<=2*1024*1024,'source_limit','详情超过本机保存限制。',413);
    this.w.db.atomic(()=>{
      const db=this.w.g.store.db;
      db.prepare('DELETE FROM wb_catalog_details WHERE expires_at<=?').run(now);
      db.prepare('INSERT INTO wb_catalog_details(cache_key,data,synced_at,expires_at,bytes) VALUES (?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,synced_at=excluded.synced_at,expires_at=excluded.expires_at,bytes=excluded.bytes').run(key,data,now,now+7*86400000,bytes);
      let count=0,total=0;
      for(const row of db.prepare('SELECT cache_key,bytes FROM wb_catalog_details ORDER BY synced_at DESC,cache_key').all()){
        count++;if(count>200||total+row.bytes>64*1024*1024)db.prepare('DELETE FROM wb_catalog_details WHERE cache_key=?').run(row.cache_key);else total+=row.bytes;
      }
    });
    return {value,syncedAt:now};
  }
  async readDetail(selectionId,objectId,key,epoch) {
    const {source,fact}=await this.selectedFact(selectionId,objectId),sourceKey=sourceObjectKey(source.config,fact);
    const requirementContext=await this.provider.requirementContext(source.config,objectId,fact.type,fact);
    let sourceUrl=null,sourceUrlError=null;
    try{sourceUrl=await this.provider.requirementLink(source.config,objectId,fact.type);}catch(error){if(['identity_changed','identity_unverified','cancelled'].includes(error.code))throw error;sourceUrlError='当前无法核验飞书详情链接。';}
    await this.provider.authenticate(source.config);
    requireValue((this.detailEpochs.get(key)??0)===epoch,'stale_detail','来源已更新，请重新读取详情。');
    return this.saveDetail(key,{objectId,type:fact.type,sourceKey,sourceUrl,sourceUrlError,requirement:{title:fact.title,body:fact.body,state:fact.state,requirementContext,version:fact.version??null}});
  }
  async preview(selectionId,objectId,refresh=false) {
    requireValue(!this.closed,'cancelled','读取已取消。');
    requireValue(typeof refresh==='boolean'&&typeof objectId==='string'&&/^[1-9][0-9]*$/.test(objectId),'invalid_query','详情读取参数无效。',400);
    const source=await this.selection(selectionId),key=this.detailKey(source,objectId);
    const row=!refresh&&this.w.g.store.db.prepare('SELECT data,synced_at FROM wb_catalog_details WHERE cache_key=? AND expires_at>?').get(key,Date.now());
    let result,hit=!!row;
    if(row)result={value:JSON.parse(row.data),syncedAt:row.synced_at};
    else {
      let pending=this.detailReads.get(key);
      if(!pending){pending=this.readDetail(selectionId,objectId,key,this.detailEpochs.get(key)??0).finally(()=>{if(this.detailReads.get(key)===pending)this.detailReads.delete(key);});this.detailReads.set(key,pending);}
      result=await pending;
    }
    requireValue(!this.closed,'cancelled','读取已取消。');
    return {...result.value,selectionId,existingDeliveryId:this.w.db.active(result.value.sourceKey)?.id??null,cache:{hit,syncedAt:result.syncedAt}};
  }
  async deliverySource(projectId,selectionId,objectId,type) {
    const {source,fact}=await this.selectedFact(selectionId,objectId);
    requireValue(fact.type===type,'invalid_source_type','需求类型已变化。',400);
    const c=source.config;
    return this.connect(projectId,{profile:c.profile,space:c.container,type,states:c.filters.states.length?c.filters.states:[fact.state]},c);
  }
  async connect(projectId,input,expectedIdentity){
    requireValue(Object.hasOwn(this.w.config.projects,projectId),'project_missing','项目不在本机授权范围。');
    const identity=await this.identity(input.profile),types=await this.types(input.profile,input.space);
    requireValue(types.some(t=>t.id===input.type),'invalid_type','请选择当前空间的实际需求类型。',400);
    requireValue(Array.isArray(input.states)&&input.states.length,'invalid_states','请选择要浏览的需求状态。',400);
    const states=await this.states(input.profile,input.space,input.type);if(states.length)requireValue(input.states.every(k=>states.some(s=>s.id===k)),'invalid_states','需求状态不属于此类型。',400);
    if(expectedIdentity)requireValue(identity.host===expectedIdentity.host&&identity.account===expectedIdentity.account,'identity_changed','Meegle 登录身份已变化，请重新读取需求。');
    const scope=[projectId,identity.host,identity.account,input.space,input.type];
    if(expectedIdentity)scope.push(identity.profile);
    const id='workbench-'+hash(scope).slice(0,20);
    requireValue(!(this.w.config.sources??[]).some(s=>s.id===id),'source_conflict','该来源ID由配置文件管理。');
    if(expectedIdentity&&this.w.db.get('connection',id)){await this.provider.authenticate(this.w.db.get('connection',id).config);return{id};}
    const config=sourceConfig({...identity,id,provider:'meegle',enabled:true,manualOnly:true,operatorPaused:false,container:input.space,types:[input.type],project:projectId,agent:'codex',mode:'inspect',initialSync:'baseline',trustedActors:[identity.account],filters:{states:input.states},pollIntervalSeconds:60,maxPages:20,maxItems:1000},this.w.config.projects);
    await this.provider.authenticate(config);
    return this.w.db.atomic(()=>{const old=this.w.db.get('connection',id);this.w.db.save('connection',{id,config},old?.revision);this.w.g.workitems.configure([...(this.w.config.sources??[]),...this.w.db.all('connection').map(c=>c.config)]);return{id,host:identity.host,space:input.space,type:input.type,account:identity.account};});
  }
  async requirements(source,query='',cursor){try{return await this.readPage(source,query,cursor);}catch(error){if(error.code==='identity_changed'&&this.w)this.w.g.workitems.authenticationConflict(source.id,source);throw error;}}
  async readPage(source,query='',cursor){
    const config=source.config;await this.provider.authenticate(config);
    requireValue(typeof query==='string'&&query.length<=200,'invalid_query','搜索词过长。',400);
    const types=config.types;requireValue(types.length===1,'source_types','工作台分页来源需选择一个明确需求类型。');
    for(const [key,row] of this.pages)if(row.expiresAt<Date.now())this.pages.delete(key);
    let response,state;
    if(cursor){state=this.pages.get(cursor);requireValue(state&&state.sourceId===source.id&&state.bindingRevision===source.bindingRevision&&state.authGeneration===source.authGeneration&&state.query===query,'cursor_expired','列表已变化，请刷新需求。');response=await this.provider.business(config,'workitem','query',{project_key:config.container,session_id:state.session,group_pagination_list:[{group_id:state.group,page_num:state.page}]});}
    else {
      const predicates=config.filters.states.map(v=>`\`work_item_status\` = '<id:${v.replaceAll("'","''")}>'`);
      const term=query.replaceAll('\\','\\\\').replaceAll("'","''").replaceAll('%','\\%').replaceAll('_','\\_');
      const search=query?(/^\d+$/.test(query)?`\`work_item_id\` = ${query}`:`\`name\` LIKE '%${term}%'`):'';
      const exclusions=config.excludedStates??[];
      const completed=exclusions.length?"`work_item_status` NOT IN ("+exclusions.map(id=>"'<id:"+id.replaceAll("'","''")+">'").join(',')+")":'';
      const personal=config.personalPredicates?.length?'('+config.personalPredicates.join(' OR ')+')':'';
      const conditions=[...(personal?[personal]:[]),...(completed?[completed]:[]),...(predicates.length?['('+predicates.join(' OR ')+')']:[]),...(search?[search]:[])];
      response=await this.provider.business(config,'workitem','query',{project_key:config.container,mql:`SELECT \`work_item_id\`, \`name\`, \`work_item_status\` FROM \`${config.container}\`.\`${types[0]}\`${conditions.length?' WHERE '+conditions.join(' AND '):''} ORDER BY \`work_item_id\` DESC`});
      if(response.list===null&&response.data&&Object.keys(response.data).length===0)return{items:[],nextCursor:null,total:0};
      requireValue(Array.isArray(response.list)&&response.list.length===1&&response.list[0].group_infos?.length===1&&Number.isSafeInteger(response.list[0].count),'source_invalid','需求集合响应无效。',502);
      state={sourceId:source.id,bindingRevision:source.bindingRevision,authGeneration:source.authGeneration,query,session:response.session_id,group:response.list[0].group_infos[0].group_id,total:response.list[0].count,page:1};
    }
    requireValue(typeof state.session==='string'&&state.session.length<=4096&&state.total<=config.maxItems,'source_limit','需求数量超过当前读取预算，请缩小状态或搜索范围。');
    const data=response.data?.[state.group];requireValue(Array.isArray(data)&&data.length===Math.min(50,state.total-(state.page-1)*50),'source_invalid','需求页不完整，未显示为成功结果。',502);
    const items=data.map(row=>{const fields=row.moql_field_list;requireValue(Array.isArray(fields),'source_invalid','需求字段无效。');const id=fields.find(f=>f.key==='work_item_id')?.value?.long_value,title=fields.find(f=>f.key==='name')?.value?.string_value,status=fields.find(f=>f.key==='work_item_status')?.value?.key_label_value_list;requireValue(Number.isSafeInteger(id)&&typeof title==='string'&&Array.isArray(status),'source_invalid','需求摘要无效。');return{id:String(id),type:types[0],title,platformState:status.map(s=>s.label??s.key??'未知状态').join('、'),sourceKey:sourceObjectKey(config,{id:String(id),type:types[0]})};});
    let nextCursor=null;if(state.page*50<state.total){requireValue(state.page<config.maxPages,'source_limit','列表超过分页预算，请缩小查询。');nextCursor=randomUUID();this.pages.set(nextCursor,{...state,page:state.page+1,expiresAt:Date.now()+600000});}
    return{items,nextCursor,total:state.total};
  }
}
