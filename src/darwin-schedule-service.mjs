import { assertProjectRoot } from './darwin-chat-tools.mjs';
import { watchContinuity } from './darwin-continuity.mjs';

// Deliberately no server socket, provider, daemonizing or installation. A
// supervisor owns restart policy; ContinuityStore owns exact durable claims.
export async function serveDarwinSchedules(store,{emit=()=>{}}={}) {
  const controller=new AbortController(), {signal}=controller;
  const onInt=()=>controller.abort('SIGINT');
  const onTerm=()=>controller.abort('SIGTERM');
  process.on('SIGINT',onInt);
  process.on('SIGTERM',onTerm);
  try {
    assertProjectRoot(store.root);
    store.read(); // Validate the store without claiming work.
    const project=store.scope.project;
    emit({event:'ready',project,profile:'node-syntax/v1'});
    await watchContinuity(store,{signal,emit:notice=>{
      if(!signal.aborted) {
        const {id,scheduleId,goalId,state,at}=notice;
        emit({event:'notice',project,id,scheduleId,goalId,state,at});
      }
    }});
    emit({event:'stopped',project,signal:signal.reason});
  } finally {
    process.off('SIGINT',onInt);
    process.off('SIGTERM',onTerm);
  }
}
