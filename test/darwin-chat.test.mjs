import { createHash } from 'node:crypto';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { eligibleForAutomaticEdit, useProjectTool } from '../src/darwin-chat-tools.mjs';
import { openDarwinRecords } from '../src/darwin-records.mjs';
import { inspectChatReceipt, parseChatArgs, runDarwinChat } from '../src/darwin-chat.mjs';

const answer = text => ({action:'finish',args:{text}});
const act = (action,args) => ({action,args});
function fixture(t) {
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'darwin-chat-test-')));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const original=join(tmp,'original'),root=join(tmp,'project'),stateDir=join(tmp,'state');
  mkdirSync(original);mkdirSync(stateDir);
  const file=join(root,'demo.mjs'), code='export const value = 1;\n';
  const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-C',cwd,...args],{stdio:'ignore'});
  writeFileSync(join(original,'demo.mjs'),code);
  git(original,'init','-q');git(original,'add','demo.mjs');
  git(original,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','baseline');
  git(original,'worktree','add','--detach',root);
  const config={root,stateDir};
  async function run({prompts=['fix it','/quit'],decide,confirm=async()=>true,resume,write=true,worker=false,tea=false,rapport,beforePrompt,objection=false,confirmObjection,expectation={},signal=new AbortController().signal}) {
    const results=[], inputs=[], confirmations=[];
    let modelCalls=0,promptCalls=0;
    const record=await runDarwinChat({config,options:{project:'demo',resume,write,worker,tea,rapport,objection,...expectation},signal,
      transport:{async decide(info,abortSignal){inputs.push(info);return JSON.stringify(await decide(info,modelCalls++,abortSignal));}},
      io:{confirmObjection,question:async()=>{beforePrompt?.(promptCalls++);return prompts.shift()??null;},progress:()=>{},answer:(text,state,verifiedArtifacts)=>results.push({text,state,verifiedArtifacts}),
        confirm:async edit=>{confirmations.push(edit);return confirm(edit);}}
    });
    return {record,results,inputs,confirmations};
  }
  return {tmp,root,stateDir,file,code,run};
}
function editScript(value) {
  return (info,i)=>{
    if(i===0)return act('read',{path:'demo.mjs'});
    if(i===1)return act('edit',{path:'demo.mjs',digest:info.observations.at(-1).result.digest,find:'value = 1',replace:'value = '+value});
    if(i===2)return act('check',{path:'demo.mjs'});
    return answer('Reviewed');
  };
}

test('interactive Darwin loops over model proposals, checks exact edited bytes, and resumes prior conversation without repeating the edit',async t=>{
  const f=fixture(t);
  const first=await f.run({decide:editScript('2')});
  const turn=first.record.turns[0];
  assert.equal(first.confirmations.length,1);
  assert.equal(turn.state,'answered');
  assert.equal(turn.verifiedArtifacts[0].digest,turn.steps[1].fact.after);
  assert.deepEqual(turn.steps.map(s=>s.action),['read','edit','check','finish']);
  assert.equal(turn.steps[1].fact.after,turn.steps[2].fact.digest);
  assert.match(readFileSync(f.file,'utf8'),/2/);
  assert.equal(readFileSync(join(f.tmp,'original','demo.mjs'),'utf8'),f.code);
  let resumed;
  const next=await f.run({resume:first.record.id,prompts:['why?','/quit'],decide:info=>{resumed=info;return answer('Explanation');}});
  assert.equal(next.record.id,first.record.id);
  assert.equal(next.record.turns[0].id,turn.id);
  assert.equal(resumed.history[0].state,'answered');
  assert.equal(resumed.history[0].evidence[1].fact.after,turn.steps[1].fact.after);
  assert.equal(next.confirmations.length,0);
  assert.equal(next.results[0].state,'answered');
});

test('a denied or stale edit is not applied and cannot be reported verified',async t=>{
  const f=fixture(t);
  const denied=await f.run({decide:editScript('2'),confirm:async()=>false});
  assert.equal(denied.results[0].state,'incomplete');
  assert.equal(denied.record.turns[0].steps[1].fact.outcome,'denied');
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  const stale=await f.run({decide:editScript('2'),confirm:async()=>{writeFileSync(f.file,'// unrelated change\n'+f.code);return true;}});
  assert.equal(stale.results[0].state,'incomplete');
  assert.equal(stale.record.turns[0].steps[1].state,'rejected');
  assert.equal(readFileSync(f.file,'utf8'),'// unrelated change\n'+f.code);
});

test('file tools reject escapes, symlinks and secret paths; reports can cite bounded actual search results',async t=>{
  const f=fixture(t),outside=join(f.tmp,'private.mjs');
  writeFileSync(outside,'const outsideSecret = 3;\n');
  symlinkSync(outside,join(f.root,'linked.mjs'));
  writeFileSync(join(f.root,'.env'),'SECRET=example');
  const script=[
    act('read',{path:'../private.mjs'}),act('read',{path:'linked.mjs'}),act('read',{path:'.env'}),
    act('list',{}),act('search',{text:'value'}),answer('Scoped facts')
  ];
  const got=await f.run({decide:(_,i)=>script[i]});
  assert.deepEqual(got.record.turns[0].steps.slice(0,3).map(s=>s.state),['rejected','rejected','rejected']);
  assert.deepEqual(got.inputs[4].observations.at(-1).result.paths,['demo.mjs']);
  assert.deepEqual(got.inputs[5].observations.at(-1).result.matches.map(m=>[m.path,m.line]),[['demo.mjs',1]]);
  assert.doesNotMatch(JSON.stringify(got.inputs),/outsideSecret|SECRET=example/);
});

test('failed checks and changed bytes cannot be reported verified',async t=>{
  const f=fixture(t);
  const broken=await f.run({decide:editScript(';')});
  assert.equal(broken.results[0].state,'incomplete');
  assert.equal(broken.record.turns[0].steps[2].fact.outcome,'fail');
  assert.equal(broken.record.turns[0].steps[2].fact.line,1);
  assert.doesNotMatch(JSON.stringify(broken.record),/Unexpected token|\[stdin\]/);
  writeFileSync(f.file,f.code);
  const moved=await f.run({decide:(info,i)=>{
    if(i===3)writeFileSync(f.file,'// drift\n'+f.code);
    return editScript('2')(info,i);
  }});
  assert.equal(moved.results[0].state,'incomplete');
});

