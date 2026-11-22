import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DeliveryToolRepository } from './evolution-repository.mjs';
import { githubRepository, githubReleaseRef } from './delivery-evolution-policy.mjs';
import { publicationTransport, requirePublication as require } from './delivery-evolution-channel.mjs';

const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const gitEnv = {
  PATH:'/usr/bin:/bin', HOME:homedir(), LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'https:ssh', GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1',
  GIT_SSH_COMMAND:'/usr/bin/ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes',
};
const settings = [
  '-c','core.hooksPath=/dev/null','-c','http.followRedirects=false','-c','gc.auto=0','-c','maintenance.auto=false',
  ...(process.platform==='darwin'?['-c','credential.helper=osxkeychain']:[]),
];

function command(args, cwd='/', {launched,released}={}) {
  return new Promise((resolve,reject)=>{
    const env={...gitEnv,...(cwd==='/' && {GIT_DIR:'/dev/null'}),...(process.env.SSH_AUTH_SOCK && {SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK})};
    const argv=[...settings,...args];
    // Publish the sender PID before exec replaces the waiting shell with Git.
    // If the gateway exits before releasing the pipe, the shell sees EOF.
    const gated=['-c','IFS= read -r ready && [ "$ready" = ready ] && exec /usr/bin/git "$@"','git',...argv];
    let launchError;
    const child=execFile(launched?'/bin/sh':'/usr/bin/git',launched?gated:argv,
      {cwd,env,maxBuffer:65536,timeout:60000,killSignal:'SIGKILL'},(error,stdout)=>{
        if(launchError)reject(launchError);
        else if(error && (typeof error.code!=='number' || error.signal))reject(Object.assign(Error('formal_git_transport_unknown'),{code:'formal_git_transport_unknown'}));
        else resolve({status:error?.code??0,stdout});
      });
    if(child.pid && launched){
      child.stdin.on('error',error=>{launchError??=error;});
      try{
        launched(child.pid); // Persist the launcher and check live authority while Git is still waiting.
        child.stdin.end('ready\n');
        released();
      }catch(error){launchError=error;child.stdin.end();}
    }
  });
}

function assertTarget({remote,releaseRef}) {
  require(githubRepository(remote) && githubReleaseRef(releaseRef),'formal_git_target_invalid');
}

// Git passes the advertised old object to the host's pre-push check. Requiring
// that exact object also fences branch deletion between ls-remote and push.
// Receive-pack compares the same old object when it updates the ref.
const shellPath = value => "'"+value.replaceAll("'","'\\''")+"'";
function writeGuard(dir, {commit, releaseRef, expectedOldHead}, admission) {
  const hooks=join(dir,'hooks');mkdirSync(hooks,{mode:0o700});
  writeFileSync(join(hooks,'pre-push'),`#!/bin/sh
if ! IFS= read -r advertised; then
  printf '%s\\n' skipped > push-guard
  exit 0
fi
if [ "$advertised" != '${commit} ${commit} ${releaseRef} ${expectedOldHead}' ] || IFS= read -r extra; then
  printf '%s\\n' refused > push-guard
  exit 1
fi
printf '%s\\n' approved > push-guard || exit 1
# This host-generated guard runs before send-pack transmits any update.
# Keep evidence outside the disposable clone for read-only recovery. No
# update is allowed before the host has recorded the original Git process.
[ -f ${shellPath(admission.launcher)} ] || exit 1
umask 077
printf '%s\\n' '${admission.token}' > ${shellPath(admission.file)}
`,{flag:'wx',mode:0o700});
  return hooks;
}

export class DeliveryGitPublication {
  constructor(config, execute=command) { this.config=config;this.execute=execute; }

  async head(binding) {
    assertTarget(binding);
    const {status,stdout}=await this.execute(['ls-remote','--exit-code','--heads','--refs','--',binding.remote,binding.releaseRef]);
    if(status===2 && stdout==='')return null;
    const [head]=stdout.split('\t');
    require(status===0 && oid(head) && stdout===`${head}\t${binding.releaseRef}\n`,
      'formal_git_readback_unconfirmed');
    return head;
  }

  async push(context, reserve, admission, launch) {
    const {binding,commit,tree,root,refName}=context, {remote,releaseRef,expectedOldHead}=binding;
    assertTarget(binding);
    require(oid(commit) && oid(tree) && oid(expectedOldHead) && commit.length===expectedOldHead.length,'formal_git_source_invalid');
    const objects=new DeliveryToolRepository(root).publicationObjects({ref:refName,commit,tree,base:expectedOldHead});
    const dir=publicationTransport(this.config);
    try {
      const format=commit.length===40?'sha1':'sha256';
      require((await this.execute(['init','--bare','--quiet','--template=',`--object-format=${format}`,dir])).status===0,'formal_git_storage_invalid');
      writeFileSync(join(dir,'objects','info','alternates'),objects+'\n',{flag:'wx',mode:0o600});
      const raw=await this.execute(['rev-list','--parents','-n','1',commit],dir);
      const parsedTree=await this.execute(['rev-parse','--verify',commit+'^{tree}'],dir);
      require(raw.status===0 && raw.stdout===`${commit} ${expectedOldHead}\n` && parsedTree.status===0 && parsedTree.stdout===`${tree}\n`,
        'formal_git_source_invalid');
      const hooks=writeGuard(dir,{commit,releaseRef,expectedOldHead},admission);
      reserve();
      const {status,stdout}=await this.execute(['-c',`core.hooksPath=${hooks}`,'push','--porcelain','--no-force','--no-follow-tags',
        '--recurse-submodules=no','--no-signed','--',remote,`${commit}:${releaseRef}`],dir,launch);
      const marker=join(dir,'push-guard'), guard=lstatSync(marker,{throwIfNoEntry:false}) && readFileSync(marker,'utf8').trim();
      const exact=`${commit}:${releaseRef}`;
      const [flag,,summary]=stdout.split('\n').map(line=>line.split('\t')).find(row=>row[1]===exact)??[];
      if(guard==='refused' || guard==='skipped' && status===0 && flag==='=' ||
          status===1 && flag==='!' && /^\[(?:remote )?rejected\]/.test(summary))return 'rejected';
      require(status===0 && guard==='approved' && flag===' ','formal_git_transport_unknown');
      return 'sent';
    } finally { rmSync(dir,{recursive:true,force:true}); }
  }
}
