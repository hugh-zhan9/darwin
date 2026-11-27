// One owner-approved deterministic repair; no provider or project code is run.
import {createHash,randomUUID} from 'node:crypto';
import {assertProjectRoot,parseJsonExpectation,useProjectTool,verifyJsonExpectation} from './darwin-chat-tools.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const validId=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const fail=message=>{throw new Error(message);};

function get(state,store,id){
  const row=state.repairGoals?.[id];
  if(!validId.test(id??'')||row?.id!==id||row.scope.project!==store.scope.project||row.scope.root!==store.scope.root)
    fail('该修复不属于当前项目。');
  return row;
}
function expect(row,revision) {
  if(!Number.isSafeInteger(revision)||row.revision!==revision)fail('修复版本已变化；请重新查看。');
}
function change(row,state,at) {row.state=state;row.revision++;row.updatedAt=at;return row;}
function contract(spec){
  return parseJsonExpectation(spec.path,spec.pointer,JSON.stringify(spec.expected));
}

async function plan(root,spec,signal){
  assertProjectRoot(root,{write:true});
  const expectation=contract(spec);
  if(typeof expectation.expected!=='boolean')fail('只支持修复已存在的 JSON 布尔配置。');
  const {result}=await useProjectTool(root,'read',{path:spec.path},{signal});
  const prior=result.excerpt;
  if(prior.length>3000||sha(prior)!==result.digest)fail('仅支持完整、短小（最多 3000 字符）的 JSON 文件。');
  let data;
  try{data=JSON.parse(prior);}catch{fail('只支持现有有效 JSON。');}
  const end=prior.endsWith('\n')?'\n':'';
  const indent=[2,0].find(n=>JSON.stringify(data,null,n)+end===prior);
  if(indent===undefined)fail('仅支持标准两空格缩进或紧凑 JSON（不更改其他格式或字段）。');
  let parent=data;
  for(const key of expectation.parts.slice(0,-1)){
    if(!parent||typeof parent!=='object'||Array.isArray(parent)||!Object.hasOwn(parent,key))fail('只支持对象中已存在的布尔配置。');
    parent=parent[key];
  }
  const key=expectation.parts.at(-1);
  if(!parent||typeof parent!=='object'||Array.isArray(parent)||!Object.hasOwn(parent,key)||typeof parent[key]!=='boolean')
    fail('只支持对象中已存在的布尔配置。');
  const before=parent[key];
  if(before===expectation.expected)fail('目标值已经存在，无需修复。');
  parent[key]=expectation.expected;
  const after=JSON.stringify(data,null,indent)+end;
  if(after.length>3000)fail('修复后的 JSON 超出大小限制。');
  return {before,prior,after,beforeDigest:result.digest,afterDigest:sha(after)};
}

export class RepairGoalDriver {
  constructor(store){this.store=store;}
  status(id){return get(this.store.read(),this.store,id);}
  async preview({path,pointer,value},{signal=new AbortController().signal}={}){
    if(value!=='true'&&value!=='false')fail('修复值必须是 true 或 false。');
    const spec={path,pointer,expected:value==='true'};
    const {before,beforeDigest,afterDigest}=await plan(this.store.root,spec,signal);
    return this.store.write((s,t)=>{
      s.repairGoals??={};
      const id=randomUUID();
      return s.repairGoals[id]={id,scope:this.store.scope,spec,authorization:{before,beforeDigest,afterDigest,profile:'json-scalar/v1'},
        state:'draft',revision:1,createdAt:t,updatedAt:t};
    });
  }
  approve(id,revision){
    return this.store.write((s,t)=>{
      const row=get(s,this.store,id);expect(row,revision);
      if(row.state!=='draft')fail('仅能批准精确的修复预览。');
      return change(row,'approved',t);
    });
  }
  cancel(id,revision){
    return this.store.write((s,t)=>{
      const row=get(s,this.store,id);expect(row,revision);
      if(!['draft','approved'].includes(row.state))fail('修复已经领取或结束；不会覆盖写入回执。');
      return change(row,'cancelled',t);
    });
  }
  async apply(id,revision,{signal=new AbortController().signal}={}){
    const original=this.status(id);expect(original,revision);
    if(original.state!=='approved')fail('只有已批准且从未写入的修复可启动；不会重放。');
    const {spec,authorization}=original;
    const planned=await plan(this.store.root,spec,signal);
    if(planned.beforeDigest!==authorization.beforeDigest||planned.afterDigest!==authorization.afterDigest)
      fail('所批准的文件内容已变化；未修改，须重新预览。');
    let writeRevision;
    const result=await useProjectTool(this.store.root,'edit',{path:spec.path,digest:planned.beforeDigest,find:planned.prior,replace:planned.after},{
      signal, allowWrite:true,
      confirm:async edit=>edit.path===spec.path&&edit.digest===authorization.beforeDigest&&edit.find===planned.prior&&edit.replace===planned.after,
      beforeWrite:fact=>{
        const reservation=this.store.write((s,t)=>{
          const row=get(s,this.store,id);expect(row,revision);
          if(row.state!=='approved'||fact.path!==spec.path||fact.before!==authorization.beforeDigest||fact.intended!==authorization.afterDigest)
            fail('修复的授权、目标或摘要不再匹配；未修改。');
          row.attempt={id:randomUUID(),intentAt:t};
          return change(row,'applying',t);
        });
        writeRevision=reservation.revision;
      },
      beforeCommit:()=>{
        this.store.assertScope();
        assertProjectRoot(this.store.root,{write:true});
        const current=this.status(id);expect(current,writeRevision);
        if(current.state!=='applying')fail('已记录修复状态变化；未继续修改。');
      },
    });
    if(result.fact.outcome!=='applied'||result.fact.after!==authorization.afterDigest||writeRevision===undefined)
      fail('没有准确的写入回执；不会自动重放。');
    return this.store.write((s,t)=>{
      const row=get(s,this.store,id);expect(row,writeRevision);
      row.appliedDigest=result.fact.after;
      return change(row,'written',t);
    });
  }
  verify(id,revision) {
    const prior=this.status(id);expect(prior,revision);
    if(!['applying','written'].includes(prior.state))fail('没有待验收的已记录修复；不会执行写入。');
    const fact=verifyJsonExpectation(this.store.root,contract(prior.spec));
    if(fact.outcome!=='pass'||fact.digest!==prior.authorization.afterDigest)
      fail('未见到精确的修复后内容；结果待核对，此命令不会重试写入。');
    return this.store.write((s,t)=>{
      const row=get(s,this.store,id);expect(row,revision);
      row.verifiedAcceptance={...fact,attemptId:row.attempt.id,source:row.state==='applying'?'recovered-output':'write-receipt'};
      return change(row,'verified',t);
    });
  }
  async run(id,revision,options) {
    const row=this.status(id);expect(row,revision);
    if(['applying','written'].includes(row.state))return this.verify(id,revision);
    if(row.state!=='approved')fail('只有已批准且从未写入的修复可启动；不会重放。');
    const written=await this.apply(id,revision,options);
    return this.verify(id,written.revision);
  }
}
