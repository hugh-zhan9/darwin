import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { ContinuityStore } from '../src/darwin-continuity.mjs';

const bin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
test('headless supervisor entrypoint checks authorized work once, stops on SIGTERM and never reclaims unknown work', {timeout:15_000}, async t=>{
  const top=realpathSync(mkdtempSync(join(tmpdir(),'darwin-serve-test-')));
  const root=join(top,'repo'), stateDir=join(top,'state'), config=join(top,'config.json');
  t.after(()=>rmSync(top,{recursive:true,force:true}));
  mkdirSync(root);mkdirSync(stateDir,{mode:0o700});
  const script='probe.mjs';
  writeFileSync(join(root,script),'throw new Error("This must never run");\n');
  execFileSync('/usr/bin/git',['-C',root,'init','-q']);
  execFileSync('/usr/bin/git',['-C',root,'add',script]);
  writeFileSync(config,JSON.stringify({stateDir,projects:{demo:root}}),{mode:0o600});

  let time=Date.now()-120_000;
  const store=new ContinuityStore({root,stateDir,project:'demo',clock:()=>time});
  const scheduled=(goal,confirm=true)=>{
    const s=store.previewSchedule({phrase:'1 分钟后',goal,path:script,notify:'always'});
    if(confirm)store.confirmSchedule(s.id,s.revision);
    return s;
  };
  const eligible=scheduled('authorized ready'),
    interrupted=scheduled('already claimed'),
    inactive=scheduled('draft must not run',false);
  time+=60_000;
  const pending=store.tick();
  const eligibleId=pending.find(p=>p.scheduleId===eligible.id).id;
  const interruptedId=pending.find(p=>p.scheduleId===interrupted.id).id;
  const claim=store.claim(interruptedId,1);

  async function boot({expectNotice}) {
    const child=spawn(process.execPath,[bin,'agent','continuity','serve','--project','demo','--config',config],
      {stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:top}});
    const events=[];
    let stderr='';
    const lines=createInterface({input:child.stdout});
    child.stderr.on('data',part=>{stderr+=part;});
    const watchdog=setTimeout(()=>child.kill('SIGKILL'),5000);
    try {
      lines.on('line',line=>{
        const event=JSON.parse(line);events.push(event);
        if(expectNotice&&event.event==='notice')child.kill('SIGTERM');
        if(!expectNotice&&event.event==='ready')setTimeout(()=>child.kill('SIGTERM'),300).unref();
      });
      const [status,signal]=await once(child,'close');
      assert.equal(status,0,stderr);
      assert.equal(signal,null);
      assert.equal(events[0]?.event,'ready');
      assert.deepEqual(events.at(-1),{event:'stopped',project:'demo',signal:'SIGTERM'});
      return events.filter(e=>e.event==='notice');
    } finally {
      clearTimeout(watchdog);lines.close();
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    }
  }
  const [notice]=await boot({expectNotice:true});
  assert.equal(notice.goalId,eligibleId);
  assert.equal(notice.state,'verified');
  assert.deepEqual(await boot({expectNotice:false}),[]);
  assert.equal(store.goal(eligibleId).attempts.length,1);
  assert.equal(store.goal(interruptedId).attempts[0].id,claim.attempt.id);
  assert.equal(store.goal(interruptedId).attempts.length,1);
  assert.equal(store.goal(interruptedId).state,'running');
  assert.equal(store.notices().filter(n=>n.goalId===eligibleId).length,1);
  assert.ok(!store.goals().some(g=>g.schedule?.id===inactive.id));
});