test('unsafe model actions and endless workflows fail closed',async t=>{
  const f=fixture(t);
  const bad=await f.run({decide:()=>act('exec',{cmd:'anything'})});
  assert.equal(bad.results[0].state,'incomplete');
  assert.equal(bad.record.turns[0].steps.length,0);
  const looping=await f.run({decide:()=>act('list',{})});
  assert.equal(looping.record.turns[0].steps.length,12);
  assert.equal(looping.results[0].state,'incomplete');
  assert.equal(existsSync(join(f.stateDir,'agent-chat-v1',looping.record.id,'writer.lock')),false);
  assert.equal(readdirSync(join(f.stateDir,'agent-chat-v1')).length,2);
});

test('interrupting a pending confirmation does not write or replay on a later resume',async t=>{
  const f=fixture(t),abort=new AbortController();
  const stopped=await f.run({decide:editScript('2'),signal:abort.signal,confirm:async()=>{abort.abort();return true;}});
  assert.equal(stopped.results[0].state,'cancelled');
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  const resumed=await f.run({resume:stopped.record.id,prompts:['/quit'],decide:()=>{throw Error('must not replay');}});
  assert.equal(resumed.record.turns.length,1);
  assert.equal(resumed.confirmations.length,0);
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  assert.throws(()=>parseChatArgs(['--project','demo','--resume','../escape']),/无效/);
});

test('default mode cannot modify anything and opting into writes cannot use the primary checkout',async t=>{
  const f=fixture(t);
  const result=await f.run({write:false,decide:editScript('2')});
  assert.equal(result.confirmations.length,0);
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  await assert.rejects(runDarwinChat({config:{root:join(f.tmp,'original'),stateDir:f.stateDir},
    options:{project:'demo',write:true},transport:{},io:{},signal:new AbortController().signal}),/linked worktree/);
});

test('read-only receipt query works with a writer marker, but resume cannot replay that session',async t=>{
  const f=fixture(t);
  const first=await f.run({decide:()=>answer('original facts')});
  const lock=join(f.stateDir,'agent-chat-v1',first.record.id,'writer.lock');
  writeFileSync(lock,'fixture interrupted writer',{mode:0o600});
  const status=inspectChatReceipt({root:f.root,stateDir:f.stateDir},'demo',first.record.id);
  assert.equal(status.writerPresent,true);
  assert.equal(status.lastTurn.id,first.record.turns[0].id);
  await assert.rejects(f.run({resume:first.record.id,decide:()=>{throw Error('must not dispatch');}}),/不会接管或重放/);
  assert.equal(readFileSync(lock,'utf8'),'fixture interrupted writer');
});

test('an unrelated passing syntax check proves only that exact artifact, not the goal',async t=>{
  const f=fixture(t);
  const result=await f.run({prompts:['Run all tests and validate deployment','/quit'],decide:(_,i)=>i===0?act('check',{path:'demo.mjs'}):answer('Done')});
  assert.equal(result.results[0].state,'answered');
  assert.deepEqual(result.results[0].verifiedArtifacts.map(a=>[a.path,a.profile]),[['demo.mjs','node-syntax/v1']]);
});

test('a model question is persisted and the follow-up receives the actual preceding question',async t=>{
  const f=fixture(t);
  let second;
  const result=await f.run({prompts:['检查文件','demo.mjs','/quit'],decide:(input,i)=>{
    if(i===0)return act('ask',{text:'Which file?'});
    second=input;return answer('Thanks');
  }});
  assert.equal(result.results[0].state,'waiting');
  assert.equal(second.history[0].answer,'Which file?');
  assert.equal(second.goal,'demo.mjs');
});

test('source CLI queries exact prior session in noninteractive mode with no model or Feishu config',async t=>{
  const f=fixture(t);
  const first=await f.run({decide:()=>answer('summary')});
  const file=join(f.tmp,'config.json');
  writeFileSync(file,JSON.stringify({projects:{demo:f.root},stateDir:f.stateDir}));
  const output=execFileSync(process.execPath,['bin/darwin.mjs','agent','chat','--project','demo','--status',first.record.id,'--config',file],{encoding:'utf8'});
  const result=JSON.parse(output);
  assert.equal(result.id,first.record.id);
  assert.equal(result.lastTurn.answer,'summary');
  assert.equal(result.writerPresent,false);
});

test('the parent creates, inspects, follows up and collects one exact worker across dispatch revisions',async t=>{
  const f=fixture(t);
  let parent=0,id;
  const result=await f.run({worker:true,decide:(info)=>{
    if(info.role==='worker') {
      assert.ok(!info.capabilities.includes('edit'));
      assert.ok(!info.capabilities.includes('worker_create'));
      if(info.goal==='look up file')return info.observations.length?answer('Observed value 1'):act('read',{path:'demo.mjs'});
      assert.equal(info.previous.answer,'Observed value 1');
      assert.equal(info.previous.revision,1);
      return answer('Follow-up exact reply');
    }
    const previous=info.observations.at(-1)?.result;
    switch(parent++){
      case 0:return act('worker_create',{task:'look up file'});
      case 1:id=previous.id;return act('worker_status',{id,revision:1});
      case 2:assert.equal(previous.answer,undefined);return act('worker_collect',{id,revision:1});
      case 3:assert.equal(previous.answer,'Observed value 1');return act('worker_follow_up',{id,revision:1,task:'confirm follow-up'});
      case 4:return act('worker_collect',{id,revision:2});
      default:assert.equal(previous.answer,'Follow-up exact reply');return answer(previous.answer);
    }
  }});
  assert.equal(result.results[0].text,'Follow-up exact reply');
  assert.equal(result.record.workers[0].id,id);
  assert.equal(result.record.workers[0].revision,2);
  assert.equal(result.record.workers[0].parentSessionId,result.record.id);
  assert.equal(result.record.workers[0].parentTurnId,result.record.turns[0].id);
  assert.equal(result.record.workerDispatches[0].steps[0].action,'read');
  assert.equal(result.confirmations.length,0);
  const again=await f.run({resume:result.record.id,worker:true,prompts:['collect old','/quit'],decide:info=>{
    assert.notEqual(info.role,'worker','resume must not replay child');
    if(!info.observations.length)return act('worker_collect',{id,revision:1});
    assert.equal(info.observations[0].result.outcome,'rejected');
    return answer('old receipt refused');
  }});
  assert.equal(again.record.workers[0].revision,2);
  assert.equal(again.record.workers[0].answer,'Follow-up exact reply');
});

