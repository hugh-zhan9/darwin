import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import {promisify} from 'node:util';
import {inspectDeliveryReviews} from './darwin-delivery-review.mjs';

const exec=promisify(execFile);
const WORKFLOW='darwin-platform-checks.yml';
const WORKFLOW_PATH='.github/workflows/'+WORKFLOW;
const PLATFORMS=['ubuntu-24.04','macos-15'];
const REQUIRED=['Check JavaScript and TypeScript','Verify real local Unix socket round trip',
  'Test socket-backed services and Darwin Agent'];
const REPO=/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}$/i;
const SHA=/^[0-9a-f]{40}$/;
const integer=n=>Number.isSafeInteger(n)&&n>0;
const sameRepo=(a,b)=>typeof a==='string'&&a.toLowerCase()===b.toLowerCase();

// Only GETs to github.com through the user's installed GitHub CLI. Explicit repo
// paths never use a project-controlled remote, hook, alias, branch name or token.
export async function githubDeliveryGet(endpoint){
  endpoint=endpoint.replace(/^\//,'');
  if(!/^repos\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/[a-z0-9_./?=&%:-]+$/i.test(endpoint))throw new Error('Invalid GitHub endpoint.');
  const {stdout}=await exec('gh',['api','--hostname','github.com','--method','GET',endpoint],{
    cwd:homedir(),env:{...process.env,GH_PROMPT_DISABLED:'1',GH_PAGER:'cat',GH_DEBUG:''},timeout:12_000,maxBuffer:1024*1024,
  });
  return JSON.parse(stdout);
}

export async function inspectDelivery({repo,prNumber,expectedHead,api=githubDeliveryGet,review=inspectDeliveryReviews}){
  if(typeof repo!=='string'||!REPO.test(repo)||repo.split('/').some(x=>x==='.'||x==='..')||
    !integer(prNumber)||(expectedHead!==undefined&&(typeof expectedHead!=='string'||!SHA.test(expectedHead))))
    throw new Error('Invalid repository, pull request number or expected SHA.');
  const dir='repos/'+repo;
  const checkedAt=new Date().toISOString();
  const checks=PLATFORMS.map(platform=>({platform,state:'missing'}));
  const result={schema:1,checkedAt,repo,prNumber,state:'blocked',reason:null,headSha:null,baseSha:null,checks};
  const stop=(reason,state='blocked')=>({...result,state,reason});
  const validPr=p=>p?.number===prNumber&&p.state==='open'&&p.draft===false&&p.base?.ref==='main'&&
    SHA.test(p.base.sha??'')&&SHA.test(p.head?.sha??'')&&sameRepo(p.base.repo?.full_name,repo)&&sameRepo(p.head.repo?.full_name,repo);
  const prPath=dir+'/pulls/'+prNumber, refPath=dir+'/branches/main';
  try{
    const [pr,ref]=await Promise.all([api(prPath),api(refPath)]);
    if(!validPr(pr))return stop('pull-request-out-of-scope');
    const head=pr.head.sha,base=pr.base.sha;
    result.headSha=head;result.baseSha=base;
    if(expectedHead&&expectedHead!==head)return stop('head-changed');
    if(ref?.commit?.sha!==base)return stop('base-changed');
    if(pr.mergeable===false)return stop('pull-request-has-conflicts');
    const [workflow,baseSpec,headSpec]=await Promise.all([
      api(dir+'/actions/workflows/'+WORKFLOW),
      api(dir+'/contents/'+WORKFLOW_PATH+'?ref='+base),api(dir+'/contents/'+WORKFLOW_PATH+'?ref='+head),
    ]);
    if(!integer(workflow?.id)||workflow.path!==WORKFLOW_PATH||workflow.state!=='active')
      return stop('required-workflow-unavailable');
    if(baseSpec?.type!=='file'||headSpec?.type!=='file'||!SHA.test(baseSpec.sha??'')||baseSpec.sha!==headSpec.sha)
      return stop('required-workflow-changed');
    const runsPath=dir+'/actions/workflows/'+workflow.id+'/runs?event=pull_request&head_sha='+head+'&per_page=30';
    const runs=await api(runsPath);
    if(!Array.isArray(runs?.workflow_runs)||runs.total_count!==runs.workflow_runs.length)
      return stop('incomplete-workflow-evidence');
    const associated=r=>r?.event==='pull_request'&&r.workflow_id===workflow.id&&r.head_sha===head&&
      (r.path===undefined||r.path?.split('@')[0]===WORKFLOW_PATH);
    const candidates=runs.workflow_runs.filter(associated);
    if(candidates.some(r=>!integer(r.id)||!integer(r.run_number)||!integer(r.run_attempt)))
      return stop('invalid-workflow-evidence');
    const run=candidates.sort((a,b)=>b.run_number-a.run_number||b.id-a.id)[0];
    if(!run)return stop('required-workflow-not-found','pending');
    result.run={id:run.id,attempt:run.run_attempt,url:'https://github.com/'+repo+'/actions/runs/'+run.id};
    const binding='Delivery binding PR '+prNumber+' head '+head+' base '+base;
    const jobs=await api(dir+'/actions/runs/'+run.id+'/jobs?filter=latest&per_page=30');
    if(!Array.isArray(jobs?.jobs)||jobs.total_count!==jobs.jobs.length)return stop('incomplete-job-evidence');
    for(const item of checks){
      const same=jobs.jobs.filter(j=>j.name==='Socket and Agent checks ('+item.platform+')');
      if(same.length!==1){if(same.length)item.state='ambiguous';continue;}
      const job=same[0];
      if(!integer(job.id)||job.run_id!==run.id){item.state='ambiguous';continue;}
      item.jobId=job.id;
      if(job.status!=='completed'){item.state='pending';continue;}
      if(job.conclusion!=='success'){
        item.state=['failure','cancelled','timed_out','skipped','neutral','action_required'].includes(job.conclusion)?job.conclusion:'unverified';
        continue;
      }
      const passed=name=>{
        const steps=Array.isArray(job.steps)?job.steps.filter(s=>s.name===name):[];
        return steps.length===1&&steps[0].status==='completed'&&steps[0].conclusion==='success';
      };
      item.state=!passed(binding)?'checkout-binding-not-verified':
        REQUIRED.every(passed)?'passed':'required-step-not-passed';
    }
    if(checks.some(x=>!['passed','missing','pending'].includes(x.state)))return stop('required-check-not-passed');
    if(checks.some(x=>x.state!=='passed')||run.status!=='completed')return stop('required-check-not-complete','pending');
    if(run.conclusion!=='success')return stop('required-workflow-not-successful');
    if(!integer(pr.user?.id))return stop('pr-author-identity-not-verified');
    const reviewInput={api,repo,prNumber,headSha:head,author:{login:pr.user.login,id:pr.user.id}};
    result.review=await review(reviewInput);
    if(result.review?.status!=='approved')return stop('independent-review-not-passed');
    const [latestPr,latestRef,latestRun,latestRuns,latestReview]=await Promise.all([
      api(prPath),api(refPath),api(dir+'/actions/runs/'+run.id),api(runsPath),review(reviewInput),
    ]);
    if(!validPr(latestPr)||latestPr.head.sha!==head||latestPr.base.sha!==base||latestRef?.commit?.sha!==base)
      return stop('revision-changed-during-check');
    if(latestPr.mergeable===false||latestPr.user?.id!==pr.user.id||latestPr.user?.login!==pr.user.login)
      return stop('pull-request-changed-during-check');
    if(!associated(latestRun)||latestRun.id!==run.id||latestRun.run_attempt!==run.run_attempt||
       latestRun.status!=='completed'||latestRun.conclusion!=='success')
      return stop('workflow-changed-during-check');
    if(!Array.isArray(latestRuns?.workflow_runs)||latestRuns.total_count!==latestRuns.workflow_runs.length||
      latestRuns.workflow_runs.some(r=>associated(r)&&(!integer(r.run_number)||r.run_number>run.run_number)))
      return stop('workflow-changed-during-check');
    result.review=latestReview;
    if(latestReview?.status!=='approved')return stop('review-changed-during-check');
    return stop(null,'passed');
  }catch{return stop('trusted-evidence-unavailable');}
}

export async function runDeliveryCheckCli(args,{write=console.log,api,review}={}){
  const usage='Usage: darwin agent delivery check --repo OWNER/REPO --pr NUMBER [--head SHA]';
  if(args.length===1&&args[0]==='--help'){write(usage);return 0;}
  if(args[0]!=='check'||args.length%2!==1)throw new Error(usage);
  const opts={};
  for(let i=1;i<args.length;i+=2){
    const key={'--repo':'repo','--pr':'pr','--head':'expectedHead'}[args[i]];
    if(!key||Object.hasOwn(opts,key))throw new Error(usage);
    opts[key]=args[i+1];
  }
  if(!/^[1-9]\d{0,8}$/.test(opts.pr??''))throw new Error(usage);
  const result=await inspectDelivery({repo:opts.repo,prNumber:Number(opts.pr),expectedHead:opts.expectedHead,api,review});
  write(JSON.stringify(result,null,2));
  return result.state==='passed'?0:2;
}
