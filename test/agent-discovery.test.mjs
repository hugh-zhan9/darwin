import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {AgentDiscovery} from '../src/agents/discovery.mjs';
import {historyMetadata} from '../src/agents/history-metadata.mjs';
import { createWorkbenchClient } from '../src/darwin-workflow-bridge.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';
import { workbenchFixture } from './fixtures/workbench.mjs';

test('agent capabilities use only cached instances and match explicit discovery and refresh', async t => {
  const { gateway, config } = workbenchFixture(t);
  const server = new WorkbenchServer({ gateway });
  await server.start();
  t.after(() => server.close());
  const client = createWorkbenchClient(config.stateDir);
  const discovery = gateway.management.sessions.discovery;
  const probe = t.mock.method(discovery, 'probe', () => assert.fail('unexpected version probe'));
  const refresh = t.mock.method(discovery, 'refresh', async () => discovery.list());
  const initial = await client.get('/api/agents');
  assert.equal(initial.defaultAgent, 'codex');
  assert.equal(initial.observedAt, null);
  assert.deepEqual(initial.backends.map(row => [row.id, row.available, row.domains.room2]), [
    ['codex', true, true], ['claude', true, false], ['pi', false, false], ['agy', false, true],
  ]);
  assert.deepEqual(initial.backends[0], {
    id: 'codex', label: 'Codex', available: true, authentication: 'unverified', installed: 'installed',
    connection: 'ready', version: null, reason: null,
    domains: { room2: true, project: true, automation: true, bugWatch: true },
  });
  assert.equal(initial.backends[2].reason, 'agent_unavailable');
  gateway.agents.get('claude').available = false;
  config.room2Backends = ['claude'];
  config.defaultAgent = 'agy';
  discovery.instances.set('other', { id: 'other', backend: 'codex', installed: 'installed', version: '1.0.0' });
  discovery.instances.set('selected', {
    id: 'selected', backend: 'codex', selected: true, installed: 'installed', version: '2.0.0',
    authentication: 'verified', connection: 'unverified', reason: 'version_reported', profileRoot: '/PRIVATE_PATH',
  });
  const cached = await client.get('/api/agents');
  assert.equal(cached.defaultAgent, 'agy');
  assert.deepEqual(cached.backends[0], {
    ...initial.backends[0], version: '2.0.0', authentication: 'verified', reason: 'version_reported',
    domains: { ...initial.backends[0].domains, room2: false },
  });
  assert.equal(cached.backends[1].domains.room2, true);
  assert.equal(cached.backends[1].reason, 'claude_unconfigured');
  const listed = await client.get('/api/agents/discovery');
  assert.deepEqual(listed.instances.map(row => row.id), ['other', 'selected']);
  assert.deepEqual(listed.backends, cached.backends);
  assert.equal(listed.observedAt, null);
  assert.equal(refresh.mock.callCount(), 0);
  const refreshed = await client.post('/api/agents/discovery/refresh', {});
  assert.ok(refreshed.observedAt);
  assert.deepEqual(refreshed, { ...listed, observedAt: refreshed.observedAt });
  assert.deepEqual(await client.get('/api/agents'), { ...cached, observedAt: refreshed.observedAt });
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(probe.mock.callCount(), 0);
});

