import React from 'react';
import {requestKey} from './api.mjs';
import {Room2StartForm} from './room-v2.jsx';

const profiles = {
  coordinator: '主协调员（只读）',
  developer: '开发成员',
  reviewer: '独立审核员（只读）',
  observer: '观察/设计成员（只读）'
};
const profileShort = {
  coordinator: '主协调',
  developer: '开发',
  reviewer: '独立审核',
  observer: '观察/设计'
};
const backendLabels = { codex: 'Codex', agy: 'AGY', claude: 'Claude' };

export function TeamEditor({members, onChange, disabled = false}) {
  const update = (index, patch) => onChange(members.map((member, i) => i === index ? {...member, ...patch} : member));
  const counts = {coordinator: 0, developer: 0, reviewer: 0, observer: 0};
  const backends = new Map();
  for (const member of members) {
    if (member.profile in counts) counts[member.profile]++;
    const key = member.backend || 'codex';
    backends.set(key, (backends.get(key) || 0) + 1);
  }
  const teamValid = counts.coordinator === 1 && counts.developer >= 1 && counts.reviewer >= 1;
  const defaultNewBackend = ['codex', 'agy'].includes(members[0]?.backend) ? members[0].backend : 'codex';

  function addMember() {
    onChange([
      ...members,
      {
        memberId: 'member-' + requestKey(),
        name: '新成员',
        roleLabel: '测试成员',
        responsibilities: '执行分配的测试与验证。',
        profile: 'developer',
        backend: defaultNewBackend
      }
    ]);
  }

  return <fieldset className="room-team-editor" disabled={disabled}>
    <legend className="room-team-legend">团队成员</legend>
    <div className="room-team-head">
      <div className="room-team-head-copy">
        <div className="room-team-title-row">
          <h3>团队成员</h3>
          <span className="room-team-count">{members.length} / 16</span>
          <span className={'room-team-check ' + (teamValid ? 'is-ok' : 'is-warn')}>
            主协调 {counts.coordinator} · 开发 {counts.developer} · 审核 {counts.reviewer}
            {counts.observer ? ` · 观察 ${counts.observer}` : ''}
          </span>
          {[...backends.entries()].map(([key, count]) => (
            <span key={key} className={'room2-backend-pill is-' + key}>
              {backendLabels[key] || key} ×{count}
            </span>
          ))}
        </div>
        <p className="subtle room-team-hint">
          需包含 1 名主协调员、至少 1 名开发员和 1 名独立审核员；成员可用同一种 Agent，开始后配置固定。
        </p>
      </div>
      <button type="button" className="room-add-member-btn" disabled={members.length >= 16} onClick={addMember}>
        添加自定义成员
      </button>
    </div>
    <div className="room-member-grid">
      {members.map((member, index) => {
        const backendKey = member.backend || 'codex';
        const modelText = member.model?.trim() || '';
        return <section className={'room-member-editor is-backend-' + backendKey} key={member.memberId}>
          <header className="room-member-head">
            <div className="room-member-title">
              <span className="room-member-num">{String(index + 1).padStart(2, '0')}</span>
              <strong className="room-member-name">{member.name?.trim() || `成员 ${index + 1}`}</strong>
              <span className="room-member-role">{profileShort[member.profile] || member.profile}</span>
              <span className={'room2-backend-pill is-' + backendKey}>
                {backendLabels[backendKey] || backendKey}{modelText ? ' · ' + modelText : ''}
              </span>
            </div>
            <button
              type="button"
              className="room-member-remove"
              onClick={() => onChange(members.filter((_, i) => i !== index))}
              disabled={members.length <= 3}
            >移除成员 {index + 1}</button>
          </header>
          <div className="room-fields room-fields-identity">
            <label>
              <span>成员名称</span>
              <input value={member.name} maxLength={100} placeholder="例如：协调员" onChange={e => update(index, {name: e.target.value})}/>
            </label>
            <label>
              <span>职责名称</span>
              <input value={member.roleLabel} maxLength={100} placeholder="例如：主协调员" onChange={e => update(index, {roleLabel: e.target.value})}/>
            </label>
          </div>
          <div className="room-fields room-fields-runtime">
            <label>
              <span>执行类型</span>
              <select value={member.profile} onChange={e => update(index, {profile: e.target.value})}>
                {Object.entries(profiles).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
              </select>
            </label>
            <label>
              <span>Agent</span>
              <select value={member.backend} onChange={e => update(index, {backend: e.target.value})}>
                <option value="codex">Codex</option>
                <option value="agy">AGY</option>
                {member.backend === 'claude' && <option value="claude">Claude（已停用）</option>}
              </select>
            </label>
            <label>
              <span>模型（可选）</span>
              <input
                value={member.model ?? ''}
                placeholder="默认模型"
                onChange={e => {
                  const next = {...member};
                  if (e.target.value.trim()) next.model = e.target.value;
                  else delete next.model;
                  onChange(members.map((m, i) => i === index ? next : m));
                }}
              />
            </label>
          </div>
          <label className="room-field-resp">
            <span>职责说明</span>
            <textarea
              rows={2}
              value={member.responsibilities}
              maxLength={8000}
              placeholder="描述该成员在团队中的具体职责与协作边界"
              onChange={e => update(index, {responsibilities: e.target.value})}
            />
          </label>
        </section>;
      })}
    </div>
  </fieldset>;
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
