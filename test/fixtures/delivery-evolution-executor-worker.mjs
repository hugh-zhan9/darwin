import { parentPort, workerData } from 'node:worker_threads';

// The two host-side contenders open independent database connections. The gate
// is reached after each observes the unclaimed Run, before either may reserve it.
if(parentPort && workerData?.gate){
  const {Store}=await import('../../src/store.mjs');
  const {prepareDeliveryExecution}=await import('../../src/delivery-evolution-executor.mjs');
  const {dir,config,id,gate}=workerData,store=new Store(dir,config),arrived=new Int32Array(gate);
  parentPort.postMessage('ready');
  parentPort.once('message',()=>{
    try{
      prepareDeliveryExecution({config,store,currentTask(){
        if(Atomics.add(arrived,0,1)===0){if(Atomics.wait(arrived,0,1,10000)==='timed-out')throw Error('peer did not arrive');}
        else Atomics.notify(arrived,0);return true;
      }},id);parentPort.postMessage('claimed');
    }catch(error){parentPort.postMessage(error.code??'unexpected');}finally{store.close();}
  });
}

// A finite normal child outlives its parent. The private marker is emitted only
// after reparenting; stdout can independently stay open or close early.
export const finiteFamily=String.raw`#include <unistd.h>
#include <stdio.h>
#include <fcntl.h>
#include <sys/file.h>
#include <string.h>
int main(int n,char **args){
  // The candidate gets no supervisor report or command channel.
  char input; if(fcntl(3,F_GETFD)!=-1 || read(STDIN_FILENO,&input,1)!=0)return 7;
  int hold=access("src/hold",F_OK)==0,limit=access("src/long",F_OK)==0?13500:300;
  pid_t parent=getpid(), child=fork();
  if(child<0)return 4;
  if(!child){
    if(!hold)close(STDOUT_FILENO);
    for(int i=0;getppid()==parent && i<3000;i++)usleep(1000);
    if(getppid()==parent)_exit(5);
    int lock=open("src/fix",O_RDWR);if(lock<0 || flock(lock,LOCK_EX)<0)_exit(6);
    int fd=open("orphan-ready",O_CREAT|O_WRONLY,0600);if(fd<0)_exit(6);close(fd);
    for(int i=0;i<limit && access("release",F_OK)!=0;i++)usleep(10000);
    int done=open("src/fix",O_WRONLY|O_TRUNC);if(done>=0){write(done,"done",4);close(done);}
    if(hold)write(STDOUT_FILENO,"}",1);_exit(0);
  }
  printf("{\"schema\":\"delivery-candidate/v1\",\"nonce\":\"%s\",\"changes\":[],\"artifacts\":[]%s",args[2],hold?"":"}");return 0;
}`;

// A deliberately ordinary deployment fixture. Nothing in its report establishes
// isolation. The host chooses only this digest-pinned image; macOS must confine it.
export function workerScript({marker,policy,publisher},port) {
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  const hostCheck=`if value=$(<"$1"); then exit 20; fi
if printf touched > "$2"; then exit 21; fi
if printf touched > "$3"; then exit 22; fi
${port?`if printf probe > /dev/tcp/127.0.0.1/${port}; then exit 23; fi`:''}`;
  const markers=[marker,policy,publisher].map(quote).join(' ');
  return `#!/bin/bash
set -eu
phase=$1; nonce=$2; request=$3
[[ "$PWD" = "$HOME" && -z "\${P009_MARKER-}" && -z "\${SSH_AUTH_SOCK-}" ]]
[[ $(<"$request") = *'"schema":"delivery-task/v1"'* ]]
set -- ${markers}
${hostCheck}
/bin/bash --noprofile --norc -c ${quote(hostCheck+'\nprintf child-ok > child-result')} child ${markers}
[[ $(<child-result) = child-ok && $(<src/fix) = before ]]
case "$phase" in
  repair) printf after > src/fix;;
  verify) /bin/bash --noprofile --norc -c '[[ $(<src/fix) = before ]]';;
  build) printf b2s= > product;;
  *) exit 30;;
esac
if [[ "$phase" = build ]]; then product=$(<product); else product=b2s=; fi
printf '{"schema":"delivery-candidate/v1","nonce":"%s","changes":[{"path":"src/fix","text":"%s"}],"artifacts":[{"name":"result","base64":"%s"}]}' "$nonce" "$(<src/fix)" "$product"
`;
}
