// The local workbench owns enrollment. Transport accounts never inherit Feishu identity.
import {randomBytes} from 'node:crypto';
import {lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {channelMessage} from './index.mjs';
import {createTelegramConnector} from './telegram.mjs';
import {startWechatQr,checkWechatQr,createWechatConnector} from './wechat.mjs';

const names=['telegram','wechat'];
const caps=Object.freeze({cards:false,update:false,files:false,reactions:false,resourceRead:false,topics:false});
const id=()=>randomBytes(16).toString('hex');
const code=()=>randomBytes(16).toString('base64url');
const pairingMs=5*60_000;
const validString=(x,max=1024)=>typeof x==='string'&&x.length>0&&x.length<=max;
const isKind=x=>names.includes(x);
const operationError=(message,code='invalid_request',status=400)=>Object.assign(new Error(message),{code,status});
const currentRow=(row,kind)=>row?.kind===kind&&validString(row.routeId)&&validString(row.peer)&&validString(row.remoteId)&&validString(row.credentials?.token,8192);
const wait=(n,signal)=>sleep(n,undefined,{signal});

export class ChannelConnections {
  constructor({config,channels,onMessage,log=()=>{},connectTelegram=createTelegramConnector,beginWechat=startWechatQr,pollWechat=checkWechatQr,connectWechat=createWechatConnector}) {
    this.dir=join(config.stateDir,'message-channels');
    this.file=join(this.dir,'connections.json');
    Object.assign(this,{channels,onMessage,log,connectTelegram,beginWechat,pollWechat,connectWechat});
    this.rows={}; this.running=new Map(); this.pending=new Map(); this.errors=new Map(); this.jobs=new Set();
  }

  load() {
    mkdirSync(this.dir,{recursive:true,mode:0o700});
    const mode=lstatSync(this.dir);
    if(!mode.isDirectory()||(mode.mode&0o077)!==0) throw new Error('消息渠道目录不是仅本人可访问的普通目录。');
    let file;
    try {file=lstatSync(this.file);} catch(error){if(error.code==='ENOENT')return;throw error;}
    if(!file.isFile()||(file.mode&0o077)!==0||file.size>2*1024*1024) throw new Error('消息渠道状态文件权限或内容无效。');
    const doc=JSON.parse(readFileSync(this.file,'utf8'));
    if(doc?.version!==1||!doc.rows||Object.keys(doc.rows).some(k=>!isKind(k)||!currentRow(doc.rows[k],k))) throw new Error('消息渠道状态文件格式无效。');
    this.rows=doc.rows;
  }

  save(rows) {
    const tmp=join(this.dir,id()+'.tmp');
    try {
      writeFileSync(tmp,JSON.stringify({version:1,rows}),{mode:0o600,flag:'wx'});
      renameSync(tmp,this.file);
    } finally {
      try{unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}
    }
    this.rows=rows;
  }

  report() {
    const answer={feishu:{status:'connected'}};
    for(const kind of names) {
      const p=this.pending.get(kind), run=this.running.get(kind), message=this.errors.get(kind);
      answer[kind]=p ? {status:p.status,...(p.label?{label:p.label}:{}),...(p.qrContent?{qrContent:p.qrContent}:{}),...(p.pairCode?{pairCode:p.pairCode}:{}),...(p.startUrl?{startUrl:p.startUrl}:{})}
        : run?.registered ? {status:message?'error':'connected',label:run.label,...(message?{message}:{})}
        : {status:message?'error':this.rows[kind]?'connecting':'disconnected',...(message?{message}:{})};
    }
    return answer;
  }

  task(fn) {
    const p=Promise.resolve().then(fn);
    this.jobs.add(p);
    void p.finally(()=>this.jobs.delete(p)).catch(()=>{});
    return p;
  }

  start() {
    if(this.started||this.closed)return;
    try {this.load();this.started=true;}
    catch {this.log('Darwin 无法安全读取消息渠道状态；未挑选或覆盖任何凭据。');
      for(const name of names)this.errors.set(name,'无法读取本机渠道状态，未启动。请查看本机文件权限。');return;}
    for(const row of Object.values(this.rows)) {
      const run={controller:new AbortController()};
      this.running.set(row.kind,run);
      this.task(async()=> {
        try {
          const connector=await this.connector(row.kind,row.credentials,run.controller.signal);
          if(this.running.get(row.kind)!==run||this.closed)return;
          if(connector.accountId!==row.remoteId)throw new Error('account mismatch');
          this.activate(row,connector,run);
        } catch {
          if(this.running.get(row.kind)===run&&!this.closed) {
            this.running.delete(row.kind);
            this.errors.set(row.kind,'未能验证已保存的连接。检查网络，或按需断开后重新连接。');
          }
        }
      }).catch(()=>{});
    }
  }

  connector(kind,credentials,signal) {
    return kind==='telegram'?this.connectTelegram({...credentials,signal}):this.connectWechat(credentials);
  }

  async enroll(kind,body) {
    if(!this.started||this.closed)throw operationError('消息渠道尚未准备好。','channel_unavailable',503);
    if(!isKind(kind))throw operationError('未知消息渠道。');
    if(this.rows[kind]||this.pending.has(kind)||this.running.has(kind))throw operationError('此渠道已有连接或正在配对。','channel_conflict',409);
    if(kind==='telegram'?Object.keys(body).length!==1||!validString(body.token):Object.keys(body).length!==0)throw operationError('连接参数无效。');
    const p={kind,controller:new AbortController(),expires:Date.now()+pairingMs,status:'connecting'};
    this.pending.set(kind,p);this.errors.delete(kind);
    let connector, credentials;
    try {
      if(kind==='telegram') {
        credentials={token:body.token.trim()};
        connector=await this.connector(kind,credentials,p.controller.signal);
        if(this.pending.get(kind)!==p)throw operationError('连接已取消。');
        this.pairing(p,connector);
      } else {
        const qr=await this.beginWechat({signal:p.controller.signal});
        if(this.pending.get(kind)!==p)throw operationError('连接已取消。');
        if(!validString(qr?.qrId,8192)||!validString(qr?.qrContent,4096))throw new Error('QR invalid');
        p.status='waiting_for_scan';p.qrContent=qr.qrContent;
        p.qrId=qr.qrId;
      }
    } catch(error) {
      if(this.pending.get(kind)===p) {
        this.pending.delete(kind);p.controller.abort();
        this.errors.set(kind,kind==='telegram'?'未能验证机器人。请检查 BotFather 凭据、网络，及是否有其他 webhook 在使用。':'无法取得微信登录二维码。请检查网络后重试。');
      }
      throw operationError(this.errors.get(kind)??'连接已取消。','channel_unavailable',409);
    }
    this.task(()=>this.pair(p,connector,credentials)).catch(()=>{});
    return this.report();
  }

  pairing(p,connector) {
    p.status='waiting_for_owner';p.label=connector.label;delete p.qrContent;delete p.qrId;
    p.pairCode=code();
    if(p.kind==='telegram'&&/^@[A-Za-z0-9_]{5,64}$/.test(connector.label))p.startUrl='https://t.me/'+connector.label.slice(1)+'?start='+p.pairCode;
  }

  stillPairing(p) {return this.pending.get(p.kind)===p&&!this.closed&&!p.controller.signal.aborted&&Date.now()<p.expires;}

  async pair(p,connector,credentials) {
    const {kind,controller:{signal}}=p;
    let failure;
    try {
      while(this.stillPairing(p)&&!connector) {
        const result=await this.pollWechat({qrId:p.qrId,signal});
        if(!this.stillPairing(p))break;
        if(result.status==='expired')throw new Error('expired');
        if(result.status==='confirmed') {
          credentials=result.credentials;
          p.expectedOwnerId=result.expectedOwnerId;
          connector=this.connectWechat(credentials);
          this.pairing(p,connector);
        } else await wait(1200,signal);
      }
      let cursor=null;
      while(this.stillPairing(p)&&connector) {
        const batch=await connector.next({cursor,signal});
        if(!this.stillPairing(p))break;
        cursor=batch.cursor;
        const expected=kind==='telegram'?'/start '+p.pairCode:p.pairCode;
        const match=batch.events.find(e=>e.senderId===e.chatId&&(!p.expectedOwnerId||e.senderId===p.expectedOwnerId)&&e.text.trim()===expected);
        if(match&&validString(match.chatId)){
          // Never execute backlog from a bot before workbench-confirmed ownership.
          // Users are asked to wait for the Connected state before submitting work.
          const row={kind,routeId:id(),remoteId:connector.accountId,peer:match.chatId,credentials,cursor,contextToken:match.contextToken??null};
          this.save({...this.rows,[kind]:row});
          this.pending.delete(kind);
          this.activate(row,connector,{controller:p.controller});
          return;
        }
        if(!batch.events.length)await wait(400,signal);
      }
    } catch (error) {
      if(error?.code==='WECHAT_PIN_REQUIRED')failure='微信要求额外的验证码，此版本未支持该流程。';
      if(error?.code==='WECHAT_ALREADY_BOUND')failure='微信显示此机器人已绑定，未返回凭据；未改动原绑定。';
      if(!signal.aborted)this.log('Darwin 消息渠道配对失败；未提交接入请求。');
    } finally {
      if(this.pending.get(kind)===p){
        this.pending.delete(kind);p.controller.abort();
        this.errors.set(kind,failure??'配对超时或连接中断。重新开始可生成新的配对信息。');
      }
    }
  }

  activate(row,connector,run) {
    const {kind:channel,routeId:accountId,peer}=row;
    const identity={channel,accountId};
    const live=()=>this.running.get(channel)===run&&!run.controller.signal.aborted&&!this.closed;
    const owner=(target,senderId)=>live()&&target?.channel===channel&&target?.accountId===accountId&&target?.scope==='private'&&!target.topicId&&target.chatId===peer&&senderId===peer;
    const adapter={...identity,capabilities:caps,isOwner:owner,send:async(target,text,valid=()=>true,signal)=>{
      if(!owner(target,target.chatId)||!valid()||signal?.aborted)throw new Error('回复目标已失效，未发送。');
      const activeSignal=signal?AbortSignal.any([signal,run.controller.signal]):run.controller.signal;
      const native=await connector.send({chatId:peer,text,contextToken:this.rows[channel]?.contextToken,signal:activeSignal});
      if(!validString(native))throw new Error('平台未返回可核实的回执。');
      return {messageId:native,deliveryTarget:target,receiptTarget:target};
    }};
    this.channels.register(adapter);
    run.registered=true;run.label=connector.label;run.identity=identity;run.send=adapter.send;
    this.running.set(channel,run);
    this.task(()=>this.listen(row,connector,run,live)).catch(()=>{});
  }

  async listen(row,connector,run,live) {
    const kind=row.kind, signal=run.controller.signal;
    let cursor=row.cursor??null, failures=0;
    while(live()){
      try {
        const batch=await connector.next({cursor,signal});
        if(!live())return;
        // The gateway synchronously claims each namespaced message before we advance
        // the durable cursor. Run completion does not block the platform poller.
        let contextToken=this.rows[kind]?.contextToken;
        for(const event of batch.events){
          if(!live())return;
          if(event.senderId!==row.peer||event.chatId!==row.peer)continue;
          if(kind==='telegram'&&/^\/start(?:\s|$)/.test(event.text.trim()))continue;
          if(event.contextToken&&event.contextToken!==contextToken){
            contextToken=event.contextToken;
            this.save({...this.rows,[kind]:{...this.rows[kind],contextToken}});
          }
          const target={...run.identity,scope:'private',chatId:row.peer};
          const message=channelMessage(run.identity,{messageId:event.id,senderId:event.senderId,createdAt:event.createdAt,text:event.text,target});
          try{
            const task=this.onMessage(message);
            void Promise.resolve(task).catch(()=>{});
          }catch(error){
            // The known quota error is emitted before the Gateway claims an input.
            // Skip that input so commands such as /stop can still be processed.
            if(error?.submitted!==false)throw error;
            this.task(()=>run.send(target,'这条消息无法保存，未提交给 Agent。可先用 /status 查看当前任务。')).catch(()=>{});
          }
        }
        const next=batch.cursor??null;
        if(next!==cursor) this.save({...this.rows,[kind]:{...this.rows[kind],cursor:next}});
        cursor=next;failures=0;this.errors.delete(kind);
        if(!batch.events.length)await wait(400,signal);
      } catch(error){
        if(!live())return;
        if(error?.status===401||error?.status===403||error?.status===409||error?.code===-14){
          this.errors.set(kind,'平台凭据已失效或被其他应用占用；已暂停接收，请核对后重新连接。');
          run.controller.abort();
          this.channels.unregister(kind,run.identity.accountId);
          run.registered=false;
          this.running.delete(kind);
          return;
        }
        failures++;
        this.errors.set(kind,'连接暂时不可用；未自动重发回复。正在尝试恢复接收。');
        const after=Number(error?.retryAfter);
        const delay=Number.isFinite(after)&&after>0?Math.min(after,300)*1000:Math.min(30_000,1000*2**Math.min(failures-1,5));
        await wait(delay,signal).catch(()=>{});
      }
    }
  }

  disconnect(kind) {
    if(!isKind(kind))throw operationError('未知消息渠道。');
    if(!this.started||this.closed)throw operationError('消息渠道尚未准备好。','channel_unavailable',503);
    if(this.rows[kind]){const rows={...this.rows};delete rows[kind];this.save(rows);}
    const p=this.pending.get(kind),run=this.running.get(kind);
    this.pending.delete(kind);this.running.delete(kind);this.errors.delete(kind);
    p?.controller.abort();run?.controller.abort();
    if(run?.registered)this.channels.unregister(kind,run.identity.accountId);
    return this.report();
  }

  async close() {
    this.closed=true;
    for(const p of this.pending.values())p.controller.abort();
    for(const run of this.running.values()){
      run.controller.abort();
      if(run.registered)this.channels.unregister(run.identity.channel,run.identity.accountId);
    }
    this.pending.clear();this.running.clear();
    await Promise.allSettled([...this.jobs]);
  }
}
