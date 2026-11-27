import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDarwinRecords} from '../src/darwin-records.mjs';
import {createDarwinObjectionAction} from '../src/darwin-objection-action.mjs';

const digest='a'.repeat(64);
const fact={path:'sample.mjs',digest,profile:'node-syntax/v1',outcome:'fail',line:4};
function setup(t) {
  const base=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'darwin-objection-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const stateDir=join(base,'state'),root=join(base,'root');
  fs.mkdirSync(stateDir,{mode:0o700});fs.mkdirSync(root);
  const config={stateDir,root,project:'demo'};
  const records=openDarwinRecords(config);
  const abort=new AbortController();
  let current=digest, answer, request;
  const options={records,sessionId:'s1',turnId:'t1',signal:abort.signal,currentDigest:()=>current,
    confirm:row=>{request=row;assert.equal(records.get(row.recordId).status,'pending');return new Promise(resolve=>{answer=resolve;});}};
  const tool=createDarwinObjectionAction(options);
  const proposal={evidenceId:tool.observe('check',{fact}),proposedAction:'Proceed with release',risk:'Syntax failure',whatWouldChange:'Syntax passes'};
  return {tool,proposal,config,records,options,abort,change:()=>{current='b'.repeat(64);},
    reply:(choice,patch)=>{const {recordId,revision,decisionId}=request;answer({recordId,revision,decisionId,choice,reason:'operator choice',...patch});}};
}
test('requires observed evidence; one exact human decision unlocks the turn, never grants a write', async t=>{
  const {tool,proposal,config,reply,options}=setup(t);
  await assert.rejects(tool.propose({...proposal,evidenceId:'invented'}),{code:'objection_evidence_unavailable'});
  const other=createDarwinObjectionAction({...options,turnId:'t2'});
  await assert.rejects(other.propose(proposal),{code:'objection_evidence_unavailable'});
  const pending=tool.propose(proposal);
  assert.throws(tool.assertCanContinue,{code:'objection_gate_closed'});
  await assert.rejects(tool.propose(proposal),{code:'objection_gate_closed'});
  reply('continue');
  const {recordId}=await pending;
  assert.doesNotThrow(tool.assertCanContinue);
  await assert.rejects(tool.propose(proposal),{code:'objection_already_used'});
  const row=openDarwinRecords(config).get(recordId);
  assert.equal(row.status,'proceed');
  assert.equal(row.updates[0].reason,'operator choice');
  assert.match(row.data.evidence.source,/"sessionId":"s1","turnId":"t1"/);
});
test('stop leaves the current turn vetoed and durably records decline',async t=>{
  const {tool,proposal,records,reply}=setup(t);
  const p=tool.propose(proposal);reply('stop');
  assert.deepEqual(await p,{outcome:'stop',recordId:records.list()[0].id});
  assert.equal(records.list()[0].status,'decline');
  assert.throws(tool.assertCanContinue,{code:'objection_gate_closed'});
});
test('wrong revision, changed evidence, or model text cannot continue',async t=>{
  for(const variant of ['revision','digest','text','abort']) {
    const {tool,proposal,records,reply,change,abort}=setup(t);
    const p=tool.propose(proposal);
    if(variant==='digest')change();
    if(variant==='abort')abort.abort();
    reply('continue',variant==='revision'?{revision:2}:variant==='text'?{choice:'yes'}:undefined);
    await assert.rejects(p);
    assert.throws(tool.assertCanContinue);
    assert.equal(records.list()[0].status,'pending');
  }
});
