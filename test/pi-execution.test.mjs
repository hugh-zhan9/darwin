import test from 'node:test';
import assert from 'node:assert/strict';
import {assertPiExecutionEnded} from '../src/agents/pi-execution.mjs';
const proof=()=>({turnId:'turn',settledStatus:'completed',pendingTaskIds:[],pendingToolUseIds:[],toolGroups:[{id:'tool',state:'exited',processGroupId:1234,exitCode:0}]});
const absent=()=>{throw Object.assign(new Error('absent'),{code:'ESRCH'});};
test('Pi closure requires exact durable native settlement and every registered tool/group',()=>{
 assert.doesNotThrow(()=>assertPiExecutionEnded(proof(),'turn',absent));
 for(const patch of [null,{...proof(),turnId:'other'},{...proof(),settledStatus:undefined},{...proof(),pendingTaskIds:['background']},{...proof(),pendingToolUseIds:['tool']},{...proof(),toolGroups:undefined},{...proof(),executionUnknown:true},{...proof(),toolGroups:[{id:'tool',state:'starting',processGroupId:null}]},{...proof(),toolGroups:[{id:'tool',state:'running',processGroupId:1234}]}])assert.throws(()=>assertPiExecutionEnded(patch,'turn',absent),e=>e.code==='execution_children_unknown');
 assert.throws(()=>assertPiExecutionEnded(proof(),'turn',()=>{}),e=>e.code==='execution_children_unknown');
 assert.throws(()=>assertPiExecutionEnded(proof(),'turn',()=>{throw Object.assign(new Error('denied'),{code:'EPERM'});}),e=>e.code==='EPERM');
});
