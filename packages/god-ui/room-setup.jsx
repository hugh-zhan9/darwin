import React from 'react';
import {Room2StartForm} from './room-v2.jsx';

export function RoomSetup({projectId, directory, requirement, notifyFeishu, open}) {
  const title = requirement?.requirement?.title ?? requirement?.title ?? '';
  const body = requirement?.requirement?.body ?? requirement?.body ?? '';
  const sourceHeader = [
    requirement?.sourceId ? '来源：' + requirement.sourceId : '',
    requirement?.type ? '类型：' + requirement.type : '',
    requirement?.objectId ? 'ID：' + requirement.objectId : ''
  ].filter(Boolean).join(' · ');
  const goal = [sourceHeader ? '【' + sourceHeader + '】' : '', body || title].filter(Boolean).join('\n\n');
  const requirementRef = (requirement?.sourceId || requirement?.objectId || requirement?.type) ? {
    ...(requirement?.sourceId ? {sourceId: String(requirement.sourceId)} : {}),
    ...(requirement?.type ? {type: String(requirement.type)} : {}),
    ...(requirement?.objectId ? {objectId: String(requirement.objectId)} : {}),
    ...(title ? {title: String(title).slice(0, 200)} : {}),
    ...(requirement?.sourceUrl ? {sourceUrl: String(requirement.sourceUrl)} : {})
  } : null;
  return <Room2StartForm
    compact
    initialProjectId={projectId}
    initialDirectory={directory}
    initialTitle={title}
    initialGoal={goal}
    sourceKey={null}
    requirementRef={requirementRef}
    notifyFeishu={notifyFeishu}
    onStarted={open}
  />;
}