test('worker tools are disabled by default and a scoped worker cannot request edits or recurse',async t=>{
  const f=fixture(t);
  const normal=await f.run({decide:info=>info.observations.length?answer('Denied'):act('worker_create',{task:'look up file'})});
  assert.equal(normal.record.worker,undefined);
  assert.equal(normal.record.turns[0].steps[0].state,'rejected');
  for(const denied of [act('edit',{path:'demo.mjs'}),act('worker_create',{task:'recursive'})]){
    const result=await f.run({worker:true,decide:info=>{
      if(info.role==='worker')return denied;
      const prior=info.observations.at(-1);
      if(!prior)return act('worker_create',{task:'malicious request'});
      if(prior.action==='worker_create')return act('worker_collect',{id:prior.result.id,revision:prior.result.revision});
      assert.equal(prior.result.state,'blocked');return answer('Denied');
    }});
    assert.equal(result.record.workers[0].steps[0].state,'rejected');
    assert.equal(result.confirmations.length,0);
    assert.equal(readFileSync(f.file,'utf8'),f.code);
  }
});

test('stopping the addressed worker cancels that revision and drops a late provider reply',async t=>{
  const f=fixture(t);
  let resolveLate;
  const result=await f.run({worker:true,decide:info=>{
    if(info.role==='worker')return new Promise(resolve=>{ resolveLate=resolve; });
    const prev=info.observations.at(-1);
    if(!prev)return act('worker_create',{task:'remain active'});
    if(prev.action==='worker_create')return act('worker_stop',{id:prev.result.id,revision:prev.result.revision});
    if(prev.action==='worker_stop')return act('worker_collect',{id:prev.result.id,revision:prev.result.revision});
    assert.equal(prev.result.state,'cancelled');
    resolveLate(answer('must not overwrite stopped receipt'));
    return answer('Stopped');
  }});
  assert.equal(result.record.workers[0].state,'cancelled');
  assert.equal(result.record.workers[0].answer,undefined);
  const saved=inspectChatReceipt({root:f.root,stateDir:f.stateDir},'demo',result.record.id);
  assert.equal(saved.worker.state,'cancelled');
  assert.equal(saved.worker.answer,undefined);
});

test('distinct children really overlap and cannot cross roles, replies, versions or cancellation',async t=>{
  const f=fixture(t);
  const pending=new Map();
  let first,second,seq=0;
  const result=await f.run({worker:true,decide:(info,_,signal)=>{
    if(info.role==='worker'){
      assert.equal(info.previous,undefined);
      assert.equal(info.history,undefined);
      assert.deepEqual(info.observations,[]);
      return new Promise(resolve=>pending.set(info.workerRole,{info,signal,resolve}));
    }
    const latest=info.observations.at(-1);
    switch(seq++){
      case 0:return act('worker_create',{role:'format',task:'Check format'});
      case 1:first=latest.result;return act('worker_create',{role:'calls',task:'Check callers'});
      case 2:
        second=latest.result;
        assert.notEqual(first.id,second.id);
        assert.deepEqual([...pending.keys()],['format','calls']);
        assert.equal(pending.get('calls').info.goal,'Check callers');
        return act('worker_create',{role:'third',task:'No concurrent slot'});
      case 3:
        assert.equal(latest.result.outcome,'rejected');
        assert.equal(pending.has('third'),false);
        return act('worker_list',{});
      case 4:
        assert.deepEqual(latest.result.workers.map(w=>[w.role,w.state,w.answer]),[['format','running',undefined],['calls','running',undefined]]);
        return act('worker_stop',{id:first.id,revision:1});
      case 5:
        assert.equal(pending.get('format').signal.aborted,true);
        assert.equal(pending.get('calls').signal.aborted,false);
        pending.get('format').resolve(answer('discard late format'));
        pending.get('calls').resolve(answer('call sites exact reply'));
        return act('worker_collect',{id:second.id,revision:1});
      case 6:
        assert.equal(latest.result.answer,'call sites exact reply');
        return act('worker_collect',{id:first.id,revision:1});
      default:
        assert.equal(latest.result.state,'cancelled');
        assert.equal(latest.result.answer,undefined);
        return answer('Children addressed separately');
    }
  }});
  const saved=inspectChatReceipt({root:f.root,stateDir:f.stateDir},'demo',result.record.id);
  assert.deepEqual(saved.workers.map(w=>[w.role,w.state,w.answer]),[
    ['format','cancelled',undefined],['calls','answered','call sites exact reply'],
  ]);
  assert.ok(saved.workers.every(w=>w.parentSessionId===result.record.id));
});

test('version one receipts are readable and migrate with first explicit dispatch, not on resume',async t=>{
  const f=fixture(t);
  const initial=await f.run({decide:()=>answer('old session')});
  const legacy=initial.record;
  const id='legacy-worker-id';
  const oldTurn=legacy.turns[0].id;
  legacy.worker={id,revision:1,parentSessionId:legacy.id,parentTurnId:oldTurn,task:'Old question',state:'answered',steps:[],answer:'Old answer'};
  legacy.workerHistory=[{id,revision:0,state:'answered',steps:[],answer:'archive'}];
  const file=join(f.stateDir,'agent-chat-v1',legacy.id,'session.json');
  writeFileSync(file,JSON.stringify(legacy));
  assert.equal(inspectChatReceipt({root:f.root,stateDir:f.stateDir},'demo',legacy.id).workers[0].answer,'Old answer');
  await f.run({resume:legacy.id,worker:true,prompts:['/quit'],decide:()=>assert.fail('resume must not replay')});
  assert.equal(JSON.parse(readFileSync(file)).version,1);
  const migrated=await f.run({resume:legacy.id,worker:true,decide:info=>{
    if(info.role==='worker') {
      assert.equal(info.workerRole,'research');
      assert.equal(info.previous.answer,'Old answer');
      assert.equal(info.previous.parentTurnId,oldTurn);
      return answer('new exact reply');
    }
    const prior=info.observations.at(-1);
    if(!prior)return act('worker_follow_up',{id,revision:1,task:'New question'});
    if(prior.action==='worker_follow_up')return act('worker_collect',{id,revision:2});
    assert.equal(prior.result.answer,'new exact reply');
    return answer('Migrated');
  }});
  assert.equal(migrated.record.version,2);
  assert.equal(migrated.record.worker,undefined);
  assert.deepEqual(migrated.record.workerDispatches.map(w=>w.answer),['archive','Old answer']);
  assert.equal(migrated.record.workers[0].revision,2);
});

