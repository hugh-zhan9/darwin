import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { openDarwinRecords } from '../src/darwin-records.mjs';
import { runDarwinRecordsCli } from '../src/darwin-records-cli.mjs';

function fixture(t) {
  const base=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'darwin-records-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const stateDir=join(base,'state'),root=join(base,'project');
  fs.mkdirSync(stateDir,{mode:0o700}); fs.mkdirSync(root);
  const config={stateDir,root,project:'example'};
  return {base,config,records:openDarwinRecords(config)};
}
const baseline={source:'readme@one',finding:'Only one environment exists'};
const newEvidence={source:'run:two',finding:'A second environment consistently deploys a different commit'};
const history={title:'Deploy identity',alternative:'Track deploy revision',rationale:'One environment is manually verifiable',
  premise:'Only one environment',reopenWhen:'Two environments disagree',baseline};
const preference={topic:'Acceptance depth',preference:'Require only compilation',appliesWhen:'Exploratory slice',
  doesNotApplyWhen:'Production release',source:'Owner review'};
const handoff={goal:'Confirm deployed commit',observed:[baseline],unknown:['Deployment receipt missing'],next:'Check deployment log'};
const change={changedPremise:'Two environments',whyCriterionMet:'Independent reports disagree',evidence:newEvidence};

test('history cannot reopen without changed premise and distinct new evidence; retains original rationale',t=>{
  const {config,records}=fixture(t);
  assert.deepEqual(records.list(),[]);
  assert.equal(fs.existsSync(join(config.stateDir,'agent-records-v1')),false);
  const row=records.add('history',history);
  assert.equal(row.status,'shelved');
  assert.throws(()=>records.reopenHistory(row.id,1,{...change,changedPremise:history.premise}));
  assert.throws(()=>records.reopenHistory(row.id,1,{...change,evidence:baseline}));
  assert.equal(records.get(row.id).revision,1);
  const updated=records.reopenHistory(row.id,1,change);
  assert.deepEqual(updated.data,history);
  assert.deepEqual(updated.updates[0].evidence,newEvidence);
  assert.equal(updated.status,'reopened');
  assert.throws(()=>records.reopenHistory(row.id,1,change),{code:'stale_revision'});
  assert.throws(()=>records.reopenHistory(row.id,2,change),{code:'invalid_transition'});
  assert.deepEqual(openDarwinRecords(config).get(row.id),updated);
});

test('rapport is provisional by default; exact approval, edit invalidates approval, retirement',t=>{
  const {records}=fixture(t);
  assert.throws(()=>records.add('rapport',{...preference,permissions:['publish']}));
  const row=records.add('rapport',preference);
  assert.equal(row.status,'provisional');
  assert.throws(()=>records.reviewRapport(row.id,2,{decision:'approve',reason:'agree'}),{code:'stale_revision'});
  const approved=records.reviewRapport(row.id,1,{decision:'approve',reason:'owner reviewed'});
  assert.equal(approved.status,'approved');
  assert.equal(Object.hasOwn(approved,'grants'),false);
  const edited=records.editRapport(row.id,2,{...preference,preference:'Use smoke test'});
  assert.equal(edited.status,'provisional');
  assert.equal(edited.updates[1].prior.preference,preference.preference);
  assert.equal(records.reviewRapport(row.id,3,{decision:'retire',reason:'no longer useful'}).status,'retired');
  assert.throws(()=>records.editRapport(row.id,4,preference),{code:'invalid_transition'});
});

test('handoff export gives only portable facts, unknowns and next step',t=>{
  const {records}=fixture(t);
  const row=records.add('handoff',handoff);
  assert.deepEqual(records.exportHandoff(row.id),{format:'darwin-handoff/v1',...handoff});
  assert.throws(()=>records.add('handoff',{...handoff,observed:[],unknown:[]}));
  assert.throws(()=>records.exportHandoff(records.add('history',history).id));
});

test('objection requires exact pending decision/revision; handling does not issue permission or run actions',t=>{
  const {records}=fixture(t), decisionId=randomUUID();
  const input={decisionId,proposedAction:'Enable redistribution',risk:'Evidence is an unverified rights claim',
    whatWouldChange:'Written project owner approval and license verification',evidence:baseline};
  const row=records.add('objection',input);
  assert.equal(row.status,'pending');
  assert.throws(()=>records.add('objection',input),{code:'duplicate_record'});
  assert.throws(()=>records.resolveObjection(row.id,1,{decisionId:randomUUID(),disposition:'proceed',reason:'not same'}),{code:'decision_mismatch'});
  assert.throws(()=>records.resolveObjection(row.id,1,{decisionId,disposition:'proceed',reason:'agree',permission:'publish'}));
  const resolved=records.resolveObjection(row.id,1,{decisionId,disposition:'decline',reason:'Hold plan at this decision'});
  assert.equal(resolved.status,'decline');
  assert.equal(Object.hasOwn(resolved,'permissions'),false);
  assert.throws(()=>records.resolveObjection(row.id,2,{decisionId,disposition:'proceed',reason:'again'}),{code:'invalid_transition'});
});

