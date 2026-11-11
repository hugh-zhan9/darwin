import React from 'react';
const active={analyze:'正在分析需求与涉及范围',design:'正在完善实现方案',develop:'正在实现并验证本次变更',verify:'正在核对代码规范与需求覆盖',release:'正在准备发布',acceptance:'正在执行真实环境业务验证'};
const next={analyze:'明确需求后进入方案设计。',design:'确认方案后开始开发。',develop:'实现与检查完成后进入独立审查。',verify:'审查通过后进入发布。',release:'发布成功后执行真实业务验证。',acceptance:'核对所有必需场景的实际结果。'};
const automatic={needs_target:'等待选择准确 test 目标',awaiting_approval:'等待方案确认后启用自动交付',idle:'等待开发与审查通过',planning:'正在核对 test 发布目标',preparing_acceptance:'正在补齐业务验收脚本',source_committing:'正在提交并推送需求代码',integrating:'正在合并到 test 分支',integration_review:'正在检查合并后的代码',promoting_test:'正在更新 test 分支',release_prepared:'正在准备 test 发布',release_running:'正在发布到 test',accepting:'正在执行真实业务验证',published:'test 已发布，真实业务验证尚未完成',completed:'正在核对最终业务验证结果'};
export function progressView(d){
 const pipeline=d.autoRelease?.enabled&&d.autoRelease.mode==='test_pipeline',a=d.autoRelease??{};
 const integration=pipeline&&d.testDeliveryPurpose==='integration'&&a.status==='integration_review';
 const blocked=['blocked','failed','unknown','paused'].includes(d.state)||!!a.error||!!d.error;
 let current=active[d.stage]??'正在处理当前任务';
 if(pipeline&&a.status!=='idle')current=automatic[a.status]??current;
 if(pipeline&&!a.authorization?.testPipeline)current='等待方案确认后启用自动交付';
 else if(d.state==='completed')current=pipeline?'test 交付及真实业务验证已完成':d.stage==='acceptance'?'真实业务验证已通过':'当前流程已完成';
 else if(d.state==='unknown')current='原操作结果待核实';
 else if(d.state==='paused')current='任务已暂停，已有工作保留';
 else if(d.state==='needs_decision'||d.state==='waiting')current='有一项决定需要你处理';
 else if(pipeline&&a.status==='needs_target')current='请选择本次 test 交付目标';
 else if(blocked||a.status==='needs_inspection')current=integration?'test 整合检查受阻':d.stage==='release'?'发布前检查需要处理':'当前步骤需要处理';
 else if(d.state==='queued')current='等待执行资源，轮到后自动开始';
 else if(d.state==='ready')current='正在准备当前阶段';
 else if(d.stage==='release'&&d.state==='verified'&&!pipeline)current='代码审查已通过，等待发布';
 const completed=[];const valid=(stage)=>d.artifacts?.some(x=>x.valid&&x.stage===stage&&x.verdict==='pass');
 if(valid('analyze'))completed.push('需求分析');if(valid('design'))completed.push('方案设计');if(valid('develop'))completed.push('开发结果');
 if(!integration&&(valid('verify')||!d.sourceChanged&&(['release','acceptance'].includes(d.stage)&&['verified','published','running','queued','ready','completed'].includes(d.state))))completed.push('代码检查与审查');
 const sourceId=a.sourceGitId??a.gitId,source=sourceId&&d.releases?.find(r=>r.id===sourceId);
 if(source?.kind==='git'&&source.state==='completed'&&source.push)completed.push('需求代码已推送');
 if(d.stage==='acceptance'||d.state==='published')completed.push('目标环境已发布');
 if(d.state==='completed'&&(pipeline||d.stage==='acceptance'))completed.push('真实业务验证');
 let upcoming=d.state==='completed'?'查看交付与验收记录。':next[d.stage]??'按当前任务继续。';
 if(pipeline&&!blocked&&!['waiting','needs_decision'].includes(d.state))upcoming=d.stage==='acceptance'?'全部必需业务断言通过后才标记完成。':'检查与审查通过后，自动合并、发布 test 并执行业务验收。';
 if(d.state==='published')upcoming='继续执行真实环境业务验证。';
 if(pipeline&&a.status==='needs_target')upcoming='选择现有 test 分支和准确服务后继续。';

 else if(d.state==='unknown'||a.status==='needs_inspection')upcoming='先核实原操作；结果明确后继续，避免重复提交。';
 else if(d.state==='waiting'||d.state==='needs_decision')upcoming='处理页面上的具体问题后继续原任务。';
 else if(d.state==='paused')upcoming='继续原任务时沿用已有会话与工作。';
 else if(blocked)upcoming='处理上述阻塞后，沿用已有成果继续原任务。';
 if(integration&&['blocked','failed'].includes(d.state))upcoming='排查本轮请求或执行失败后，接续 test 整合检查；通过后自动发布并进行真实业务验证。';
 const rawReason=d.error||(pipeline?a.error:null);let reason=rawReason,diagnostic=null;
 try{const parsed=JSON.parse(rawReason);if(parsed?.detail==='Bad Request'){reason='执行请求被拒绝（Bad Request）。服务未返回具体拒绝原因，已有成果保留。';diagnostic=rawReason;}}catch{}
 return{current,completed,upcoming,reason,diagnostic,attention:blocked||a.status==='needs_inspection'||['waiting','needs_decision'].includes(d.state)};
}
export function DeliveryProgress({delivery:d,automatic=false}){
 const p=progressView(d);
 return <section className={'panel delivery-progress'+(p.attention?' needs-attention':'')} aria-label={automatic?'自动 test 交付进度':'当前任务进度'}><div className="progress-heading"><span className="progress-eyebrow">{automatic?'自动交付到 test':'当前进度'}</span><h2 role="status">{p.current}</h2></div>{p.reason&&<p className="progress-reason">{p.reason}</p>}{p.diagnostic&&<details><summary>错误详情</summary><pre>{p.diagnostic}</pre></details>}<dl className="progress-summary"><div><dt>已确认完成</dt><dd>{p.completed.length?<ul>{p.completed.map(x=><li key={x}>{x}</li>)}</ul>:'尚无已确认的阶段结果'}</dd></div><div><dt>接下来</dt><dd>{p.upcoming}</dd></div></dl>{automatic&&d.state!=='completed'&&<p className="subtle progress-footnote">发布成功后仍须通过真实业务验证，才算完成。</p>}</section>;
}