function fixture(t){const root=fs.realpathSync(fs.mkdtempSync('/tmp/darwin-discovery-')),project=join(root,'project'),profile=join(root,'profile');fs.mkdirSync(project);fs.mkdirSync(profile);t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return{root,project,profile};}
function transcript(f,backend,id='abc'){const p=join(f.profile,'sessions',id+'.jsonl');fs.mkdirSync(join(p,'..'),{recursive:true});const header=backend==='codex'?{timestamp:'2026-11-17T00:00:00Z',ordinal:0,type:'session_meta',payload:{session_id:id,cwd:f.project,base_instructions:{text:'IGNORE_METADATA_INSTRUCTIONS'}}}:{type:'session',version:3,id,cwd:f.project};const text=JSON.stringify(header)+'\n';fs.writeFileSync(p,text+JSON.stringify({type:'message',content:'BODY_SENTINEL'})+'\n');return{p,headerLength:Buffer.byteLength(text)};}
for(const backend of ['codex','pi'])test(`${backend} discovery reads recognized header only, no transcript messages or title fallback`,t=>{const f=fixture(t),{p,headerLength}=transcript(f,backend),originalRead=fs.default.readSync,originalAll=fs.default.readFileSync;let last=0;fs.default.readFileSync=()=>assert.fail('whole transcript forbidden');fs.default.readSync=(fd,b,o,n,pos)=>{const got=originalRead(fd,b,o,n,pos);last=Math.max(last,pos+got);assert.ok(last<=headerLength);return got;};syncBuiltinESMExports();try{const r=historyMetadata({backend,profileRoot:f.profile,profileVerified:true},f.project);assert.equal(r.rows.length,1);assert.equal(r.rows[0].title,undefined);assert.doesNotMatch(JSON.stringify(r),/SENTINEL|INSTRUCTIONS/);}finally{fs.default.readSync=originalRead;fs.default.readFileSync=originalAll;syncBuiltinESMExports();}});
test('Claude uses independent index without opening transcript; missing index is not empty success',t=>{const f=fixture(t),dir=join(f.profile,'projects','encoded');fs.mkdirSync(dir,{recursive:true});const body=join(dir,'a.jsonl');fs.writeFileSync(body,'BODY_SENTINEL');const original=fs.default.openSync;fs.default.openSync=(p,...args)=>{assert.notEqual(p,body);return original(p,...args);};syncBuiltinESMExports();try{let r=historyMetadata({backend:'claude',profileRoot:f.profile,profileVerified:true},f.project);assert.deepEqual(r.issues,['metadata_unavailable']);fs.writeFileSync(join(dir,'sessions-index.json'),JSON.stringify({version:1,entries:[{sessionId:'a',projectPath:f.project,fullPath:body,firstPrompt:'BODY_SENTINEL',summary:'BODY_SENTINEL'}]}));r=historyMetadata({backend:'claude',profileRoot:f.profile,profileVerified:true},f.project);assert.equal(r.rows.length,1);assert.equal(r.rows[0].title,undefined);assert.doesNotMatch(JSON.stringify(r),/SENTINEL/);}finally{fs.default.openSync=original;syncBuiltinESMExports();}});
test('unknown headers, damaged index, symlink escape and duplicate IDs are explicit incomplete observations',t=>{const f=fixture(t),a=transcript(f,'pi'),dir=join(f.profile,'sessions');fs.writeFileSync(join(dir,'bad.jsonl'),'{"type":"message","content":"BODY"}\n');fs.symlinkSync(a.p,join(dir,'link.jsonl'));fs.copyFileSync(a.p,join(dir,'duplicate.jsonl'));const r=historyMetadata({backend:'pi',profileRoot:f.profile,profileVerified:true},f.project);assert.ok(r.issues.includes('metadata_unverified'));assert.ok(r.issues.includes('unsafe_path'));assert.ok(r.issues.includes('duplicate_identity'));assert.equal(r.rows.length,1);});
test('empty metadata directories are empty success and profiles unavailable remain distinct',t=>{const f=fixture(t);assert.deepEqual(historyMetadata({backend:'pi',profileRoot:f.profile,profileVerified:true},f.project).issues,[]);assert.deepEqual(historyMetadata({backend:'pi',profileRoot:f.profile,profileVerified:false},f.project).issues,['profile_unverified']);});
test('discovery separates wrappers, bundled SDK and configured connection without replacing agents',async t=>{const f=fixture(t),bin=join(f.root,'bin');fs.mkdirSync(bin);fs.writeFileSync(join(bin,'codex'),'#!/bin/sh\ntouch should-not-run',{mode:0o700});const agents=new Map([['codex',{available:true}]]),d=new AgentDiscovery({config:{projects:{p:f.project},socketPath:'/fixture.sock',claudeBin:'/missing/claude'},agents,env:{HOME:f.root,PATH:bin},probe:async()=>({stdout:'tool 1.2.3'})});const rows=await d.refresh();assert.equal(rows.find(x=>x.backend==='codex'&&x.kind==='cli'&&x.reason==='wrapper_profile_unverified').selected,false);assert.equal(rows.find(x=>x.backend==='codex'&&x.kind==='connection').selected,false);assert.ok(rows.some(x=>x.backend==='pi'&&x.kind==='sdk'));assert.equal(rows.find(x=>x.backend==='claude'&&x.source==='configured').installed,'missing');assert.equal(agents.size,1);assert.doesNotMatch(JSON.stringify(rows),/"(?:profileRoot|executable)":/);});
test('directory pagination binds project/instance/version and private scope; changed body invalidates cursor',async t=>{const f=fixture(t),d=new AgentDiscovery({config:{projects:{p:f.project,q:f.root}},env:{HOME:f.root,PATH:''}});d.instances.set('i',{id:'i',backend:'pi',kind:'sdk',profileRoot:f.profile,profileVerified:true});const a=transcript(f,'pi','a');transcript(f,'pi','b');const first=await d.discover({projectId:'p',instanceId:'i',limit:1});assert.equal(first.data.length,1);assert.ok(first.nextCursor);assert.equal((await d.discover({projectId:'p',instanceId:'i',limit:1,cursor:first.nextCursor})).data.length,1);await assert.rejects(d.discover({projectId:'q',instanceId:'i',cursor:first.nextCursor}));fs.appendFileSync(a.p,'changed');await assert.rejects(d.discover({projectId:'p',instanceId:'i',cursor:first.nextCursor}),e=>e.status===409);await assert.rejects(d.discover({projectId:'p',instanceId:'i',limit:101}),e=>e.status===400);assert.equal((await d.discover({projectId:'p',instanceId:'i'},()=>false)).data.length,0);assert.doesNotMatch(JSON.stringify(first),/nativeId|profileRoot|BODY/);});

