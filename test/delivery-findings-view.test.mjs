import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { deliveryRepositoryDigest } from '../src/delivery-evolution-policy.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';
import { formalPublicationReader } from '../packages/god-core/runtime-compat.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { Store } from '../src/store.mjs';
import { WorkbenchServer } from '../packages/god-core/http.mjs';

async function pairedFixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'findings-read-')));
  const config = { stateDir: dir, projects: { p: dir }, ownerOpenId: 'local-owner', deliveryEvolution: { enabled: true, observeProjects: ['p'] } };
  const store = new Store(dir, config);
  const server = new WorkbenchServer({ gateway: { store, config, workflow: new EventEmitter() }, assets: dir });
  await server.start();
  t.after(async () => { await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ticket = await (await fetch(server.origin + '/api/tickets', { method: 'POST', headers: { Authorization: 'Bearer ' + server.bootstrap } })).json();
  const pair = await fetch(server.origin + '/api/pair', { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: new URL(ticket.url).hash.slice(8) }) });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get('set-cookie').split(';')[0];
  const read = async (id, query = '', paired = true) => {
    const res = await fetch(`${server.origin}/api/deliveries/${id}/findings${query}`, { headers: paired ? { Cookie: cookie } : {} });
    return [res.status, await res.json()];
  };
  for (const id of ['ordinary', 'room', 'empty']) store.saveWork('wb_deliveries', { id, project: 'p', state: 'running', ...(id === 'room' && { executionMode: 'room/v1' }) });
  return { store, read, config, dir };
}
const status = value => ({ kind: 'http_status', value });

test('paired findings GET returns only scoped public observations and the next cursor, without a writable database or executor', async t => {
  const { store, read } = await pairedFixture(t);
  const digest = 'a'.repeat(64);
  function observe(deliveryId, index) {
    const { observation: o } = store.deliveryFindings.observe({ deliveryId, stage: 'verify', basisDigest: digest, observedAt: 100 + index,
      origin: { kind: 'review', factId: 'private-host-fact', ordinal: index }, expected: status(200), actual: status(503) });
    return { seq: o.seq, stage: 'verify', observedAt: 100 + index, expected: status(200), actual: status(503), evidenceRef: o.eventKey };
  }
  const first = observe('ordinary', 0), other = observe('room', 1), last = observe('ordinary', 2);
  const { finding } = store.deliveryFindings.attribute(last.evidenceRef, { targetId: 'private-target', targetType: 'business', targetProject: 'p',
    observedVersion: '1.0.0', basisDigest: digest, repositoryDigest: digest, faultDigest: digest });
  Object.assign(last, { findingId: finding.id, owner: 'pending', progress: 'attributed' });
  store.db.exec('PRAGMA query_only=ON');
  assert.deepEqual(await read('empty'), [200, { items: [], nextAfterSeq: null }]);
  assert.deepEqual(await read('room', '?limit=100'), [200, { items: [other], nextAfterSeq: null }]);
  assert.deepEqual(await read('ordinary', '?afterSeq=0&limit=1'), [200, { items: [first], nextAfterSeq: first.seq }]);
  assert.deepEqual(await read('ordinary', '?afterSeq=' + first.seq + '&limit=1'), [200, { items: [last], nextAfterSeq: null }]);
  assert.deepEqual(await read('ordinary'), [200, { items: [first, last], nextAfterSeq: null }]);
});

test('only the paired finding exposes the bounded blocked reason', async t => {
  const {store,read,config,dir}=await pairedFixture(t),f=store.deliveryFindings,digest='f'.repeat(64);
  execFileSync('git',['init','--quiet',dir]);
  const {observation:o}=f.observe({deliveryId:'ordinary',stage:'verify',basisDigest:digest,origin:{kind:'review',factId:'safe fixture'},expected:'check_passed',actual:'exit:1'});
  const target={sourceProject:'p',targetId:'tool',targetType:'plugin',targetProject:'p',repositoryDigest:deliveryRepositoryDigest(config,'p',dir)};
  config.deliveryEvolution.targets=[{sourceProject:'p',targetId:'tool',project:'p',type:'plugin',repositoryDigest:target.repositoryDigest,repositoryRoot:dir,allowedPaths:['tool.cjs'],repair:true}];
  const {finding}=f.attribute(o.eventKey,{targetId:target.targetId,targetType:target.targetType,targetProject:target.targetProject,repositoryDigest:target.repositoryDigest,basisDigest:digest,faultDigest:digest,observedVersion:digest});
  const claimed=f.claim(finding.id,finding.revision,'independent_repair',o.eventKey).finding;
  f.blockTool(claimed.id,claimed.revision,'tool_reviewer_unavailable',digest);
  store.db.exec('PRAGMA query_only=ON');
  assert.equal((await read('ordinary','',false))[0],401);
  assert.deepEqual(await read('room'),[200,{items:[],nextAfterSeq:null}]);
  assert.deepEqual(await read('ordinary'),[200,{items:[{seq:o.seq,stage:'verify',observedAt:o.observedAt,expected:'check_passed',actual:'exit:1',evidenceRef:o.eventKey,findingId:finding.id,owner:'independent_repair',progress:'blocked',blockedReason:'tool_reviewer_unavailable'}],nextAfterSeq:null}]);
});

