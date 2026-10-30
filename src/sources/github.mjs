import { createHash } from 'node:crypto';
import { sourceCli } from './cli.mjs';
import { SourceActionNotSentError } from './contract.ts';
const stable=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const fail=code=>Object.assign(new Error(`GitHub 来源 ${code}。`),{code});
const check=(value,code='protocol')=>{if(!value)throw fail(code);};
const actorFields='author { login ... on User { id } ... on Bot { id } } editor { login ... on User { id } ... on Bot { id } } lastEditedAt createdAt';
const pageFields='pageInfo { hasNextPage endCursor }';
// One read owns this accounting; concurrent items never share mutable budgets.
function itemBudget(initial) {
  let bytes=Buffer.byteLength(JSON.stringify(initial)),facts=0;
  const size=value=>Buffer.byteLength(JSON.stringify(value));
  check(bytes<=262144,'item_budget');
  return {
    page(nodes,isFacts) {check(!isFacts||facts+nodes.length<=1000,'fact_budget');check(bytes+size(nodes)<=262144,'item_budget');},
    add(value,count=0) {check(facts+count<=1000,'fact_budget');check(bytes+size(value)<=262144,'item_budget');facts+=count;bytes+=size(value);}
  };
}
const baseFields=`id number title body state updatedAt ${actorFields} repository { nameWithOwner }`;
/** GitHub facts and explicitly confirmed allowlisted actions. Checkpoints describe completed full scans, never a fake cursor. */
export class GitHubSource {
  constructor({cli=sourceCli,env=process.env,ownFact=async()=>false,maxBytes=196608}={}){this.lifecycle=new AbortController();this.cli=cli;this.env=env;this.ownFact=ownFact;this.maxBytes=maxBytes;}
  close(){this.lifecycle.abort();}
  assertOpen(){if(this.lifecycle.signal.aborted)throw fail('cancelled');}
  validate(s){check(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(s.host),'host');check(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s.container)&&!s.container.split('/').some(x=>x==='.'||x==='..'),'repository');check(s.types.every(t=>['issue','pr'].includes(t)),'type');}
  async api(s,endpoint,fields,include=false){this.assertOpen();this.validate(s);const args=['api','--hostname',s.host,'--method',fields?'POST':'GET',endpoint];if(include)args.push('--include');if(fields)for(const [key,value]of Object.entries(fields))args.push('-f',`${key}=${value}`);const env={...this.env,GH_HOST:s.host,GH_PROMPT_DISABLED:'1',GH_PAGER:'cat',GH_DEBUG:'',GH_REPO:s.container};const result=await this.cli(s.cliPath,args,{env,signal:this.lifecycle.signal,maxBytes:1048576,timeoutMs:15000,json:!include});this.assertOpen();if(!include)return result;check(typeof result==='string');const split=result.search(/\r?\n\r?\n/);check(split>=0);const headers=result.slice(0,split),body=result.slice(split).trim();let parsed;try{parsed=JSON.parse(body);}catch{throw fail('protocol');}return {body:parsed,next:headers.match(/<([^>]+)>;\s*rel="next"/i)?.[1]};}
  identity(s,v){check(v&&typeof v.id==='string'&&typeof v.login==='string','identity');return {host:s.host,account:v.id};}
  async authenticate(s){const r=await this.api(s,'graphql',{query:'query { viewer { id login } }'});check(!r.errors,'graphql');const identity=this.identity(s,r.data?.viewer); // profile is the expected login, account is its stable GraphQL node ID.
    if(r.data.viewer.login!==s.profile)return {host:s.host,account:`profile-mismatch:${identity.account}`};return identity;}
  async graph(s,query){const r=await this.api(s,'graphql',{query:`query { viewer { id login } ${query} }`});check(!r.errors,'graphql');const identity=this.identity(s,r.data?.viewer);check(identity.account===s.account&&r.data.viewer.login===s.profile,'identity_changed');return r.data;}
  root(s,id,type,selection){const [owner,name]=s.container.split('/');return `repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) { ${type==='pr'?'pullRequest':'issue'}(number:${id}) { ${selection} } }`;}
  unwrap(r,type){return r.repository?.[type==='pr'?'pullRequest':'issue'];}
  async detail(s,id,type){const node=this.unwrap(await this.graph(s,this.root(s,id,type,`${baseFields}${type==='pr'?' baseRefOid headRefOid headRefName headRepository { id nameWithOwner } merged':''}`)),type);if(!node)return undefined;check(String(node.number)===id&&node.repository?.nameWithOwner.toLowerCase()===s.container.toLowerCase(),'object_scope');return node;}
  async connection(s,id,type,field,selection,nodeId,{budget,accept,factPage=false}={}) {
    const out=[];let cursor=null,received=0;
    for(let p=0;p<s.maxPages;p++){
      const q=`${field}(first:100${cursor?`,after:${JSON.stringify(cursor)}`:''}) { nodes { ${selection} } ${pageFields} }`;
      const result=await this.graph(s,nodeId?`node(id:${JSON.stringify(nodeId)}) { ... on PullRequestReviewThread { ${q} } }`:this.root(s,id,type,q));
      const c=nodeId?result.node?.[field]:this.unwrap(result,type)?.[field];
      check(c&&Array.isArray(c.nodes)&&typeof c.pageInfo?.hasNextPage==='boolean');received+=c.nodes.length;check(received<=1000,'fact_budget');
      budget?.page(c.nodes,factPage);
      for(const node of c.nodes)if(accept)await accept(node);else out.push(node);
      if(!c.pageInfo.hasNextPage)return out;
      check(c.pageInfo.endCursor&&c.pageInfo.endCursor!==cursor,'pagination');cursor=c.pageInfo.endCursor;
    }throw fail('page_budget');
  }
  async fact(s,n,kind,extra={}){check(n&&typeof n.id==='string'&&typeof n.body==='string');const actor=(n.lastEditedAt?n.editor:n.author)?.id??'github:unattributed';const f={id:n.id,actor,author:n.author?.id??'',kind,version:n.lastEditedAt??n.createdAt??'unknown',businessKey:createHash('sha256').update(n.body).digest('hex'),text:n.body,...extra};f.own=!!await this.ownFact(s,{...f});return f;}
  async scan(s){const items=[],seen=new Set();for(let page=1;page<=s.maxPages;page++){const rows=await this.api(s,`repos/${s.container}/issues?state=all&sort=created&direction=asc&per_page=100&page=${page}`);check(Array.isArray(rows));for(const row of rows){check(Number.isSafeInteger(row.number)&&row.number>0);const type=row.pull_request?'pr':'issue';if(!s.types.includes(type))continue;const key=type+row.number;check(!seen.has(key),'unstable_pagination');seen.add(key);check(seen.size<=s.maxItems,'item_budget');const item=await this.read(s,String(row.number),type);check(item,'detail_missing');items.push(item);}if(rows.length<100)return {complete:true,items,checkpoint:{kind:'full-scan-v1'}};}throw fail('page_budget');}
  async read(s,id,type) {
    this.validate(s);check(/^[1-9][0-9]*$/.test(id)&&Number.isSafeInteger(Number(id))&&s.types.includes(type),'object_id');
    const before=await this.detail(s,id,type);if(!before)return undefined;
    const budget=itemBudget(before),facts=[],reviewLocations=[],reviewStates=[],labels=[],assignees=[];
    const addFact=f=>{budget.add(f,1);facts.push(f);};
    addFact(await this.fact(s,before,'body',{objectId:id,objectType:type}));
    await this.connection(s,id,type,'comments',`id body ${actorFields}`,undefined,{budget,factPage:true,accept:async n=>addFact(await this.fact(s,n,'comment',{objectId:id,objectType:type}))});
    let evidence;
    if(type==='pr'){
      await this.connection(s,id,type,'reviews',`id body state ${actorFields}`,undefined,{budget,factPage:true,accept:async n=>{
        const fact=await this.fact(s,n,'review',{objectId:id,objectType:type});if(n.state==='DISMISSED')fact.actor='github:unattributed';addFact(fact);
        const context={id:n.id,state:n.state};budget.add(context);reviewStates.push(context);
      }});
      await this.connection(s,id,type,'reviewThreads','id',undefined,{budget,accept:async thread=>{
        await this.connection(s,id,type,'comments',`id body path line originalLine outdated ${actorFields}`,thread.id,{budget,factPage:true,accept:async n=>{
          addFact(await this.fact(s,n,'comment',{objectId:id,objectType:type}));
          const context={id:n.id,threadId:thread.id,path:n.path,line:n.line,originalLine:n.originalLine,outdated:n.outdated};budget.add(context);reviewLocations.push(context);
        }});
      }});
      check(sha(before.baseRefOid)&&sha(before.headRefOid),'sha');
      const headProof=await this.optionalHeadActor(s,before);budget.add(headProof);
      addFact({id:'git:version-pair',actor:headProof.actor,kind:'head',version:before.headRefOid,businessKey:before.headRefOid,text:JSON.stringify({headSha:before.headRefOid,activityId:headProof.activityId??null})});
      evidence={...await this.evidence(s,before.baseRefOid,before.headRefOid,budget),headProof};
      budget.add({...evidence,files:undefined,headProof:undefined});
    }
    await this.connection(s,id,type,'labels','name',undefined,{budget,accept:n=>{budget.add(n.name);labels.push(n.name);}});
    await this.connection(s,id,type,'assignees','login',undefined,{budget,accept:n=>{budget.add(n.login);assignees.push(n.login);}});
    const version=Date.parse(before.updatedAt);check(Number.isSafeInteger(version),'version');
    const result={id,type,version,actionEvidence:this.detailEvidence(before),state:before.merged?'merged':before.state.toLowerCase(),title:before.title,body:before.body,facts,labels:labels.sort(),assignees:assignees.sort(),...(evidence?{evidence,context:{reviewLocations,reviewStates}}:{})};
    const after=await this.detail(s,id,type);check(after&&JSON.stringify(before)===JSON.stringify(after),'revision_changed');
    if(type==='pr'){
      const finalProof=evidence.headProof.activityId?await this.optionalHeadActor(s,after):this.missingHeadProof(after);
      if(!evidence.headProof.activityId||!finalProof.activityId||JSON.stringify(finalProof)!==JSON.stringify(evidence.headProof)) {
        const head=facts.find(f=>f.kind==='head');head.actor='github:unattributed';head.text=JSON.stringify({headSha:before.headRefOid,activityId:null});
        evidence.headProof=this.missingHeadProof(before);
      }
    }
    check(Buffer.byteLength(JSON.stringify(result))<=262144,'item_budget');return result;
  }
  missingHeadProof(pr) {return {actor:'github:unattributed',repositoryId:pr.headRepository?.id??'',ref:pr.headRefName??'',headSha:pr.headRefOid,diagnostic:'push_evidence_unavailable'};}
  async optionalHeadActor(s,pr) {
    try{return await this.headActor(s,pr);}catch(error){
      // Optional provenance cannot deny independent trusted requirements. Rejected scope evidence is never followed; authenticated identity conflicts remain fatal.
      if(!['exit','timeout','cancelled','spawn','json','output_limit','protocol','page_budget','push_identity','repository_identity','pagination_scope','pagination','head_repository','repository'].includes(error.code))throw error;
      return this.missingHeadProof(pr);
    }
  }
  async headActor(s,pr){
    const repo=pr.headRepository;if(!repo)return {actor:'github:unattributed',repositoryId:'',ref:pr.headRefName??'',headSha:pr.headRefOid,diagnostic:'push_evidence_unavailable'};check(typeof repo.id==='string'&&typeof repo.nameWithOwner==='string'&&typeof pr.headRefName==='string','head_repository');
    const scope={...s,container:repo.nameWithOwner};this.validate(scope);const ref=`refs/heads/${pr.headRefName}`;let cursor='',seen=new Set();
    const binding=await this.api(scope,`repos/${scope.container}`);check(binding.node_id===repo.id,'repository_identity');
    for(let page=0;page<s.maxPages;page++){
      const endpoint=`repos/${scope.container}/activity?direction=desc&per_page=100&ref=${encodeURIComponent(ref)}${cursor}`;
      const result=await this.api(scope,endpoint,undefined,true);check(Array.isArray(result.body));
      if(result.body.length){
        const activity=result.body[0]; // Descending exact-ref response: never search history for a more trusted actor.
        if(activity.ref!==ref||activity.after!==pr.headRefOid||!['push','force_push'].includes(activity.activity_type)||!activity.actor?.node_id)return {actor:'github:unattributed',repositoryId:repo.id,ref,headSha:pr.headRefOid,diagnostic:'push_evidence_unavailable'};
        check(typeof activity.actor.login==='string'&&typeof activity.actor.node_id==='string'&&!!activity.actor.node_id&&Number.isSafeInteger(activity.id)&&sha(activity.before)&&typeof activity.timestamp==='string'&&Number.isFinite(Date.parse(activity.timestamp)),'push_identity');
        check((await this.api(scope,`repos/${scope.container}`)).node_id===repo.id,'repository_identity');
        return {actor:activity.actor.node_id,actorId:activity.actor.node_id,repositoryId:repo.id,repository:scope.container,ref,headSha:pr.headRefOid,beforeSha:activity.before,timestamp:activity.timestamp,activityId:String(activity.id)};
      }
      if(!result.next)return {actor:'github:unattributed',repositoryId:repo.id,ref,headSha:pr.headRefOid,diagnostic:'push_evidence_unavailable'};
      let url;try{url=new URL(result.next);}catch{throw fail('pagination');}
      const expectedHost=s.host==='github.com'?'api.github.com':s.host;
      check(url.protocol==='https:'&&url.hostname===expectedHost&&!url.username&&!url.password&&!url.port&&(url.pathname===`/repos/${scope.container}/activity`||url.pathname===`/api/v3/repos/${scope.container}/activity`),'pagination_scope');
      const key=url.searchParams.has('after')?'after':'before',value=url.searchParams.get(key);check(value&&!seen.has(value),'pagination');seen.add(value);cursor=`&${key}=${encodeURIComponent(value)}`;
    }throw fail('page_budget');
  }
  async evidence(s,baseSha,headSha,budget){let mergeBaseSha;try{
    const compare=await this.api(s,`repos/${s.container}/compare/${baseSha}...${headSha}?per_page=1`);mergeBaseSha=compare.merge_base_commit?.sha;check(sha(mergeBaseSha),'merge_base');
    const trees=[];for(const ref of [mergeBaseSha,headSha]){const commit=await this.api(s,`repos/${s.container}/git/commits/${ref}`);check(commit.sha===ref&&sha(commit.tree?.sha));const tree=await this.api(s,`repos/${s.container}/git/trees/${commit.tree.sha}?recursive=1`);check(tree.sha===commit.tree.sha&&tree.truncated===false&&Array.isArray(tree.tree),'truncated');trees.push(new Map(tree.tree.filter(n=>n.type!=='tree').map(n=>[n.path,n])));}
    const files=[];let bytes=0;for(const path of [...new Set([...trees[0].keys(),...trees[1].keys()])].sort()){
      const old=trees[0].get(path),next=trees[1].get(path);if(old?.sha===next?.sha&&old?.mode===next?.mode)continue;check(files.length<1000,'file_budget');const contexts=[];
      for(const n of [old,next]){if(!n){budget?.add(null);contexts.push(null);continue;}check(n.type==='blob'&&['100644','100755','120000'].includes(n.mode)&&sha(n.sha)&&Number.isSafeInteger(n.size)&&n.size<=this.maxBytes,'unsupported_file');const blob=await this.api(s,`repos/${s.container}/git/blobs/${n.sha}`);check(blob.sha===n.sha&&blob.encoding==='base64'&&typeof blob.content==='string');const data=Buffer.from(blob.content,'base64');check(data.length===n.size&&blob.size===data.length,'blob_size');check(createHash('sha1').update(Buffer.from(`blob ${data.length}\0`)).update(data).digest('hex')===n.sha,'blob_hash');const text=data.toString('utf8');check(!data.includes(0)&&Buffer.from(text).equals(data),'binary');bytes+=data.length;check(bytes<=this.maxBytes,'evidence_budget');const context={sha:n.sha,mode:n.mode,text};budget?.add(context);contexts.push(context);}const file={path,before:contexts[0],after:contexts[1]};budget?.add({path});files.push(file);}
    return {complete:true,format:'full-file-pairs-v1',baseSha,headSha,mergeBaseSha,files};
    }catch(error){if(['exit','timeout','cancelled','spawn','json','identity_changed','item_budget','fact_budget'].includes(error.code))throw error;return {complete:false,baseSha,headSha,...(mergeBaseSha?{mergeBaseSha}:{}),diagnostic:'evidence_incomplete',reason:['binary','truncated','evidence_budget','unsupported_file','file_budget'].includes(error.code)?error.code:'collection_failed'};}}
  eventSelection(kind) { const event=kind==='close'?'ClosedEvent':'ReopenedEvent';return `timelineItems(last:1,itemTypes:[${kind==='close'?'CLOSED_EVENT':'REOPENED_EVENT'}]) { nodes { ... on ${event} { id actor { ... on User { id } ... on Bot { id } } } } }`; }
  detailEvidence(node) {return {version:node.updatedAt,digest:createHash('sha256').update(stable(node)).digest('hex')};}
  async availableActions(s,item) {
    const node=await this.detail(s,item.id,item.type);check(node,'detail_missing');
    check(item.actionEvidence&&stable(item.actionEvidence)===stable(this.detailEvidence(node)),'revision_changed');
    const field=item.type==='pr'?'pullRequest':'issue';
    const kinds=['comment',...(item.state==='open'?['close']:item.state==='closed'?['reopen']:[])];
    const result=[];
    for(const kind of kinds){let priorEventId=null;if(kind!=='comment'){const r=this.unwrap(await this.graph(s,this.root(s,item.id,item.type,this.eventSelection(kind))),item.type);priorEventId=r?.timelineItems?.nodes?.[0]?.id??null;}
      result.push({kind,remoteNodeId:node.id,expectedRemoteState:item.state,remoteVersion:item.actionEvidence.version,detailDigest:item.actionEvidence.digest,priorEventId,field});}
    return result;
  }
  async performAction(s,a,context) {
    // WorkItems already consumed confirmation and persisted sending before calling here.
    let writerStarted=false;
    try {
    check(['comment','close','reopen'].includes(a.kind),'unsupported_action');
    const identity=await this.authenticate(s);check(identity.host===s.host&&identity.account===s.account,'identity_changed');
    const current=await this.detail(s,a.objectId,a.objectType);check(current&&current.id===a.providerData.remoteNodeId,'object_scope');
    check((current.merged?'merged':current.state.toLowerCase())===a.expectedRemoteState,'state_changed');
    const observed=this.detailEvidence(current);
    check(a.providerData.remoteVersion===observed.version&&a.providerData.detailDigest===observed.digest,'revision_changed');
    const beforeWrite=()=>{check(typeof context?.beforeWrite==='function','lifecycle_guard');check(context.beforeWrite()===undefined,'lifecycle_guard');};
    if(a.kind==='comment') {
      beforeWrite();writerStarted=true;
      const reply=await this.api(s,`repos/${s.container}/issues/${a.objectId}/comments`,{body:a.payload.body});
      check(reply?.user?.node_id===s.account,'response_author');
      check(typeof reply.node_id==='string'&&reply.body===a.payload.body,'write_response');
      return {remoteId:reply.node_id};
    }
    const field=a.objectType==='pr'?'pullRequest':'issue',name=a.kind+(a.objectType==='pr'?'PullRequest':'Issue');
    const query=`mutation { ${name}(input:{${field}Id:${JSON.stringify(current.id)},clientMutationId:${JSON.stringify(a.id)}}) { clientMutationId ${field} { id ${this.eventSelection(a.kind)} } } }`;
    beforeWrite();writerStarted=true;
    const reply=await this.api(s,'graphql',{query});check(!reply.errors,'write_response');const payload=reply.data?.[name];
    check(payload?.clientMutationId===a.id&&payload[field]?.id===current.id,'write_response');
    const event=payload[field].timelineItems?.nodes?.[0];check(event?.id&&event.id!==a.providerData.priorEventId,'write_event');
    check(event.actor?.id===s.account,'response_author');return {remoteId:event.id};
    } catch(error) { if(!writerStarted)throw new SourceActionNotSentError(error);throw error; }
  }
  async reconcileAction(s,original) {
    const a={...original,remoteId:original.remoteId??original.observedRemoteId};
    if(a.remoteId) {
      const q=a.kind==='comment'?`... on IssueComment { id body author { ... on User { id } ... on Bot { id } } issue { number repository { nameWithOwner } } }`:`... on ${a.kind==='close'?'ClosedEvent':'ReopenedEvent'} { id actor { ... on User { id } ... on Bot { id } } closable { ... on Issue { id } ... on PullRequest { id } } }`;
      const node=(await this.graph(s,`node(id:${JSON.stringify(a.remoteId)}) { ${q} }`)).node;
      const author=a.kind==='comment'?node?.author?.id:node?.actor?.id;
      const matches=a.kind==='comment'?typeof node?.body==='string'&&createHash('sha256').update(JSON.stringify({body:node.body})).digest('hex')===a.payloadHash&&String(node.issue?.number)===a.objectId&&node.issue?.repository?.nameWithOwner?.toLowerCase()===s.container.toLowerCase():node?.closable?.id===a.providerData.remoteNodeId;
      if(node?.id===a.remoteId&&author===s.account&&matches)return {state:'delivered',remoteId:node.id,author,payloadHash:a.payloadHash,verified:true};
      if(node&&author!==s.account)throw fail('response_author');
    }
    if(a.kind!=='comment') {const node=await this.detail(s,a.objectId,a.objectType);if(node?.id===a.providerData.remoteNodeId&&!node.merged&&node.state.toLowerCase()===(a.kind==='close'?'closed':'open'))return {state:'state_satisfied',verified:true};}
    return {state:'unknown'};
  }
  async validateContext(s,item,cwd){this.assertOpen();if(item.type!=='pr')return;if(s.mode==='inspect'){check(item.evidence?.complete===true,'evidence_incomplete');return;}const result=await this.cli('/usr/bin/git',['-C',cwd,'rev-parse','--verify','HEAD'],{signal:this.lifecycle.signal,json:false,maxBytes:4096,timeoutMs:5000,env:{...Object.fromEntries(Object.entries(this.env).filter(([key])=>!key.startsWith('GIT_'))),GIT_OPTIONAL_LOCKS:'0'}});check(result.trim()===item.evidence?.headSha,'project_head_mismatch');}
}
