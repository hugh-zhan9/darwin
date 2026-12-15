import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { parse } from '../bin/darwin.mjs';

test('workbench CLI accepts only explicit UI flags and a bounded delivery ID',()=>{
 const id='01950000-0000-7000-8000-000000000001';assert.equal(parse(['ui']).command,'ui');assert.equal(parse(['ui','--url','--delivery',id]).deliveryId,id);
 for(const args of [['ui','--host','evil'],['ui','--delivery','../../outside'],['ui','--url','--url']])assert.throws(()=>parse(args));
});

test('native desktop navigation stays within the paired loopback origin', {skip:process.platform!=='darwin'},t=>{
 const dir=mkdtempSync('/tmp/god-desktop-policy-');t.after(()=>rmSync(dir,{recursive:true,force:true}));const bin=join(dir,'desktop');const built=spawnSync('/usr/bin/clang',['-fobjc-arc','-fmodules','-O2','-Wall','-Wextra','-Werror','-framework','Cocoa','-framework','WebKit','-framework','UserNotifications',resolve('packages/god-desktop/main.m'),'-o',bin],{encoding:'utf8',timeout:60000});assert.equal(built.status,0,built.stderr);const origin='http://127.0.0.1:1234/';
 assert.equal(spawnSync(bin,['--check-url',origin,origin+'?delivery=owned']).status,0);
 for(const target of ['https://example.com','http://127.0.0.1:1235/','file:///etc/passwd','javascript:alert(1)','http://localhost:1234/','http://user:secret@127.0.0.1:1234/'])assert.notEqual(spawnSync(bin,['--check-url',origin,target]).status,0,target);
});

test('workbench UI builds with the desktop reconnect bridge', async t => {
  const { buildUI } = await import('../scripts/build-ui.mjs');
  const dir = mkdtempSync('/tmp/god-workbench-ui-');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  await buildUI(dir);
  const bundle = readFileSync(join(dir, 'app.js'), 'utf8');
  assert.match(bundle, /\bgodWorkbench\b/);
  assert.match(bundle, /\bkind:\s*["']reconnect["']/);
});

test('Feishu desktop link uses only the delivery identity, never a local pairing credential',async()=>{
 const {openDesktop}=await import('../packages/god-feishu/workbench.mjs');const calls=[],id='01950000-0000-7000-8000-000000000001';await openDesktop(id,async(...args)=>calls.push(args));assert.equal(calls[0][0],'/usr/bin/open');assert.equal(calls[0][1][0],'darwin://workbench?delivery='+id);await assert.rejects(openDesktop('https://evil',async()=>{}));
});

test('Feishu workbench preserves ordinary bindings and refuses group access',async t=>{
 const {managementFixture}=await import('./fixtures/management.mjs');const f=managementFixture(t),session=await f.add();f.store.bind('dm',session.id);
 await f.input('/workbench');assert.match(JSON.stringify(f.card().card),/研发工作台/);assert.equal(f.store.binding('dm'),session.id);assert.equal(f.calls.some(c=>c.method==='start'),false);
 await assert.rejects(f.gateway.management.command(f.groupScope.target,'/workbench',{senderId:'owner',chatType:'group'}));
});

test('opt-in workflow notices are deduplicated without changing the business revision',async t=>{
 const {workbenchFixture}=await import('./fixtures/workbench.mjs');const f=workbenchFixture(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,notifyFeishu:true});let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);await f.w.idle();const before=f.w.row(d.id).revision;
 assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM wb_notices').get().n,1);assert.equal(f.w.row(d.id).revision,before);
 await f.gateway.workbenchNotices.notify(d.id);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM wb_notices').get().n,1);assert.equal(f.w.row(d.id).revision,before);
});