test('paired GET shows only the current installation result alongside the independently published version', async t => {
  const {store,read,config,dir}=await pairedFixture(t), f=store.deliveryFindings;
  execFileSync('git',['init','--quiet',dir]);
  const repositoryDigest=deliveryRepositoryDigest(config,'p',dir), digest='f'.repeat(64), version='1.2.3';
  const target={sourceProject:'p',targetId:'tool',project:'p',type:'plugin',repositoryDigest,repositoryRoot:dir,allowedPaths:['tool.cjs'],repair:true};
  config.deliveryEvolution.targets=[target];
  const observe=ordinal=>f.observe({deliveryId:'ordinary',stage:'verify',basisDigest:digest,
    origin:{kind:'review',factId:'fixture',ordinal},expected:'check_passed',actual:'exit:1'}).observation;
  const first=observe(0), second=observe(1);
  const attr={targetId:'tool',targetType:'plugin',targetProject:'p',repositoryDigest,basisDigest:digest,faultDigest:digest,observedVersion:digest};
  const {finding}=f.attribute(first.eventKey,attr);f.attribute(second.eventKey,attr);
  const claimed=f.claim(finding.id,finding.revision,'independent_repair',first.eventKey).finding;
  const binding={targetId:'tool',repositoryDigest,remoteId:'remote',releaseRef:'refs/heads/formal',expectedOldHead:'1'.repeat(40),
    approvedTree:'2'.repeat(40),channelId:'channel',instanceId:'original-instance',channelBindingDigest:digest,policyDigest:digest,
    mergeCommit:'3'.repeat(40),artifactDigest:digest};
  const seed=(step,generation,state,expectedVersion=version,operationBinding=binding)=>{
    const operationId=fingerprint([claimed.repairRef,step,generation]);
    const intent={repairRef:claimed.repairRef,step,generation,binding:operationBinding,expectedVersion};
    const receipt=state==='intent'?null:JSON.stringify({operationId,state,expectedVersion,bindingDigest:fingerprint(operationBinding),receiptDigest:digest,
      privateDetail:'/private/fixture/provider-error'});
    store.db.prepare(`INSERT INTO delivery_evo_operations(id,repair_ref,step,generation,intent,state,receipt,min_reader) VALUES (?,?,?,?,?,?,?,?)`)
      .run(operationId,claimed.repairRef,step,generation,JSON.stringify(intent),state,receipt,formalPublicationReader);
  };
  seed('publish',1,'verified');
  f.advance(claimed.id,claimed.revision,claimed.owner,{progress:'published',version,proofDigest:digest});
  const check=async status=>{
    store.db.exec('PRAGMA query_only=ON');
    try {
      const a=await read('ordinary','?limit=1'), b=await read('ordinary','?limit=1&afterSeq='+first.seq);
      assert.equal(a[0],200);assert.equal(a[1].nextAfterSeq,first.seq);assert.deepEqual(a[1].items.map(o=>o.seq),[first.seq]);
      assert.equal(b[0],200);assert.equal(b[1].nextAfterSeq,null);assert.deepEqual(b[1].items.map(o=>o.seq),[second.seq]);
      for(const row of [...a[1].items,...b[1].items]){
        assert.equal(row.progress,'published');assert.equal(row.version,version);assert.equal(row.installationStatus,status);
        assert.doesNotMatch(JSON.stringify(row),/privateDetail|provider-error|original-instance/);
      }
      assert.equal((await read('ordinary','',false))[0],401);
      assert.deepEqual(await read('room'),[200,{items:[],nextAfterSeq:null}]);
    } finally {store.db.exec('PRAGMA query_only=OFF');}
  };
  await check(undefined);
  seed('install',1,'failed');await check('failed');
  seed('install',2,'unknown');await check('unknown');
  seed('install',3,'intent');await check(undefined);
  seed('install',4,'failed','1.2.4');await check(undefined);
  seed('install',5,'failed',version,{...binding,instanceId:'other-instance'});await check(undefined);
  seed('install',6,'unknown');await check('unknown');
  const currentInstall=fingerprint([claimed.repairRef,'install',6]);
  const receipt=store.db.prepare('SELECT receipt FROM delivery_evo_operations WHERE id=?').get(currentInstall).receipt;
  const setReceipt=value=>store.db.prepare('UPDATE delivery_evo_operations SET receipt=? WHERE id=?').run(value,currentInstall);
  setReceipt(null);await check(undefined);
  setReceipt(JSON.stringify({...JSON.parse(receipt),bindingDigest:'0'.repeat(64)}));await check(undefined);
  setReceipt(receipt);await check('unknown');
  store.db.prepare("UPDATE delivery_evo_findings SET progress='resolved' WHERE id=?").run(finding.id);
  const [,closed]=await read('ordinary');
  assert.ok(closed.items.every(row=>row.progress==='resolved' && row.installationStatus===undefined));
});

