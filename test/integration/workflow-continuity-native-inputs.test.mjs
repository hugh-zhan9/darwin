import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {CodexRpc} from '../../src/rpc.mjs';
async function until(fn){for(let i=0;i<600;i++){const value=await fn();if(value)return value;await delay(20);}throw Error('native input probe timed out');}

test('native receipt does not attest shell environment: identical command and source can observe different inputs',{timeout:35000},async t=>{
 const root=realpathSync(mkdtempSync('/tmp/darwin-native-inputs-')),home=join(root,'home'),cwd=join(root,'project'),socket=join(root,'rpc.sock');mkdirSync(home);mkdirSync(cwd);
 writeFileSync(join(cwd,'probe.mjs'),'process.stdout.write(process.env.DARWIN_CONTINUITY_PROBE ?? "MISSING");\n');
 const command=process.execPath+' '+join(cwd,'probe.mjs');let invocation=0;const bodies=[];
 const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);bodies.push(body);const runTool=++invocation%2===1;const tool=body.tools.find(x=>/exec_command$/.test(x.name));if(runTool&&!tool){res.writeHead(500);return res.end(JSON.stringify({error:'exec_command not advertised'}));}
  const output=runTool?[{id:'call-'+invocation,type:'function_call',name:tool.name,call_id:'call-'+invocation,arguments:JSON.stringify({cmd:command,shell:'/bin/zsh',login:true,max_output_tokens:1000,yield_time_ms:1000})}]:[{id:'message-'+invocation,type:'message',role:'assistant',content:[{type:'output_text',text:'PROBE_DONE',annotations:[]}]}];
  res.writeHead(200,{'content-type':'text/event-stream'});for(const event of [{type:'response.created',response:{id:'response-'+invocation,status:'in_progress',output:[]}},{type:'response.output_item.done',output_index:0,item:output[0]},{type:'response.completed',response:{id:'response-'+invocation,status:'completed',output,usage:{input_tokens:100,output_tokens:10,total_tokens:110}}}])res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);res.end();});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 writeFileSync(join(home,'config.toml'),`model="fixture-model"\nmodel_provider="fixture"\n[features]\nenable_request_compression=false\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`);
 const child=spawn('/opt/homebrew/bin/codex',['app-server','--listen','unix://'+socket],{env:{HOME:home,CODEX_HOME:home,PATH:process.env.PATH,SHELL:'/bin/zsh',NO_PROXY:'127.0.0.1'},stdio:['ignore','ignore','pipe']});child.stderr.resume();let rpc;
 t.after(async()=>{rpc?.close();if(child.exitCode===null){const done=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await done;}server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});});
 await until(()=>existsSync(socket));rpc=new CodexRpc({socketPath:socket});await rpc.initialize();const completed=[];rpc.on('notification',event=>{if(event.method==='turn/completed')completed.push(event.params.turn.id);});
 const {thread}=await rpc.request('thread/start',{cwd,sandbox:'danger-full-access',approvalPolicy:'never'});const items=[];
 for(const value of ['INPUT_A','INPUT_B']){
  writeFileSync(join(home,'.zshenv'),`export DARWIN_CONTINUITY_PROBE=${value}\n`);
  const {turn}=await rpc.request('turn/start',{threadId:thread.id,input:[{type:'text',text:'run the controlled probe once'}]});await until(()=>completed.includes(turn.id));
  const result=await rpc.request('thread/read',{threadId:thread.id,includeTurns:true});const row=result.thread.turns.find(x=>x.id===turn.id).items.find(x=>x.type==='commandExecution');assert.ok(row,JSON.stringify(result.thread.turns));items.push(row);
 }
 assert.equal(items[0].command,items[1].command);assert.equal(items[0].cwd,items[1].cwd);assert.equal(items[0].exitCode,0);assert.equal(items[1].exitCode,0);assert.match(items[0].aggregatedOutput,/INPUT_A/);assert.match(items[1].aggregatedOutput,/INPUT_B/);assert.equal(Object.hasOwn(items[0],'env'),false);assert.equal(Object.hasOwn(items[1],'env'),false);
 t.diagnostic(JSON.stringify({nativeCommand:items[0].command,cwdUnchanged:true,sourceUnchanged:true,envAttested:false,outputs:items.map(x=>x.aggregatedOutput.trim())}));
});
