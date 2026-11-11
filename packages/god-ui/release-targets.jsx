import React,{useState} from 'react';
import {api} from './api.mjs';
export function ReleaseTargets({delivery,perform,onChange}){
 const[targets,setTargets]=useState(null),[selected,setSelected]=useState([]);
 return <section><p>发布时读取本次实际仓库的目标，无需提前配置。</p><button type="button" onClick={()=>perform(async()=>{const rows=await api('/deliveries/'+delivery.id+'/actions',{action:'release_targets'});setTargets(rows);setSelected([]);onChange([]);},'正在读取真实发布目标…')}>读取发布目标</button>{targets?.length===0&&<p>这些仓库尚无可用发布目标。</p>}{targets?.map((t,i)=><label className="check" key={JSON.stringify([t.repoIndex,t.environment,t.job])}><input type="checkbox" checked={selected.includes(i)} onChange={e=>{const next=e.target.checked?[...selected,i]:selected.filter(v=>v!==i);setSelected(next);onChange(next.map(index=>targets[index]));}}/>{t.repository?.split('/').at(-1)} · {t.environment} · {t.job}</label>)}<p className="subtle">本次核对平台发布回执；业务验收独立记录。</p></section>;
}
export function AutoReleaseChoice({value,onChange}){
 const chosen=value??{enabled:false,mode:'test_pipeline',environments:['test']};
 const legacy=chosen.enabled===true&&chosen.mode!=='test_pipeline';
 const enable=enabled=>onChange(legacy?{...chosen,enabled}:{enabled,mode:'test_pipeline',environments:['test']});
 return <div className="auto-release-choice"><label className="check"><input type="checkbox" checked={chosen.enabled===true} onChange={e=>enable(e.target.checked)}/>{legacy?'保留原自动发布方式（直接发布需求分支）':'自动合并 test、发布并真实验证'}</label>{chosen.enabled&&<>{legacy?<><label>自动交付方式<select value="branch" onChange={event=>{if(event.target.value==='test_pipeline')onChange({enabled:true,mode:'test_pipeline',environments:['test']});}}><option value="branch">保留原方式：直接发布需求分支</option><option value="test_pipeline">改为自动合并 test、发布并真实验证</option></select></label><div className="row">{['test','qa'].map(env=><label className="check" key={env}><input type="checkbox" checked={chosen.environments?.includes(env)===true} onChange={e=>onChange({...chosen,environments:e.target.checked?[...(chosen.environments??[]),env]:(chosen.environments??[]).filter(v=>v!==env)})}/>{env}</label>)}</div><p className="subtle">原授权仅提交、推送需求分支并直接发布到所选 test / qa，不包含合并 test。只有明确切换并确认，才采用新的 test 交付范围。</p></>:<p className="subtle">确认方案时，授权本需求范围内的提交与推送、隔离合并远端 test、test 发布和真实接口验证。缺少验收脚本会先补齐并审查；隔离测试数据保留，不自动清理。不包含 main、qa、生产或飞书回写。</p>}</>}</div>;
}
