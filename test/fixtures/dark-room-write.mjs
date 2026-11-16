import { roomFixture } from './dark-room.mjs';
import { defaultMembers } from '../../packages/god-workflow/room/team.mjs';
export async function writeFixture(t, options={}) {
  const members=defaultMembers();members.push({...members[1],memberId:'developer-two'});
  const f=await roomFixture(t,{members,concurrency:3,...options});
  if(options.setup)await options.setup(f);
  // Material loading is part of the real design/coordinator path before approval.
  let a=await f.start();await f.finish(a,f.plan([{type:'publish_document',kind:'analysis',summary:'analysis',document:'full analysis'}]));
  a=f.active()[0];const analysis=f.w.artifacts(f.id).find(d=>d.kind==='analysis');await f.finish(a,f.plan([{type:'propose_stage_done',stage:'analyze',artifactIds:[analysis.id],evidenceIds:[]}]));
  a=f.active()[0];await f.finish(a,f.plan([{type:'publish_document',kind:'design',summary:'design',document:'full design'}]));
  a=f.active()[0];const design=f.w.artifacts(f.id).find(d=>d.kind==='design');await f.finish(a,f.plan([{type:'propose_stage_done',stage:'design',artifactIds:[design.id],evidenceIds:[]}]));
  if(options.approve!==false){await f.w.decide(f.id,{requestKey:'approved-design',expectedRevision:f.row().revision,note:'批准当前完整设计',approveImplementation:true});await f.w.idle();}
  const writeTask=(id='write-one',extra={})=>f.task(id,{kind:'implementation',expectedArtifacts:['report'],...extra});
  const writeResult=a=>f.memberResult(a,{documents:[{kind:'report',summary:'done',document:'Complete implementation report'}],checks:[],checkReason:'Fixture modifies text only'});
  const candidates=()=>f.w.artifacts(f.id).filter(a=>a.kind==='code_candidate');
  const request=(ids=candidates().map(c=>c.id))=>({type:'request_integration',candidateIds:ids,expectedIntegrationBasis:f.r.integrations.basis(f.row())});
  return {...f,writeTask,writeResult,candidates,request};
}
