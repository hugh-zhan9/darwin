import { frozenSummary,targetView,previewView,autoView,projectFlux,queryTargets } from '../god-workflow/integration-view.mjs';
import { repository, discoverRepositories, projectDirectory } from './workspaces.mjs';
import { listPlaybooks } from '../god-workflow/room2/playbooks.mjs';
import { listInbox, decideInboxItem } from '../god-workflow/inbox.mjs';
import { roomTasks, roomSummary } from '../god-workflow/room/view.mjs';
import { hash } from '../god-workflow/store.mjs';
import { agentCapabilities } from './agent-capabilities.mjs';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { WorkbenchError, requireValue } from './errors.mjs';
import { safeError } from '../../src/diagnostics.mjs';
import { channelOverview, CHANNEL_SPECS } from '../../src/channels/registry.mjs';
import { registerProject, removeProject, probeGitHub, saveGitHubSource, deleteGitHubSource, saveChannelConfig } from './local-config.mjs';
import { tasksOverview, taskDetail, taskAction, evolutionOverview, evolutionAction, bugWatchOverview, bugWatchRunDetail, bugWatchKnowledge, bugWatchAction } from './automation-api.mjs';
const SESSION_TTL_MS = 12 * 3600000;
const secret=()=>randomBytes(32).toString('base64url');
const equal=(a,b)=>{if(typeof a!=='string'||typeof b!=='string')return false;const left=Buffer.from(a),right=Buffer.from(b);return left.length===right.length&&timingSafeEqual(left,right);};
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
const select=(row,keys)=>Object.fromEntries(keys.filter(k=>row?.[k]!==undefined).map(k=>[k,row[k]]));
export const releaseView=row=>({...select(row,['id','kind','revision','deliveryId','state','payloadHash','error','createdAt','verifiedAt','message','push','automatic','acceptanceState','providerId']),steps:(row.steps??[]).map(s=>({...select(s,['environmentId','repoIndex','repository','head','snapshotId','commit','branch','remote','state','error','reason','rollback','verification','healthCommands','changeContent','verificationMode']),target:s.target&&targetView(s.target),approval:s.approval&&{canExecute:s.approval.canExecute,status:s.approval.request?.status,requestId:s.approval.request?.requestId}}))});
export const deliveryView=row=>({...frozenSummary(row),...select(row,['id','revision','executionMode','roomId','frozen','taskCounts','title','project','stage','phaseLabel','state','summary','queueReason','error','sourceChanged','sourceIssue','sourcePin','sourcePinned','canKeepSource','newSnapshotId','snapshotId','questions','nativeQuestion','availableActions','permissionNote','requirement','requirementRef','incomingRequirement','attempt','sessions','notifyFeishu','referenceDocuments','materialDigest','directoryMode','directory','branchName','repositories','autoRelease','workflowContractVersion','canChangeTestBranch','acceptanceEvidence','verificationNotes','approvalReady','checkEvidence','decisions','memoryRecall']),...(row.executionMode==='room/v1'?{repairGroups:row.repairGroups,members:row.members?.map(m=>({...select(m,['memberId','name','roleLabel','responsibilities','profile','backend','model']),execution:m.execution,questions:m.questions}))}:{}),...(row.executionMode==='room/v2'?{room:row.room,members:row.members,messages:row.messages,asks:row.asks,conflicts:row.conflicts,lessons:row.lessons,budget:row.budget,usage:row.usage,budgetState:row.budgetState,coordinatorPolicy:row.coordinatorPolicy,confirmBriefing:row.confirmBriefing,briefingState:row.briefingState,briefingAskId:row.briefingAskId,pr:row.pr,playbookId:row.playbookId,completionPolicy:row.completionPolicy,receipt:row.receipt}:{}),autoRelease:autoView(row.autoRelease),artifacts:row.artifacts?.map(a=>select(a,['id','stage','axis','repoIndex','summary','text','valid','snapshotId','codeSnapshot','verdict','createdAt'])),releases:row.releases?.map(releaseView)});
export class WorkbenchServer {
  constructor({gateway,assets,port=0,now=Date.now,heartbeatMs=15000}){this.g=gateway;this.w=gateway.workflow;this.assets=assets;this.port=port;this.now=now;this.heartbeatMs=heartbeatMs;this.bootstrap=secret();this.instance=secret();this.tickets=new Map();this.sessions=new Map();this.streams=new Set();this.onChange=()=>this.publish();this.onRoomActivity=payload=>this.publishActivity(payload);this.server=createServer((req,res)=>void this.handle(req,res));this.server.requestTimeout=30000;this.server.headersTimeout=10000;this.server.on('clientError',(_e,socket)=>socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));}
  async start(){await new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(this.port,'127.0.0.1',resolve);});this.port=this.server.address().port;this.origin=`http://127.0.0.1:${this.port}`;this.host=`127.0.0.1:${this.port}`;this.file=join(this.g.config.stateDir,'workbench.json');mkdirSync(this.g.config.stateDir,{recursive:true,mode:0o700});const temp=this.file+'.'+this.instance+'.tmp';writeFileSync(temp,JSON.stringify({version:1,pid:process.pid,origin:this.origin,bootstrap:this.bootstrap,instance:this.instance}),{mode:0o600,flag:'wx'});renameSync(temp,this.file);this.w.on('changed',this.onChange);this.w.on('room_activity',this.onRoomActivity);this.g.bugWatch?.on('changed',this.onChange);return this.origin;}
  async close(){this.w.off('changed',this.onChange);this.w.off('room_activity',this.onRoomActivity);this.g.bugWatch?.off('changed',this.onChange);for(const stream of this.streams){clearInterval(stream.timer);stream.res.end();}this.streams.clear();this.tickets.clear();this.sessions.clear();await new Promise(resolve=>{this.server.close(resolve);this.server.closeIdleConnections();});try{if(JSON.parse(readFileSync(this.file,'utf8')).instance===this.instance)rmSync(this.file);}catch{}}
  prune(){for(const map of [this.tickets,this.sessions]){for(const[key,value]of map)if(value.expiresAt<=this.now())map.delete(key);while(map.size>1000)map.delete(map.keys().next().value);}}
  session(req){this.prune();const cookies=String(req.headers.cookie??'').split(';').map(s=>s.trim().split('='));const id=cookies.find(([name])=>name==='god_workbench')?.[1],row=this.sessions.get(id);requireValue(row,'pair_required','请从本机 Darwin 重新打开工作台。',401);row.expiresAt=this.now()+SESSION_TTL_MS;return row;}
  async body(req){requireValue(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''),'invalid_content_type','写请求需要 JSON。',415);let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;requireValue(size<=512*1024,'body_too_large','请求内容过大。',413);chunks.push(chunk);}try{const body=JSON.parse(Buffer.concat(chunks).toString());requireValue(body&&typeof body==='object'&&!Array.isArray(body),'invalid_body','JSON 对象无效。',400);return body;}catch(error){if(error instanceof WorkbenchError)throw error;throw new WorkbenchError('invalid_json','JSON 格式无效。',400);}}
  async handle(req,res){try{
    requireValue(req.headers.host===this.host&&req.url?.startsWith('/')&&req.url.length<=8192,'invalid_host','本机入口身份不匹配。',403);
    requireValue(!req.headers.origin||req.headers.origin===this.origin,'invalid_origin','拒绝跨站请求。',403);
    requireValue(!req.headers['sec-fetch-site']||['same-origin','none'].includes(req.headers['sec-fetch-site']),'invalid_origin','拒绝跨站请求。',403);
    const url=new URL(req.url,this.origin),path=url.pathname;this.prune();
    if(path==='/api/tickets'&&req.method==='POST'){
      requireValue(!req.headers.origin&&equal(req.headers.authorization,'Bearer '+this.bootstrap),'pair_required','本机配对身份无效。',401);
      const token=secret();this.tickets.set(token,{expiresAt:this.now()+60000});return json(res,200,{url:this.origin+'/#ticket='+token});
    }
    if(path==='/api/pair'&&req.method==='POST'){
      requireValue(req.headers.origin===this.origin,'invalid_origin','配对来源无效。',403);const b=await this.body(req);requireValue(typeof b.ticket==='string'&&this.tickets.has(b.ticket),'pair_expired','配对已过期，请从 Darwin 重新打开。',401);this.tickets.delete(b.ticket);const id=secret(),row={id,csrf:secret(),expiresAt:this.now()+SESSION_TTL_MS};this.sessions.set(id,row);res.setHeader('Set-Cookie',`god_workbench=${id}; Path=/; HttpOnly; SameSite=Strict`);return json(res,200,{csrf:row.csrf});
    }
    if(path.startsWith('/api/')){
      const session=this.session(req);
      if(req.method==='POST'){requireValue(req.headers.origin===this.origin&&equal(req.headers['x-god-csrf'],session.csrf),'csrf','页面状态已变化，请重新打开。',403);const b=await this.body(req);return json(res,200,await this.command(path,b));}
      requireValue(req.method==='GET','method_not_allowed','不支持的请求方法。',405);
      if(path==='/api/agents'){
        const cachedRows=this.g.management?.continuityManagement?.m?.sessions?.discovery?.list();
        return json(res,200,agentCapabilities(this.g,cachedRows));
      }
      if(path==='/api/agents/discovery')return json(res,200,await this.agentDiscovery(false));
      if(path==='/api/sessions/entries')return json(res,200,await this.management().entry(this.management().localScope()));
      if(path==='/api/sessions/continuity')return json(res,200,{entries:await this.management().entries(this.management().localScope(),{})});
      const continuityEntries=/^\/api\/deliveries\/([\w-]+)\/continuity$/.exec(path);if(continuityEntries)return json(res,200,{entries:await this.management().entries(this.management().localScope(),{deliveryId:continuityEntries[1]})});
      const continuity=/^\/api\/continuity\/([\w-]+)$/.exec(path);if(continuity)return json(res,200,await this.management().describe(this.management().localScope(),continuity[1]));
      const historyRun=/^\/api\/runs\/([\w-]+)$/.exec(path);if(historyRun)return json(res,200,await this.management().analysis(this.management().localScope(),historyRun[1]));
      const runInput=/^\/api\/runs\/([a-f0-9-]{36})\/input$/.exec(path);if(runInput)return json(res,200,this.runInputView(this.runInput(runInput[1])));
      if(path==='/api/session')return json(res,200,{csrf:session.csrf,eventCursor:this.cursor()});
      if(path==='/api/events')return this.subscribe(req,res,req.headers['last-event-id']??url.searchParams.get('after'),session);
      if(path==='/api/channels'){const connections=this.g.channelConnections?this.g.channelConnections.report():{};return json(res,200,{...connections,channels:channelOverview(this.g.config,this.g.channels)});}
      if(path==='/api/automation/tasks')return json(res,200,tasksOverview(this.g));
      const taskDetailMatch=/^\/api\/automation\/tasks\/([\w-]+)$/.exec(path);if(taskDetailMatch)return json(res,200,taskDetail(this.g,taskDetailMatch[1]));
      if(path==='/api/automation/evolution')return json(res,200,evolutionOverview(this.g));
      if(path==='/api/automation/bug-watch')return json(res,200,bugWatchOverview(this.g,{watchId:url.searchParams.get('watchId')||undefined}));
      const bugWatchRunMatch=/^\/api\/automation\/bug-watch\/runs\/([\w-]+)$/.exec(path);if(bugWatchRunMatch)return json(res,200,bugWatchRunDetail(this.g,bugWatchRunMatch[1]));
      const bugWatchKbMatch=/^\/api\/automation\/bug-watch\/knowledge\/([\w-]+)$/.exec(path);if(bugWatchKbMatch)return json(res,200,await bugWatchKnowledge(this.g,bugWatchKbMatch[1],url.searchParams.get('path')||undefined));
      if(path==='/api/sources/github')return json(res,200,{sources:this.w.githubCatalog.listSources()});
      if(path==='/api/sources/github/probe')return json(res,200,await probeGitHub(url.searchParams.get('host')||'github.com'));
      if(path==='/api/sources/local')return json(res,200,{items:this.w.listLocalRequirements({project:url.searchParams.get('project')??undefined,query:url.searchParams.get('query')??'',includeArchived:url.searchParams.get('includeArchived')==='1'})});
      if(path==='/api/memory/status')return json(res,200,await this.w.memory.status());
      if(path==='/api/memory/list'){
        const bankId=url.searchParams.get('bankId')?.trim(),limit=Number(url.searchParams.get('limit')??30);
        requireValue(bankId&&Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid_query','需指定记忆库，条数须为 1–100 的整数。',400);
        const [memories,documents]=await Promise.all([this.w.memory.listMemories(bankId,{limit}),this.w.memory.listDocuments(bankId,{limit})]);
        return json(res,200,{memories,documents});
      }
      if(path==='/api/catalog/preferences'){const prefs=this.w.catalog.preferences(),spaceName=prefs.space?this.w.catalog.spaceName(prefs.profile,prefs.space):'';return json(res,200,spaceName?{...prefs,spaceName}:prefs);}
      if(path==='/api/catalog/ignored')return json(res,200,this.w.catalog.listIgnored({profile:url.searchParams.get('profile')??undefined,space:url.searchParams.get('space')??undefined}));
      if(path==='/api/projects'){const firstRoot=Object.values(this.g.config.projects??{})[0];return json(res,200,{projects:this.w.projects(),defaultRoot:firstRoot?dirname(firstRoot):homedir(),sources:this.g.store.sourceBindings().map(s=>select(s.config,['id','provider','project','host','container','types','account','profile','manualOnly','enabled','operatorPaused']))});}
      if(path==='/api/room-templates'){requireValue([...url.searchParams.keys()].every(k=>['cursor','limit'].includes(k)),'invalid_request','未知分页参数。',400);return json(res,200,this.w.rooms.templates.list({cursor:url.searchParams.get('cursor')??undefined,limit:url.searchParams.has('limit')?Number(url.searchParams.get('limit')):20}));}
      const roomTemplate=/^\/api\/room-templates\/([\w-]+)$/.exec(path);if(roomTemplate)return json(res,200,this.w.rooms.templates.get(roomTemplate[1]));
      const room=/^\/api\/rooms\/([\w-]+)$/.exec(path);if(room)return json(res,200,this.w.rooms.detail(room[1]));
      const roomDetail=/^\/api\/deliveries\/([\w-]+)\/room$/.exec(path);if(roomDetail)return json(res,200,roomSummary(this.w.roomRunner.view(roomDetail[1])));
      const tasks=/^\/api\/deliveries\/([\w-]+)\/room\/tasks$/.exec(path);if(tasks){requireValue([...url.searchParams.keys()].every(k=>['afterId','limit'].includes(k)),'invalid_request','未知分页参数。',400);return json(res,200,roomTasks(this.w.roomRunner,tasks[1],{afterId:url.searchParams.get('afterId')??undefined,limit:url.searchParams.has('limit')?Number(url.searchParams.get('limit')):50}));}
      const roomMessages=/^\/api\/deliveries\/([\w-]+)\/room\/messages$/.exec(path);if(roomMessages){requireValue([...url.searchParams.keys()].every(k=>['afterSeq','limit'].includes(k)),'invalid_request','未知分页参数。',400);return json(res,200,this.w.roomRunner.inputs.list(roomMessages[1],{afterSeq:url.searchParams.has('afterSeq')?Number(url.searchParams.get('afterSeq')):0,limit:url.searchParams.has('limit')?Number(url.searchParams.get('limit')):50}));}
      if(path==='/api/inbox'){
        requireValue([...url.searchParams.keys()].every(k=>k==='status'),'invalid_request','未知收件箱筛选参数。',400);
        return json(res,200,listInbox(this.w,{status:url.searchParams.get('status')??'open'}));
      }
      if(path==='/api/rooms/v2/playbooks')return json(res,200,{playbooks:listPlaybooks()});
      const room2Detail=/^\/api\/deliveries\/([\w-]+)\/room2$/.exec(path);if(room2Detail)return json(res,200,this.w.room2.status(room2Detail[1]));
      const room2Pr=/^\/api\/deliveries\/([\w-]+)\/room2\/pr$/.exec(path);if(room2Pr)return json(res,200,{pr:this.w.room2.getPrStatus(room2Pr[1])});
      const room2Asks=/^\/api\/deliveries\/([\w-]+)\/room2\/asks$/.exec(path);
      if(room2Asks){
        requireValue([...url.searchParams.keys()].every(k=>['status','kind'].includes(k)),'invalid_request','未知 Ask 筛选参数。',400);
        const filter={};
        if(url.searchParams.has('status'))filter.status=url.searchParams.get('status');
        if(url.searchParams.has('kind'))filter.kind=url.searchParams.get('kind');
        return json(res,200,{asks:this.w.room2.listAsks(room2Asks[1],filter)});
      }
      const room2Messages=/^\/api\/deliveries\/([\w-]+)\/room2\/messages$/.exec(path);
      if(room2Messages){
        requireValue([...url.searchParams.keys()].every(k=>['afterSeq','limit'].includes(k)),'invalid_request','未知分页参数。',400);
        const id=room2Messages[1],afterSeq=Number(url.searchParams.get('afterSeq')??0),limit=Number(url.searchParams.get('limit')??100);
        const rows=this.w.room2.listMessages(id,{afterSeq,limit}),lastSeq=this.w.room2.status(id).lastSeq;
        return json(res,200,{messages:rows,nextCursor:rows.length===limit&&rows.at(-1)?.seq<lastSeq?rows.at(-1).seq:null});
      }
      if(path==='/api/deliveries')return json(res,200,{deliveries:this.w.list()});
      const sessions=/^\/api\/deliveries\/([\w-]+)\/sessions$/.exec(path);if(sessions)return json(res,200,await this.w.sessionDetails(sessions[1]));
      const match=/^\/api\/deliveries\/([\w-]+)$/.exec(path);if(match)return json(res,200,deliveryView(this.w.view(match[1])));
      throw new WorkbenchError('not_found','页面数据不存在。',404);
    }
    requireValue(req.method==='GET','method_not_allowed','不支持的请求方法。',405);
    const files={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/app.css':'app.css','/darwin-finch.png':'darwin-finch.png'};requireValue(Object.hasOwn(files,path),'not_found','页面不存在。',404);
    let bytes;try{bytes=readFileSync(join(this.assets,files[path]));}catch{throw new WorkbenchError('ui_not_built','工作台界面尚未构建。',503);}
    res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript; charset=utf-8':path.endsWith('.css')?'text/css; charset=utf-8':path.endsWith('.png')?'image/png':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});res.end(bytes);
  }catch(error){if(res.headersSent){res.end();return;}json(res,error instanceof WorkbenchError?error.status:500,{error:{code:error.code??'operation_failed',message:safeError(error),retryAutomatically:false}});}}
  runInput(id){
    const run=this.g.store.runRecord(id),input=run?.inputId&&this.g.store.input(run.inputId);
    requireValue(run?.source==='chat'&&input&&input.runId===run.id&&input.sessionId===run.sessionId,'stale_input','原输入或运行关联已变化，未重发。');return input;
  }
  runInputView(input){return select(input,['messageId','revision','phase','runId','sessionId']);}
  management(){requireValue(this.g.management?.continuityManagement,'management_unavailable','会话管理尚未接通。',503);return this.g.management.continuityManagement;}
  async agentDiscovery(refresh){
    const management=this.management();
    const rows=await management.discovery(management.localScope(),refresh);
    return {...rows,backends:agentCapabilities(this.g,rows.instances).backends};
  }
  channelConnections(){requireValue(this.g.channelConnections,'channel_unavailable','消息渠道尚未接通。',503);return this.g.channelConnections;}
  async command(path,b){
    if(path==='/api/automation/tasks/action')return taskAction(this.g,b);
    if(path==='/api/automation/evolution/action')return evolutionAction(this.g,b);
    if(path==='/api/automation/bug-watch/action')return bugWatchAction(this.g,b);
    const channel=/^\/api\/channels\/(telegram|wechat)\/(start|disconnect)$/.exec(path);
    if(channel) {
      const service=this.channelConnections();
      try {
        if(channel[2]==='start')return await service.enroll(channel[1],b);
        requireValue(Object.keys(b).length===0,'invalid_request','断开连接不接受额外参数。',400);
        return service.disconnect(channel[1]);
      } catch(error) {
        if(error instanceof WorkbenchError)throw error;
        if(['invalid_request','channel_unavailable','channel_conflict'].includes(error?.code))
          throw new WorkbenchError(error.code,error.message,error.status);
        throw new WorkbenchError('channel_unavailable','本机渠道操作未完成，请检查状态再试。',503);
      }
    }
    if(path==='/api/channels/test'){
      const {channel}=b;
      if(typeof channel!=='string'||!Object.hasOwn(CHANNEL_SPECS,channel))return {ok:false,status:'unknown_channel'};
      if(CHANNEL_SPECS[channel].status==='planned')return {ok:false,status:'planned'};
      const adapter=[...(this.g.channels?.adapters.values()??[])].find(item=>item.channel===channel);
      if(!adapter)return {ok:false,status:'not_registered'};
      if(channel==='telegram'){
        try{return {ok:true,bot:await adapter.probe(AbortSignal.timeout(5000)),status:adapter.connectionStatus()};}
        catch{return {ok:false,status:'probe_failed'};}
      }
      return {ok:true,status:adapter.connectionStatus()};
    }
    if(path==='/api/channels/config')return saveChannelConfig(this.g,b);
    if(path==='/api/projects/register')return registerProject(this.w,b);
    if(path==='/api/projects/remove')return removeProject(this.w,b);
    if(path==='/api/sources/github/save')return saveGitHubSource(this.w,b);
    if(path==='/api/sources/github/delete')return deleteGitHubSource(this.w,b);
    if(path==='/api/sources/github/browse')return {items:await this.w.githubCatalog.list({sourceId:b.sourceId,query:b.query??'',type:b.type??'all'})};
    if(path==='/api/sources/github/preview')return this.w.githubCatalog.preview(b.sourceId,b.objectId,b.type);
    if(path==='/api/sources/local')return this.w.createLocalRequirement(b);
    if(path==='/api/sources/local/update')return this.w.updateLocalRequirement(b.id,b.expectedRevision,b);
    if(path==='/api/memory/search')return {results:await this.w.memory.recall({projectId:b.projectId,bankId:b.bankId,query:b.query,limit:b.limit??12,tags:b.tags})};
    if(path==='/api/memory/reflect')return {text:await this.w.memory.reflect({projectId:b.projectId,bankId:b.bankId,query:b.query,context:b.context,budget:b.budget??'low'})};
    if(path==='/api/memory/retain'){
      requireValue(typeof b.title==='string'&&b.title.trim()&&typeof b.content==='string'&&(b.tags==null||Array.isArray(b.tags)&&b.tags.every(tag=>typeof tag==='string')),'invalid_request','记忆标题、正文或标签无效。',400);
      requireValue(b.documentId==null||typeof b.documentId==='string'&&b.documentId.trim().length>0&&b.documentId.length<=200,'invalid_request','记忆文档 ID 无效。',400);
      return this.w.memory.retain({projectId:b.projectId,bankId:b.bankId,title:b.title,content:b.content,kind:b.kind??'note',tags:b.tags??[],...(b.documentId?{documentId:b.documentId.trim()}:{})});
    }
    if(path==='/api/memory/config'){
      requireValue(typeof b.projectId==='string'&&b.projectId,'invalid_request','需指定项目。',400);
      this.w.project(b.projectId);
      return this.w.memory.setProjectConfig(b.projectId,b);
    }
    if(path==='/api/agents/discovery/refresh'){requireValue(Object.keys(b).length===0,'invalid_request','刷新不接受配置修改。',400);return this.agentDiscovery(true);}
    const historyAction={'/api/sessions/discover':'discover','/api/sessions/read':'read','/api/sessions/analyze':'analyze','/api/sessions/resume':'resume'}[path];
    if(historyAction)return this.management()[historyAction](this.management().localScope(),b);
    if(path==='/api/continuity/enable')return this.management().enable(this.management().localScope(),b);
    const continuityAction=/^\/api\/continuity\/([\w-]+)\/actions$/.exec(path);if(continuityAction)return this.management().action(this.management().localScope(),continuityAction[1],b);
    const roomMessages=/^\/api\/deliveries\/([\w-]+)\/room\/messages$/.exec(path);if(roomMessages)return this.w.roomRunner.inputs.post(roomMessages[1],b);

    if(path==='/api/room-templates')throw new WorkbenchError('room_v1_retired','旧版团队模板已停用，请改用新版 Swarm 小黑屋。',410);
    if(path==='/api/rooms/start' && typeof b?.requestKey==='string' && this.w.db.get('operation',hash(['room-start',b.requestKey])))return this.w.rooms.start(b);
    if(path==='/api/rooms/prepare'||path==='/api/rooms/start')throw new WorkbenchError('room_v1_retired','旧版团队小黑屋已停用，请改用新版 Swarm 小黑屋发起协作。',410);
    const inboxDecide=/^\/api\/inbox\/([^/]+)\/decide$/.exec(path);
    if(inboxDecide){
      requireValue(Object.keys(b).every(k=>['expectedVersion','expectedRevision','choice','text','note','answers','approveImplementation','reviseDesign','autoRelease','payloadHash','raiseTo','budgetPatch','requestKey'].includes(k)),'invalid_request','收件箱决策请求含未知字段。',400);
      let decodedId;
      try { decodedId = decodeURIComponent(inboxDecide[1]); }
      catch { throw new WorkbenchError('invalid_inbox_id', '收件箱条目 ID 编码无效。', 400); }
      const outcome=await decideInboxItem(this.w,decodedId,b,{actorKind:'user'});
      return {
        ...outcome,
        ...(outcome.delivery?{delivery:deliveryView(outcome.delivery)}:{}),
        ...(outcome.release?{release:releaseView(outcome.release)}:{})
      };
    }
    if(path==='/api/rooms/v2/start'){
      requireValue(Object.keys(b).every(k=>['projectId','title','goal','directory','playbookId','coordinatorBackend','coordinatorModel','sourceKey','requirementRef','notifyFeishu','budget','coordinatorMode','allowGitMerge','confirmBriefing','requestKey'].includes(k)),'invalid_request','启动请求含未知字段。',400);
      return this.w.room2.start(b);
    }
    const room2BriefingConfirm=/^\/api\/deliveries\/([\w-]+)\/room2\/briefing\/confirm$/.exec(path);
    if(room2BriefingConfirm){
      requireValue(Object.keys(b).every(k=>['expectedVersion','expectedRevision','choice','text'].includes(k)),'invalid_request','Briefing 确认请求含未知字段。',400);
      const {ask,view}=await this.w.room2.confirmBriefing(room2BriefingConfirm[1],{
        expectedVersion:b.expectedVersion??b.expectedRevision,
        choice:b.choice,
        text:b.text
      },{actorKind:'user'});
      return {ask,delivery:deliveryView(view)};
    }
    const room2PrSync=/^\/api\/deliveries\/([\w-]+)\/room2\/pr\/sync$/.exec(path);
    if(room2PrSync){
      requireValue(Object.keys(b).every(k=>['maxCiRetries'].includes(k)),'invalid_request','PR 同步请求含未知字段。',400);
      const {pr,retried,asksOpened,view}=await this.w.room2.syncPrStatus(room2PrSync[1],{maxCiRetries:b.maxCiRetries});
      return {pr,retried,asksOpened,delivery:deliveryView(view)};
    }
    const room2AskAnswer=/^\/api\/deliveries\/([\w-]+)\/room2\/asks\/([\w-]+)\/answer$/.exec(path);
    if(room2AskAnswer){
      requireValue(Object.keys(b).every(k=>['expectedVersion','expectedRevision','choice','text','raiseTo','budgetPatch'].includes(k)),'invalid_request','Ask 回答请求含未知字段。',400);
      const {ask,view}=await this.w.room2.answerAsk(room2AskAnswer[1],{
        askId:room2AskAnswer[2],
        expectedVersion:b.expectedVersion??b.expectedRevision,
        choice:b.choice,
        text:b.text,
        raiseTo:b.raiseTo,
        budgetPatch:b.budgetPatch
      },{actorKind:'user'});
      return {ask,delivery:deliveryView(view)};
    }
    const room2ConflictResolve=/^\/api\/deliveries\/([\w-]+)\/room2\/conflicts\/resolve$/.exec(path);
    if(room2ConflictResolve){
      requireValue(Object.keys(b).every(k=>['conflictId','choice','expectedVersion','expectedRevision'].includes(k)),'invalid_request','冲突解决请求含未知字段。',400);
      const {conflict,ask,view}=await this.w.room2.resolveConflict(room2ConflictResolve[1],{
        conflictId:b.conflictId,
        choice:b.choice,
        expectedVersion:b.expectedVersion??b.expectedRevision
      },{actorKind:'user'});
      return {conflict,ask,delivery:deliveryView(view)};
    }
    const room2Gate=/^\/api\/deliveries\/([\w-]+)\/room2\/gate$/.exec(path);
    if(room2Gate){
      requireValue(Object.keys(b).every(k=>['memberName','tool_name','tool_input','toolName','toolInput','tool','name','arguments','input','agent'].includes(k)),'invalid_request','门禁检查请求含未知字段。',400);
      return this.w.room2.evaluateGate(room2Gate[1],b.memberName??'coordinator',b);
    }
    const room2Messages=/^\/api\/deliveries\/([\w-]+)\/room2\/messages$/.exec(path);
    if(room2Messages){
      requireValue(Object.keys(b).every(k=>['text','mentions','kind','requestKey'].includes(k)),'invalid_request','消息请求含未知字段。',400);
      return this.w.room2.postMessage(room2Messages[1],{senderKind:'user',senderName:'user',text:b.text,kind:b.kind??'chat',mentions:b.mentions,requestKey:b.requestKey});
    }
    const room2Actions=/^\/api\/deliveries\/([\w-]+)\/room2\/actions$/.exec(path);
    if(room2Actions){
      const id=room2Actions[1];
      switch(b.action){
        case 'pause':return deliveryView(await this.w.room2.pause(id));
        case 'resume':return deliveryView(this.w.room2.resume(id));
        case 'complete':return deliveryView(this.w.room2.complete(id,b.summary));
        case 'cancel':return deliveryView(await this.w.room2.cancel(id));
        case 'kill_member':return await this.w.room2.killMember(id,'user',{name:b.name,reason:b.reason??'',force:!!b.force});
        case 'answer_ask':{
          requireValue(Object.keys(b).every(k=>['action','askId','expectedVersion','expectedRevision','choice','text','raiseTo','budgetPatch'].includes(k)),'invalid_request','Ask 回答操作含未知字段。',400);
          const {ask,view}=await this.w.room2.answerAsk(id,{askId:b.askId,expectedVersion:b.expectedVersion??b.expectedRevision,choice:b.choice,text:b.text,raiseTo:b.raiseTo,budgetPatch:b.budgetPatch},{actorKind:'user'});
          return {ask,delivery:deliveryView(view)};
        }
        case 'resolve_conflict':{
          requireValue(Object.keys(b).every(k=>['action','conflictId','choice','expectedVersion','expectedRevision'].includes(k)),'invalid_request','冲突解决操作含未知字段。',400);
          const {conflict,ask,view}=await this.w.room2.resolveConflict(id,{conflictId:b.conflictId,choice:b.choice,expectedVersion:b.expectedVersion??b.expectedRevision},{actorKind:'user'});
          return {conflict,ask,delivery:deliveryView(view)};
        }
        case 'update_budget':{
          requireValue(Object.keys(b).every(k=>['action','budget'].includes(k)),'invalid_request','预算更新操作含未知字段。',400);
          const {budget,view}=this.w.room2.updateBudget(id,b.budget);
          return {budget,delivery:deliveryView(view)};
        }
        default:throw new WorkbenchError('invalid_action','不支持的房间操作。',400);
      }
    }
    const resumeInput=/^\/api\/runs\/([a-f0-9-]{36})\/resume-input$/.exec(path);
    if(resumeInput){const input=this.runInput(resumeInput[1]);requireValue(input.phase==='awaiting_resume'&&input.revision===b.expectedRevision,'stale_input','原输入尚未确认可恢复或已变化。');await this.g.resumeInput(input.messageId,b.expectedRevision,this.g.config.ownerOpenId);return this.runInputView(this.g.store.input(input.messageId));}

    const recoverRun=/^\/api\/runs\/([a-f0-9-]{36})\/recover$/.exec(path);
    if(recoverRun){
      requireValue(Object.keys(b).every(key=>['reason','sessionId','turnId'].includes(key)),'invalid_request','恢复请求含未知字段。',400);
      requireValue(typeof b.reason==='string'&&b.reason.trim()&&b.reason.trim().length<=500,'invalid_request','请提供 1–500 字的本机核实说明。',400);
      requireValue(b.sessionId===undefined||typeof b.sessionId==='string','invalid_request','会话 ID 无效。',400);
      requireValue(b.turnId===undefined||typeof b.turnId==='string','invalid_request','轮次 ID 无效。',400);
      try {
        return await this.g.recoverManagedRun({ runId: recoverRun[1], sessionId: b.sessionId, turnId: b.turnId, actor: 'local-operator', reason: b.reason });
      } catch (error) {
        if (error instanceof WorkbenchError) throw error;
        throw new WorkbenchError(error?.code ?? 'recovery_conflict', safeError(error), Number.isInteger(error?.status) ? error.status : 409);
      }
    }

    const execution = /^\/api\/deliveries\/([a-fA-F0-9-]{36})\/execution\/(checkpoint|complete)$/.exec(path);
    if (execution) {
      const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
      const complete = execution[2] === 'complete';
      requireValue(uuid(execution[1]) && uuid(b.attemptId) && (complete ? uuid(b.checkpointId) : b.checkpointId === undefined) && Object.keys(b).every(key => (complete?['attemptId','checkpointId']:['attemptId']).includes(key)), 'invalid_execution', '执行回执参数无效。', 400);
      requireValue(this.w.execution, 'execution_unavailable', '当前服务不支持执行回执。', 409);
      return this.w.execution[execution[2]](execution[1], b);
    }
    if(path==='/api/catalog/schedule/prepare')return this.w.personalSchedules.prepare(b);
    if(path==='/api/catalog/schedule/save')return this.w.personalSchedules.save(b);
    if(path==='/api/catalog/schedule/inspect')return this.w.personalSchedules.inspect(b.operationId,b.selectionId);

    if(path==='/api/catalog/preferences')return this.w.catalog.savePreferences(b);
    if(path==='/api/catalog/ignore')return this.w.catalog.ignore(b);
    if(path==='/api/catalog/unignore')return this.w.catalog.unignore(b);
    if(path==='/api/catalog/requirements')return this.w.catalog.browse(b);
    if(path==='/api/catalog/requirement')return this.w.catalog.preview(b.selectionId,b.objectId,b.refresh);
    if(path==='/api/catalog/spaces')return this.w.catalog.spaces(b.profile,b);
    if(path==='/api/catalog/types')return this.w.catalog.types(b.profile,b.space,b);
    if(path==='/api/catalog/states')return this.w.catalog.states(b.profile,b.space,b.type);
    if(path==='/api/connections')return this.w.catalog.connect(b.projectId,b);
    if(path==='/api/repositories')return discoverRepositories(this.g.config,b.projectId);
    if(path==='/api/directories/validate')return{path:projectDirectory(this.g.config,b.projectId,b.path)};
    if(path==='/api/repositories/validate')return{path:repository(this.g.config,b.projectId,b.path)};
    if(path==='/api/flux/targets'){const adapter=projectFlux(this.w,b.projectId);const cwd=repository(this.g.config,b.projectId,b.repository);return adapter.targets(cwd);}
    if(path==='/api/flux/target'){const adapter=projectFlux(this.w,b.projectId);const cwd=repository(this.g.config,b.projectId,b.repository);return adapter.inspectTarget(b.environment,b.job,cwd);}
    if(path==='/api/release/targets')return queryTargets(this.w,b);
    if(path==='/api/projects')return this.w.saveProject(b.projectId,b.expectedRevision,b);
    if(path==='/api/requirements')return this.w.listRequirements(b.projectId,b.query,b.cursor);
    if(path==='/api/requirements/prepare'){const p=await this.w.prepare(b.projectId,b.objectId,b.type,b.sourceId,b.selectionId,b),project=this.w.project(b.projectId),source=key=>p.origin==='legacy'?'legacy':Object.hasOwn(project.integrations?.[key]??{},'enabled')?'project':'global';return {...select(p,['projectId','sourceId','mappingRevision','snapshotId','sourceKey','requirement','existingDeliveryId','directoryMode','directory','repositories','integrationDigest','prepareHash']),integrations:{origin:p.origin,flux:{enabled:p.integrationSnapshot?.flux.enabled??true,source:source('flux')},loopx:{enabled:p.integrationSnapshot?.loopx.enabled??true,source:source('loopx')}}};}
    if(path==='/api/deliveries')return deliveryView(await this.w.start(b));
    let m=/^\/api\/deliveries\/([\w-]+)\/actions$/.exec(path);
    if(m){const id=m[1];if(this.w.roomRunner.owns(id)){const allowed={notifications:['enabled'],keep_source:['snapshotId','materialDigest','issueId'],decide:['note','replyToMessageId','approveImplementation','reviseDesign','autoRelease'],pause:[],cancel:[],inspect:[],continue:[],reauthorize_source:[],refresh_source:[],adopt:['snapshotId']}[b.action];if(allowed)requireValue(Object.keys(b).every(k=>['action','expectedRevision','requestKey',...allowed].includes(k)),'invalid_request','房间操作含未知字段。',400);}let value;switch(b.action){
      case 'notifications':this.w.setNotifications(id,b.expectedRevision,b.enabled);value=this.w.view(id);break;
      case 'retry_documents':value=await this.w.retryDocuments(id,b.expectedRevision);break;
      case 'upgrade_workflow':value=await this.w.upgradeWorkflow(id,b.expectedRevision);break;
      case 'keep_source':value=await this.w.keepSource(id,b);break;
      case 'decide':value=await this.w.decide(id,b);break;
      case 'pause':await this.w.pause(id,b.expectedRevision);value=this.w.view(id);break;
      case 'cancel':value=await this.w.cancel(id,b.expectedRevision);break;
      case 'inspect':value=await this.w.inspect(id);break;
      case 'continue':value=await this.w.continue(id,b.expectedRevision);break;
      case 'reauthorize_source':value=await this.w.reauthorizeSource(id,b.expectedRevision);break;
      case 'refresh_source':value=await this.w.refreshSource(id);break;
      case 'adopt':value=this.w.adopt(id,b.expectedRevision,b.snapshotId);break;
      case 'answer_native':value=await this.w.answerNative(id,b.expectedRevision,b.token,b.answers);break;
      case 'prepare_git':return releaseView(this.w.gitChanges.prepare(id,b));
      case 'release_targets':return this.w.releases.targets(id);
      case 'enable_auto_test':value=this.w.autoRelease.test.enable(id,b);break;
      case 'test_branch_preview':return previewView(await this.w.autoRelease.test.branchPreview(id,b));
      case 'test_branch_confirm':value=await this.w.autoRelease.test.branchConfirm(id,b);break;
      case 'test_delivery_preview':return previewView(await this.w.autoRelease.test.preview(id,b));
      case 'test_delivery_confirm':value=this.w.autoRelease.test.confirm(id,b);break;
      case 'auto_release_continue':value=await this.w.autoRelease.run(id,{explicit:true,expectedRevision:b.expectedRevision});break;
      case 'prepare_release':return releaseView(await this.w.releases.prepare(id,b));
      case 'writeback_options':return this.w.writebackContext(id);
      case 'writeback_preview':return this.writebackView(await this.w.previewWriteback(id,b.specs));
      default:throw new WorkbenchError('invalid_action','此操作不受支持。',400);
    }return deliveryView(value);}
    m=/^\/api\/(git|releases)\/([\w-]+)\/actions$/.exec(path);
    if(m){const [_,kind,id]=m;let value;
      if(kind==='git'){if(b.action==='confirm')value=await this.w.gitChanges.confirm(id,b);else if(b.action==='inspect')value=await this.w.gitChanges.inspect(id);else throw new WorkbenchError('invalid_action','代码操作无效。',400);}
      else{if(b.action==='confirm')value=await this.w.releases.confirm(id,b);else if(b.action==='inspect')value=await this.w.releases.inspect(id);else if(b.action==='execute_approval')value=await this.w.releases.executeApproval(id,b.expectedRevision,b.index);else if(b.action==='verify')value=await this.w.releases.verifyAgain(id,b.expectedRevision,b.index);else throw new WorkbenchError('invalid_action','发布操作无效。',400);}return releaseView(value);}
    m=/^\/api\/deliveries\/([\w-]+)\/writebacks\/([\w-]+)$/.exec(path);
    if(m){const draft=this.g.store.externalDraft(m[2]),run=draft&&this.g.store.runRecord(draft.resultRunId);requireValue(run?.workflowId===m[1],'invalid_action','回写不属于当前交付。');
      if(b.action==='confirm')await this.g.workitems.confirmAction(draft.id,b.expectedRevision);
      else if(b.action==='cancel')this.g.workitems.cancelAction(draft.id,b.expectedRevision);
      else if(b.action==='inspect'){for(const id of draft.actionIds){const a=this.g.store.externalAction(id);if(['unknown','sending'].includes(a.state))await this.g.workitems.reconcileAction(id,a.revision);}this.g.workitems.summarizeDraft(draft.id);}
      else throw new WorkbenchError('invalid_action','回写操作无效。',400);
      return this.writebackView(this.g.store.externalDraft(draft.id));}
    throw new WorkbenchError('not_found','操作入口不存在。',404);
  }
  writebackView(draft){return {...select(draft,['id','revision','state','expiresAt']),actions:draft.actionIds.map(id=>select(this.g.store.externalAction(id),['id','kind','state','payload','sourceConfig','objectId','objectType','expectedRemoteState','providerData','errorCode']))};}
  cursor(){return this.g.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM wb_events').get().seq;}
  subscribe(req,res,after,session){
    const cursor=Number(after??0);requireValue(Number.isSafeInteger(cursor)&&cursor>=0,'invalid_cursor','事件位置无效。',400);
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive'});
    const stream={res,cursor};
    const cleanup=stream.cleanup=()=>{clearInterval(stream.timer);this.streams.delete(stream);};
    stream.timer=setInterval(()=>{
      if(res.writableEnded||res.destroyed)return cleanup();
      try{res.write(': heartbeat\n\n');}catch{cleanup();return;}
      const now=this.now();
      if(session&&session.expiresAt>now&&this.sessions.get(session.id)===session)session.expiresAt=now+SESSION_TTL_MS;
    },this.heartbeatMs);
    stream.timer.unref();this.streams.add(stream);req.on('close',cleanup);res.on('close',cleanup);
    try{res.write('event: ready\ndata: {}\n\n');}catch{cleanup();return;}
    this.publishOne(stream);
  }
  publishOne(stream){
    const {res,cleanup}=stream;
    if(res.writableEnded||res.destroyed)return cleanup();
    const rows=this.g.store.db.prepare('SELECT seq,data FROM wb_events WHERE seq>? ORDER BY seq LIMIT 201').all(stream.cursor);
    if(rows.length>200){
      stream.cursor=this.cursor();
      try{res.write(`id: ${stream.cursor}\nevent: reset\ndata: {}\n\n`);}catch{cleanup();}
      return;
    }
    try{for(const row of rows){stream.cursor=row.seq;res.write(`id: ${row.seq}\nevent: change\ndata: ${row.data}\n\n`);}}catch{cleanup();}
  }
  publishActivity(payload){
    const frame=`event: room_activity\ndata: ${JSON.stringify(payload)}\n\n`;
    for(const {res,cleanup} of this.streams){
      if(res.writableEnded||res.destroyed){cleanup();continue;}
      try{res.write(frame);}catch{cleanup();}
    }
  }
  publish(){for(const stream of this.streams)this.publishOne(stream);}
}