test('茶话 uses real scoped worker receipts across independent and cross-question revisions', async t=>{
  const f=fixture(t), initial=new Set();
  const result=await f.run({tea:true,write:false,prompts:['Which path should we take?'],decide:info=>{
    assert.equal(info.role,'worker');
    assert.match(info.goal,/Which path should we take/);
    const explore=info.workerRole==='tea-explore';
    if(!info.previous)initial.add(info.workerRole);
    else {
      assert.equal(initial.size,2);
      assert.equal(info.previous.revision,1);
      assert.match(info.goal,/对方的一条观点/);
    }
    if(!info.observations.length)return act('read',{path:'demo.mjs'});
    assert.match(info.observations[0].result.excerpt,/value = 1/);
    return answer(JSON.stringify({findings:[{topic:'Choice',stance:explore?'support':'oppose',
      reason:explore?'Lower overhead':'More coupling',evidence:[{path:'demo.mjs',line:1},{path:'forged.mjs',line:3}]}],unresolved:['Need functional tests']}));
  }});
  const report=result.record.turns[0].tea;
  assert.deepEqual(result.record.workers.map(w=>w.revision),[2,2]);
  assert.notEqual(result.record.workers[0].id,result.record.workers[1].id);
  assert.equal(report.state,'answered');
  assert.equal(report.reports.length,4);
  assert.equal(report.dissent[0].topic,'Choice');
  assert.ok(report.unresolved.some(v=>v.reason==='Need functional tests'));
  assert.doesNotMatch(JSON.stringify(report),/forged.mjs/);
  assert.equal(readFileSync(f.file,'utf8'),f.code);
});

test('茶话 does not claim success for empty answers and summarizes agreement against a proposal', async t=>{
  const f=fixture(t);
  for(const empty of [true,false]) {
    const result=await f.run({tea:true,write:false,prompts:['Should we deploy?'],decide:info=>{
      if(!empty&&!info.observations.length)return act('read',{path:'demo.mjs'});
      return answer(JSON.stringify({findings:empty?[]:[{topic:'Deploy',stance:'oppose',
        reason:'Deployment prerequisite missing',evidence:[{path:'demo.mjs',line:1}]}],unresolved:[]}));
    }});
    const receipt=JSON.parse(result.results[0].text);
    assert.equal(receipt.state,empty?'partial':'answered');
    assert.equal(result.results[0].state,empty?'incomplete':'answered');
    assert.deepEqual(receipt.recommendations,[]);
    assert.deepEqual(receipt.dissent,[]);
    if(empty){
      assert.equal(result.inputs.length,2);
      assert.deepEqual(receipt.unresolved.map(v=>v.reason),['no_findings','no_findings']);
    } else {
      assert.equal(receipt.objections[0].topic,'Deploy');
      assert.equal(receipt.objections[0].agreement,'both_perspectives');
      assert.ok(receipt.objections[0].views.every(v=>v.reason==='Deployment prerequisite missing'));
    }
  }
});

test('only explicitly selected, approved, project-scoped rapport reaches the model and never enables writes', async t=>{
  const f=fixture(t);
  const records=openDarwinRecords({root:f.root,stateDir:f.stateDir,project:'demo'});
  const row=records.add('rapport',{topic:'QA',preference:'Prefer compiler checks',appliesWhen:'Syntax is the target',
    doesNotApplyWhen:'The target is runtime behavior',source:'Manual synthetic fixture'});
  await assert.rejects(f.run({rapport:row.id,write:false,decide:()=>assert.fail('not approved')}),/人工批准/);
  records.reviewRapport(row.id,row.revision,{decision:'approve',reason:'This is durable'});
  const normal=await f.run({write:false,decide:()=>answer('No implicit preference')});
  assert.equal(normal.inputs[0].approvedPreferenceContext,undefined);
  const explicit=await f.run({rapport:row.id,write:false,decide:(info,i)=>{
    assert.equal(info.approvedPreferenceContext.preference,'Prefer compiler checks');
    assert.equal(info.approvedPreferenceContext.doesNotApplyWhen,'The target is runtime behavior');
    return editScript('2')(info,i);
  }});
  assert.equal(explicit.confirmations.length,0);
  assert.equal(readFileSync(f.file,'utf8'),f.code);
});

test('source CLI routes records, handoff from an exact session, and continuity over isolated project fixtures',async t=>{
  const f=fixture(t);
  const session=await f.run({decide:(info,i)=>i===0?act('read',{path:'demo.mjs'}):answer('Summary')});
  const config=join(f.tmp,'config.json');
  writeFileSync(config,JSON.stringify({projects:{demo:f.root},stateDir:f.stateDir}));
  const cli=(sub,args,input)=>JSON.parse(execFileSync(process.execPath,['bin/darwin.mjs','agent',sub,'--project','demo','--config',config,...args],
    {encoding:'utf8',input:input&&JSON.stringify(input)}));
  const handoff=cli('records',['handoff-session',session.record.id,'--confirm'],{next:'Run tests in follow-up'});
  assert.match(handoff.data.observed[0].finding,/demo.mjs/);
  assert.match(handoff.data.observed[0].source,new RegExp(session.record.turns[0].id));
  assert.equal(cli('records',['export',handoff.id]).next,'Run tests in follow-up');
  const continuity=(operation,...args)=>JSON.parse(execFileSync(process.execPath,['bin/darwin.mjs','agent','continuity',operation,
    '--project','demo','--config',config,...args],{encoding:'utf8'}));
  const goal=continuity('goal-create','--goal','Check exact syntax','--path','demo.mjs');
  assert.equal(continuity('run','--id',goal.id,'--revision','1').state,'verified');
  const draft=continuity('schedule-preview','--when','1 分钟后','--goal','Repeat to confirm','--path','demo.mjs');
  assert.equal(draft.status??draft.state,'draft');
  assert.equal(continuity('tick').due.length,0);
  const linked=continuity('chat-bind','--session',session.record.id,'--goal','Explain this module','--acceptance','User reviews exact explanation');
  assert.equal(linked.session,session.record.id);
  assert.equal(linked.state,'ready');
});

