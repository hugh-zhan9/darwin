import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {constants as osConstants} from 'node:os';
// Use the locked SDK's own shell selection, abort semantics and output-drain
// behavior. Only registration/closure tracking is added here.
const sdk = new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent'));
const {getShellConfig,getShellEnv,killProcessTree}=await import(new URL('./utils/shell.js',sdk));
const {waitForChildProcess}=await import(new URL('./utils/child-process.js',sdk));

export function managedBashOperations(record,{shellPath,observeCommands}={}) {
  return {async exec(command,cwd,{onData,signal,timeout,env}) {
    if(process.platform==='win32')throw new Error('当前平台未提供受管进程组结束证明。');
    if(signal?.aborted)throw new Error('aborted');
    if(timeout!==undefined&&(!Number.isFinite(timeout)||timeout<=0||timeout*1000>2147483647))throw new Error('Invalid timeout');
    const id=randomUUID();
    // Persist before spawning: shell startup can have effects before stdin is
    // released. Missing PID/exit receipt always remains unknown, not unsubmitted.
    await record({id,state:'starting',processGroupId:null});
    const {shell}=getShellConfig(shellPath);
    const child=spawn(shell,['-s'],{cwd,env:env??getShellEnv(),detached:true,stdio:['pipe','pipe','pipe']});
    const ended=waitForChildProcess(child);void ended.catch(()=>{});
    child.stdin.on('error',()=>{});child.stdout.on('data',onData);child.stderr.on('data',onData);
    let timer,timedOut=false;
    const abort=()=>{if(child.pid)killProcessTree(child.pid);};
    try {
      if(!Number.isSafeInteger(child.pid))throw new Error('Bash process identity unknown');
      await record({id,state:'running',processGroupId:child.pid});
      if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
      if(timeout!==undefined)timer=setTimeout(()=>{timedOut=true;abort();},timeout*1000);
      child.stdin.end(command+'\n');
      const code=await ended;
      const exitCode=code??(child.signalCode?128+(osConstants.signals[child.signalCode]??0):null);
      await record({id,state:'exited',processGroupId:child.pid,exitCode},exitCode>0 && !signal?.aborted && !timedOut && observeCommands?.() ? {command,cwd}:undefined);
      if(signal?.aborted)throw new Error('aborted');
      if(timedOut)throw new Error(`timeout:${timeout}`);
      return {exitCode};
    } finally {
      // Closing an unreleased stdin is cleanup, never proof that shell startup
      // had no effect. Incomplete registration stays durable and blocks handoff.
      child.stdin.end();clearTimeout(timer);signal?.removeEventListener('abort',abort);
    }
  }};
}

export function assertPiExecutionEnded(evidence,turnId,probe=process.kill.bind(process)) {
  const fail=()=>{throw Object.assign(new Error('Pi 受管轮次、工具或进程组结束尚未确认。'),{code:'execution_children_unknown'});};
  if(!evidence||evidence.executionUnknown===true||evidence.turnId!==turnId||!evidence.settledStatus||!Array.isArray(evidence.toolGroups)||!Array.isArray(evidence.pendingToolUseIds)||evidence.pendingToolUseIds.length||!Array.isArray(evidence.pendingTaskIds)||evidence.pendingTaskIds.length)fail();
  for(const group of evidence.toolGroups){
    if(!group.id||group.state!=='exited'||!Number.isSafeInteger(group.processGroupId)||group.processGroupId<=1||!Number.isInteger(group.exitCode))fail();
    try{probe(-group.processGroupId,0);fail();}catch(error){if(error.code!=='ESRCH')throw error;}
  }
}
