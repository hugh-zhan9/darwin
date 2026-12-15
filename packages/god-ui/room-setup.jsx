import React from 'react';
import {requestKey} from './api.mjs';
import {Room2StartForm} from './room-v2.jsx';

const profiles={coordinator:'主协调员（只读）',developer:'开发成员',reviewer:'独立审核员（只读）',observer:'观察/设计成员（只读）'};
export function TeamEditor({members,onChange,disabled=false}){
 const update=(index,patch)=>onChange(members.map((member,i)=>i===index?{...member,...patch}:member));
 return <fieldset className="room-team-editor" disabled={disabled}><legend>本次团队</legend><p className="subtle">一名主协调员、至少一名开发员和一名独立审核员。成员可用同一种 Agent；开始后团队和模型固定。</p>
 {members.map((member,index)=><section className="room-member-editor" key={member.memberId}><header className="row between"><strong>成员 {index+1}</strong><button type="button" onClick={()=>onChange(members.filter((_,i)=>i!==index))} disabled={members.length<=3}>移除成员 {index+1}</button></header><div className="room-fields"><label>成员名称<input value={member.name} maxLength={100} onChange={e=>update(index,{name:e.target.value})}/></label><label>职责名称<input value={member.roleLabel} maxLength={100} onChange={e=>update(index,{roleLabel:e.target.value})}/></label><label>执行类型<select value={member.profile} onChange={e=>update(index,{profile:e.target.value})}>{Object.entries(profiles).map(([value,label])=><option value={value} key={value}>{label}</option>)}</select></label><label>Agent<select value={member.backend} onChange={e=>update(index,{backend:e.target.value})}><option value="codex">Codex</option><option value="claude">Claude</option><option value="agy">AGY</option></select></label><label>模型（可选）<input value={member.model??''} placeholder="沿用可解析的本机默认模型" onChange={e=>{const next={...member};if(e.target.value.trim())next.model=e.target.value;else delete next.model;onChange(members.map((m,i)=>i===index?next:m));}}/></label></div><label>职责说明<textarea value={member.responsibilities} maxLength={8000} onChange={e=>update(index,{responsibilities:e.target.value})}/></label></section>)}
 <button type="button" disabled={members.length>=16} onClick={()=>onChange([...members,{memberId:'member-'+requestKey(),name:'新成员',roleLabel:'测试成员',responsibilities:'执行分配的测试与验证。',profile:'developer',backend:members[0]?.backend??'codex'}])}>添加自定义成员</button></fieldset>;
}
export function RoomSetup({projectId,directory,requirement,notifyFeishu,open}){
 const title=requirement?.requirement?.title??requirement?.title??'';
 const body=requirement?.requirement?.body??requirement?.body??'';
 const sourceHeader=[
  requirement?.sourceId?'来源：'+requirement.sourceId:'',
  requirement?.type?'类型：'+requirement.type:'',
  requirement?.objectId?'ID：'+requirement.objectId:''
 ].filter(Boolean).join(' · ');
 const goal=[sourceHeader?'【'+sourceHeader+'】':'',body||title].filter(Boolean).join('\n\n');
 return <Room2StartForm
  compact
  initialProjectId={projectId}
  initialDirectory={directory}
  initialTitle={title}
  initialGoal={goal}
  sourceKey={null}
  notifyFeishu={notifyFeishu}
  onStarted={open}
 />;
}