test('live objection uses tracked evidence and an exact human decision, never creating edit authority',async t=>{
  const f=fixture(t), records=openDarwinRecords({root:f.root,stateDir:f.stateDir,project:'demo'});
  for(const choice of ['stop','continue']){
    let confirms=0;
    const result=await f.run({write:false,objection:true,confirmObjection:async item=>{
      confirms++;
      assert.equal(item.evidence.path,'demo.mjs');
      assert.equal(item.evidence.line,1);
      const {recordId,revision,decisionId}=item;
      return {recordId,revision,decisionId,choice,reason:'Local fixture decision'};
    },decide:(info,i)=>{
      assert.ok(info.capabilities.includes('objection'));
      if(i===0)return act('read',{path:'demo.mjs'});
      if(i===1)return act('objection',{evidenceId:info.observations.at(-1).result.evidenceId,
        proposedAction:'Modify demo',risk:'Could change the fixture contract',whatWouldChange:'Approved fixture spec'});
      assert.equal(choice,'continue');
      if(i===2){
        assert.equal(info.observations.at(-1).result.authority,'no-new-permission');
        return act('edit',{path:'demo.mjs',digest:info.observations.find(v=>v.action==='read').result.digest,find:'value = 1',replace:'value = 2'});
      }
      return answer('No write');
    }});
    assert.equal(confirms,1);
    assert.equal(result.confirmations.length,0);
    assert.equal(readFileSync(f.file,'utf8'),f.code);
    assert.equal(records.list('objection').at(-1).status,choice==='continue'?'proceed':'decline');
    assert.equal(result.record.turns[0].state,choice==='continue'?'incomplete':'waiting');
  }
  const dormant=await f.run({write:false,decide:(info,i)=>{
    assert.ok(!info.capabilities.includes('objection'));
    if(i===0)return act('read',{path:'demo.mjs'});
    assert.equal(info.observations[0].result.evidenceId,undefined);
    return answer('No automatic permission');
  }});
  assert.equal(dormant.record.turns[0].state,'answered');
});

test('stale cited objection ends the run before a fresh read or ordinary edit approval', async t=>{
  const f=fixture(t), changed='export const value = 2;\n';
  let objectionPrompts=0;
  const result=await f.run({objection:true,confirmObjection:async()=>{objectionPrompts++;return null;},decide:(info,i)=>{
    if(i===0||i===2)return act('read',{path:'demo.mjs'});
    if(i===1){
      writeFileSync(f.file,changed);
      return act('objection',{evidenceId:info.observations.at(-1).result.evidenceId,proposedAction:'Edit value',
        risk:'A consumer may depend on this value',whatWouldChange:'Confirm the new value'});
    }
    if(i===3)return act('edit',{path:'demo.mjs',digest:info.observations.at(-1).result.digest,find:'value = 2',replace:'value = 3'});
    return answer('done');
  }});
  assert.equal(result.inputs.length,2);
  assert.equal(objectionPrompts,0);
  assert.equal(result.confirmations.length,0);
  assert.equal(readFileSync(f.file,'utf8'),changed);
  assert.equal(result.results[0].state,'waiting');
  assert.match(result.results[0].text,/证据已改变/);
});

test('edit requires the exact tracked parent read in this turn, not a supplied or prior-turn digest',async t=>{
  const f=fixture(t);
  const digest=createHash('sha256').update(f.code).digest('hex');
  const edit=act('edit',{path:'demo.mjs',digest,find:'value = 1',replace:'value = 2'});
  const guessed=await f.run({decide:(_,i)=>i===0?edit:answer('done')});
  assert.equal(guessed.confirmations.length,0);
  assert.equal(guessed.record.turns[0].steps[0].state,'rejected');
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  const prior=await f.run({decide:(_,i)=>i===0?act('read',{path:'demo.mjs'}):answer('saw bytes')});
  const resumed=await f.run({resume:prior.record.id,decide:(_,i)=>i===0?edit:answer('done')});
  assert.equal(resumed.confirmations.length,0);
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  const result=await f.run({resume:prior.record.id,decide:editScript('2')});
  assert.equal(result.confirmations.length,1);
  assert.equal(readFileSync(f.file,'utf8'),'export const value = 2;\n');
  assert.equal(result.record.turns.at(-1).verifiedArtifacts[0].profile,'node-syntax/v1');
});

test('retired rapport leaves neither explicit preference nor derived answer in live/resumed provider payloads',async t=>{
  const f=fixture(t);
  const records=openDarwinRecords({root:f.root,stateDir:f.stateDir,project:'demo'});
  const marker='synthetic-private-rapport-marker-XQ8';
  const row=records.add('rapport',{topic:'QA',preference:marker,appliesWhen:'Test',doesNotApplyWhen:'Deploy',source:'Fixture'});
  records.reviewRapport(row.id,1,{decision:'approve',reason:'test'});
  let retired=false;
  const result=await f.run({rapport:row.id,write:false,prompts:['original user intent','new intent','/quit'],
    decide:(payload,i)=>{
      if(i===0)return answer('Echo of preference: '+marker);
      assert.doesNotMatch(JSON.stringify(payload),new RegExp(marker));
      assert.equal(payload.history[0].prompt,'original user intent');
      return answer('new answer');
    },beforePrompt:i=>{if(i===1){retired=true;records.reviewRapport(row.id,2,{decision:'retire',reason:'withdraw'});}}});
  assert.ok(retired);
  assert.equal(inspectChatReceipt({root:f.root,stateDir:f.stateDir},'demo',result.record.id).lastTurn.answer,'new answer');
  assert.equal(result.record.turns[0].answer,'Echo of preference: '+marker);
  const resumed=await f.run({resume:result.record.id,write:false,decide:payload=>{
    assert.doesNotMatch(JSON.stringify(payload),new RegExp(marker));
    assert.equal(payload.history[0].prompt,'original user intent');
    return answer('new issue');
  }});
  assert.equal(resumed.inputs.length,1);
});

