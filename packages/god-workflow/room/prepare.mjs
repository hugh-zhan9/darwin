import { sourceObjectKey } from '../../god-core/ownership.mjs';
import { requireValue } from '../../god-core/errors.mjs';
import { hash } from '../store.mjs';
import { RoomTemplates } from './templates.mjs';
import { RoomStart } from './start.mjs';
import { fields, resolveTeam, validateMembers } from './team.mjs';

const prepareFields = ['projectId', 'objectId', 'type', 'sourceId', 'selectionId', 'directoryMode', 'directory', 'templateId', 'templateRevision', 'members', 'requestKey'];
export class RoomPreparation {
  constructor(workflow) { this.w = workflow; this.db = workflow.db; this.templates = new RoomTemplates(workflow); }
  room(sourceKey) { return this.db.all('room').find(row => row.sourceKey === sourceKey); }
  // Host-only result includes the source fences; HTTP returns view() below.
  async resolve(input) {
    fields(input, prepareFields, 'invalid_request');
    const template = this.templates.get(input.templateId);
    requireValue(template.revision === input.templateRevision, 'stale_action', '团队模板已变化，请重新准备。');
    const members = validateMembers(input.members ?? template.members);
    let sourceId = input.sourceId ?? this.w.project(input.projectId).sourceId;
    if (input.selectionId) sourceId = (await this.w.catalog.deliverySource(input.projectId, input.selectionId, input.objectId, input.type)).id;
    if (sourceId === 'local-' + input.projectId && !this.w.g.store.sourceBinding(sourceId)) this.w.ensureLocalSource(input.projectId);
    const source = this.w.g.store.sourceBinding(sourceId);
    requireValue(source, 'identity_changed', '需求来源已变化。', 403);
    const identity = { sourceBindingRevision: source.bindingRevision, authGeneration: source.authGeneration };
    const prepared = await this.w.prepare(input.projectId, input.objectId, input.type, sourceId, undefined, input);
    this.assertCurrent({ ...prepared, ...identity, templateId: template.id, templateRevision: template.revision });
    const team = await resolveTeam(members, this.w.g.agents, prepared.directory ?? prepared.repositories[0]);
    this.assertCurrent({ ...prepared, ...identity, templateId: template.id, templateRevision: template.revision });
    const result = { ...prepared, ...identity, templateId: template.id, templateRevision: template.revision, configuredMembers: members, team };
    // Platform status, schedules and raw versions do not change adopted content.
    // snapshotId already binds the existing source contentDigest contract.
    const basis = { projectId: result.projectId, sourceId: result.sourceId, sourceKey: result.sourceKey,
      integrationDigest:result.integrationDigest, releaseBinding:result.releaseBinding??null, snapshotId: result.snapshotId, materialDigest: result.materialDigest ?? null, mappingRevision: result.mappingRevision, ...identity,
      templateId: result.templateId, templateRevision: result.templateRevision, configuredMembers: members, teamHash: team.teamHash,
      repositories: result.repositories, directory: result.directory ?? null, directoryMode: result.directoryMode === true };
    return { ...result, prepareHash: hash(basis) };
  }
  assertCurrent(p) {
    const source = this.w.g.store.sourceBinding(p.sourceId);
    requireValue(source && source.bindingRevision === p.sourceBindingRevision && source?.authGeneration === p.authGeneration, 'identity_changed', '准备期间需求来源身份已变化。', 403);
    const snapshot = this.db.get('snapshot', p.snapshotId);
    requireValue(snapshot?.sourceId === source.id && snapshot.sourceIdentity && snapshot.sourceIdentity.account === source.config.account && sourceObjectKey(snapshot.sourceIdentity, snapshot.fact) === sourceObjectKey(source.config, snapshot.fact), 'identity_changed', '需求快照属于其他来源身份，请重新核对连接。', 403);
    requireValue(this.w.effectiveIntegrations(this.w.project(p.projectId)).integrationDigest===p.integrationDigest,'integration_snapshot_changed','集成设置已变化，请重新准备。');
    requireValue(this.w.project(p.projectId).revision === p.mappingRevision && this.templates.get(p.templateId).revision === p.templateRevision, 'stale_action', '项目或团队模板已变化，请重新准备。');
  }
  view(p) {
    return { integrationDigest:p.integrationDigest,integrations:p.integrationSnapshot?{flux:{enabled:p.integrationSnapshot.flux.enabled},loopx:{enabled:p.integrationSnapshot.loopx.enabled},origin:p.origin}:{flux:{enabled:true},loopx:{enabled:true},origin:'legacy'},roomId: this.room(p.sourceKey)?.id ?? null, projectId: p.projectId, sourceId: p.sourceId, snapshotId: p.snapshotId, mappingRevision: p.mappingRevision,
      requirement: p.requirement, repositories: p.repositories, ...(p.directoryMode ? { directoryMode: true, directory: p.directory } : {}), existingDeliveryId: p.existingDeliveryId,
      templateId: p.templateId, templateRevision: p.templateRevision, members: p.team.members ?? p.configuredMembers, teamHash: p.team.teamHash, prepareHash: p.prepareHash,
      missing: p.team.missing, frozen: false, canStart: p.team.missing.length === 0, unavailableReason: p.team.missing.length ? '请补齐所选成员的 Agent 或模型配置。' : null };
  }
  async prepare(input) { return this.view(await this.resolve(input)); }
  async start(input) {
    const result = await new RoomStart(this).start(input);
    if (result.created && !result.duplicate) this.w.track(this.w.roomRunner.schedule(result.deliveryId).catch(error => this.w.roomRunner.block(result.deliveryId, error)));
    return { ...result, state: this.w.readable(result.deliveryId).state };
  }
  detail(id) {
    const room = this.db.get('room', id); requireValue(room, 'not_found', '小黑屋不存在。', 404);
    const deliveries = this.db.all('delivery').filter(d => d.roomId === id).sort((a,b) => b.createdAt - a.createdAt);
    return { id: room.id, revision: room.revision, activeDeliveryId: room.activeDeliveryId ?? null, title: deliveries[0]?.title ?? '', deliveries: deliveries.map(d => ({ id: d.id, title: d.title, stage: d.stage, state: d.state, createdAt: d.createdAt })) };
  }
}
