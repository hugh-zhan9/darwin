import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createDarwinHttpTransport,createDarwinTransport,describeDarwinModel} from '../src/darwin-chat-http.mjs';

const input={role:'parent',task:'benign synthetic fixture',capabilities:['finish']};
const result='{"action":"finish","args":{"text":"done"}}';
const mockKey='SYNTHETIC_TEST_BEARER_NOT_REAL';
const config=(baseUrl='https://provider.example.test/v1',rest={})=>({
  modelProviders:{demo:{baseUrl,apiKeyEnv:'DARWIN_FIXTURE_KEY',models:[{id:'test/v1',efforts:['low','high']},{id:'plain'}],...rest}},
  defaultModel:{provider:'demo',id:'test/v1'},
});
const use=(c=config(),options={})=>createDarwinTransport(c,{env:{DARWIN_FIXTURE_KEY:mockKey},...options});
const json=(content=result,extra={})=>new Response(JSON.stringify({choices:[{
  finish_reason:'stop',message:{role:'assistant',content},...extra,
}]}),{headers:{'content-type':'application/json'}});
const safeError=code=>e=>e.code===code&&!/SYNTHETIC|provider\.example|fixture-raw/.test(e.message)&&!e.cause;

test('resolver is offline, binds the actual canonical destination, and requires explicit environment auth',()=>{
  const c=config(), described=describeDarwinModel(c);
  assert.deepEqual(described.selection,{provider:'demo',id:'test/v1'});
  assert.equal(described.destination,'https://provider.example.test/v1/chat/completions');
  assert.match(described.binding,/^[a-f0-9]{64}$/);
  assert.equal(described.binding,describeDarwinModel(config(described.destination)).binding);
  assert.notEqual(described.binding,describeDarwinModel(config('https://second.example.test/v1')).binding);
  assert.notEqual(described.binding,describeDarwinModel({...c,selectedModel:{provider:'demo',id:'plain'}}).binding);
  assert.throws(()=>createDarwinTransport(c,{env:{}}),safeError('config_error'));
  assert.throws(()=>use(c,{env:{DARWIN_FIXTURE_KEY:'bad\r\nheader'}}),safeError('config_error'));
  for(const invalid of ['http://localhost:1234','http://127.1','http://2130706433','http://127.0.0.1.evil.test',
    'http://127.0.0.1@outside.test','https://user:pass@provider.example.test/v1','https://provider.example.test/v1?secret=x',
    'https://provider.example.test/v1#page','http://192.168.1.1','file:///tmp/example'])
    assert.throws(()=>describeDarwinModel(config(invalid,{allowLocal:true})),safeError('config_error'),invalid);
  assert.throws(()=>describeDarwinModel(config('http://127.0.0.1:1234')),safeError('config_error'));
  assert.match(describeDarwinModel(config('http://[::1]:1234/v1',{allowLocal:true})).destination,/^http:\/\/\[::1\]/);
});

test('dispatch opens independent one-proposal calls with exact effort and no provider tools',async()=>{
  const calls=[], c=config();
  const native=use(c,{fetchImpl:async(url,opts)=>{calls.push({url,opts,body:JSON.parse(opts.body)});return json();}});
  assert.deepEqual(native.models(),[{provider:'demo',id:'test/v1'},{provider:'demo',id:'plain'}]);
  assert.deepEqual(await native.effort(),{levels:['low','high'],current:'provider-default',accepted:true});
  let checked=0;
  await assert.rejects(native.decide(input,undefined,()=>{throw Object.assign(new Error('fixture-raw'),{code:'rapport_changed'});}),safeError('rapport_changed'));
  assert.equal(calls.length,0);
  assert.equal(await native.effort('high').then(r=>r.accepted),true);
  assert.equal(await native.decide(input,undefined,()=>{checked++;assert.equal(calls.length,0);}),result);
  assert.equal(await native.effort('minimal').then(r=>r.accepted),false);
  assert.equal(await native.decide({...input,task:'different request'}),result);
  native.resetEffort();
  await native.decide(input);
  assert.equal(checked,1);
  const [{url,opts,body},second,third]=calls;
  assert.equal(url,describeDarwinModel(c).destination);
  assert.equal(opts.redirect,'error');
  assert.equal(opts.headers.authorization,'Bearer '+mockKey);
  assert.deepEqual(Object.keys(body).sort(),['messages','model','n','reasoning_effort','stream']);
  assert.equal(body.reasoning_effort,'high');
  assert.equal(body.stream,false);
  assert.equal(body.n,1);
  assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
  assert.deepEqual(JSON.parse(body.messages[1].content),input);
  assert.equal(second.body.reasoning_effort,'high');
  assert.doesNotMatch(second.body.messages[1].content,/benign synthetic/);
  assert.equal(third.body.reasoning_effort,undefined);
  await native.close();
  await assert.rejects(native.decide(input),safeError('cancelled'));
});

