import {contextInstanceId} from '../../src/agents/context-health.mjs';
import {assertPiExecutionEnded} from '../../src/agents/pi-execution.mjs';
import {MANAGED_EXECUTION_AGENT_IDS} from '../../src/agents/registry.mjs';
import {assertAgentExecutionEnded,assertProcessGroupEnded} from './agent-execution.mjs';

// Closure facts only; scheduling and adoption belong to the caller.
export async function assertSegmentExecutionEnded(store,agent,sessionId,turnId){
    const binding=store.continuityForSession?.(sessionId);if(binding&&!matchesContinuityAgent(agent,binding.logical.backend,binding.segment.instanceId))throw Object.assign(new Error('原Agent实例已变化，未读取原执行事实。'),{code:'continuity_identity_changed'});
    await assertAgentExecutionEnded(agent,{sessionId,turnId,submitted:true});
    if(typeof agent.assertSegmentExecutionEnded==='function')await agent.assertSegmentExecutionEnded(sessionId,turnId);
    for(const run of store.runsForSession(sessionId)){
      if(run.turnId&&run.executionGroup){
        if(agent.id==='pi')assertPiExecutionEnded(run.executionGroup,run.turnId);
        else if(MANAGED_EXECUTION_AGENT_IDS.includes(agent.id)){
          if(!run.executionGroup.settledStatus||run.executionGroup.executionUnknown)throw Object.assign(new Error('历史受管轮次缺少结束证明。'),{code:'execution_children_unknown'});
          assertProcessGroupEnded(run.executionGroup,run.turnId);
        }
      }else if(run.turnId&&run.logicalSessionId&&MANAGED_EXECUTION_AGENT_IDS.includes(agent.id))throw Object.assign(new Error('历史受管轮次的登记事实缺失。'),{code:'execution_children_unknown'});
      for(const group of run.hostToolGroups??[]){
        if(group.state!=='exited'||!Number.isSafeInteger(group.processGroupId)||group.processGroupId<=1)throw Object.assign(new Error('历史宿主工具终态未确认。'),{code:'execution_children_unknown'});
        let absent=false;try{process.kill(-group.processGroupId,0);}catch(error){absent=error.code==='ESRCH';}
        if(!absent)throw Object.assign(new Error('历史宿主工具进程组仍活动或未知。'),{code:'execution_children_unknown'});
      }
    }
    await assertAgentExecutionEnded(agent,{sessionId,turnId,submitted:true});
  }

export const continuityCheckpoint='请在当前轮次协作让出：完成已开始且可以结束的受管工具工作，不开启新的业务动作；总结目标、进展、已接受决定、未完成意图及未知结果，然后结束本轮。不把检查点当作业务验收通过，不重放已执行命令或外部操作。';

export function matchesContinuityAgent(agent,backend,instanceId){try{return !!agent?.available&&agent.id===backend&&typeof instanceId==='string'&&!!instanceId&&contextInstanceId(backend,agent.discoveryIdentity?.())===instanceId;}catch{return false;}}