test('paired GET distinguishes the exact independently read Git commit from legacy receipts',async t=>{
  const {store,read,config,dir}=await pairedFixture(t), f=store.deliveryFindings;
  execFileSync('/usr/bin/git',['init','--quiet',dir]);
  const repositoryDigest=deliveryRepositoryDigest(config,'p',dir), proof='f'.repeat(64), commit='1'.repeat(40);
  config.deliveryEvolution.targets=[{sourceProject:'p',targetId:'tool',project:'p',type:'plugin',repositoryDigest,repositoryRoot:dir,allowedPaths:['tool.cjs'],repair:true}];
  const {observation}=f.observe({deliveryId:'ordinary',stage:'verify',basisDigest:proof,origin:{kind:'review',factId:'fixture',ordinal:0},expected:'check_passed',actual:'exit:1'});
  const {finding}=f.attribute(observation.eventKey,{targetId:'tool',targetType:'plugin',targetProject:'p',repositoryDigest,basisDigest:proof,faultDigest:proof,observedVersion:proof});
  const claimed=f.claim(finding.id,finding.revision,'independent_repair',observation.eventKey).finding;
  const binding={kind:'github',targetId:'tool',repositoryDigest,remote:'https://github.com/fixture/private.git',releaseRef:'refs/heads/formal',
    expectedOldHead:'2'.repeat(40),approvedTree:'3'.repeat(40),githubBindingDigest:proof,policyDigest:proof};
  const evidence={remote:binding.remote,releaseRef:binding.releaseRef,expectedOldHead:binding.expectedOldHead,approvedTree:binding.approvedTree,head:commit};
  const id=fingerprint([claimed.repairRef,'push',1]), bindingDigest=fingerprint(binding), receiptDigest=fingerprint([id,bindingDigest,commit,evidence]);
  const intent={repairRef:claimed.repairRef,step:'push',generation:1,binding,expectedVersion:commit};
  const receipt={state:'verified',operationId:id,expectedVersion:commit,externalRef:commit,bindingDigest,receiptDigest};
  store.db.prepare(`INSERT INTO delivery_evo_operations(id,repair_ref,step,generation,intent,state,receipt,min_reader,formal_evidence)
    VALUES (?,?,?,?,?,'verified',?,7,?)`).run(id,claimed.repairRef,'push',1,JSON.stringify(intent),JSON.stringify(receipt),JSON.stringify(evidence));
  f.advance(claimed.id,claimed.revision,claimed.owner,{progress:'published',version:commit,proofDigest:receiptDigest});
  store.db.exec('PRAGMA query_only=ON');
  try{
    const [status,page]=await read('ordinary');assert.equal(status,200);
    assert.equal(page.items[0].githubPush,commit);assert.equal(page.items[0].installationStatus,'unverified');
    assert.doesNotMatch(JSON.stringify(page),/github\.com|refs\/heads|approvedTree/);
    assert.equal((await read('ordinary','',false))[0],401);
  }finally{store.db.exec('PRAGMA query_only=OFF');}
  store.db.prepare('UPDATE delivery_evo_operations SET formal_evidence=? WHERE id=?').run(JSON.stringify({...evidence,head:binding.expectedOldHead}),id);
  assert.equal((await read('ordinary'))[1].items[0].githubPush,undefined);
});