test('response guards classify with no body/header/transport error leak or provider tool escalation',async()=>{
  for(const [mock,code] of [
    [()=>new Response('SYNTHETIC raw response',{status:401}),'provider_auth'],
    [()=>new Response('SYNTHETIC raw response',{status:429}),'provider_rate_limit'],
    [()=>new Response('SYNTHETIC raw response',{status:503}),'provider_status'],
    [()=>json(result,{finish_reason:'length'}),'model_incomplete'],
    [()=>json('',{message:{role:'assistant',content:result,tool_calls:[{id:'SYNTHETIC'}]}}),'model_format'],
    [()=>json('SYNTHETIC model prose'),'model_format'],
    [()=>new Response('{'+'X'.repeat(140*1024)),'model_format'],
    [()=>new Response('{}',{headers:{'content-length':'9999999'}}),'model_format'],
    [()=>new Response('{}',{headers:{'content-encoding':'gzip'}}),'model_format'],
    [()=>{throw new Error('fixture-raw fetch failure SYNTHETIC');},'provider_error'],
  ]) await assert.rejects(use(config(),{fetchImpl:mock}).decide(input),safeError(code));
});

test('timeout bounds inactive adapters and streams; shutdown aborts in-flight dispatch',async()=>{
  const never=()=>new Promise(()=>{});
  await assert.rejects(use(config(),{fetchImpl:never,timeoutMs:12}).decide(input),safeError('model_timeout'));
  let stopped=false;
  const bounded=use(config(),{fetchImpl:async()=>new Response(new ReadableStream({cancel(){stopped=true;}})),timeoutMs:15});
  await assert.rejects(bounded.decide(input),safeError('model_timeout'));
  assert.equal(stopped,true);
  const native=use(config(),{fetchImpl:never,timeoutMs:1000});
  const pending=native.decide(input);
  await native.close();
  await assert.rejects(pending,safeError('cancelled'));
});

async function server(t,handler){
  const instance=createServer(handler);
  await new Promise((resolve,reject)=>{instance.once('error',reject);instance.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{instance.closeAllConnections();return new Promise(resolve=>instance.close(resolve));});
  return 'http://127.0.0.1:'+instance.address().port;
}
test('real literal loopback posts directly and never follows a redirect with an auth header',async t=>{
  let leaked=0, directCalls=0;
  const other=await server(t,(_req,res)=>{leaked++;res.end('SYNTHETIC');});
  const first=await server(t,async(req,res)=>{
    directCalls++;
    assert.equal(req.url,'/v1/chat/completions');
    const data=[];
    for await(const chunk of req)data.push(chunk);
    assert.equal(JSON.parse(Buffer.concat(data)).stream,false);
    if(directCalls===1){
      assert.equal(req.headers.authorization,undefined);
      res.setHeader('content-type','application/json');
      return res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:result}}]}));
    }
    assert.equal(req.headers.authorization,'Bearer '+mockKey);
    res.writeHead(307,{location:other+'/should-not-arrive'});res.end();
  });
  const local=createDarwinHttpTransport({provider:{id:'local',baseUrl:first+'/v1',allowLocal:true,models:[{id:'local-model'}]},model:'local-model'});
  assert.equal(await local.decide(input),result);
  assert.deepEqual(await local.effort('high'),{levels:[],current:'provider-default',accepted:false});
  const auth=use(config(first+'/v1',{allowLocal:true}));
  await assert.rejects(auth.decide(input),safeError('provider_status'));
  assert.equal(directCalls,2);
  assert.equal(leaked,0);
});