test('private storage separates configured identity; cannot follow replacement or unsafe data',t=>{
  const {base,config,records}=fixture(t);
  const row=records.add('history',history);
  assert.deepEqual(openDarwinRecords({...config,project:'other'}).list(),[]);
  const other=join(base,'other-root');fs.mkdirSync(other);
  assert.deepEqual(openDarwinRecords({...config,root:other}).list(),[]);
  const parent=join(config.stateDir,'agent-records-v1'),dir=join(parent,fs.readdirSync(parent)[0]);
  const data=join(dir,'records.json'),lock=join(dir,'writer.lock');
  fs.mkdirSync(lock);
  assert.equal(records.get(row.id).id,row.id);
  assert.throws(()=>records.add('history',history),{code:'record_busy'});
  fs.rmdirSync(lock);
  fs.chmodSync(data,0o644);
  assert.throws(()=>records.list(),{code:'unsafe_store'});
  fs.chmodSync(data,0o600);
  fs.renameSync(data,join(dir,'other'));
  fs.symlinkSync(join(dir,'other'),data);
  assert.throws(()=>records.list(),{code:'ELOOP'});
  fs.renameSync(config.root,join(base,'former'));
  fs.mkdirSync(config.root);
  assert.throws(()=>records.list(),{code:'project_changed'});
});

test('CLI can list/inspect/export without mutation and requires explicit confirmation for JSON write',async t=>{
  const {config,records}=fixture(t),out=[];
  const options={loadConfig:(name,project)=>{assert.equal(name,'local.json');assert.equal(project,config.project);return config;},
    output:line=>out.push(JSON.parse(line))};
  const args=['--project',config.project,'--config','local.json'];
  await assert.rejects(runDarwinRecordsCli([...args,'add','handoff'],{...options,input:Readable.from([JSON.stringify(handoff)])}));
  assert.deepEqual(records.list(),[]);
  const row=await runDarwinRecordsCli([...args,'add','handoff','--confirm'],{...options,input:Readable.from([JSON.stringify(handoff)])});
  await runDarwinRecordsCli([...args,'export',row.id],options);
  assert.deepEqual(out.at(-1),{format:'darwin-handoff/v1',...handoff});
  await assert.rejects(runDarwinRecordsCli([...args,'list','--confirm'],options));
  await assert.rejects(runDarwinRecordsCli([...args,'add','handoff','--confirm'],
    {...options,input:Readable.from([Buffer.alloc(17*1024)])}),/超过/);
  assert.equal(records.list().length,1);
});

test('离席 preserves exact artifact evidence and actionable unknowns when the latest actual receipt uses long Chinese text',async t=>{
  const {config,records}=fixture(t);
  const id=randomUUID(),turn=randomUUID();
  const evidence=[
    {action:'edit',state:'unknown',fact:{path:'uncertain.mjs',outcome:'unconfirmed'}},
    {action:'check',state:'observed',fact:{path:'ok.mjs',outcome:'pass'}},
  ];
  const args=['--project',config.project,'handoff-session',id,'--confirm'];
  const options={loadConfig:()=>config,inspectSession:(_loaded,_project,session)=>{
    assert.equal(session,id);
    return {id,writerPresent:false,lastTurn:{id:turn,state:'unknown',prompt:'甲'.repeat(900),evidence,
      verifiedArtifacts:[{path:'ok.mjs',digest:'c'.repeat(64),profile:'node-syntax/v1'}]}};
  },output:()=>{},input:Readable.from([JSON.stringify({next:'核对未确认的写入'})])};
  const row=await runDarwinRecordsCli(args,options);
  const exported=records.exportHandoff(row.id);
  assert.ok(Buffer.byteLength(exported.goal)<=600);
  assert.match(exported.observed[0].source,new RegExp(turn));
  assert.match(exported.observed[0].finding,/ok.mjs.*c{64}/);
  assert.ok(exported.unknown.some(v=>v.includes('uncertain.mjs')));
  assert.equal(exported.next,'核对未确认的写入');
});