test('revised rapport is not adopted mid-session, even after approval; old answers stay out of freshly selected payload',async t=>{
  const f=fixture(t);
  const records=openDarwinRecords({root:f.root,stateDir:f.stateDir,project:'demo'});
  const old='old-marker-QB8', updated='new-marker-WQ2';
  const pref={topic:'QA',preference:old,appliesWhen:'Test',doesNotApplyWhen:'Deploy',source:'Fixture'};
  const row=records.add('rapport',pref);
  records.reviewRapport(row.id,1,{decision:'approve',reason:'test'});
  const prior=await f.run({rapport:row.id,write:false,prompts:['first','second','/quit'],decide:(payload,i)=>
    answer(i===0?old:'known'),beforePrompt(i){
      if(i===1){
        records.editRapport(row.id,2,{...pref,preference:updated});
        records.reviewRapport(row.id,3,{decision:'approve',reason:'changed'});
      }
    }});
  assert.doesNotMatch(JSON.stringify(prior.inputs[1]),new RegExp(old+'|'+updated));
  const resumed=await f.run({resume:prior.record.id,rapport:row.id,write:false,decide:()=>answer('fresh')});
  assert.equal(resumed.inputs[0].approvedPreferenceContext.preference,updated);
  assert.equal(resumed.inputs[0].approvedPreferenceContext.revision,4);
  assert.doesNotMatch(JSON.stringify(resumed.inputs[0]),new RegExp(old));
});

test('late model reply or edit confirmation cannot cause a write after rapport withdrawal',async t=>{
  for(const when of ['provider','confirmation']){
    const f=fixture(t);
    const records=openDarwinRecords({root:f.root,stateDir:f.stateDir,project:'demo'});
    const row=records.add('rapport',{topic:'QA',preference:'Synthetic marker',appliesWhen:'Test',doesNotApplyWhen:'Deploy',source:'Fixture'});
    records.reviewRapport(row.id,1,{decision:'approve',reason:'test'});
    const withdraw=()=>records.reviewRapport(row.id,2,{decision:'retire',reason:'withdraw'});
    const result=await f.run({rapport:row.id,
      async decide(payload,i){
        if(i===1&&when==='provider'){await Promise.resolve();withdraw();}
        return editScript('2')(payload,i);
      },
      async confirm(){if(when==='confirmation')withdraw();return true;}});
    assert.equal(result.record.turns[0].state,'waiting',when);
    assert.equal(result.confirmations.length,when==='provider'?0:1);
    assert.equal(readFileSync(f.file,'utf8'),f.code);
    assert.equal(result.record.turns[0].steps.some(s=>s.fact?.outcome==='applied'),false);
  }
});

test('untagged legacy history retains only user-authored prompts, not potentially derived model data',async t=>{
  const f=fixture(t);
  const marker='legacy-untracked-echo-12';
  const first=await f.run({write:false,decide:()=>answer(marker)});
  const path=join(f.stateDir,'agent-chat-v1',first.record.id,'session.json');
  const journal=JSON.parse(readFileSync(path,'utf8'));
  delete journal.turns[0].modelContextVersion;
  delete journal.turns[0].rapportContext;
  writeFileSync(path,JSON.stringify(journal));
  const resumed=await f.run({resume:first.record.id,write:false,decide:()=>answer('ok')});
  assert.deepEqual(resumed.inputs[0].history,[{prompt:'fix it',context:'user-prompt-only'}]);
  assert.doesNotMatch(JSON.stringify(resumed.inputs[0]),new RegExp(marker));
});


test('explicit owner JSON assertion verifies actual tracked edited bytes rather than a model success claim',async t=>{
  const f=fixture(t);
  const path='fixture.json', file=join(f.root,path);
  writeFileSync(file,'{"feature":{"a/b":1}}');
  execFileSync('/usr/bin/git',['-C',f.root,'add','--',path]);
  const expectation={assertJson:path,jsonPointer:'/feature/a~1b',jsonEquals:'2'};
  function change(from,to) {return (info,i)=>{
    if(i===0)return act('read',{path});
    if(i===1)return act('edit',{path,digest:info.observations.at(-1).result.digest,find:'"a/b":'+from,replace:'"a/b":'+to});
    return answer('Changed it to 2');
  };}
  const wrong=await f.run({decide:change(1,99),expectation});
  assert.equal(wrong.record.turns[0].state,'incomplete');
  assert.equal(wrong.record.turns[0].acceptance.outcome,'fail');
  assert.equal(JSON.parse(readFileSync(file,'utf8')).feature['a/b'],99);
  assert.deepEqual(wrong.record.turns[0].verifiedArtifacts,[]);
  assert.ok(!wrong.inputs.some(input=>Object.hasOwn(input,'acceptance')));
  const correct=await f.run({decide:change(99,2),expectation});
  const receipt=correct.record.turns[0];
  assert.equal(receipt.state,'answered');
  assert.deepEqual(receipt.acceptance,{profile:'json-scalar/v1',path,pointer:'/feature/a~1b',expected:2,
    digest:createHash('sha256').update(readFileSync(file)).digest('hex'),outcome:'pass'});
  assert.deepEqual(receipt.verifiedArtifacts,[]);
  const status=JSON.parse(execFileSync(process.execPath,['bin/darwin.mjs','agent','chat','--project','demo','--status',correct.record.id,'--config',
    (()=>{const file=join(f.tmp,'assert-config.json');writeFileSync(file,JSON.stringify({stateDir:f.stateDir,projects:{demo:f.root}}));return file;})()],
    {encoding:'utf8'}));
  assert.deepEqual(status.lastTurn.acceptance,receipt.acceptance);
  writeFileSync(join(f.root,'untracked.json'),'{"feature":{"a/b":2}}');
  const untracked=await f.run({decide:()=>answer('done'),expectation:{...expectation,assertJson:'untracked.json'}});
  assert.equal(untracked.record.turns[0].state,'incomplete');
  assert.equal(untracked.record.turns[0].acceptance.outcome,'unknown');
  await assert.rejects(f.run({decide:()=>answer('done'),expectation:{...expectation,jsonEquals:'{}'}}));
});

