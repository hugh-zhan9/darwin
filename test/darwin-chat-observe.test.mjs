import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,appendFileSync,readdirSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createChatDiagnosticLog,readChatRunEvents,runChatObserveCli} from '../src/darwin-chat-log.mjs';

function fixture(t,opts={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'darwin-observe-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const directory=join(root,'logs'),clock=()=>1_800_000_000_000;
  const log=createChatDiagnosticLog({directory,clock,onWarning:()=>{},...opts});
  const read=extra=>readChatRunEvents({directory,runId:log.runId,...extra});
  return {directory,log,read};
}
test('same-timestamp events page in append order and cursors survive close rename without repeats',t=>{
  const {log,read}=fixture(t);
  log.event('turn-start');log.event('model-start');log.event('model-retry');log.event('model-end',{outcome:'answered',prompt:'sensitive'});
  const first=read({limit:2});
  assert.equal(first.state,'recorded');assert.equal(first.more,true);
  assert.deepEqual(first.events.map(x=>x.event),['turn-start','model-start']);
  log.event('cli-exit',{outcome:'ok'});log.close();
  const second=read({after:first.cursor,limit:2});
  assert.equal(second.state,'exited');assert.equal(second.more,true);
  assert.deepEqual(second.events.map(x=>x.event),['model-retry','model-end']);
  assert.doesNotMatch(JSON.stringify(second),/sensitive/);
  const last=read({after:second.cursor});
  assert.deepEqual(last.events.map(x=>x.event),['cli-exit']);
  assert.deepEqual(read({after:last.cursor}).events,[]);
  assert.throws(()=>read({after:first.cursor.replace(log.runId,randomUUID())}),/Invalid Darwin run/);
  assert.throws(()=>read({after:log.runId+':0:1'}),/event boundary/);
});

test('retention gaps are explicit; a closed stream does not prove clean exit',t=>{
  const {log,read}=fixture(t,{maxBytes:512});
  log.event('cli-start');
  const first=read();
  for(let i=0;i<50;i++)log.event('model-end',{durationMs:i});
  log.close();
  assert.deepEqual(read({after:first.cursor}),{runId:log.runId,state:'cursor-expired',cursor:first.cursor,gap:true,events:[]});
  const recent=read();
  assert.equal(recent.gap,true);
  assert.equal(recent.state,'closed-without-exit');
  assert.equal(recent.events.at(-1).durationMs,49);
});

test('follower sees only appended events, ignores partial records and exits on abort',async t=>{
  const {directory,log}=fixture(t);
  log.event('cli-start');
  const abort=new AbortController(), pages=[];
  const running=runChatObserveCli(['--run',log.runId,'--follow'],{directory,signal:abort.signal,write:line=>{
    const page=JSON.parse(line);pages.push(page);
    if(pages.length===1)log.event('turn-start');
    else abort.abort();
  }});
  await running;
  assert.deepEqual(pages.map(p=>p.events.map(r=>r.event)),[['cli-start'],['turn-start']]);
  const [name]=readdirSync(directory);
  appendFileSync(join(directory,name),'{"invalid":"partial"');
  const next=[];
  await runChatObserveCli(['--run',log.runId,'--after',pages.at(-1).cursor],{directory,write:x=>next.push(JSON.parse(x))});
  assert.deepEqual(next[0].events,[]);
  assert.equal(next[0].cursor,pages.at(-1).cursor);
  assert.equal(next[0].state,'recorded');
  log.close();
  await assert.rejects(runChatObserveCli(['--after','anything','--run']),/Missing/);
});