test('transient HTTP and network failure retries the exact same guarded POST only once',async()=>{
  for(const failure of [
    ()=>new Response('fixture-raw',{status:502}),
    ()=>new Response('fixture-raw',{status:503}),
    ()=>new Response('fixture-raw',{status:504}),
    ()=>new Response('fixture-raw',{status:429,headers:{'retry-after':'0'}}),
    ()=>{throw Object.assign(new Error('fixture-raw'),{code:'ECONNRESET'});},
    ()=>{throw new TypeError('fixture-raw',{cause:Object.assign(new Error('fixture-raw'),{code:'EAI_AGAIN'})});},
  ]){
    const calls=[],notices=[];
    let guards=0;
    const native=use(config(),{timeoutMs:250,fetchImpl:async(url,opts)=>{
      calls.push({url,method:opts.method,body:opts.body,auth:opts.headers.authorization,redirect:opts.redirect});
      return calls.length===1?failure():json();
    }});
    assert.equal(await native.decide(input,undefined,()=>guards++,{maxRetries:1,onRetry:event=>notices.push(event)}),result);
    assert.equal(guards,2);
    assert.deepEqual(notices,[{attempt:1,maxRetries:1}]);
    assert.deepEqual(calls,[calls[0],calls[0]]);
  }
});

test('non-transient failures and an unaffordable Retry-After do not retry or notify',async()=>{
  for(const [response,code] of [
    [()=>new Response('fixture-raw',{status:302}),'provider_status'],
    [()=>new Response('fixture-raw',{status:401}),'provider_auth'],
    [()=>new Response('fixture-raw',{status:400}),'provider_status'],
    [()=>new Response('fixture-raw',{status:429}),'provider_rate_limit'],
    [()=>new Response('fixture-raw',{status:429,headers:{'retry-after':'junk'}}),'provider_rate_limit'],
    [()=>new Response('fixture-raw',{status:429,headers:{'retry-after':'4'}}),'provider_rate_limit'],
    [()=>json('not JSON'),'model_format'],
    [()=>{throw Object.assign(new Error('fixture-raw'),{code:'ENOTFOUND'});},'provider_error'],
  ]){
    let calls=0;
    const native=use(config(),{timeoutMs:300,fetchImpl:async()=>{calls++;return response();}});
    await assert.rejects(native.decide(input,undefined,undefined,{deadlineMs:Date.now()+100,maxRetries:2,onRetry:()=>assert.fail('unexpected retry')}),safeError(code));
    assert.equal(calls,1);
  }
});

test('attempt slice leaves a real second chance, but cancellation and revoked dispatch block retry',async()=>{
  let calls=0;
  const native=use(config(),{timeoutMs:55,fetchImpl:()=>++calls===1?new Promise(()=>{}):Promise.resolve(json())});
  assert.equal(await native.decide(input,undefined,undefined,{maxRetries:1}),result);
  assert.equal(calls,2);

  calls=0;
  const denied=use(config(),{timeoutMs:250,fetchImpl:async()=>{calls++;return new Response('fixture-raw',{status:503});}});
  let guards=0,retries=0;
  await assert.rejects(denied.decide(input,undefined,()=>{
    if(++guards===2)throw Object.assign(new Error('fixture-raw'),{code:'rapport_changed'});
  },{maxRetries:1,onRetry:()=>retries++}),safeError('rapport_changed'));
  assert.deepEqual([calls,guards,retries],[1,2,0]);

  calls=0;
  const controller=new AbortController();
  const cancelled=use(config(),{timeoutMs:500,fetchImpl:async()=>{
    calls++;
    setTimeout(()=>controller.abort(new Error('fixture-raw')),5);
    return new Response('fixture-raw',{status:503});
  }});
  await assert.rejects(cancelled.decide(input,controller.signal,undefined,{maxRetries:1,onRetry:()=>retries++}),safeError('cancelled'));
  assert.deepEqual([calls,retries],[1,0]);
});

