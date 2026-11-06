import React,{useState} from 'react';
import {api} from './api.mjs';
export function ReleaseTargets({delivery,perform,onChange}){
 const[targets,setTargets]=useState(null),[selected,setSelected]=useState([]);
 return <section><p>发布时读取本次实际仓库的目标，无需提前配置。</p><button type="button" onClick={()=>perform(async()=>{const rows=await api('/deliveries/'+delivery.id+'/actions',{action:'release_targets'});setTargets(rows);setSelected([]);onChange([]);},'正在读取真实发布目标…')}>读取发布目标</button>{targets?.length===0&&<p>这些仓库尚无可用发布目标。</p>}{targets?.map((t,i)=><label className="check" key={JSON.stringify([t.repoIndex,t.environment,t.job])}><input type="checkbox" checked={selected.includes(i)} onChange={e=>{const next=e.target.checked?[...selected,i]:selected.filter(v=>v!==i);setSelected(next);onChange(next.map(index=>targets[index]));}}/>{t.repository?.split('/').at(-1)} · {t.environment} · {t.job}</label>)}<p className="subtle">本次核对平台发布回执；业务验收独立记录。</p></section>;
}
export function AutoReleaseChoice({value,onChange}){
 const chosen=value??{enabled:false,environments:['test']};
 return <div className="auto-release-choice"><label className="check"><input type="checkbox" checked={chosen.enabled===true} onChange={e=>onChange({enabled:e.target.checked,environments:chosen.environments?.length?chosen.environments:['test']})}/>开发与审查通过后自动发布（仅 test / qa）</label>{chosen.enabled&&<><div className="row">{['test','qa'].map(env=><label className="check" key={env}><input type="checkbox" checked={chosen.environments?.includes(env)===true} onChange={e=>onChange({...chosen,environments:e.target.checked?[...(chosen.environments??[]),env]:(chosen.environments??[]).filter(v=>v!==env)})}/>{env}</label>)}</div><p className="subtle">确认方案后，授权本需求隔离分支自动提交、推送并发布到所选环境；不合并主分支。目标不明确时停下来选择，不自动发布生产。</p></>}</div>;
}
