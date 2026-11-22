import http from 'node:http';
import https from 'node:https';
import { FindingRouting, findingAcceptanceRef } from '../packages/god-workflow/finding-routing.mjs';
import { attributionPolicyCurrent, attributionRoute, deliveryObservationAllowed } from './delivery-evolution-policy.mjs';
import { fingerprint } from './evolution-policy.mjs';

const purpose='delivery-attribution';
const instruction='Classify this observation as business, tool, or unknown. Return only {"suggestion":"business|tool|unknown"}.';
// A dedicated, stateless protocol. No Agent session, ambient SDK defaults,
// project tools, redirect, credentials, history, or general-purpose HTTP options.
async function suggest({origin,summary}, signal) {
  const body=JSON.stringify({instruction,observation:summary});
  const req=(origin.startsWith('https:')?https:http).request(new URL('/v1/attribution',origin),{
    method:'POST',agent:false,signal,headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}
  });
  const response=new Promise((resolve,reject)=>{req.once('response',resolve);req.once('error',reject);});
  req.end(body);const res=await response;
  try {
    if(res.statusCode!==200||res.headers['content-type']?.split(';')[0]!=='application/json')throw Error('Invalid attribution response');
    const chunks=[];let size=0;
    for await(const part of res){size+=part.length;if(size>512)throw Error('Invalid attribution response');chunks.push(part);}
    const reply=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!reply || Object.keys(reply).length!==1 || !['business','tool','unknown'].includes(reply.suggestion))throw Error('Invalid attribution response');
    return reply.suggestion;
  } finally {res.destroy();}
}

export class DeliveryAttribution {
  constructor(gateway) {
    this.g=gateway;this.w=gateway.workflow;this.routing=new FindingRouting(this.w);
    this.cursors=new Map();this.dirty=new Set();this.readReceipts=new Map();this.stop=new AbortController();
    this.changed=({deliveryId})=>this.wake(deliveryId);
    this.w.on('changed',this.changed);
  }
  close(){this.stop.abort();this.w.off('changed',this.changed);}
  recover(){
    // Only this process held the stateless read request. No native session or
    // external writer survives it; never leave an orphan taking a Runs slot.
    for(const r of this.g.store.runRecords())if(r.source==='attribution'&&r.purpose===purpose){
      if(!r.executionEnded){this.g.store.updateRun(r.id,{executionEnded:true});this.g.runs.finish(r.id,'interrupted');}
      if(r.attributionReceipt && !this.readReceipts.has(r.evidenceKey))this.readReceipts.set(r.evidenceKey,r.attributionReceipt);
    }
    if(this.g.config.deliveryEvolution?.enabled===true)for(const d of this.w.db.all('delivery'))this.wake(d.id);
  }
  wake(id){
    if(!id || this.stop.signal.aborted || !this.g.config.deliveryEvolution?.enabled || !deliveryObservationAllowed(this.g.config,this.w.db.get('delivery',id)?.project))return;
    this.dirty.add(id);
    if(!this.running){this.running=true;this.w.track(Promise.resolve().then(()=>this.scan()).finally(()=>{this.running=false;if(this.dirty.size)this.wake(this.dirty.values().next().value);}));}
  }
  async scan(){
    while(this.dirty.size && !this.stop.signal.aborted){
      const id=this.dirty.values().next().value;this.dirty.delete(id);
      const page=this.g.store.deliveryFindings.list(id,{afterSeq:this.cursors.get(id)??0,limit:50});
      for(const row of page.items){
        if(this.stop.signal.aborted)return;
        this.cursors.set(id,row.seq);
        if(!row.findingId || row.owner==='pending')try{await this.process(row.evidenceRef);}catch{this.g.diagnostic('attribution.unavailable',{});}
      }
      if(page.nextAfterSeq!==null)this.dirty.add(id);
    }
  }
  permit(key){
    const s=this.routing.source(key),c=this.g.config;
    if(!s||s.repairRef || this.g.stopped || this.stop.signal.aborted || !attributionPolicyCurrent(c,[s.o.project]) || !this.routing.accepted(s))return;
    const route=attributionRoute(c,s.o);if(!route)return;
    return {route,seal:fingerprint([route,c.ownerOpenId,c.projects[s.o.project],s.o.project,s.d.sourceId,s.d.sourceBindingRevision,s.d.authGeneration,findingAcceptanceRef(s.d)])};
  }
  unavailable(key,run){
    // This opaque local reference may outlive the detailed host receipt, even
    // during a queued or in-flight read. Never substitute a later success.
    const {g,routing}=this,o=routing.f.observation(key),d=this.w.db.get('delivery',o?.deliveryId);
    if(!o || d?.project!==o.project || !deliveryObservationAllowed(g.config,o.project))return 'cancelled';
    const result={attributionOutcome:'evidence_unavailable',error:'原交付证据不可读或身份已变化，未认领修复。'};
    if(run)g.store.updateRun(run.id,result);
    else if(!g.store.runRecords().some(r=>r.purpose===purpose && r.evidenceKey===key && r.attributionOutcome===result.attributionOutcome)){
      const local=g.runs.create({source:'attribution',purpose,project:o.project,backend:'local',access:'read',evidenceKey:key,executionEnded:true,...result});g.runs.finish(local.id,'failed');
    }
    return 'failed';
  }
  async process(key){
    const {g,routing}=this, s=routing.source(key);
    if(!s)return this.unavailable(key);
    if(s.repairRef){if(routing.attachRepair(key))this.w.changed();return;}
    const initial=this.permit(key);if(!initial)return;
    const current=()=>this.permit(key)?.seal===initial.seal;
    const run=g.runs.create({source:'attribution',purpose,project:s.o.project,backend:'attribution',access:'read',evidenceKey:key});
    const denied=()=>routing.source(key)?'cancelled':this.unavailable(key,run);
    try {
      const job=g.runs.schedule(run,async()=>{
        const live=this.permit(key);
        if(live?.seal!==initial.seal)return denied();
        // No await between the final live permit and constructing/sending the
        // single request. Already linked evidence can recover its pending claim.
        const existing=routing.f.observation(key)?.attribution;
        const saved=this.readReceipts.get(key);this.readReceipts.delete(key);
        let hint=existing?(existing.targetType==='business'?'business':'tool'):saved?.seal===live.seal?saved.hint:null;
        if(!hint){try{hint=await suggest(live.route,AbortSignal.any([this.stop.signal,AbortSignal.timeout(10000)]));}catch{return 'failed';}}
        if(!current())return denied();
        // This is a receipt for the read, not authorization or a saved verdict.
        g.store.updateRun(run.id,{attributionReceipt:{hint,seal:live.seal}});
        const finding=routing.route(key,hint,current);
        g.store.updateRun(run.id,{attributionOutcome:finding?.progress??'unconfirmed'});
        // Invalidate only the local workbench; do not wake Feishu attention.
        if(finding)this.w.changed();
        return 'completed';
      });
      const state=await job.done;g.store.updateRun(run.id,{executionEnded:true});g.runs.finish(run.id,state);
    } catch {
      g.store.updateRun(run.id,{executionEnded:true});g.runs.finish(run.id,g.store.runRecord(run.id).state==='cancelled'?'cancelled':'failed');
    }
  }
}
