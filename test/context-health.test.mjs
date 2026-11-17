import test from 'node:test';
import assert from 'node:assert/strict';
import {ClaudeAgent} from '../src/agents/claude.ts';
import {PiAgent} from '../src/agents/pi.mjs';
import {ContextObservations} from '../src/agents/context-health.mjs';
const identity=()=>({kind:'sdk',executable:'/fixture/sdk',profileRoot:'/fixture/home'});
test('Claude delayed native summary cannot cross compression, model or run boundary',async()=>{
 for(const change of ['compact','model','run']){
 let resolve,model='m';const events=[],run={runId:'t',query:{getContextUsage:()=>new Promise(r=>resolve=r)}};
 const agent=Object.assign(Object.create(ClaudeAgent.prototype),{id:'claude',observations:new ContextObservations(),runs:new Map([['s',run]]),store:{claudeSession:()=>({last_model:model})},discoveryIdentity:identity,eventHandler:async e=>events.push(e)});
 const pending=agent.observeContext('s',run,'native');
 if(change==='compact')await agent.emit(agent.observations.event(agent,'s','t','m',{},true));
 if(change==='model')model='other';if(change==='run')agent.runs.set('s',{});
 resolve({totalTokens:90,maxTokens:100});await pending;assert.equal(events.some(e=>e.contextHealth.ratio!==null),false);
 }
});
test('Pi delayed statistics never become new-generation observations and null is unknown',async()=>{
 let resolve;const events=[],run={id:'t'},entry={run,rpc:{request:()=>new Promise(r=>resolve=r)}};
 const agent=Object.assign(Object.create(PiAgent.prototype),{id:'pi',observations:new ContextObservations(),clients:new Map([['pi:s',entry]]),store:{piSession:()=>({last_model:'m'})},discoveryIdentity:identity,eventHandler:async e=>events.push(e)});
 agent.observeContext('pi:s',entry,run);agent.event('pi:s',entry,{type:'compaction_start'});resolve({contextUsage:{tokens:90,contextWindow:100}});await new Promise(r=>setImmediate(r));assert.equal(events.length,1);assert.equal(events[0].contextHealth.ratio,null);
 agent.observeContext('pi:s',entry,run);resolve({contextUsage:{tokens:null,contextWindow:100}});await new Promise(r=>setImmediate(r));assert.equal(events.at(-1).contextHealth.ratio,null);
});