test('a failed retry never dispatches a third attempt and an expired turn never dispatches',async()=>{
  let calls=0,notices=0;
  const native=use(config(),{timeoutMs:300,fetchImpl:async()=>{calls++;return new Response('fixture-raw',{status:504});}});
  await assert.rejects(native.decide(input,undefined,undefined,{deadlineMs:Date.now()-1}),safeError('model_timeout'));
  assert.equal(calls,0);
  await assert.rejects(native.decide(input,undefined,undefined,{maxRetries:1,onRetry:()=>notices++}),safeError('provider_status'));
  assert.deepEqual([calls,notices],[2,1]);
});

test('foreground explicit two-retry budget dispatches three equal attempts; default dispatches only once',async()=>{
  const calls=[],notices=[];
  let succeeds=false,guards=0;
  const native=use(config(),{fetchImpl:async(url,opts)=>{
    calls.push([url,opts.body,opts.headers.authorization]);
    return succeeds&&calls.length===3?json():new Response('fixture-raw',{status:502});
  }});
  await assert.rejects(native.decide(input,undefined,()=>guards++,{onRetry:()=>assert.fail()}),safeError('provider_status'));
  assert.equal(calls.length,1);
  assert.equal(guards,1);

  calls.length=0;
  succeeds=true;guards=0;
  assert.equal(await native.decide(input,undefined,()=>guards++,{
    budgetMs:300,maxRetries:2,onRetry:retry=>notices.push(retry),
  }),result);
  assert.equal(guards,3);
  assert.deepEqual(notices,[{attempt:1,maxRetries:2},{attempt:2,maxRetries:2}]);
  assert.deepEqual(calls,[calls[0],calls[0],calls[0]]);

  // A tiny remainder on a production-sized step cannot support a fresh provider attempt.
  calls.length=0;
  await assert.rejects(native.decide(input,undefined,undefined,{
    budgetMs:120_000,maxRetries:2,deadlineMs:Date.now()+2000,onRetry:()=>assert.fail(),
  }),safeError('provider_status'));
  assert.equal(calls.length,1);
});

test('second foreground retry skips when rate-limit interval cannot fit the turn',async()=>{
  let dispatched=0;
  const notices=[];
  const native=use(config(),{fetchImpl:async()=>{
    dispatched++;
    return dispatched===1?new Response('fixture-raw',{status:504}):
      new Response('fixture-raw',{status:429,headers:{'retry-after':'2'}});
  }});
  await assert.rejects(native.decide(input,undefined,undefined,{
    budgetMs:250,maxRetries:2,onRetry:event=>notices.push(event),
  }),safeError('provider_rate_limit'));
  assert.equal(dispatched,2);
  assert.deepEqual(notices,[{attempt:1,maxRetries:2}]);
});

test('foreground ten-retry cap reports only real attempts and never dispatches attempt twelve',async()=>{
  const calls=[],notices=[];
  const native=use(config(),{fetchImpl:async(url,opts)=>{
    calls.push([url,opts.method,opts.body,opts.headers.authorization]);
    return new Response('fixture-raw',{status:502});
  }});
  await assert.rejects(native.decide(input,undefined,undefined,{
    budgetMs:600,maxRetries:10,onRetry:value=>notices.push(value),
  }),safeError('provider_status'));
  assert.equal(calls.length,11);
  assert.ok(calls.every(call=>JSON.stringify(call)===JSON.stringify(calls[0])));
  assert.deepEqual(notices,Array.from({length:10},(_,i)=>({attempt:i+1,maxRetries:10})));
  await assert.rejects(native.decide(input,undefined,undefined,{maxRetries:11}),safeError('config_error'));
  assert.equal(calls.length,11);
});