test('a child launched with rapport cannot replay or produce a new action after withdrawal',async t=>{
  const f=fixture(t);
  const records=openDarwinRecords({root:f.root,stateDir:f.stateDir,project:'demo'});
  const marker='private-child-task-L6';
  const row=records.add('rapport',{topic:'QA',preference:marker,appliesWhen:'Test',doesNotApplyWhen:'Deploy',source:'Fixture'});
  records.reviewRapport(row.id,1,{decision:'approve',reason:'test'});
  let inflight;
  const result=await f.run({rapport:row.id,worker:true,write:false,prompts:['first','new goal','/quit'],
    async decide(payload){
      if(payload.role==='worker'){
        assert.equal(payload.goal,marker);
        return await new Promise(resolve=>{inflight=resolve;});
      }
      if(payload.goal==='first'&&!payload.observations.length)
        return act('worker_create',{task:marker,role:'derived-child'});
      if(payload.goal==='first'){
        records.reviewRapport(row.id,2,{decision:'retire',reason:'withdraw'});
        inflight(act('read',{path:'demo.mjs'}));
        return answer(marker);
      }
      assert.doesNotMatch(JSON.stringify(payload),new RegExp(marker+'|derived-child'));
      return act('worker_list',{});
    }});
  assert.equal(result.record.turns[0].state,'waiting');
  assert.equal(result.record.workers[0].task,marker); // local audit only
  assert.equal(result.record.workers[0].steps.length,0); // late action did not run
  assert.ok(result.inputs.filter(p=>p.goal==='new goal').every(p=>!JSON.stringify(p).includes(marker)));
});


test('objection stops if cited bytes remain but Git tracking is removed, before or during approval',async t=>{
  for(const beforeApproval of [true,false]){
    const f=fixture(t);
    const untrack=()=>execFileSync('/usr/bin/git',['-C',f.root,'rm','--cached','--','demo.mjs']);
    let confirmed=0;
    const result=await f.run({objection:true,confirmObjection:async ({recordId,revision,decisionId})=>{
      confirmed++;
      untrack();
      return {recordId,revision,decisionId,choice:'continue',reason:'Continue if evidence remains valid'};
    },decide:(info,i)=>{
      if(i===0)return act('read',{path:'demo.mjs'});
      if(i===1){
        if(beforeApproval)untrack();
        return act('objection',{evidenceId:info.observations[0].result.evidenceId,
          proposedAction:'Continue checking',risk:'Observed config may be temporary',whatWouldChange:'Verify tracked evidence'});
      }
      return answer('Must not run');
    }});
    assert.equal(result.inputs.length,2);
    assert.equal(confirmed,beforeApproval?0:1);
    assert.equal(result.confirmations.length,0);
    assert.equal(readFileSync(f.file,'utf8'),f.code);
    assert.equal(result.results[0].state,'waiting');
    assert.equal(result.record.turns[0].steps.at(-1).fact.outcome,'objection-unresolved');
  }
});

test('exact handoff continues with live read-only evidence; its model echo stays out of a later resume',async t=>{
  const f=fixture(t);
  const config={root:f.root,stateDir:f.stateDir};
  const records=openDarwinRecords({...config,project:'demo'});
  const marker='handoff-audit-marker-125';
  const item=records.add('handoff',{goal:'Original completed goal',observed:[{source:'old receipt',finding:marker}],
    unknown:['Condition may have changed'],next:'Check current file'});
  const args=['--project','demo','--handoff',item.id];
  const options=parseChatArgs(args);
  assert.throws(()=>parseChatArgs([...args,'--write-worktree']));
  assert.throws(()=>parseChatArgs([...args,'--allow-worker']));
  let calls=0;const prompts=['Check tracked file now','This second goal must not be consumed'];
  const signal=new AbortController().signal;
  const record=await runDarwinChat({config,options,signal,
    io:{progress(){},answer(){},question:async()=>prompts.shift(),confirm:()=>assert.fail('No write approval in handoff')},
    transport:{async decide(payload){
      assert.equal(payload.handoffInput.authority,'handoff-data-only');
      assert.equal(payload.handoffInput.recordId,item.id);
      assert.equal(payload.handoffInput.checkpoint.observed[0].finding,marker);
      assert.deepEqual(payload.history,[]);
      assert.ok(!payload.capabilities.includes('edit'));
      assert.equal(payload.goal,'Check tracked file now');
      const step=[
        act('read',{path:'demo.mjs'}),
        act('edit',{path:'demo.mjs',digest:payload.observations.at(-1)?.result.digest,find:'1',replace:'2'}),
        answer('Declined an edit; '+marker),
      ][calls++];
      return JSON.stringify(step);
    }}});
  assert.equal(calls,3);
  assert.equal(record.turns.length,1);
  assert.equal(record.turns[0].handoffRecordId,item.id);
  assert.equal(record.turns[0].steps[1].state,'rejected');
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  const resumed=await f.run({resume:record.id,write:false,decide:()=>answer('New answer')});
  assert.doesNotMatch(JSON.stringify(resumed.inputs[0]),new RegExp(marker));
  assert.equal(resumed.inputs[0].history[0].prompt,'Check tracked file now');
  await assert.rejects(runDarwinChat({config,options:{...options,project:'other'},signal,io:{},transport:{}}),/未找到记录/);
});

test('interrupting a turn keeps its session open and never dispatches a second decision',async t=>{
  const f=fixture(t), prompts=['stop this turn','keep chatting','/quit'], answers=[];
  let controller, calls=0;
  const sessionSignal=new AbortController().signal;
  const record=await runDarwinChat({config:{root:f.root,stateDir:f.stateDir},options:{project:'demo'},
    signal:sessionSignal,
    transport:{decide:async(input,signal)=>{
      calls++;
      if(input.goal==='stop this turn'){
        controller.abort('turn_interrupt');
        signal.throwIfAborted();
      }
      return JSON.stringify(answer('same session response'));
    }},
    io:{turnController:value=>{controller=value;},question:async()=>prompts.shift(),progress(){},answer:(...args)=>answers.push(args)},
  });
  assert.equal(sessionSignal.aborted,false);
  assert.equal(controller,null);
  assert.equal(calls,2);
  assert.deepEqual(record.turns.map(turn=>turn.state),['cancelled','answered']);
  assert.deepEqual(record.turns[0].steps,[]);
  assert.equal(answers[1][0],'same session response');
});