test('metadata paths preserve UTF8 and standard/explicit profiles are separate instances',async t=>{const f=fixture(t);const project=join(f.root,'中文');fs.mkdirSync(project);f.project=project;transcript(f,'pi');assert.equal(historyMetadata({backend:'pi',profileRoot:f.profile,profileVerified:true},project).rows.length,1);const d=new AgentDiscovery({config:{projects:{p:project}},env:{HOME:f.root,PATH:'',PI_CODING_AGENT_DIR:f.profile},probe:async()=>({stdout:'1.0.0'})});const rows=await d.refresh(),sdk=rows.filter(x=>x.backend==='pi'&&x.kind==='sdk');assert.equal(sdk.length,2);assert.equal(sdk.filter(x=>x.selected).length,0);});
test('Sessions discovery retains private account/managed-owner restrictions and rejects group scans',async t=>{const {Sessions}=await import('../src/sessions.mjs'),{Store}=await import('../src/store.mjs');const f=fixture(t),config={projects:{p:f.project}},store=new Store(join(f.root,'state'),config);t.after(()=>store.close());const s=new Sessions({config,store,agents:new Map()});transcript(f,'pi','a');s.discovery.instances.set('i',{id:'i',backend:'pi',kind:'sdk',profileRoot:f.profile,profileVerified:true});const scope={type:'private',chatId:'owner'};assert.equal((await s.discover(scope,{projectId:'p',instanceId:'i'})).data.length,1);store.markInspectThread('pi:a');assert.equal((await s.discover(scope,{projectId:'p',instanceId:'i'})).data.length,0);await assert.rejects(s.discover({type:'group',chatId:'group'},{projectId:'p',instanceId:'i'}));});
test('live Pi instance identity does not transfer readiness to another discovery profile',async t=>{const {PiAgent}=await import('../src/agents/pi.mjs'),{Store}=await import('../src/store.mjs');const f=fixture(t),aProfile=join(f.root,'active-profile'),bProfile=join(f.root,'discovered-profile');fs.mkdirSync(aProfile);fs.mkdirSync(bProfile);const config={projects:{p:f.project}},store=new Store(join(f.root,'state'),config),agent=new PiAgent({config,store,env:{HOME:f.root,PATH:'',PI_CODING_AGENT_DIR:aProfile}});t.after(async()=>{await agent.close();store.close();});const d=new AgentDiscovery({config,agents:new Map([['pi',agent]]),env:{HOME:f.root,PATH:'',PI_CODING_AGENT_DIR:bProfile},probe:async()=>({stdout:'1.0.0'})});const rows=await d.refresh(),selected=rows.filter(x=>x.backend==='pi'&&x.selected);assert.equal(selected.length,1);assert.equal(d.instances.get(selected[0].id).profileRoot,aProfile);const other=[...d.instances.values()].find(x=>x.backend==='pi'&&x.kind==='sdk'&&x.profileRoot===bProfile);assert.equal(other.selected,false);assert.equal(other.connection,'unverified');assert.equal(other.capabilities.execution.status,'unverified');});
for(const backend of ['pi','claude'])test(`${backend} ancestor swap at metadata open cannot read outside bytes`,t=>{const f=fixture(t),outside=join(f.root,'outside');fs.mkdirSync(outside);let p,ancestor;if(backend==='pi'){p=transcript(f,'pi').p;ancestor=join(f.profile,'sessions');fs.writeFileSync(join(outside,'abc.jsonl'),JSON.stringify({type:'session',id:'outside',cwd:f.project})+'\n');}else{ancestor=join(f.profile,'projects','encoded');fs.mkdirSync(ancestor,{recursive:true});p=join(ancestor,'sessions-index.json');fs.writeFileSync(p,JSON.stringify({version:1,entries:[]}));fs.writeFileSync(join(outside,'sessions-index.json'),JSON.stringify({version:1,entries:[]}));}const originalOpen=fs.default.openSync,originalRead=fs.default.readSync;let swapped=false,outsideFd,outsideReads=0;fs.default.openSync=(name,...args)=>{if(name===p&&!swapped){swapped=true;fs.renameSync(ancestor,ancestor+'-saved');fs.symlinkSync(outside,ancestor);}const fd=originalOpen(name,...args);if(name===p)outsideFd=fd;return fd;};fs.default.readSync=(fd,...args)=>{if(fd===outsideFd)outsideReads++;return originalRead(fd,...args);};syncBuiltinESMExports();try{const result=historyMetadata({backend,profileRoot:f.profile,profileVerified:true},f.project);assert.equal(swapped,true);assert.equal(outsideReads,0);assert.equal(result.rows.length,0);assert.ok(result.issues.includes('metadata_unverified'));}finally{fs.default.openSync=originalOpen;fs.default.readSync=originalRead;syncBuiltinESMExports();}});
test('Claude ancestor swap during initial file validation cannot adopt outside index identity',t=>{const f=fixture(t),ancestor=join(f.profile,'projects','encoded'),outside=join(f.root,'outside');fs.mkdirSync(ancestor,{recursive:true});fs.mkdirSync(outside);const p=join(ancestor,'sessions-index.json');fs.writeFileSync(p,JSON.stringify({version:1,entries:[]}));fs.writeFileSync(join(outside,'sessions-index.json'),JSON.stringify({version:1,entries:[],firstPrompt:'OUTSIDE_SECRET'}));const originalStat=fs.default.lstatSync,originalOpen=fs.default.openSync,originalRead=fs.default.readSync;let swapped=false,fd,outsideReads=0;fs.default.lstatSync=(name,...args)=>{if(name===p&&!swapped){swapped=true;fs.renameSync(ancestor,ancestor+'-saved');fs.symlinkSync(outside,ancestor);}return originalStat(name,...args);};fs.default.openSync=(name,...args)=>{const result=originalOpen(name,...args);if(name===p)fd=result;return result;};fs.default.readSync=(descriptor,...args)=>{if(descriptor===fd)outsideReads++;return originalRead(descriptor,...args);};syncBuiltinESMExports();try{const result=historyMetadata({backend:'claude',profileRoot:f.profile,profileVerified:true},f.project);assert.equal(swapped,true);assert.equal(outsideReads,0);assert.ok(result.issues.includes('metadata_unverified'));}finally{fs.default.lstatSync=originalStat;fs.default.openSync=originalOpen;fs.default.readSync=originalRead;syncBuiltinESMExports();}});