test('pairing precedes lookup, and unknown deliveries and invalid pagination are distinct errors', async t => {
  const { store, read } = await pairedFixture(t);
  store.db.exec('PRAGMA query_only=ON');
  async function error(response, status, code) {
    const [actual, body] = await response;
    assert.equal(actual, status); assert.equal(body.error.code, code); assert.equal(body.error.retryAutomatically, false);
  }
  await error(read('missing', '?limit=0', false), 401, 'pair_required');
  await error(read('missing'), 404, 'delivery_not_found');
  for (const query of ['limit=0', 'limit=101', 'limit=-1', 'limit=1.5', 'limit=1e1', 'afterSeq=', 'afterSeq=-1', 'afterSeq=9007199254740992', 'limit=1&limit=2', 'other=ordinary']) {
    await error(read('ordinary', '?' + query), 400, 'invalid_pagination');
  }
});

// Run the actual workbench entry and its React detail views. Only the paired HTTP
// transport and the existing EventSource are fixtures; user navigation is real.
let bundle;
const observation = (seq, c) => ({ seq, stage: 'verify', observedAt: Date.UTC(2026, 10, 20), expected: status(200), actual: status(503), evidenceRef: 'ev_' + c.repeat(64) });
function mountWorkbench(t, read) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/?delivery=ordinary', runScripts: 'outside-only' });
  const { window } = dom, doc = window.document;
  t.after(() => window.close());
  bundle ??= buildSync({ entryPoints: ['packages/god-ui/main.jsx'], bundle: true, format: 'iife', platform: 'browser', loader: { '.css': 'empty' }, write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' } });
  const detail = id => ({ id, revision: 1, stage: 'verify', state: 'running', project: 'p', title: id, requirement: {},
    ...(id === 'room' && { executionMode: 'room/v1' }), artifacts: [], releases: [], availableActions: [], sessions: [] });
  const ordinary = detail('ordinary'), room = detail('room');
  const requests = []; let events;
  window.EventSource = class extends window.EventTarget { constructor() { super(); events = this; } close() {} };
  const ok = data => ({ ok: true, json: async () => data });
  window.fetch = async (path, options) => {
    assert.equal(options?.method ?? 'GET', 'GET', path);
    const url = new URL(path, window.location.href);
    requests.push(url.pathname);
    const value = read(url);
    if (value !== undefined) return ok(await value);
    switch (url.pathname) {
      case '/api/session': return ok({ csrf: 'local', eventCursor: 0 });
      case '/api/projects': return ok({ projects: [], sources: [] });
      case '/api/deliveries': return ok({ deliveries: [ordinary, room] });
      case '/api/deliveries/ordinary': return ok({ ...ordinary });
      case '/api/deliveries/room': return ok(room);
      case '/api/deliveries/room/room': return ok({ members: [{ memberId: 'coord', profile: 'coordinator', execution: [], questions: [] }] });
      case '/api/deliveries/room/room/tasks': return ok({ tasks: [], nextCursor: null });
      case '/api/deliveries/room/room/messages': return ok({ messages: [], nextCursor: null });
    }
    if (url.pathname.endsWith('/continuity')) return ok({ entries: [] });
    if (url.pathname.endsWith('/sessions')) return ok({ sessions: [] });
    if (url.pathname.endsWith('/findings')) return ok({ items: [], nextAfterSeq: null });
    throw Error('Unexpected request: ' + path);
  };
  const section = () => doc.querySelector('.delivery section[aria-label="交付问题记录"]');
  const text = () => section()?.textContent ?? '';
  const button = (label, scope = doc) => [...scope.querySelectorAll('button')].find(b => b.textContent === label);
  const wait = (predicate, message) => t.waitFor(() => assert.ok(predicate(), message), { interval: 10, timeout: 2500 });
  const event = type => events.dispatchEvent(new window.Event(type));
  // The producer continues until window.close(), including while assertions run.
  function stream(period, burst = 1) {
    let emitted = 0;
    window.setInterval(() => { for (let i = 0; i < burst; i++) event(++emitted % 3 ? 'change' : 'reset'); }, period);
    return () => emitted;
  }
  window.eval(bundle.outputFiles[0].text);
  return { doc, window, ordinary, room, section, text, button, wait, event, stream, requests, connected: () => !!events };
}

test('the findings view shows only supported reasons for presently blocked tool work', async t => {
  const rows=[
    {progress:'blocked',blockedReason:'tool_reviewer_unavailable'},
    {progress:'committed',version:'1.2.3',blockedReason:'tool_preparation_failed'},
    {progress:'blocked',blockedReason:'private fixture detail'},
    {progress:'verified',blockedReason:'tool_executor_unavailable'},
  ].map((row,i)=>({...observation(i+1,'a'),evidenceRef:'safe-'+i,findingId:'fixture-'+i,owner:'independent_repair',...row}));
  const {text,wait}=mountWorkbench(t,url=>url.pathname.endsWith('/findings')?{items:rows,nextAfterSeq:null}:undefined);
  await wait(()=>text().includes('safe-3'),'all finding records render');
  assert.match(text(),/受阻原因.*独立审查器部署不可用/);
  assert.match(text(),/已提交.*未能核实工具修复的准备条件.*1\.2\.3/);
  assert.doesNotMatch(text(),/private fixture detail|工具执行器部署不可用/);
});

test('the paired view keeps the published version visible while displaying finite installation outcomes', async t => {
  const rows=[
    {progress:'published',version:'1.2.3',installationStatus:'failed'},
    {progress:'published',version:'1.2.4',installationStatus:'unknown'},
    {progress:'published',version:'1.2.5',installationStatus:'unsafe fixture detail'},
    {progress:'resolved',version:'1.2.6',installationStatus:'failed'},
    {progress:'published',version:'a'.repeat(40),githubPush:'a'.repeat(40),installationStatus:'unverified'},
    {progress:'installed',version:'1.2.7',githubPush:'b'.repeat(40),installationStatus:'fault_failed'},
    {progress:'resolved',version:'1.2.8',githubPush:'c'.repeat(40),installationStatus:'verified'},
    {progress:'committed',version:'d'.repeat(40),githubPushStatus:'rejected'},
    {progress:'committed',version:'e'.repeat(40),githubPushStatus:'unknown'},
    {progress:'committed',version:'f'.repeat(40),githubPushStatus:'paused'},
    {progress:'committed',version:'0'.repeat(40),githubPushStatus:'authorization_changed'},
  ].map((row,i)=>({...observation(i+1,'a'),evidenceRef:'formal-'+i,findingId:'fixture-'+i,owner:'independent_repair',...row}));
  const h=mountWorkbench(t,url=>url.pathname.endsWith('/findings')?{items:rows,nextAfterSeq:null}:undefined);
  await h.wait(()=>h.text().includes('formal-10'),'all installation cases render');
  const articles=[...h.section().querySelectorAll('article')].map(el=>el.textContent);
  assert.match(articles[0],/已发布.*指定实例升级失败.*1\.2\.3/);
  assert.match(articles[1],/已发布.*指定实例升级结果待核实.*1\.2\.4/);
  assert.doesNotMatch(articles[1],/失败/);
  assert.doesNotMatch(articles[2],/unsafe fixture detail|指定实例升级/);
  assert.doesNotMatch(articles[3],/指定实例升级|已推送/);
  assert.match(articles[4],/已核实进度已推送.*实例未验证/);
  assert.match(articles[4],/已推送提交a{40}/);
  assert.match(articles[5],/已推送提交b{40}.*原故障验证未通过.*1\.2\.7/);
  assert.match(articles[6],/已推送提交c{40}.*原故障已验证.*1\.2\.8/);
  assert.match(articles[7],/已提交.*推送被拒绝.*d{40}/);
  assert.match(articles[8],/已提交.*推送结果待核实.*e{40}/);
  assert.match(articles[9],/已提交.*发布已暂停，未发送/);
  assert.match(articles[10],/已提交.*发布授权已变化，未发送/);
  assert.doesNotMatch(articles.slice(7).join(''),/已推送|formal_/);
});

test('running ordinary and room details read the active findings page on change, reset and user refresh', async t => {
  const early = observation(1, 'a'), later = observation(51, 'b'), roomItem = { ...observation(52, 'c'), expected: 'check_passed', actual: 'exit:7' };
  const calls = []; let more = false, attributed = {}, roomRows = [], hold = false, delayed;
  const { doc, window, ordinary, section, text, button, wait, event } = mountWorkbench(t, url => {
    if (!url.pathname.endsWith('/findings')) return;
    const id = url.pathname.split('/')[3], cursor = Number(url.searchParams.get('afterSeq'));
    calls.push([id, cursor]);
    if (id === 'room') return { items: roomRows, nextAfterSeq: null };
    if (hold) return new Promise(resolve => { delayed = () => resolve({ items: [later], nextAfterSeq: null }); });
    return cursor === 0 ? { items: [early], nextAfterSeq: more ? early.seq : null } : { items: [{ ...later, ...attributed }], nextAfterSeq: null };
  });
  await wait(() => text().includes(early.evidenceRef), 'first observation in running ordinary delivery');
  assert.match(text(), /已记录，待判定/); assert.match(text(), /预期.*HTTP 200/); assert.match(text(), /实际.*HTTP 503/);
  assert.match(text(), /代码审查/); assert.ok(section().querySelector('time[datetime]'));
  assert.doesNotMatch(text(), /已归因|已发布|已解决/);
  more = true; event('change');
  await wait(() => button('下一页', section()), 'existing change discovers the next page');
  button('下一页', section()).click();
  await wait(() => text().includes(later.evidenceRef), 'second page'); assert.ok(!text().includes(early.evidenceRef));
  attributed = { findingId: 'finding-local', owner: 'independent_repair', progress: 'committed' };
  event('reset');
  await wait(() => text().includes('已提交'), 'reset rereads same seq and displays updated attribution');
  assert.match(text(), /独立修复/); assert.match(text(), /finding-local/); assert.doesNotMatch(text(), /已发布|已解决/);
  ordinary.stage = 'release'; // Ordinary detail resets its stage-specific controls, not findings pagination.
  attributed = { ...attributed, progress: 'published', version: '1.2.3' }; button('刷新状态').click();
  await wait(() => text().includes('1.2.3') && doc.querySelector('[aria-current="step"]')?.textContent.includes('发布'), 'user refresh preserves the current findings page across a stage transition');
  assert.match(text(), /已发布/); assert.doesNotMatch(text(), /已安装|已解决/); assert.ok(!text().includes(early.evidenceRef));
  hold = true; event('reset'); await wait(() => delayed, 'pending read at the second cursor');
  hold = false; button('上一页', section()).click(); await wait(() => text().includes(early.evidenceRef), 'previous cursor');
  delayed(); delayed = null; await new Promise(resolve => window.setTimeout(resolve, 0));
  assert.ok(text().includes(early.evidenceRef)); assert.ok(!text().includes(later.evidenceRef));
  button('下一页', section()).click(); await wait(() => text().includes('1.2.3'), 'return to the attributed observation');
  hold = true; event('change'); await wait(() => delayed, 'pending read on the old delivery');
  button('← 工作台').click(); await wait(() => button('打开'), 'delivery list');
  const row = [...doc.querySelectorAll('.item-row')].find(el => el.querySelector('h3')?.textContent === 'room'); button('打开', row).click();
  await wait(() => section() && doc.querySelector('[aria-label="小黑屋协作"]') && text().includes('暂无'), 'room detail reads its own empty page');
  assert.deepEqual(calls.at(-1), ['room', 0]);
  delayed(); // Drain the old response before the room gets another response.
  await new Promise(resolve => window.setTimeout(resolve, 0));
  assert.ok(text().includes('暂无')); assert.ok(!text().includes(later.evidenceRef));
  roomRows = [roomItem]; button('刷新协作记录').click();
  await wait(() => text().includes(roomItem.evidenceRef), 'room refresh displays first recorded discrepancy');
  assert.match(text(), /已记录，待判定/); assert.match(text(), /预期.*检查通过/); assert.match(text(), /实际.*退出码 7/);
  assert.ok(!text().includes(later.evidenceRef));
  assert.ok(!calls.some(([id, cursor]) => id === 'room' && cursor !== 0));
});

test('continuous rapid change/reset events expose the first observation without a quiet period or a full refresh per event', async t => {
  let items = [];
  const h = mountWorkbench(t, url => url.pathname.endsWith('/findings') ? { items, nextAfterSeq: null } : undefined);
  await h.wait(() => h.text().includes('暂无'), 'initial empty running delivery');
  items = [observation(1, 'd')];
  const emitted = h.stream(25);
  await h.wait(() => emitted() >= 12 && h.text().includes(items[0].evidenceRef), 'first evidence visible during uninterrupted changes');
  assert.match(h.doc.querySelector('.delivery .page-head').textContent, /审查中/);
  for (const path of ['/api/projects', '/api/deliveries', '/api/deliveries/ordinary', '/api/deliveries/ordinary/findings']) {
    assert.ok(h.requests.filter(p => p === path).length <= 1 + Math.ceil(emitted() / 2), 'coalesced ' + path);
  }
});

test('a completed slow findings read renders during sustained refreshes and one queued read picks up the next milestone', async t => {
  const row = observation(1, 'e'), page = items => ({ items, nextAfterSeq: null });
  const gates = []; let hold = false;
  const h = mountWorkbench(t, url => {
    if (url.pathname.endsWith('/findings')) return hold ? new Promise(resolve => gates.push(resolve)) : page([row]);
  });
  await h.wait(() => h.text().includes('已记录，待判定'), 'observation before attribution');
  hold = true; h.stream(150);
  await h.wait(() => h.requests.filter(p => p === '/api/projects').length >= 4, 'several refresh cycles while first read is outstanding');
  const attributed = { ...row, findingId: 'finding-slow', owner: 'independent_repair', progress: 'committed' };
  gates[0](page([attributed]));
  await h.wait(() => h.text().includes('已提交') && gates.length >= 2, 'first completed current-page read renders while next is held');
  assert.equal(gates.length, 2, 'one in flight and one coalesced follow-on');
  gates[1](page([{ ...attributed, progress: 'published', version: '1.2.3' }]));
  await h.wait(() => h.text().includes('已发布') && h.text().includes('1.2.3'), 'same-row milestone visible while delivery still running');
  assert.match(h.doc.querySelector('.delivery .page-head').textContent, /审查中/);
});

test('a failed findings read waits for a refresh and does not retry by itself', async t => {
  let queries = 0, release;
  const h = mountWorkbench(t, url => {
    if (!url.pathname.endsWith('/findings')) return;
    if (++queries === 1) return Promise.reject(Error('local fixture unavailable'));
    return new Promise(resolve => { release = () => resolve({ items: [], nextAfterSeq: null }); });
  });
  await h.wait(() => h.section()?.querySelector('[role="alert"]'), 'read failure displayed');
  assert.equal(queries, 1, 'a failed query alone did not enqueue another');
  h.button('刷新状态').click(); await h.wait(() => release, 'manual refresh starts another read');
  release(); await h.wait(() => h.text().includes('暂无'), 'recovered result displayed');
  assert.equal(queries, 2);
});

test('initial slow list and detail reads still mount during changes; late old-detail completion cannot replace the room', async t => {
  const lists = [], details = [];
  const h = mountWorkbench(t, url => {
    if (url.pathname === '/api/deliveries') return new Promise(resolve => lists.push(resolve));
    if (url.pathname === '/api/deliveries/ordinary') return new Promise(resolve => details.push(resolve));
  });
  await h.wait(() => h.connected() && lists.length && details.length, 'initial reads held');
  const emitted = h.stream(150);
  await h.wait(() => emitted() >= 4, 'initial loads outlast several refreshes');
  lists[0]({ deliveries: [h.ordinary, h.room] }); details[0](h.ordinary);
  await h.wait(() => h.text().includes('暂无') && details.length >= 2 && lists.length >= 2, 'detail loads before events stop');
  assert.equal(details.length, 2); assert.equal(lists.length, 2);
  h.button('← 工作台').click(); await h.wait(() => h.button('打开'), 'list was loaded under the same events');
  const roomRow = [...h.doc.querySelectorAll('.item-row')].find(el => el.querySelector('h3')?.textContent === 'room'); h.button('打开', roomRow).click();
  await h.wait(() => h.doc.querySelector('[aria-label="小黑屋协作"]'), 'room detail mounted');
  details[1]({ ...h.ordinary, title: 'stale reply' });
  const before = emitted(); await h.wait(() => emitted() > before, 'late ordinary result settled');
  assert.equal(h.doc.querySelector('.delivery h1').textContent, 'room');
});
