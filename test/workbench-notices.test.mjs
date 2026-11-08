import test from 'node:test';
import assert from 'node:assert/strict';
import {workbenchFixture} from './fixtures/workbench.mjs';
async function settle(f){await Promise.resolve();await f.w.idle();}
async function fixture(t){const f=workbenchFixture(t),cards=[],send=f.gateway.messenger.card;f.gateway.messenger.card=async(target,card,valid)=>{if(!valid||valid())cards.push({target,card});return send(target,card,valid);};let d=await f.start();d=await f.finish(d.id);d=await f.finish(d.id);return{...f,d,cards};}

test('delivery opt-in notifies the owner, ignores progress and notifies distinct native questions',async t=>{
 const f=await fixture(t);f.w.update(f.d.id,{notifyFeishu:true,state:'waiting',nativeQuestion:{token:'question-one',questions:[{id:'q',question:'请选择范围'}]}});await settle(f);assert.equal(f.cards.length,1);assert.equal(f.cards[0].target.actorId??f.cards[0].target.receiveId??f.cards[0].target.chatId,'owner');assert.match(JSON.stringify(f.cards[0].card),/请选择范围/);
 f.w.update(f.d.id,{summary:'普通进度更新'});await settle(f);assert.equal(f.cards.length,1);
 f.w.update(f.d.id,{nativeQuestion:{token:'question-two',questions:[{id:'q2',question:'请确认下一项'}]}});await settle(f);assert.equal(f.cards.length,2);
});
test('manual release and automatic release problems both notify, active automated progress does not',async t=>{
 const f=await fixture(t);f.w.update(f.d.id,{notifyFeishu:true,stage:'release',state:'verified',autoRelease:{enabled:true,status:'release_running'}});await settle(f);assert.equal(f.cards.length,0);
 f.w.update(f.d.id,{autoRelease:{enabled:true,status:'needs_inspection',releaseId:'original',error:'原发布结果未知'}});await settle(f);assert.equal(f.cards.length,1);assert.match(JSON.stringify(f.cards[0].card),/原发布结果未知/);
 f.w.update(f.d.id,{autoRelease:{enabled:false,status:'off'}});await settle(f);assert.equal(f.cards.length,2);
});

test('turning a task reminder off overrides project defaults and stale toggles are rejected',async t=>{
 const f=await fixture(t),p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,notifyFeishu:true});f.w.setNotifications(f.d.id,f.w.row(f.d.id).revision,false);await settle(f);assert.equal(f.cards.length,0);const revision=f.w.row(f.d.id).revision;f.w.setNotifications(f.d.id,revision,true);await settle(f);assert.equal(f.cards.length,1);assert.throws(()=>f.w.setNotifications(f.d.id,revision,false),/已更新/);
});
test('platform approval changes notify once per actionable state and normal release progress does not repeat',async t=>{
 const f=await fixture(t);f.w.update(f.d.id,{notifyFeishu:true,state:'verified',stage:'release',autoRelease:{enabled:true,status:'release_running'}});
 const row=f.w.db.create('release',{kind:'deploy',deliveryId:f.d.id,state:'approval_required',steps:[{state:'approval_required',approval:{canExecute:false}}]});f.w.changed(f.d.id);await settle(f);assert.equal(f.cards.length,1);
 f.w.releases.change(row.id,{error:'progress only'});await settle(f);assert.equal(f.cards.length,1);
 f.w.releases.change(row.id,{steps:[{state:'approval_required',approval:{canExecute:true}}]});await settle(f);assert.equal(f.cards.length,2);
});
test('published and completed are labelled distinctly in owner reminders',async t=>{
 const f=await fixture(t);f.w.update(f.d.id,{notifyFeishu:true,stage:'release',state:'published'});await settle(f);assert.equal(f.cards.length,1);assert.match(JSON.stringify(f.cards[0].card),/后续业务验收/);f.w.update(f.d.id,{state:'completed',summary:'目标环境交付完成'});await settle(f);assert.equal(f.cards.length,2);
});
test('disabling reminders before the ready gate prevents an already queued notification',async t=>{
 const f=await fixture(t);let ready;f.gateway.ready=new Promise(r=>{ready=r;});f.w.update(f.d.id,{notifyFeishu:true,state:'blocked',error:'需要确认'});await Promise.resolve();f.w.setNotifications(f.d.id,f.w.row(f.d.id).revision,false);ready();await settle(f);assert.equal(f.cards.length,0);assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM wb_notices WHERE state='delivered'").get().n,0);f.w.setNotifications(f.d.id,f.w.row(f.d.id).revision,true);await settle(f);assert.equal(f.cards.length,1);
});

test('uncertain sends remain deduplicated even if task reminders are explicitly toggled',async t=>{
 const f=await fixture(t);let sends=0;f.gateway.messenger.card=async()=>{sends++;throw Error('transport outcome unknown');};f.w.update(f.d.id,{notifyFeishu:true,state:'blocked',error:'需要核实'});await settle(f);assert.equal(sends,1);assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM wb_notices WHERE state='unknown'").get().n,1);
 f.w.setNotifications(f.d.id,f.w.row(f.d.id).revision,false);await settle(f);f.w.setNotifications(f.d.id,f.w.row(f.d.id).revision,true);await settle(f);assert.equal(sends,1);
});
