import { randomUUID } from 'node:crypto';
import { requireValue } from '../../god-core/errors.mjs';
import { sourceObjectKey } from '../../god-core/ownership.mjs';
import { hash } from '../store.mjs';
import { fields, teamHash, validateMembers } from './team.mjs';
import { autoReleaseIntent } from '../auto-release.mjs';

// Atomically insert one frozen delivery; RoomPreparation owns public scheduling.
export class RoomStart {
  constructor(preparation) { this.preparation = preparation; this.w = preparation.w; this.db = this.w.db; }
  async start(input) {
    fields(input, ['integrationDigest','requestKey', 'prepareHash', 'projectId', 'objectId', 'type', 'sourceId', 'selectionId', 'directoryMode', 'directory', 'templateId', 'templateRevision', 'members', 'notifyFeishu', 'autoRelease'], 'invalid_request');
    requireValue(input.notifyFeishu === undefined || typeof input.notifyFeishu === 'boolean', 'invalid_notification', '提醒开关无效。', 400);
    const intent = autoReleaseIntent(input.autoRelease);
    requireValue(typeof input.requestKey === 'string' && input.requestKey.length >= 8 && input.requestKey.length <= 150, 'invalid_request', '操作标识无效。', 400);
    // A completed request is replayed without re-reading changed defaults or source.
    const previous = this.db.get('operation', hash(['room-start', input.requestKey]));
    if (previous) {
      requireValue(previous.inputHash === hash(input), 'idempotency_conflict', '同一操作标识对应了不同内容。');
      return { ...previous.result, duplicate: true };
    }
    const { prepareHash: expected, integrationDigest, notifyFeishu, autoRelease, ...request } = input;
    const p = await this.preparation.resolve(request);
    requireValue(!intent.enabled || p.directoryMode, 'invalid_auto_release', '自动发布需要项目目录模式。', 400);
    requireValue(!p.integrationSnapshot||input.integrationDigest===p.integrationDigest,'integration_snapshot_changed','集成设置已变化。');
    requireValue(expected === p.prepareHash, 'stale_action', '准备内容或有效模型已变化，请重新查看后启动。');
    requireValue(!p.team.missing.length, 'agent_unavailable', '团队存在 Agent 或模型缺项，未启动。');
    return this.#commit(input, p);
  }
  #commit(input, p) {
    const op = this.db.operation('room-start', input.requestKey, input, () => {
      this.preparation.assertCurrent(p);
      const store = this.db.store, source = store.sourceBinding(p.sourceId), snapshot = this.db.get('snapshot', p.snapshotId);
      requireValue(snapshot?.sourceId === p.sourceId && sourceObjectKey(source.config, snapshot.fact) === p.sourceKey, 'identity_changed', '需求快照与来源归属不匹配。', 403);
      const existing = this.db.active(p.sourceKey);
      if (existing) return { roomId: existing.roomId ?? null, deliveryId: existing.id, created: false };
      const members = validateMembers(p.team.members, { frozen: true });
      requireValue(teamHash(members) === p.team.teamHash, 'stale_action', '冻结团队摘要不匹配。');
      for (const member of members) {
        const agent = this.w.g.agents.get(member.backend);
        requireValue(agent?.available && agent.capabilities?.inspect, 'agent_unavailable', '所选 Agent 能力已变化。');
      }
      const room = this.preparation.room(p.sourceKey), id = randomUUID(), roomId = room?.id ?? randomUUID(), project = this.w.project(p.projectId);
      if (room?.activeDeliveryId) {
        const old = this.db.get('delivery', room.activeDeliveryId);
        requireValue(old && old.active === false && old.sourceKey === p.sourceKey && old.roomId === room.id, 'resource_busy', '房间原交付未确认结束，未替换活动指针。');
      }
      // claim, room pointer, frozen delivery and operation either all commit or all roll back.
      const owner = this.db.ownership.claim(p.sourceKey, 'workflow', id);
      const now = Date.now();
      const delivery = { id, workflowContractVersion: 2, executionProtocol: 'task/v1', autoRelease: autoReleaseIntent(input.autoRelease), ...(input.notifyFeishu === undefined ? {} : { notifyFeishu: input.notifyFeishu }), executionMode: 'room/v1', minReader: p.integrationSnapshot?2:1, ...(p.integrationSnapshot?{integrationSnapshot:p.integrationSnapshot,integrationDigest:p.integrationDigest,releaseBinding:p.releaseBinding}:{}), roomId, project: project.id, sourceId: p.sourceId, sourceKey: p.sourceKey,
        sourceBindingRevision: p.sourceBindingRevision, authGeneration: p.authGeneration, snapshotId: p.snapshotId, mappingRevision: p.mappingRevision,
        title: p.requirement.title, repositories: p.repositories, ...(p.directoryMode ? { directoryMode: true, directory: p.directory, branchName: 'task/' + id.slice(0, 12), scopeSelected: false } : {}),
        sessionContinuity:store.continuityPolicyFor(project.id), verificationCommands: project.verificationCommands, environments: project.environments, teamSnapshot: { templateId: p.templateId, templateRevision: p.templateRevision, members }, teamHash: p.team.teamHash,
        inputVersion: 0, planVersion: 0, coordCursor: 0, roomEpoch: 0, active: true, ownershipGeneration: owner.generation, stage: 'analyze', state: 'ready',
        repoIndex: 0, activeAttemptId: null, workspaces: [], decisions: [], questions: [], createdAt: now };
      requireValue(Buffer.byteLength(JSON.stringify(delivery)) <= 2 * 1024 * 1024, 'record_too_large', '记录超过保存限制。', 413);
      this.db.save('delivery', delivery);
      this.db.save('room', { id: roomId, sourceKey: p.sourceKey, activeDeliveryId: id, createdAt: room?.createdAt ?? now }, room?.revision);
      store.db.prepare("INSERT INTO metadata (key,value) VALUES ('minReader','1') ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER),1) AS TEXT)").run();
      return { roomId, deliveryId: id, created: true };
    });
    return { ...op.result, duplicate: op.duplicate };
  }
}
