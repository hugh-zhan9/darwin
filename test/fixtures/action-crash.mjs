// Isolated child simulates external acceptance followed by process loss before receipt.
import { readFileSync, writeFileSync } from 'node:fs';
import { Store } from '../../src/store.mjs';
import { WorkItems } from '../../src/workitems.mjs';
const [state,configFile,factFile,draftId,remoteFile]=process.argv.slice(2),config=JSON.parse(readFileSync(configFile)),fact=JSON.parse(readFileSync(factFile));
const store=new Store(state,config),provider={authenticate:async s=>({host:s.host,account:s.account}),read:async()=>fact,availableActions:async()=>['comment','close'],performAction:async(_s,a)=>{writeFileSync(remoteFile,a.payload.body);process.exit(0);},reconcileAction:async()=>({state:'unknown'})};
const work=new WorkItems({gateway:{store,config,runs:{},project:p=>config.projects[p]},providers:{github:provider}}),d=store.externalDraft(draftId);
await work.confirmAction(d.id,d.revision);
throw Error('crash boundary was not reached');