test('lowered Chat only does not send earlier project data or execute a proposed read',async t=>{
  const f=fixture(t), prompts=['read once','chat now','/quit'], payloads=[];
  let permission='Read only';
  const record=await runDarwinChat({config:{root:f.root,stateDir:f.stateDir},options:{project:'demo'},
    signal:new AbortController().signal,
    transport:{decide:async input=>{
      payloads.push(input);
      if(!input.observations.length)return JSON.stringify(act('read',{path:'demo.mjs'}));
      return JSON.stringify(answer(input.goal==='read once'?'Previous content: '+f.code:'Analysis stopped when read was denied'));
    }},
    io:{permission:()=>permission,question:async()=>{const next=prompts.shift();if(next==='chat now')permission='Chat only';return next;},progress(){},answer(){}},
  });
  assert.match(JSON.stringify(payloads[1]),/export const/);
  assert.deepEqual(payloads[2].capabilities,['ask','finish']);
  assert.doesNotMatch(JSON.stringify(payloads.slice(2)),/export const|demo\.mjs/);
  assert.equal(record.turns[1].steps[0].state,'rejected');
});

test('Manual and Plan enforce exact project edit permission on an ordinary Git checkout',async t=>{
  const f=fixture(t), root=join(f.tmp,'original'), file=join(root,'demo.mjs');
  const invoke=async(mode,approve)=>{
    let i=0,prompts=['set value safely','/quit'], confirmations=0;
    const result=await runDarwinChat({config:{root,stateDir:f.stateDir},options:{project:'ordinary'},
      signal:new AbortController().signal,transport:{decide:async input=>JSON.stringify(editScript('2')(input,i++))},
      io:{permission:()=>mode,question:async()=>prompts.shift(),progress(){},answer(){},confirm:async()=>{confirmations++;return approve;}}});
    return {result,confirmations};
  };
  assert.equal((await invoke('Plan',true)).confirmations,0);
  assert.equal(readFileSync(file,'utf8'),f.code);
  assert.equal((await invoke('Manual',false)).confirmations,1);
  assert.equal(readFileSync(file,'utf8'),f.code);
  assert.equal((await invoke('Manual',true)).confirmations,1);
  assert.match(readFileSync(file,'utf8'),/value = 2/);
});

test('Accept edits bypasses only individual confirmation for pristine ordinary files and falls back for dirty bytes',async t=>{
  const f=fixture(t), root=join(f.tmp,'original'), file=join(root,'demo.mjs');
  async function invoke(granted) {
    let i=0, prompts=['set value safely','/quit'], confirmations=0;
    await runDarwinChat({config:{root,stateDir:f.stateDir},options:{project:'ordinary'},
      signal:new AbortController().signal,transport:{decide:async input=>JSON.stringify(editScript('2')(input,i++))},
      io:{permission:()=> 'Accept edits',acceptEdits:()=>granted,question:async()=>prompts.shift(),progress(){},answer(){},confirm:async()=>{confirmations++;return false;}}});
    return confirmations;
  }
  assert.equal(await invoke(false),0);
  assert.equal(readFileSync(file,'utf8'),f.code);
  writeFileSync(file,'// local edit\n'+f.code);
  assert.equal(await invoke(true),1);
  assert.match(readFileSync(file,'utf8'),/local edit[\s\S]*value = 1/);
  writeFileSync(file,f.code);
  assert.equal(await invoke(true),0);
  assert.match(readFileSync(file,'utf8'),/value = 2/);
});

test('automatic edits refuse mode changes and filesystem attributes hidden from ls',async t=>{
  const f=fixture(t), root=join(f.tmp,'original'), file=join(root,'demo.mjs');
  const digest=createHash('sha256').update(f.code).digest('hex');
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args]);
  async function verifyManualRefuses() {
    let asks=0,i=0,prompts=['set value','/quit'];
    const record=await runDarwinChat({config:{root,stateDir:f.stateDir},options:{project:'ordinary'},
      signal:new AbortController().signal,transport:{decide:async input=>JSON.stringify(editScript('2')(input,i++))},
      io:{permission:()=> 'Manual',question:async()=>prompts.shift(),progress(){},answer(){},confirm:async()=>{asks++;return true;}}});
    assert.equal(asks,0);
    assert.equal(record.turns[0].steps[1].state,'rejected');
    assert.equal(readFileSync(file,'utf8'),f.code);
  }
  if(process.platform==='linux'&&existsSync('/usr/bin/python3')){
    execFileSync('/usr/bin/python3',['-I','-c',
      'import os,sys; os.setxattr(sys.argv[1], "user.darwin_fixture", b"unseen")',file]);
    assert.equal(eligibleForAutomaticEdit(root,'demo.mjs',digest),false);
    await verifyManualRefuses();
    execFileSync('/usr/bin/python3',['-I','-c','import os,sys; os.removexattr(sys.argv[1], "user.darwin_fixture")',file]);
  }else if(process.platform==='darwin'){
    execFileSync('/usr/bin/xattr',['-w','com.darwin.fixture','unseen',file]);
    assert.equal(eligibleForAutomaticEdit(root,'demo.mjs',digest),false);
    await verifyManualRefuses();
    execFileSync('/usr/bin/xattr',['-d','com.darwin.fixture',file]);
  }
  chmodSync(file,0o755);git('add','demo.mjs');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','executable');
  chmodSync(file,0o644);
  assert.equal(eligibleForAutomaticEdit(root,'demo.mjs',digest),false);
});


test('interactive atomic edit refuses a staged attribute mismatch before replacing existing bytes',async t=>{
  const f=fixture(t);
  if(process.platform!=='darwin'&&(process.platform!=='linux'||!existsSync('/usr/bin/python3')))return t.skip('attribute probe unavailable');
  const digest=createHash('sha256').update(f.code).digest('hex');
  await assert.rejects(useProjectTool(f.root,'edit',{path:'demo.mjs',digest,find:'value = 1',replace:'value = 2'},
    {signal:new AbortController().signal,allowWrite:true,preserveOrdinaryMetadata:true,confirm:async()=>true,beforeWrite(){},
      beforeCommit(){
        const staged=join(f.root,readdirSync(f.root).find(path=>path.startsWith('.darwin-edit-')));
        if(process.platform==='darwin')execFileSync('/usr/bin/xattr',['-w','com.darwin.fixture','mismatch',staged]);
        else execFileSync('/usr/bin/python3',['-I','-c','import os,sys; os.setxattr(sys.argv[1], "user.darwin_fixture", b"mismatch")',staged]);
      }}),/Staged file does not preserve/);
  assert.equal(readFileSync(f.file,'utf8'),f.code);
  assert.ok(!readdirSync(f.root).some(path=>path.startsWith('.darwin-edit-')));
});
