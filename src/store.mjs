import {continuityPolicy, resolveContinuityPolicy, assertContinuationTransition, continuityOwnerCheck, continuationMaterial} from '../packages/god-core/continuity.mjs';
import {contextHealth} from './usage.ts';
import { integrationHash, validateIntegrations, validateRunners } from '../packages/god-core/integrations.mjs';
import { requireValue } from '../packages/god-core/errors.mjs';
import { assertStateReadable, assertExecutable, canExecute, formalPublicationReader, nativePublicationReader, githubPublicationReader, runtimeCompatibility, nativePublicationCompatibility } from '../packages/god-core/runtime-compat.mjs';
import { DeliveryFindings, deliveryFindingsSchema } from './delivery-findings-store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { backendOf } from './agents/identity.mjs';
import { chatOf, keyOf, normalizeTarget, rootTarget, isPrivateTarget, messageKey, nativeMessageId, legacyIdentity } from './target.mjs';

const formalReaders = Object.freeze([formalPublicationReader,githubPublicationReader]);
const nativeFormalReaders = Object.freeze([formalPublicationReader,nativePublicationReader]);
const publicationChanged = ok => requireValue(ok,'formal_publication_changed','正式构建的修复、原合并操作或状态已变化。');
const nativeBuildIntent = job => job?.publicationBuild?.intentDigest;
const publicationDigest = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const publicationObject = value => !!value && typeof value==='object' && !Array.isArray(value);
const buildIntentFields = ['merge','intentDigest','intent'];
const localFindingWrite = { deliveryFindings:true };

export class Store {
  #compatibility;
  constructor(dir, config = {}, { nativePublication = false } = {}) {
    // Internal opt-in, not owner configuration or an advertised package capability.
    this.#compatibility = nativePublication === true ? nativePublicationCompatibility : runtimeCompatibility;
    assertStateReadable(dir,this.#compatibility);
    if (Object.hasOwn(config, 'integrations')) validateIntegrations(config.integrations);
    validateRunners(config.releaseRunners);
    this.dir = dir;
    this.continuityConfig = config.sessionContinuity;
    if(config.sessionContinuity!==undefined)continuityPolicy(config.sessionContinuity);
    this.topicScopes = new Map();
    this.legacyGroupIds = new Set(config.allowedGroupIds ?? []);
    this.identity = Object.freeze({ channel: 'feishu', accountId: config.appId ?? legacyIdentity.accountId });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'gateway.sqlite'));
    chmodSync(join(dir, 'gateway.sqlite'), 0o600);
    // Existing routing APIs address a session globally, not by instance. Refuse
    // ambiguous older state before schema changes; never choose an owner for it.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='continuity_segments'").get() && this.db.prepare('SELECT native_id FROM continuity_segments GROUP BY native_id HAVING COUNT(*)>1 LIMIT 1').get()) {
      this.db.close(); throw new Error('连续性原生会话归属冲突，未修改已有记录。');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bindings (chat_id TEXT PRIMARY KEY, thread_id TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS inbound (message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, state TEXT NOT NULL, received_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const scope = createHash('sha256').update(JSON.stringify({ appId: config.appId, owner: config.ownerOpenId, bot: config.botOpenId, groups: config.allowedGroupIds, projects: config.projects, socket: config.socketPath })).digest('hex');
    const canonicalScope = createHash('sha256').update(JSON.stringify({ legacyScope: scope, targetSchema: 1 })).digest('hex');
    const roomVersion = this.db.prepare("SELECT value FROM metadata WHERE key='room_schema'").get()?.value;
    if (roomVersion !== undefined && !['1','2'].includes(roomVersion)) { this.db.close(); throw new Error('不支持的小黑屋状态版本。'); }
    const workVersion = this.db.prepare("SELECT value FROM metadata WHERE key='workitem_schema'").get()?.value;
    if (workVersion && !['1','2','3','4'].includes(workVersion)) { this.db.close(); throw new Error('不支持的工作项状态版本。'); }
    const scopeForWorkVersion = version => createHash('sha256').update(JSON.stringify({ targetScope: canonicalScope, workitemSchema: Number(version) })).digest('hex');
    const workScope = scopeForWorkVersion(4);
    const targetVersion = this.db.prepare("SELECT value FROM metadata WHERE key='target_schema'").get()?.value;
    if (targetVersion && targetVersion !== '1') { this.db.close(); throw new Error('不支持的目标状态版本。'); }
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='scope'").get();
    if (previous && previous.value !== (workVersion ? scopeForWorkVersion(workVersion) : targetVersion ? canonicalScope : scope)) {
      this.db.close();
      throw new Error('身份、项目、群或后端配置已变化。请使用新的 stateDir，避免把旧会话发给新的接收范围。');
    }
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('scope', ?)").run(scope);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_groups (chat_id TEXT PRIMARY KEY, project_name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS routes (
        route_key TEXT PRIMARY KEY, chat_id TEXT NOT NULL, topic_id TEXT NOT NULL DEFAULT '',
        root_message_id TEXT, thread_id TEXT UNIQUE
      );
    `);
    this.db.exec("CREATE TABLE IF NOT EXISTS thread_modes (thread_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode='read'));");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS run_records (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS run_turn ON run_records(json_extract(data,'$.sessionId'),json_extract(data,'$.turnId'))
        WHERE json_extract(data,'$.turnId') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_run ON deliveries(run_id);
      CREATE TABLE IF NOT EXISTS cached_files (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_records (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
    this.db.exec('BEGIN');
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS continuity_logicals (id TEXT PRIMARY KEY, owner_kind TEXT NOT NULL, owner_key TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(owner_kind,owner_key));
        CREATE TABLE IF NOT EXISTS continuity_segments (logical_id TEXT NOT NULL, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL, native_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(logical_id,epoch), UNIQUE(instance_id,native_id));
        CREATE UNIQUE INDEX IF NOT EXISTS continuity_native_session_owner ON continuity_segments(native_id);
        CREATE TABLE IF NOT EXISTS continuity_operations (id TEXT PRIMARY KEY, logical_id TEXT NOT NULL, source_epoch INTEGER NOT NULL, source_boundary TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(logical_id,source_epoch,source_boundary));
        CREATE INDEX IF NOT EXISTS run_session ON run_records(json_extract(data,'$.sessionId')) WHERE json_extract(data,'$.sessionId') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS wb_ownership (resource_key TEXT PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, generation INTEGER NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)));
        CREATE TABLE IF NOT EXISTS wb_sessions (session_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL CHECK(mode IN ('inspect','write')));
        CREATE TABLE IF NOT EXISTS wb_deliveries (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS wb_business_child ON wb_deliveries(json_extract(data,'$.repairRef')) WHERE json_type(data,'$.businessRepair')='object' AND json_type(data,'$.repairRef')='text';
        CREATE UNIQUE INDEX IF NOT EXISTS wb_business_dispatch ON run_records(json_extract(data,'$.repairRef')) WHERE json_extract(data,'$.businessCandidate')=1;
        CREATE UNIQUE INDEX IF NOT EXISTS wb_active_source ON wb_deliveries(json_extract(data,'$.sourceKey')) WHERE json_extract(data,'$.active')=1;
        CREATE TABLE IF NOT EXISTS wb_attempts (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_artifacts (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_snapshots (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_releases (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_operations (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_notices (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, message_id TEXT);
        CREATE TABLE IF NOT EXISTS wb_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_connections (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_projects (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_room_templates (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_rooms (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS wb_room_source ON wb_rooms(json_extract(data,'$.sourceKey'));
        CREATE TABLE IF NOT EXISTS wb_room_tasks (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS wb_room_task_state ON wb_room_tasks(json_extract(data,'$.deliveryId'),json_extract(data,'$.state'));
        CREATE INDEX IF NOT EXISTS wb_room_member_state ON wb_room_tasks(json_extract(data,'$.deliveryId'),json_extract(data,'$.memberId'),json_extract(data,'$.state'));
        CREATE TABLE IF NOT EXISTS wb_room_messages (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS wb_room_message_seq ON wb_room_messages(json_extract(data,'$.deliveryId'),json_extract(data,'$.seq'));
        CREATE UNIQUE INDEX IF NOT EXISTS wb_room_message_request ON wb_room_messages(json_extract(data,'$.deliveryId'),json_extract(data,'$.requestKey'));
        CREATE TABLE IF NOT EXISTS wb_room_integrations (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_room_sessions (binding_key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, delivery_id TEXT NOT NULL, member_id TEXT NOT NULL, stage TEXT NOT NULL, repo_index INTEGER, purpose TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('inspect','write')), model TEXT NOT NULL, cwd TEXT NOT NULL);
        INSERT OR IGNORE INTO metadata VALUES ('room_schema','2');
        UPDATE metadata SET value='2' WHERE key='room_schema';
        CREATE TABLE IF NOT EXISTS wb_catalog_details (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, synced_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>=0));
        CREATE TABLE IF NOT EXISTS evolution_records (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS external_drafts (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS external_actions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS external_unresolved ON external_actions(json_extract(data,'$.remoteObjectKey')) WHERE json_extract(data,'$.state') IN ('sending','unknown');
        CREATE TABLE IF NOT EXISTS source_bindings (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS work_items (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS work_external ON work_items(json_extract(data,'$.sourceId'),json_extract(data,'$.bindingKey'),json_extract(data,'$.objectId'),json_extract(data,'$.type'));
        CREATE TABLE IF NOT EXISTS work_revisions (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS work_attempts (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS work_active ON work_attempts(json_extract(data,'$.itemId')) WHERE json_extract(data,'$.active')=1;
        CREATE TABLE IF NOT EXISTS work_sessions (session_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL);
      `);
      this.db.exec(deliveryFindingsSchema);
      const operationColumns = this.db.prepare('PRAGMA table_info(delivery_evo_operations)').all();
      if (!operationColumns.some(column => column.name === 'min_reader')) {
        this.db.exec('ALTER TABLE delivery_evo_operations ADD COLUMN min_reader INTEGER NOT NULL DEFAULT 0');
      }
      if (!operationColumns.some(column => column.name === 'formal_evidence')) {
        this.db.exec('ALTER TABLE delivery_evo_operations ADD COLUMN formal_evidence TEXT');
      }
      this.deliveryFindings = new DeliveryFindings(this, config);
      // P004 draft rows without occurrence are the first occurrence; preserve them while
      // replacing the internal index inside the same schema migration transaction.
      const contentIndex=this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='work_content'").get();
      if(contentIndex && !contentIndex.sql.includes('occurrence'))this.db.exec('DROP INDEX work_content');
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS work_content ON work_revisions(item_id,json_extract(data,'$.digest'),COALESCE(json_extract(data,'$.occurrence'),0))");
      if (!this.db.prepare("SELECT 1 FROM metadata WHERE key='multi_group_projects'").get()) {
        this.db.exec(`
          CREATE TABLE project_groups_multi (chat_id TEXT PRIMARY KEY, project_name TEXT NOT NULL);
          INSERT INTO project_groups_multi SELECT chat_id, project_name FROM project_groups;
          DROP TABLE project_groups;
          ALTER TABLE project_groups_multi RENAME TO project_groups;
          INSERT INTO metadata VALUES ('multi_group_projects', '1');
        `);
      }
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_preferences (chat_id TEXT PRIMARY KEY, backend_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_models (session_id TEXT PRIMARY KEY, model TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_preferences (entry_type TEXT NOT NULL, chat_id TEXT NOT NULL, backend_id TEXT NOT NULL, model TEXT NOT NULL,
        PRIMARY KEY(entry_type,chat_id,backend_id));
      CREATE TABLE IF NOT EXISTS group_agent_preferences (chat_id TEXT PRIMARY KEY, backend_id TEXT NOT NULL CHECK(backend_id IN ('codex','pi')));
      CREATE TABLE IF NOT EXISTS pi_sessions (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('write','read')),
        materialized INTEGER NOT NULL DEFAULT 0, session_file TEXT, state TEXT NOT NULL DEFAULT 'idle', run_id TEXT,
        run_status TEXT NOT NULL DEFAULT 'completed', pid INTEGER, last_text TEXT NOT NULL DEFAULT '', error TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS claude_sessions (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, materialized INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'idle', run_id TEXT, pid INTEGER, last_text TEXT NOT NULL DEFAULT '', error TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_metadata (session_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
        favorite INTEGER NOT NULL DEFAULT 0 CHECK(favorite IN (0,1)), archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
        revision INTEGER NOT NULL DEFAULT 0, binding_revision INTEGER NOT NULL DEFAULT 0,
        scope_type TEXT CHECK(scope_type IN ('private','group')), chat_id TEXT, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_scope ON session_metadata(scope_type,chat_id);
      CREATE TABLE IF NOT EXISTS handoffs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaborations (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS collaboration_topic ON collaborations(json_extract(data,'$.target.channel'),json_extract(data,'$.target.accountId'),json_extract(data,'$.target.scope'),json_extract(data,'$.target.chatId'),json_extract(data,'$.target.topicId')) WHERE json_extract(data,'$.target.topicId') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS collaboration_members (session_id TEXT PRIMARY KEY, collaboration_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('inspect','write')), role TEXT NOT NULL CHECK(role IN ('discuss','execute','review')));
      CREATE INDEX IF NOT EXISTS collaboration_member_owner ON collaboration_members(collaboration_id);
      CREATE TABLE IF NOT EXISTS inspection_sessions (session_id TEXT PRIMARY KEY);
    `);
      if (!this.db.prepare('PRAGMA table_info(claude_sessions)').all().some(row => row.name === 'run_status')) this.db.exec("ALTER TABLE claude_sessions ADD COLUMN run_status TEXT NOT NULL DEFAULT 'completed'");
      for (const table of ['claude_sessions', 'pi_sessions']) {
        if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === 'last_model')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN last_model TEXT`);
      }
      if (!this.db.prepare('PRAGMA table_info(routes)').all().some(row => row.name === 'backend_id')) this.db.exec("ALTER TABLE routes ADD COLUMN backend_id TEXT NOT NULL DEFAULT 'codex'");
      if (!this.db.prepare('PRAGMA table_info(routes)').all().some(row => row.name === 'mode')) this.db.exec("ALTER TABLE routes ADD COLUMN mode TEXT NOT NULL DEFAULT 'write' CHECK(mode IN ('write','read'))");
      if (!this.db.prepare('PRAGMA table_info(routes)').all().some(row => row.name === 'sync_all')) this.db.exec('ALTER TABLE routes ADD COLUMN sync_all INTEGER NOT NULL DEFAULT 0 CHECK(sync_all IN (0,1))');
      if (!this.db.prepare('PRAGMA table_info(routes)').all().some(row => row.name === 'notify_turn')) this.db.exec('ALTER TABLE routes ADD COLUMN notify_turn TEXT');
      if (!this.db.prepare('PRAGMA table_info(routes)').all().some(row => row.name === 'read_wake')) this.db.exec('ALTER TABLE routes ADD COLUMN read_wake INTEGER NOT NULL DEFAULT 0 CHECK(read_wake IN (0,1,2))');
      if (!this.db.prepare('PRAGMA table_info(inbound)').all().some(row => row.name === 'target_json')) this.db.exec('ALTER TABLE inbound ADD COLUMN target_json TEXT');
      if (!this.db.prepare('PRAGMA table_info(session_metadata)').all().some(row => row.name === 'model_revision')) this.db.exec('ALTER TABLE session_metadata ADD COLUMN model_revision INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(inbound)').all().some(row => row.name === 'legacy_suppressed')) this.db.exec('ALTER TABLE inbound ADD COLUMN legacy_suppressed INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(inbound)').all().some(row => row.name === 'input_data')) this.db.exec('ALTER TABLE inbound ADD COLUMN input_data TEXT');
      if (!targetVersion) this.migrateTargets(canonicalScope);
      if (!this.db.prepare("SELECT 1 FROM metadata WHERE key='topic_migration'").get()) {
        for (const row of this.db.prepare('SELECT * FROM bindings').all()) {
          if (!(config.allowedGroupIds ?? []).includes(row.chat_id)) this.bind(row.chat_id, row.thread_id);
        }
        this.db.prepare("INSERT INTO metadata VALUES ('topic_migration', '1')").run();
      }
      for (const row of this.bindings()) if (row.thread_id) {
        this.db.prepare(`INSERT OR IGNORE INTO session_metadata (session_id,scope_type,chat_id,binding_revision,updated_at) VALUES (?,?,?,1,?)`)
          .run(row.thread_id, row.topic_id ? 'group' : 'private', row.chat_id, Date.now());
      }
      for (const row of this.db.prepare('SELECT data FROM collaborations').all()) { const data=JSON.parse(row.data); if (data.target?.topicId) this.topicScopes.set(this.topicScopeKey(data.target),data.target.scope); }
      this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('workitem_schema','4')").run();
      this.db.prepare("UPDATE metadata SET value='4' WHERE key='workitem_schema'").run();
      this.db.prepare("UPDATE metadata SET value=? WHERE key='scope'").run(workScope);
      if (Object.hasOwn(config,'integrations') || Object.hasOwn(config,'releaseRunners')) this.raiseReader();
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error; }
  }
  topicScopeKey(value) { return JSON.stringify([value.channel ?? this.identity.channel,value.accountId ?? this.identity.accountId,value.chatId,value.topicId]); }
  target(value, scope, lookup = false) {
    if (value && typeof value === 'object' && !value.channel && value.topicId) { const known = this.topicScopes.get(this.topicScopeKey(value)); if (known === 'ambiguous') throw new Error('旧话题目标归属不唯一。'); if (known) value = { ...this.identity, ...value, scope: known }; }
    return normalizeTarget(value, this.identity, scope, lookup);
  }
  targetKey(value) { return keyOf(this.target(value)); }
  chatKey(value, scope) { return keyOf(rootTarget(this.target(value, scope))); }
  messageKey(id, target) { if (target) nativeMessageId(id,this.target(target)); return messageKey(id, target ? this.target(target) : this.identity); }
  targetOf(row) { const [channel, accountId, scope, chatId] = JSON.parse(row.chat_id); return this.target({ channel, accountId, scope, chatId, ...(row.topic_id ? { topicId: row.topic_id, rootMessageId: row.root_message_id } : {}) }); }
  normalizeData(value, key) {
    if (value == null) return value;
    if (key === 'targetTarget' && value.rootMessageId && !value.topicId) {
      const identity = value.channel ? value : { ...this.identity,...value,scope:'group' };
      if (identity.scope !== 'group' || typeof identity.chatId !== 'string') throw new Error('未确认话题地址无效。');
      return { ...identity, pendingTopic:true };
    }
    if (['target', 'sourceTarget', 'previewTarget', 'targetTarget', 'deliveryTarget', 'receiptTarget'].includes(key)) return this.target(value,this.migratingGroupIds?.has(value) ? 'group' : undefined);
    if (Array.isArray(value)) return value;
    if (typeof value === 'object') {
      const ownedTargets = ['target','sourceTarget','previewTarget','targetTarget','deliveryTarget','receiptTarget'];
      const result = {};
      for (const [name, field] of Object.entries(value)) {
        if (name === 'target' && field?.topicId && !field.channel && value.scope?.type) result[name] = this.target({...this.identity,...field,scope:value.scope.type});
        else if (name === 'target' && key === 'scope' && ['private','group'].includes(value.type)) result[name] = this.target(field,value.type);
        else if (name === 'previewTarget' && value.previewType) result[name] = this.target(field,value.previewType);
        else if (ownedTargets.includes(name) || ['scope','observedBinding'].includes(name)) result[name] = this.normalizeData(field,name);
        else result[name] = field; // Card payloads, reports and user data are not routing authority.
      }
      if (key === 'scope' && ['private','group'].includes(value.type) && value.chatId && !result.target) result.target = this.target(value.chatId,value.type);
      if (result.target) { for (const id of ['inputId',...(value.inputKind && value.formatVersion === 1 ? ['messageId'] : [])]) if (typeof result[id] === 'string') result[id] = this.messageKey(result[id],result.target); if (result.inputIds) result.inputIds = result.inputIds.map(id => this.messageKey(id,result.target)); }
      return result;
    }
    return value;
  }
  migrateTargets(scope) {
    this.migratingGroupIds = new Set([...this.legacyGroupIds,...this.db.prepare('SELECT chat_id FROM project_groups').all().map(row=>row.chat_id)]);
    const note = (target,kind) => { if (!target?.topicId) return; const key=this.topicScopeKey(target),old=this.topicScopes.get(key); if (old && old !== kind) throw new Error('旧话题归属冲突，拒绝迁移。'); this.topicScopes.set(key,kind); };
    for (const row of this.db.prepare('SELECT data FROM collaborations').all()) { const data=JSON.parse(row.data); note(data.target,data.scope.type); }
    for (const row of this.db.prepare('SELECT chat_id,topic_id FROM routes').all()) note({chatId:row.chat_id,topicId:row.topic_id},'group');
    for (const row of this.db.prepare('SELECT * FROM routes').all()) {
      if (row.mode === 'read' && row.thread_id) this.markReadThread(row.thread_id);
      const target = this.target(row.topic_id ? { chatId: row.chat_id, topicId: row.topic_id, rootMessageId: row.root_message_id } : row.chat_id);
      const key = isPrivateTarget(target) && row.backend_id !== 'codex' ? JSON.stringify([...JSON.parse(this.targetKey(target)),row.backend_id]) : this.targetKey(target);
      this.db.prepare('UPDATE routes SET route_key=?,chat_id=? WHERE route_key=?').run(key,this.chatKey(target),row.route_key);
    }
    for (const [table,scopeType] of [['project_groups','group'],['group_agent_preferences','group'],['agent_preferences','private']]) for (const row of this.db.prepare(`SELECT chat_id FROM ${table}`).all()) this.db.prepare(`UPDATE ${table} SET chat_id=? WHERE chat_id=?`).run(this.chatKey(row.chat_id,scopeType),row.chat_id);
    for (const row of this.db.prepare('SELECT * FROM model_preferences').all()) this.db.prepare('UPDATE model_preferences SET chat_id=? WHERE entry_type=? AND chat_id=? AND backend_id=?').run(this.chatKey(row.chat_id,row.entry_type),row.entry_type,row.chat_id,row.backend_id);
    for (const row of this.db.prepare('SELECT session_id,scope_type,chat_id FROM session_metadata WHERE chat_id IS NOT NULL').all()) this.db.prepare('UPDATE session_metadata SET chat_id=? WHERE session_id=?').run(this.chatKey(row.chat_id,row.scope_type),row.session_id);
    for (const row of this.db.prepare('SELECT * FROM inbound').all()) {
      const original = row.target_json ? JSON.parse(row.target_json) : row.chat_id;
      const target = this.target(original,this.migratingGroupIds.has(original) ? 'group' : undefined);
      const input = row.input_data && this.normalizeData(JSON.parse(row.input_data));
      if (input) { input.nativeMessageId = nativeMessageId(input.messageId,target); input.messageId = this.messageKey(input.messageId,target); }
      this.db.prepare('UPDATE inbound SET message_id=?,chat_id=?,target_json=?,input_data=?,legacy_suppressed=? WHERE message_id=?').run(this.messageKey(row.message_id,target),this.chatKey(target),JSON.stringify(target),input ? JSON.stringify(input) : null,!row.target_json && this.legacyGroupIds.has(row.chat_id) ? 1 : 0,row.message_id);
    }
    for (const table of ['run_records','deliveries','handoffs','collaborations']) for (const row of this.db.prepare(`SELECT id,data FROM ${table}`).all()) this.db.prepare(`UPDATE ${table} SET data=? WHERE id=?`).run(JSON.stringify(this.normalizeData(JSON.parse(row.data))),row.id);
    for (const row of this.db.prepare('SELECT id,data FROM cached_files').all()) {
      const data = JSON.parse(row.data), parts = JSON.parse(data.target);
      const target = parts.length >= 5 ? {channel:parts[0],accountId:parts[1],scope:parts[2],chatId:parts[3],topicId:parts[4]} : parts[1] ? {chatId:parts[0],topicId:parts[1]} : parts[0];
      data.target = keyOf(this.target(target,this.migratingGroupIds.has(target) ? 'group' : undefined,true)); this.db.prepare('UPDATE cached_files SET data=? WHERE id=?').run(JSON.stringify(data),row.id);
    }
    this.migratingGroupIds = null;
    this.db.prepare("UPDATE metadata SET value=? WHERE key='scope'").run(scope);
    this.db.prepare("INSERT INTO metadata(key,value) VALUES('target_schema','1')").run();
    this.db.exec("DROP INDEX IF EXISTS collaboration_topic; CREATE UNIQUE INDEX collaboration_topic ON collaborations(json_extract(data,'$.target.channel'),json_extract(data,'$.target.accountId'),json_extract(data,'$.target.scope'),json_extract(data,'$.target.chatId'),json_extract(data,'$.target.topicId')) WHERE json_extract(data,'$.target.topicId') IS NOT NULL");
  }
  claim(messageId, target, input = null) {
    if (input) this.assertInputWritable({...input,target});
    return this.db.prepare("INSERT OR IGNORE INTO inbound (message_id, chat_id, state, received_at, target_json, input_data) VALUES (?, ?, 'received', ?, ?, ?)").run(this.messageKey(messageId,target), this.chatKey(target), Date.now(), JSON.stringify(this.target(target)), input ? JSON.stringify({ ...this.normalizeData(input), messageId: this.messageKey(messageId,target), nativeMessageId: input.nativeMessageId ?? nativeMessageId(messageId,this.target(target)) }) : null).changes === 1;
  }
  input(messageId) { const row = this.db.prepare('SELECT input_data FROM inbound WHERE message_id=?').get(this.messageKey(messageId)); return row?.input_data ? JSON.parse(row.input_data) : undefined; }
  inputs() { return this.db.prepare('SELECT input_data FROM inbound WHERE input_data IS NOT NULL ORDER BY rowid').all().map(row => JSON.parse(row.input_data)); }
  pruneInputs(now) {
    for (const row of this.inputs()) if (row.expiresAt <= now && row.phase !== 'expired' && this.canExecuteInput(row)) this.updateInput(row.messageId, row.revision, { payload: null, preparedInput: null, preparedRefs: [], phase: 'expired' });
  }
  canExecuteInput(row) {
    if (!this.canExecuteRecord(row)) return false;
    const run = row.runId && this.runRecord(row.runId);
    if (run && !this.canExecuteRecord(run)) return false;
    const target = row.target ?? (row.messageId && this.messageTarget(row.messageId));
    const sessions = new Set([row.sessionId, run?.sessionId, target && this.binding(target)].filter(Boolean));
    return [...sessions].every(id=>this.canExecuteSession(id));
  }
  assertInputWritable(row) { if (!this.canExecuteInput(row)) assertExecutable(undefined); }
  inputContentBytes(row) { return [row?.payload, row?.preparedInput].filter(value => value != null).reduce((sum, value) => sum + Buffer.byteLength(JSON.stringify(value)), 0); }
  inputBytes() { return this.inputs().reduce((sum, row) => sum + this.inputContentBytes(row), 0); }
  updateInput(messageId, revision, patch, phases) {
    const old = this.input(messageId);
    if (!old || old.revision !== revision || (phases && !phases.includes(old.phase))) throw new Error('输入状态已变化，未修改。');
    this.assertInputWritable(old); this.assertInputWritable({...old,...patch});
    const next = this.normalizeData({ ...old, ...patch, messageId: old.messageId, revision: revision + 1 });
    const result = this.db.prepare("UPDATE inbound SET input_data=? WHERE message_id=? AND json_extract(input_data,'$.revision')=? AND json_extract(input_data,'$.phase')=?")
      .run(JSON.stringify(next), this.messageKey(messageId), revision, old.phase);
    if (!result.changes) throw new Error('输入状态已变化，未修改。');
    return next;
  }
  retarget(messageId, target) { const input=this.input(messageId); if(input){this.assertInputWritable(input);this.assertInputWritable({...input,target});} this.db.prepare('UPDATE inbound SET target_json=? WHERE message_id=?').run(JSON.stringify(this.target(target)), this.messageKey(messageId,target)); }
  messageTarget(messageId) { const row = this.db.prepare('SELECT chat_id, target_json FROM inbound WHERE message_id=?').get(this.messageKey(messageId)); return row && (row.target_json ? JSON.parse(row.target_json) : this.targetOf({chat_id:row.chat_id})); }
  finish(messageId, state) { const input=this.input(messageId); if(input)this.assertInputWritable(input); this.db.prepare('UPDATE inbound SET state=? WHERE message_id=?').run(state, this.messageKey(messageId)); }
  incomplete() { return this.db.prepare("SELECT message_id, chat_id, target_json, legacy_suppressed FROM inbound WHERE state='received'").all(); }
  group(chatId) { return this.db.prepare('SELECT project_name FROM project_groups WHERE chat_id=?').get(this.chatKey(chatId,'group'))?.project_name; }
  bindGroup(chatId, project) {
    const current = this.group(chatId);
    if (current === project) return;
    if (current) throw new Error('此群已绑定其他项目，不能覆盖。');
    this.db.prepare('INSERT INTO project_groups VALUES (?, ?)').run(this.chatKey(chatId,'group'), project);
  }
  topic(chatId, topicId) { const row = this.db.prepare('SELECT * FROM routes WHERE route_key=?').get(keyOf({ ...this.target(chatId,'group'), topicId })); return row && this.targetOf(row); }
  selected(target) { return isPrivateTarget(this.target(target)) ? this.db.prepare('SELECT backend_id FROM agent_preferences WHERE chat_id=?').get(this.chatKey(target))?.backend_id ?? 'codex' : this.db.prepare('SELECT backend_id FROM routes WHERE route_key=?').get(this.targetKey(target))?.backend_id ?? 'codex'; }
  groupAgent(chatId) { return this.db.prepare('SELECT backend_id FROM group_agent_preferences WHERE chat_id=?').get(this.chatKey(chatId,'group'))?.backend_id ?? 'codex'; }
  sessionModel(id) { return this.db.prepare('SELECT model FROM session_models WHERE session_id=?').get(id)?.model; }
  setSessionModel(id, model) {
    if (model === undefined) return;
    this.atomic(() => {
      if (this.sessionModel(id) !== model) { for(const run of this.runsForSession(id)) if(run.contextHealth)this.updateRun(run.id,{contextHealth:null}); this.ensureSessionMetadata(id); this.db.prepare('UPDATE session_metadata SET model_revision=model_revision+1 WHERE session_id=?').run(id); }
      this.db.prepare('INSERT INTO session_models VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET model=excluded.model').run(id, model);
      const binding=this.continuityForSession(id);
      if(binding?.segment.state==='current'&&typeof model==='string'&&model&&binding.logical.model!==model){this.writeLogical({...binding.logical,model},binding.logical.revision);}
    });
  }
  modelDefault(target, backend) { return this.db.prepare('SELECT model FROM model_preferences WHERE entry_type=? AND chat_id=? AND backend_id=?').get(isPrivateTarget(this.target(target)) ? 'private' : 'group', this.chatKey(target), backend)?.model; }
  chooseModel(target, id, model) {
    if (this.binding(target) !== id) throw new Error('会话绑定已变化，未修改模型。');
    this.db.exec('BEGIN');
    try {
      this.setSessionModel(id, model);
      this.db.prepare('INSERT INTO model_preferences VALUES (?,?,?,?) ON CONFLICT(entry_type,chat_id,backend_id) DO UPDATE SET model=excluded.model')
        .run(isPrivateTarget(this.target(target)) ? 'private' : 'group', this.chatKey(target), backendOf(id), model);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  selectGroup(chatId, backend) {
    if (!this.group(chatId) || !['codex', 'pi'].includes(backend)) throw new Error('群默认仅支持 Codex/pi，且需先绑定项目。');
    this.db.prepare('INSERT INTO group_agent_preferences VALUES (?,?) ON CONFLICT(chat_id) DO UPDATE SET backend_id=excluded.backend_id').run(this.chatKey(chatId,'group'), backend);
  }
  select(chatId, backend) {
    if (!isPrivateTarget(this.target(chatId))) throw new Error('群聊不能切换 agent。');
    this.db.prepare('INSERT INTO agent_preferences VALUES (?,?) ON CONFLICT(chat_id) DO UPDATE SET backend_id=excluded.backend_id').run(this.chatKey(chatId), backend);
  }
  routeKey(target, backend = this.selected(target)) { return !isPrivateTarget(this.target(target)) || backend === 'codex' ? this.targetKey(target) : JSON.stringify([...JSON.parse(this.targetKey(target)),backend]); }
  binding(target, backend = this.selected(target)) { return this.db.prepare('SELECT thread_id FROM routes WHERE route_key=?').get(this.routeKey(target, backend))?.thread_id; }
  route(threadId) { const row = this.db.prepare('SELECT * FROM routes WHERE thread_id=?').get(threadId); return row && this.targetOf(row); }
  bindings() { return this.db.prepare('SELECT * FROM routes').all().map(row => ({ ...row, target: this.targetOf(row) })); }
  syncAll(threadId) { return this.db.prepare('SELECT sync_all FROM routes WHERE thread_id=?').get(threadId)?.sync_all === 1; }
  setSyncAll(threadId, enabled) { this.db.prepare('UPDATE routes SET sync_all=? WHERE thread_id=?').run(Number(enabled), threadId); }
  notifies(threadId, runId) {
    const row = this.db.prepare('SELECT sync_all,notify_turn FROM routes WHERE thread_id=?').get(threadId);
    return !!row && (row.sync_all === 1 || (typeof runId === 'string' && !!runId && row.notify_turn === runId));
  }
  trackTurn(threadId, runId) {
    if (typeof runId !== 'string' || !runId) throw new Error('Agent 未返回有效任务 ID，无法确认推送来源。');
    this.db.prepare('UPDATE routes SET notify_turn=? WHERE thread_id=?').run(runId, threadId);
  }
  finishTurn(threadId, runId) {
    if (typeof runId === 'string') this.db.prepare('UPDATE routes SET notify_turn=NULL WHERE thread_id=? AND notify_turn=?').run(threadId, runId);
  }
  mode(target) { return this.db.prepare('SELECT mode FROM routes WHERE route_key=?').get(this.routeKey(target))?.mode ?? 'write'; }
  markReadThread(threadId) { this.db.prepare("INSERT OR IGNORE INTO thread_modes VALUES (?, 'read')").run(threadId); }
  markFailedReadOrigin(id) {
    return this.atomic(()=>{
      if(typeof id!=='string'||!id||id.length>200)return false;
      // This remembers the requested origin, never evidence of native permission.
      const known=this.route(id)||this.workflowSession(id)||this.workSession(id)||this.collaborationMember(id)||this.sessionMetadata(id)||this.runsForSession(id).length||this.db.prepare('SELECT 1 FROM inspection_sessions WHERE session_id=?').get(id)||this.db.prepare('SELECT 1 FROM thread_modes WHERE thread_id=?').get(id)||(id.startsWith('claude:')&&this.claudeSession(id.slice(7)))||(id.startsWith('pi:')&&this.piSession(id.slice(3)))||this.db.prepare('SELECT 1 FROM continuity_segments WHERE native_id=?').get(id)||this.db.prepare("SELECT 1 FROM continuity_operations WHERE json_extract(data,'$.targetSessionId')=? OR json_extract(data,'$.quarantinedSessionId')=?").get(id,id)||this.runRecords().some(r=>r.executionEnded!==true&&(r.historyCandidateSessionId===id||r.historySourceSessionId===id));
      if(known)return false;
      this.db.prepare("INSERT INTO thread_modes VALUES (?, 'read')").run(id);return true;
    });
  }
  markInspectThread(id) { const owned=this.route(id)||this.workflowSession(id)||this.workSession(id)||this.collaborationMember(id)||this.sessionMetadata(id)||this.runsForSession(id).length||this.runRecords().some(r=>r.source==='history'&&r.historyPhase==='creating'&&!r.endedAt&&r.historySourceSessionId===id);if(owned&&this.threadMode(id)!=='inspect')throw new Error('已有所有者的会话不能改为审查角色。');this.db.prepare('INSERT OR IGNORE INTO inspection_sessions VALUES (?)').run(id); }
  threadMode(threadId) { if (this.db.prepare('SELECT 1 FROM inspection_sessions WHERE session_id=?').get(threadId)) return 'inspect'; return this.db.prepare('SELECT mode FROM thread_modes WHERE thread_id=?').get(threadId)?.mode ?? 'write'; }
  createTopic(target, mode = 'write', backend = 'codex') {
    target = this.target(target);
    if (isPrivateTarget(target) || !target.topicId) throw new Error('普通话题仅允许已确认的群话题目标。');
    this.db.prepare('INSERT INTO routes (route_key,chat_id,topic_id,root_message_id,mode,backend_id) VALUES (?,?,?,?,?,?)').run(this.targetKey(target), this.chatKey(target), target.topicId, target.rootMessageId, mode, backend);
  }
  bind(target, threadId) {
    this.assertContinuitySubmission(threadId);
    this.assertSessionWritable(threadId);
    target = this.target(target);
    const previousScope = this.sessionMetadata(threadId)?.chat_id;
    if (previousScope) { const previous = JSON.parse(previousScope); if (previous[0] !== target.channel || previous[1] !== target.accountId) throw new Error('会话不能跨渠道账号接管。'); }
    if (isPrivateTarget(target) && target.topicId) throw new Error('私聊协作话题不能作为普通绑定。');
    if (!isPrivateTarget(target) && !target.topicId) throw new Error('群主消息流不能直接绑定模型会话。');
    if (this.workflowSession(threadId) || this.workSession(threadId) || this.collaborationMember(threadId) || this.threadMode(threadId) === 'inspect') throw new Error('协作成员只能在原协作话题使用，不能接管为普通会话。');
    const backend = backendOf(threadId);
    if (backend !== this.selected(target)) throw new Error('会话与当前 agent 不一致。');
    const mode = this.threadMode(threadId) === 'read' || (this.mode(target) === 'read' && (!this.binding(target) || this.binding(target) === threadId)) ? 'read' : 'write';
    // Preserve the read-only origin even if route insertion fails or is later detached.
    if (mode === 'read') this.markReadThread(threadId);
    this.atomic(() => {
    const previous = this.binding(target);
    const result = this.db.prepare(`INSERT INTO routes (route_key,chat_id,topic_id,root_message_id,thread_id,mode,backend_id) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(route_key) DO UPDATE SET thread_id=excluded.thread_id,mode=excluded.mode,
        sync_all=CASE WHEN routes.thread_id=excluded.thread_id THEN routes.sync_all ELSE 0 END,
        notify_turn=CASE WHEN routes.thread_id=excluded.thread_id THEN routes.notify_turn ELSE NULL END
      WHERE routes.topic_id='' OR routes.thread_id IS NULL OR routes.thread_id=excluded.thread_id`).run(this.routeKey(target), this.chatKey(target), target.topicId ?? '', target.rootMessageId ?? null, threadId, mode, backend);
    if (!result.changes) throw new Error('话题已经绑定其他会话，不能覆盖。');
    if (previous !== threadId) {
      if (previous) this.advanceBinding(previous);
      this.advanceBinding(threadId, target);
    }
    });
  }
  readWake(threadId) { if (!threadId) return 0; return this.db.prepare('SELECT read_wake FROM routes WHERE thread_id=?').get(threadId)?.read_wake ?? 0; }
  parkEmptyReadThread(threadId) {
    const result = this.db.prepare("UPDATE routes SET read_wake=1 WHERE thread_id=? AND mode='read' AND backend_id IN ('codex','pi') AND topic_id<>'' AND read_wake=0").run(threadId);
    if (!result.changes) throw new Error('空白话题状态已变更，未休眠。');
  }
  beginReadWake(threadId) {
    const result = this.db.prepare("UPDATE routes SET read_wake=2 WHERE thread_id=? AND mode='read' AND backend_id IN ('codex','pi') AND topic_id<>'' AND read_wake=1").run(threadId);
    if (!result.changes) throw new Error('空白话题新建状态未确认，不会重复创建。');
  }
  completeReadWake(previous, next) {
    this.assertSessionWritable(previous); this.assertSessionWritable(next);
    if (this.workflowSession(next) || this.workSession(next) || this.collaborationMember(next)) throw new Error('不能接管协作成员。');
    if (this.threadMode(next) !== 'read' || backendOf(next) !== backendOf(previous)) throw new Error('替代会话必须保持只读及原后端。');
    this.atomic(() => {
    const target = this.route(previous), metadata = this.sessionMetadata(previous);
    const result = this.db.prepare("UPDATE routes SET thread_id=?,read_wake=0,notify_turn=NULL,sync_all=0 WHERE thread_id=? AND mode='read' AND backend_id IN ('codex','pi') AND topic_id<>'' AND read_wake=2").run(next, previous);
    if (!result.changes) throw new Error('话题绑定已变更，未替换会话。');
    this.advanceBinding(previous);
    this.db.prepare('UPDATE session_metadata SET scope_type=NULL,chat_id=NULL WHERE session_id=?').run(previous);
    this.advanceBinding(next, target);
    if (metadata) this.updateSessionMetadata(next, this.sessionMetadata(next).revision, { title: metadata.title, favorite: !!metadata.favorite, archived: !!metadata.archived });
    });
  }
  detach(target) {
    this.atomic(() => {
      const previous = this.binding(target);
      this.db.prepare('DELETE FROM routes WHERE route_key=?').run(this.routeKey(target));
      if (previous) this.advanceBinding(previous);
    });
  }
  atomic(work, { deliveryFindings = false, prepareFindingWrite } = {}) {
    // Claiming workflows opt in at their OUTERMOST transaction, before reading
    // the candidate or staging child records. For a tool write, also pass its
    // exact claim/intent descriptor so Git validation finishes before BEGIN.
    // Legacy callers stay deferred; never silently drop an explicit preparation.
    requireValue(prepareFindingWrite === undefined || deliveryFindings === true, 'delivery_write_boundary_required', '工具授权须从最外层交付事务核对。');
    if (deliveryFindings === true) return this.deliveryFindings.atomic(work, prepareFindingWrite);
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  sessionMetadata(id) { return this.db.prepare('SELECT * FROM session_metadata WHERE session_id=?').get(id); }
  sessionMetadataRows() { return this.db.prepare('SELECT * FROM session_metadata').all(); }
  ensureSessionMetadata(id) {
    this.db.prepare('INSERT OR IGNORE INTO session_metadata (session_id,updated_at) VALUES (?,?)').run(id, Date.now());
    return this.sessionMetadata(id);
  }
  advanceBinding(id, target) {
    this.ensureSessionMetadata(id);
    if (target) this.db.prepare('UPDATE session_metadata SET scope_type=?,chat_id=? WHERE session_id=?')
      .run(isPrivateTarget(this.target(target)) ? 'private' : 'group', this.chatKey(target), id);
    this.db.prepare('UPDATE session_metadata SET revision=revision+1,binding_revision=binding_revision+1,updated_at=? WHERE session_id=?').run(Date.now(), id);
  }
  updateSessionMetadata(id, revision, patch) {
    const row = this.sessionMetadata(id);
    if (!row || row.revision !== revision) throw new Error('会话信息已变化，请刷新后操作。');
    if (Object.keys(patch).some(key => !['title', 'favorite', 'archived'].includes(key)) ||
      (patch.title !== undefined && (typeof patch.title !== 'string' || [...patch.title].length > 120 || /[\p{Cc}\p{Cf}]/u.test(patch.title))) ||
      ['favorite', 'archived'].some(key => patch[key] !== undefined && typeof patch[key] !== 'boolean')) throw new Error('无效的会话整理信息。');
    const next = { ...row, ...patch };
    const result = this.db.prepare('UPDATE session_metadata SET title=?,favorite=?,archived=?,revision=revision+1,updated_at=? WHERE session_id=? AND revision=?')
      .run(next.title, Number(next.favorite), Number(next.archived), Date.now(), id, revision);
    if (!result.changes) throw new Error('会话信息已变化，请刷新后操作。');
    return this.sessionMetadata(id);
  }
  handoff(id) {
    const row = this.db.prepare('SELECT * FROM handoffs WHERE id=?').get(id);
    return row && { ...JSON.parse(row.data), id: row.id, revision: row.revision, state: row.state };
  }
  handoffRecords() { return this.db.prepare('SELECT id FROM handoffs ORDER BY rowid DESC').all().map(row => this.handoff(row.id)); }
  createHandoff({ id, state = 'preparing', ...data }) { data = this.normalizeData(data);
    this.db.prepare('INSERT INTO handoffs VALUES (?,0,?,?)').run(id, state, JSON.stringify(data));
    return this.handoff(id);
  }
  updateHandoff(id, revision, states, patch) {
    const row = this.handoff(id);
    if (!row || row.revision !== revision || !states.includes(row.state)) throw new Error('交接状态已变化，请重新打开交接记录。');
    const { id: ignoredId, revision: ignoredRevision, state, ...data } = { ...row, ...patch };
    const result = this.db.prepare('UPDATE handoffs SET revision=revision+1,state=?,data=? WHERE id=? AND revision=? AND state=?')
      .run(state, JSON.stringify(this.normalizeData(data)), id, revision, row.state);
    if (!result.changes) throw new Error('交接状态已变化，请重新打开交接记录。');
    return this.handoff(id);
  }
  collaboration(id) {
    const row = this.db.prepare('SELECT * FROM collaborations WHERE id=?').get(id);
    return row && { ...JSON.parse(row.data), id: row.id, revision: row.revision, state: row.state };
  }
  collaborationRecords() { return this.db.prepare('SELECT id FROM collaborations ORDER BY rowid').all().map(row => this.collaboration(row.id)); }
  collaborationTopic(target) {
    if (!target || !target.topicId) return undefined;
    const t = this.target(target,undefined,true);
    const row = this.db.prepare("SELECT id FROM collaborations WHERE json_extract(data,'$.target.channel')=? AND json_extract(data,'$.target.accountId')=? AND json_extract(data,'$.target.scope')=? AND json_extract(data,'$.target.chatId')=? AND json_extract(data,'$.target.topicId')=?").get(t.channel,t.accountId,t.scope,t.chatId,t.topicId);
    return row && this.collaboration(row.id);
  }
  createCollaboration({ id, state = 'creating', ...data }) { data = this.normalizeData(data);
    this.db.prepare('INSERT INTO collaborations VALUES (?,0,?,?)').run(id, state, JSON.stringify(data));
    return this.collaboration(id);
  }
  updateCollaboration(id, revision, patch) {
    const row = this.collaboration(id);
    if (!row || row.revision !== revision) throw new Error('协作已变化，请刷新后操作。');
    const { id: ignoredId, revision: ignoredRevision, state, ...data } = { ...row, ...patch };
    const result = this.db.prepare('UPDATE collaborations SET revision=revision+1,state=?,data=? WHERE id=? AND revision=?').run(state, JSON.stringify(this.normalizeData(data)), id, revision);
    if (!result.changes) throw new Error('协作已变化，请刷新后操作。');
    const updated = this.collaboration(id); if (updated.target?.topicId) this.topicScopes.set(this.topicScopeKey(updated.target),updated.target.scope);
    return updated;
  }
  collaborationTicket() {
    // Single Store writer; transaction gives a durable order, independent of wall clocks.
    return this.atomic(() => {
      this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('collaboration_ticket','0')").run();
      this.db.prepare("UPDATE metadata SET value=CAST(value AS INTEGER)+1 WHERE key='collaboration_ticket'").run();
      return Number(this.db.prepare("SELECT value FROM metadata WHERE key='collaboration_ticket'").get().value);
    });
  }
  setCollaborationPanel(id, messageId) {
    // Transport metadata does not change the business revision or invalidate its buttons.
    this.db.prepare("UPDATE collaborations SET data=json_set(data,'$.panelMessageId',?) WHERE id=?").run(messageId, id);
  }
  collaborationMember(id) { return this.db.prepare('SELECT * FROM collaboration_members WHERE session_id=?').get(id); }
  collaborationMembers(id) { return this.db.prepare('SELECT * FROM collaboration_members WHERE collaboration_id=?').all(id); }
  addCollaborationMember(id, sessionId, mode, role) {
    if (!this.collaboration(id) || this.route(sessionId) || this.workflowSession(sessionId) || this.workSession(sessionId) || this.collaborationMember(sessionId)) throw new Error('成员已占用或协作不存在。');
    this.atomic(() => {
      if (mode === 'inspect') this.markInspectThread(sessionId);
      if (this.threadMode(sessionId) !== mode) throw new Error('成员权限不匹配。');
      this.db.prepare('INSERT INTO collaboration_members VALUES (?,?,?,?)').run(sessionId, id, mode, role);
    });
  }
  externalDraft(id) { return this.workRecord('external_drafts',id); }
  externalDrafts() { return this.workRows('external_drafts'); }
  saveExternalDraft(row,expected) { return this.saveWork('external_drafts',row,expected); }
  externalAction(id) { return this.workRecord('external_actions',id); }
  externalActions() { return this.workRows('external_actions'); }
  saveExternalAction(row,expected) {
    let key;try {key=JSON.parse(row.remoteObjectKey);}catch{throw new Error('远端对象身份不完整。');}
    if(!Array.isArray(key)||key.length!==5||key.some(v=>typeof v!=='string'||!v)||!['github','meegle'].includes(key[0])||key[1]!==key[1].toLowerCase()||key[0]==='github'&&key[2]!==key[2].toLowerCase()||!['pending','sending','unknown','failed','delivered','state_satisfied'].includes(row.state))throw new Error('动作状态或远端对象身份不完整。');
    const old=this.externalAction(row.id);
    if(old && old.remoteObjectKey!==row.remoteObjectKey)throw new Error('远端对象身份不可修改。');
    return this.saveWork('external_actions',row,expected);
  }
  unresolvedExternalAction(key) { return this.externalActions().find(a=>a.remoteObjectKey===key&&['sending','unknown'].includes(a.state)); }
  businessOwner(ref){return this.db.prepare("SELECT d.id FROM wb_deliveries d,json_each(d.data,'$.businessRepair') b WHERE b.key=? UNION ALL SELECT json_extract(a.data,'$.deliveryId') AS id FROM wb_attempts a,json_each(a.data,'$.businessEvidence') e WHERE e.key=? LIMIT 1").get(ref,ref)?.id;}
  unassignedBusinessFindings(){return this.db.prepare("SELECT id FROM delivery_evo_findings WHERE target_type='business' AND progress='claimed' AND repair_ref IS NOT NULL AND NOT EXISTS(SELECT 1 FROM wb_deliveries d,json_each(d.data,'$.businessRepair') b WHERE b.key=delivery_evo_findings.repair_ref) AND NOT EXISTS(SELECT 1 FROM wb_attempts a,json_each(a.data,'$.businessEvidence') e WHERE e.key=delivery_evo_findings.repair_ref)").all().map(row=>this.deliveryFindings.finding(row.id));}
  sourceBinding(id) { return this.workRecord('source_bindings',id); }
  sourceBindings() { return this.workRows('source_bindings'); }
  workItem(id) { return this.workRecord('work_items',id); }
  workItemRecords() { return this.workRows('work_items'); }
  workAttempt(id) { return this.workRecord('work_attempts',id); }
  workAttempts() { return this.workRows('work_attempts'); }
  workRecord(table,id) { const row=this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id); return row && {...JSON.parse(row.data),id:row.id,revision:row.revision}; }
  evolution(id) { return this.workRecord('evolution_records', id); }
  evolutionRecords() { return this.workRows('evolution_records'); }
  saveEvolution(row, expected) { return this.saveWork('evolution_records', row, expected); }
  get formalReaders() { return this.#compatibility.readerVersion === nativePublicationReader ? nativeFormalReaders : formalReaders; }
  assertFormalReader(reader) {
    requireValue(this.formalReaders.includes(reader),'unsupported_formal_reader','当前存储不支持此正式操作格式。');
  }
  #publicationReaderFloor() {
    return Number(this.db.prepare("SELECT value FROM metadata WHERE key='minReader'").get()?.value??0);
  }
  #nativeBuildState(repairRef) {
    publicationChanged(this.#publicationReaderFloor()<githubPublicationReader);
    const run = this.runRecord('tool-'+repairRef), job = run?.toolRepair, f = job && this.deliveryFindings.finding(job.findingId);
    const merge = this.deliveryFindings.latestOperation(repairRef,'merge');
    publicationChanged(run?.repairRef===repairRef && job?.repairRef===repairRef && job.stage==='ready' &&
      job.targetType==='darwin' && f?.targetType==='darwin' && f.owner==='independent_repair' && f.repairRef===repairRef &&
      job.targetId===f.targetId && job.repositoryDigest===f.repositoryDigest && merge?.state==='verified' &&
      merge.minReader===formalPublicationReader && merge.binding.targetId===f.targetId && merge.binding.repositoryDigest===f.repositoryDigest &&
      merge.receipt?.externalRef===job.commit && merge.binding.approvedTree===job.tree && f.version===merge.expectedVersion);
    return { run, job, f, merge };
  }
  #unpublishedBuild(repairRef, revision) {
    const original = this.#nativeBuildState(repairRef), {job,f,merge} = original;
    publicationChanged(job.rev===revision && f.progress==='merged' && f.proofDigest===merge.receipt.receiptDigest &&
      !this.deliveryFindings.latestOperation(repairRef,'publish'));
    return original;
  }
  // First native write: the existing repair run owns the intent, and its own
  // minReader is visible to reader 5 even before any publish operation exists.
  // The caller must have completed runtime/OS admission before using this seam.
  saveNativePublicationBuild(repairRef, revision, input) {
    this.assertFormalReader(nativePublicationReader);
    publicationChanged(typeof repairRef==='string' && Number.isSafeInteger(revision) && revision>0 && publicationObject(input));
    const intent = JSON.parse(JSON.stringify(input));
    publicationChanged(publicationObject(intent) && Object.keys(intent).every(key=>buildIntentFields.includes(key)) &&
      publicationDigest(intent.intentDigest) && (!Object.hasOwn(intent,'intent') || publicationObject(intent.intent)));
    return this.atomic(() => {
      const { run, job, merge } = this.#unpublishedBuild(repairRef,revision);
      publicationChanged(!job.publicationBuild && intent.merge===merge.operationId);
      return this.#writeNativeBuild(run,job,intent,'intent');
    },localFindingWrite);
  }
  // Seal one host-verified result on the same claim. The host still verifies
  // source and archive bytes outside the SQLite writer; this stores their identity.
  saveNativePublicationBuildResult(repairRef, revision, intentDigest, input) {
    this.assertFormalReader(nativePublicationReader);
    publicationChanged(typeof repairRef==='string' && Number.isSafeInteger(revision) && revision>0 &&
      publicationDigest(intentDigest) && publicationObject(input));
    const result = JSON.parse(JSON.stringify(input));
    publicationChanged(publicationObject(result) && !buildIntentFields.some(key=>Object.hasOwn(result,key)) &&
      [result.digest,result.manifestDigest,result.proof,result.archiveBinding].every(publicationDigest) &&
      result.manifest?.artifactDigest===result.digest && result.manifest.manifestDigest===result.manifestDigest);
    return this.atomic(() => {
      const { run, job, merge } = this.#unpublishedBuild(repairRef,revision), intent = job.publicationBuild;
      publicationChanged(run.minReader===nativePublicationReader && intent?.intentDigest===intentDigest &&
        intent.merge===merge.operationId && !Object.hasOwn(intent,'digest'));
      return this.#writeNativeBuild(run,job,{...intent,...result},'result');
    },localFindingWrite);
  }
  #writeNativeBuild(run, job, publicationBuild, phase) {
    const saved = this.#updateRun(run.id,{ minReader:nativePublicationReader, toolRepair:{...job,rev:job.rev+1,publicationBuild} },undefined,phase);
    publicationChanged(saved);
    return saved.toolRepair;
  }
  intendToolPublication(intent, revision, reserve, { reader = formalPublicationReader } = {}) {
    this.assertFormalReader(reader);
    const prepared = { kind:'intent', intent, revision };
    return this.atomic(() => {
      const result = this.deliveryFindings.intend(intent, revision, reader);
      if (!result.created) return result; // A readback never reformats the original operation.
      if(reader===githubPublicationReader)publicationChanged(this.#publicationReaderFloor()!==nativePublicationReader);
      if (reader===nativePublicationReader) {
        const { run, job, merge } = this.#nativeBuildState(intent.repairRef), build = job.publicationBuild;
        publicationChanged(intent.step!=='merge' && run.minReader===nativePublicationReader && nativeBuildIntent(job)!==undefined &&
          build?.merge===merge.operationId && build.digest===intent.binding.artifactDigest && merge.receipt.externalRef===intent.binding.mergeCommit);
        if (intent.step!=='publish') {
          const parent = this.deliveryFindings.latestOperation(intent.repairRef,intent.step==='install'?'publish':'install');
          publicationChanged(parent?.minReader===nativePublicationReader);
        }
      } else if (reader!==githubPublicationReader && intent.step!=='merge') {
        publicationChanged(this.runRecord('tool-'+intent.repairRef)?.minReader!==nativePublicationReader);
      }
      this.raiseReader(reader);
      const id = result.operation.operationId;
      this.db.prepare('UPDATE delivery_evo_operations SET min_reader=? WHERE id=?').run(reader,id);
      const operation = this.deliveryFindings.operation(id);
      reserve(operation);
      return { created:true, operation };
    }, { deliveryFindings:true, prepareFindingWrite:prepared });
  }
  toolPublicationIntents() {
    return this.db.prepare('SELECT id FROM delivery_evo_operations WHERE min_reader<>0 ORDER BY rowid').all()
      .map(({id}) => this.deliveryFindings.operation(id));
  }
  formalEvidence(id) {
    const row = this.db.prepare('SELECT min_reader,formal_evidence FROM delivery_evo_operations WHERE id=?').get(id);
    if (row && row.min_reader!==0) this.assertFormalReader(row.min_reader);
    return JSON.parse(row?.formal_evidence??'null');
  }
  saveFormalEvidence(id,evidence,{ reader = formalPublicationReader } = {}) {
    requireValue(this.db.isTransaction,'delivery_write_boundary_required','正式操作收据须在同一事务结算。');
    this.assertFormalReader(reader);
    const saved = this.db.prepare('UPDATE delivery_evo_operations SET formal_evidence=? WHERE id=? AND min_reader=?').run(JSON.stringify(evidence),id,reader);
    requireValue(saved.changes===1,'unsupported_formal_reader','收据与原正式操作格式不符。');
  }
  workRows(table) { return this.db.prepare(`SELECT id FROM ${table} ORDER BY rowid`).all().map(row=>this.workRecord(table,row.id)); }
  canExecuteRecord(row) {
    if (!canExecute(row,nativeBuildIntent(row?.toolRepair) === undefined ? runtimeCompatibility : this.#compatibility)) return false;
    const deliveryId = row.workflowId ?? row.deliveryId;
    return !deliveryId || canExecute(this.workRecord('wb_deliveries', deliveryId));
  }
  canExecuteSession(id, runs) {
    if (!id) return true;
    const member = this.workflowSession(id), attempt = member && this.workRecord('wb_attempts', member.attempt_id);
    return (!member || !!attempt && this.canExecuteRecord(attempt)) && (runs ?? this.runsForSession(id)).every(r => this.canExecuteRecord(r));
  }
  // Record ownership and session ownership are separate checks: session lookup
  // uses only canExecuteRecord, so this combined guard cannot recurse.
  canExecuteRun(row) { return this.canExecuteRecord(row) && this.canExecuteSession(row.sessionId); }
  assertRunWritable(row) { if (!this.canExecuteRun(row)) assertExecutable(undefined); }
  assertSessionWritable(id) { if (!this.canExecuteSession(id)) assertExecutable(undefined); }
  assertRecordWritable(row) { assertExecutable(row); if (!this.canExecuteRecord(row)) assertExecutable(undefined); }
  sessionToolPolicy(id) { const row=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('tool-policy:'+id);return row?JSON.parse(row.value):null; }
  saveSessionToolPolicy(id,policy) { this.atomic(()=>{this.raiseReader();this.db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('tool-policy:'+id,JSON.stringify(policy));}); }
  bindRelease(release){return this.atomic(()=>{const original=this.workRecord('wb_releases',release.id);requireValue(original?.state==='prepared'&&original.revision===release.revision&&integrationHash(original.releaseBinding)===integrationHash(release.releaseBinding),'stale_action','原发布预览已变化。');const d=this.workRecord('wb_deliveries',release.deliveryId),p=this.workRecord('wb_projects',d.project),binding=release.releaseBinding;
    requireValue(d.integrationSnapshot&&d.revision===release.deliveryRevision&&p?.revision===release.projectRevision&&!d.releaseBinding?.targets.length&&d.releaseBinding?.providerId===binding.providerId&&!d.autoRelease?.targets?.length&&!this.workRows('wb_releases').some(r=>r.deliveryId===d.id&&r.id!==release.id&&(r.bindingConfirmed||['submitting','unknown','running','approval_required','deployed','accepting'].includes(r.state))),'stale_action','首次发布绑定已变化或已有操作。');
    return this.#saveWorkAtomic('wb_deliveries',{...d,releaseBinding:binding},d.revision,true);
  });}
  raiseReader(minimum=2) { this.db.prepare("INSERT INTO metadata(key,value) VALUES ('minReader',?) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER)) AS TEXT)").run(String(minimum)); }
  saveWork(table,row,expected) {
    return this.atomic(() => this.#saveWorkAtomic(table,row,expected));
  }
  #saveWorkAtomic(table,row,expected,binding=false) {
    this.assertRecordWritable(row);
    const previous = this.workRecord(table, row.id);
    if (previous) { this.assertRecordWritable(previous); requireValue((row.minReader ?? 0) >= (previous.minReader ?? 0), 'reader_downgrade', 'reader 下限不可降低或删除。'); }
    if (table === 'wb_deliveries' && previous?.executionMode === 'room/v1') {
      requireValue(['teamSnapshot','teamHash','roomId','sourceKey','executionMode'].every(key => JSON.stringify(previous[key]) === JSON.stringify(row[key])), 'team_frozen', '启动后的团队与房间身份不可修改。');
    }
    if (table === 'wb_deliveries') {
      if(previous?.businessRepair)requireValue(Object.entries(previous.businessRepair).every(([ref,basis])=>JSON.stringify(row.businessRepair?.[ref])===JSON.stringify(basis))&&row.repairRef===previous.repairRef&&row.sourceKey===previous.sourceKey&&row.sourceId===previous.sourceId&&row.project===previous.project,'business_source_changed','修复来源、项目及授权依据不可替换。');
      if(row.businessRepair)row={...row,minReader:Math.max(4,row.minReader??0)};
      if (previous) requireValue(['integrationSnapshot','integrationDigest',...(binding?[]:['releaseBinding'])].every(k=>JSON.stringify(previous[k])===JSON.stringify(row[k])), 'integration_snapshot_changed', '交付集成选择不可修改。');
      if (row.integrationSnapshot) { requireValue(row.integrationDigest===integrationHash(row.integrationSnapshot)&&Number.isSafeInteger(row.minReader)&&row.minReader>=2,'integration_snapshot_changed','交付集成摘要或 reader 下限无效。'); this.raiseReader(); }
    }
    if(table==='wb_deliveries'){if(previous?.sessionContinuity!==undefined)requireValue(row.sessionContinuity!==undefined,'reader_downgrade','已采用连续性策略不可删除；请明确设置off。');if(Object.hasOwn(row,'sessionContinuity')){continuityPolicy(row.sessionContinuity);row={...row,minReader:Math.max(3,row.minReader??0)};this.raiseReader(3);}}
    if(table==='wb_projects'&&Object.hasOwn(row,'sessionContinuity')){continuityPolicy(row.sessionContinuity,{partial:true});this.raiseReader(3);}
    if (table === 'wb_projects' && ['integrations','deliveryRules','releaseTargets'].some(k=>Object.hasOwn(row,k))) { if(Object.hasOwn(row,'integrations'))validateIntegrations(row.integrations,{project:true}); this.raiseReader(); }
    if (table === 'wb_attempts' && row.deliveryId) { const owner=this.workRecord('wb_deliveries',row.deliveryId); if(owner?.sessionContinuity!==undefined){row={...row,minReader:Math.max(3,row.minReader??0,owner.minReader??0)};this.raiseReader(3);}if(owner?.integrationSnapshot){requireValue(row.integrationDigest===undefined||row.integrationDigest===owner.integrationDigest,'integration_snapshot_changed','运行集成归属不匹配。');row={...row,integrationDigest:owner.integrationDigest,minReader:Math.max(2,row.minReader??0,owner.minReader??0)};this.raiseReader();} }
    if (['wb_attempts','wb_releases'].includes(table) && row.deliveryId && this.workRecord('wb_deliveries',row.deliveryId)?.businessRepair)row={...row,minReader:Math.max(4,row.minReader??0)};
    if (table === 'wb_releases' && row.providerId === 'command') this.raiseReader();
    if(row.minReader>=3)this.raiseReader(row.minReader);
    const {id,revision,...data}=row;
    if (expected === undefined) this.db.prepare(`INSERT INTO ${table} VALUES (?,0,?)`).run(id,JSON.stringify(data));
    else if (!this.db.prepare(`UPDATE ${table} SET revision=revision+1,data=? WHERE id=? AND revision=?`).run(JSON.stringify(data),id,expected).changes) throw new Error('工作项状态已变化，请刷新。');
    return this.workRecord(table,id);
  }
  saveSource(row,expected) { return this.saveWork('source_bindings',row,expected); }
  saveWorkItem(row,expected) { return this.saveWork('work_items',row,expected); }
  saveWorkAttempt(row,expected) { return this.saveWork('work_attempts',row,expected); }
  workRevisions(itemId) { return this.db.prepare('SELECT data FROM work_revisions ORDER BY rowid').all().map(row=>JSON.parse(row.data)).filter(row=>!itemId || row.itemId===itemId); }
  addWorkRevision(row) { this.db.prepare('INSERT INTO work_revisions VALUES (?,?,?)').run(row.id,row.itemId,JSON.stringify(row)); return row; }
  workflowSession(id) { return this.db.prepare('SELECT * FROM wb_sessions WHERE session_id=?').get(id); }
  workSession(id) { return this.db.prepare('SELECT * FROM work_sessions WHERE session_id=?').get(id); }
  addWorkSession(sessionId,attemptId,mode) {
    if (this.route(sessionId) || this.collaborationMember(sessionId) || this.workflowSession(sessionId) || this.workSession(sessionId)) throw new Error('工作项会话已占用。');
    this.atomic(()=>{ if (mode==='inspect') this.markInspectThread(sessionId); if(this.threadMode(sessionId)!==mode)throw new Error('工作项会话权限不匹配。');this.db.prepare('INSERT INTO work_sessions VALUES (?,?,?)').run(sessionId,attemptId,mode); });
  }
  configureClaude(identity) {
    const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const old = this.db.prepare("SELECT value FROM metadata WHERE key='claude_scope'").get();
    if (old && old.value !== fingerprint) return false;
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('claude_scope',?)").run(fingerprint);
    return true;
  }
  claudeSession(id) { return this.db.prepare('SELECT * FROM claude_sessions WHERE id=?').get(id); }
  saveClaude(row) {
    this.assertSessionWritable(`claude:${row.id}`);
    const previous = this.claudeSession(row.id);
    const next = { materialized: 0, state: 'idle', run_status: 'completed', run_id: null, pid: null, last_text: '', last_model: null, error: null, ...previous, ...row, updated_at: Date.now() };
    this.db.prepare(`INSERT INTO claude_sessions (id,cwd,materialized,state,run_id,pid,last_text,error,updated_at,run_status,last_model) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET materialized=excluded.materialized,state=excluded.state,run_id=excluded.run_id,pid=excluded.pid,last_text=excluded.last_text,error=excluded.error,updated_at=excluded.updated_at,run_status=excluded.run_status,last_model=excluded.last_model`)
      .run(next.id,next.cwd,next.materialized,next.state,next.run_id,next.pid,next.last_text,next.error,next.updated_at,next.run_status,next.last_model);
    return next;
  }
  claudeSessions(cwd) { return this.db.prepare('SELECT * FROM claude_sessions WHERE cwd=? ORDER BY updated_at DESC,id').all(cwd).filter(row=>this.canExecuteSession(`claude:${row.id}`)); }
  configurePi(identity) {
    const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const old = this.db.prepare("SELECT value FROM metadata WHERE key='pi_scope'").get();
    if (old && old.value !== fingerprint) return false;
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('pi_scope',?)").run(fingerprint);
    return true;
  }
  piSession(id) { return this.db.prepare('SELECT * FROM pi_sessions WHERE id=?').get(id); }
  savePi(row) {
    this.assertSessionWritable(`pi:${row.id}`);
    const next = { mode: 'write', materialized: 0, session_file: null, state: 'idle', run_status: 'completed', run_id: null, pid: null, last_text: '', last_model: null, error: null, ...this.piSession(row.id), ...row, updated_at: Date.now() };
    this.db.prepare(`INSERT INTO pi_sessions (id,cwd,mode,materialized,session_file,state,run_id,run_status,pid,last_text,error,updated_at,last_model) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET materialized=excluded.materialized,session_file=excluded.session_file,state=excluded.state,run_id=excluded.run_id,run_status=excluded.run_status,pid=excluded.pid,last_text=excluded.last_text,error=excluded.error,updated_at=excluded.updated_at,last_model=excluded.last_model`)
      .run(next.id,next.cwd,next.mode,next.materialized,next.session_file,next.state,next.run_id,next.run_status,next.pid,next.last_text,next.error,next.updated_at,next.last_model);
    return next;
  }
  piSessions(cwd) { return this.db.prepare('SELECT * FROM pi_sessions WHERE cwd=? ORDER BY updated_at DESC,id').all(cwd).filter(row=>this.canExecuteSession(`pi:${row.id}`)); }
  runRecord(id) { const row = this.db.prepare('SELECT data FROM run_records WHERE id=?').get(id); return row && JSON.parse(row.data); }
  runForTurn(sessionId, turnId) { if (!sessionId || !turnId) return undefined; const row = this.db.prepare("SELECT data FROM run_records WHERE json_extract(data,'$.sessionId')=? AND json_extract(data,'$.turnId')=?").get(sessionId, turnId); return row && JSON.parse(row.data); }
  runsForSession(id) { return id ? this.db.prepare("SELECT data FROM run_records WHERE json_extract(data,'$.sessionId')=? ORDER BY rowid DESC").all(id).map(row=>JSON.parse(row.data)) : []; }
  runRecords() { return this.db.prepare('SELECT data FROM run_records ORDER BY rowid DESC').all().map(row => JSON.parse(row.data)); }
  createRun(row) { return this.atomic(()=>{ publicationChanged(row.minReader!==nativePublicationReader && nativeBuildIntent(row.toolRepair)===undefined); this.assertContinuitySubmission(row.sessionId);if(row.sessionId)row={...row,contextModelRevision:this.sessionMetadata(row.sessionId)?.model_revision??0}; row=this.bindContinuityRun(row,true); this.assertRunWritable(row); if(row.source==='chat'&&row.access==='read'){this.raiseReader();row={...row,minReader:Math.max(row.minReader??0,2)};} row=this.bindRunIntegrations(row); row = this.normalizeData(row); if(row.minReader>=3)this.raiseReader(row.minReader); this.db.prepare('INSERT INTO run_records VALUES (?,?)').run(row.id, JSON.stringify(row)); return row; }); }
  bindRunIntegrations(row) { const owner=row.workflowId&&this.workRecord('wb_deliveries',row.workflowId); if(owner?.businessRepair)row={...row,minReader:Math.max(4,row.minReader??0)}; if(owner?.sessionContinuity!==undefined){row={...row,minReader:Math.max(3,row.minReader??0,owner.minReader??0)};this.raiseReader(3);}if(!owner?.integrationSnapshot)return row;requireValue(row.integrationDigest===undefined||row.integrationDigest===owner.integrationDigest,'integration_snapshot_changed','运行集成归属不匹配。');this.raiseReader();return {...row,integrationDigest:owner.integrationDigest,minReader:Math.max(2,row.minReader??0,owner.minReader??0)}; }
  updateRun(id, patch, states) { return this.#updateRun(id,patch,states); }
  #updateRun(id, patch, states, nativeWrite) { return this.atomic(()=>{
    const row = this.runRecord(id);
    if (!row || (states && !states.includes(row.state))) return null;
    if (row.minReader!==nativePublicationReader && (patch.minReader===nativePublicationReader || nativeBuildIntent(patch.toolRepair)!==undefined)) {
      publicationChanged(nativeWrite==='intent');
    }
    this.assertRunWritable(row); this.assertRunWritable({ ...row, ...patch });
    requireValue(row.contextModelRevision===undefined||!Object.hasOwn(patch,'contextModelRevision')||patch.contextModelRevision===row.contextModelRevision,'continuity_identity_changed','原观测模型版本不可修改。');
    requireValue(!Object.hasOwn(patch,'minReader') || Number.isSafeInteger(patch.minReader) && patch.minReader >= (row.minReader??0), 'reader_downgrade', 'reader 下限不可降低或删除。');
    requireValue(['integrationDigest','minReader','workflowId'].every(k=>row.integrationDigest===undefined||!Object.hasOwn(patch,k)||patch[k]===row[k]),'integration_snapshot_changed','运行集成归属不可修改。');
    if(row.source==='chat'&&row.access==='read'&&row.minReader>=2)requireValue(!Object.hasOwn(patch,'minReader')||Number.isSafeInteger(patch.minReader)&&patch.minReader>=row.minReader,'integration_snapshot_changed','工具策略 reader 下限不可降低。');
    if(row.toolPolicy)requireValue(!Object.hasOwn(patch,'toolPolicy')||JSON.stringify(row.toolPolicy)===JSON.stringify(patch.toolPolicy),'integration_snapshot_changed','工具策略不可修改。');
    for(const k of ['logicalSessionId','segmentEpoch','instanceId',...(this.hasContinuityBinding(row)?['model']:[])])requireValue(row[k]===undefined||!Object.hasOwn(patch,k)||patch[k]===row[k],'continuity_identity_changed','原运行的段归属不可修改。');
    const next = this.bindContinuityRun(this.normalizeData({ ...row, ...patch, id, continuityRevision:(row.continuityRevision??0)+1 }), !this.hasContinuityBinding(row));
    const data = JSON.stringify(next);
    if (row.minReader===nativePublicationReader) {
      // Check the value that will actually be written, not a projection of the
      // patch. Ordinary run updates may advance the job, but cannot edit its proof.
      const persisted = JSON.parse(data), original = row.toolRepair, job = persisted.toolRepair;
      publicationChanged(original && job && persisted.repairRef===row.repairRef &&
        ['repairRef','findingId','targetType','targetId','repositoryDigest','commit','tree'].every(key=>original[key]===job[key]) &&
        (job.rev===original.rev+1 || isDeepStrictEqual(job,original)) &&
        (nativeWrite==='result' || isDeepStrictEqual(job.publicationBuild,original.publicationBuild)));
    }
    if(next.minReader>=3)this.raiseReader(next.minReader);
    return this.db.prepare('UPDATE run_records SET data=? WHERE id=? AND data=?').run(data, id, JSON.stringify(row)).changes ? next : null;
  }); }
  delivery(id) { const row = this.db.prepare('SELECT data FROM deliveries WHERE id=?').get(id); return row && JSON.parse(row.data); }
  deliveries(runId) { return this.db.prepare('SELECT data FROM deliveries WHERE run_id=? ORDER BY rowid').all(runId).map(row => JSON.parse(row.data)); }
  saveDelivery(row) { this.assertRunWritable(this.runRecord(row.runId)); this.db.prepare('INSERT INTO deliveries VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(row.id, row.runId, JSON.stringify(row)); return row; }
  cachedFiles() { return this.db.prepare('SELECT data FROM cached_files').all().map(row => JSON.parse(row.data)); }
  cachedFile(id) { const row = this.db.prepare('SELECT data FROM cached_files WHERE id=?').get(id); return row && JSON.parse(row.data); }
  saveCachedFile(row) { this.db.prepare('INSERT INTO cached_files VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(row.id, JSON.stringify(row)); return row; }
  deleteCachedFile(id) { this.db.prepare('DELETE FROM cached_files WHERE id=?').run(id); }
  taskRecord(id) { const row = this.db.prepare('SELECT data FROM task_records WHERE id=?').get(id); return row && JSON.parse(row.data); }
  taskRecords() { return Object.fromEntries(this.db.prepare('SELECT id,data FROM task_records').all().map(row => [row.id, JSON.parse(row.data)])); }
  saveTask(id, row) { this.db.prepare('INSERT INTO task_records VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(row)); }
  continuityPolicyFor(project,options={}) { return resolveContinuityPolicy({...options,global:this.continuityConfig,project:this.workRecord('wb_projects',project)?.sessionContinuity}); }
  continuityLogical(id) { const row=this.db.prepare('SELECT revision,data FROM continuity_logicals WHERE id=?').get(id);return row ? {...JSON.parse(row.data),revision:row.revision} : null; }
  continuitySegment(id,epoch) { const row=this.db.prepare('SELECT data FROM continuity_segments WHERE logical_id=? AND epoch=?').get(id,epoch);return row?JSON.parse(row.data):null; }
  continuations() {return this.db.prepare('SELECT id FROM continuity_operations ORDER BY rowid').all().map(r=>this.continuation(r.id));}
  continuation(id) { const row=this.db.prepare('SELECT revision,data FROM continuity_operations WHERE id=?').get(id);return row?{...JSON.parse(row.data),revision:row.revision}:null; }
  saveContinuityEnableIntent(ownerKind,ownerKey,policy) { continuityPolicy(policy); return this.atomic(()=>{this.raiseReader(3);const intent={ownerKind,ownerKey,policy};this.db.prepare('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('continuity-enable:'+JSON.stringify([ownerKind,ownerKey]),JSON.stringify(intent));return intent;}); }
  fenceContinuityConfig() { if(this.continuityConfig!==undefined) this.atomic(()=>{continuityPolicy(this.continuityConfig);this.raiseReader(3);this.db.prepare("INSERT INTO metadata VALUES ('continuity-policy',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(this.continuityConfig));}); }
  createLogical(row,segment,{ended=false}={}) { return this.atomic(()=>{
    continuityPolicy(row.policy);
    requireValue(!this.db.prepare("SELECT 1 FROM continuity_operations WHERE json_extract(data,'$.targetSessionId')=? OR json_extract(data,'$.quarantinedSessionId')=?").get(segment.nativeSessionId,segment.nativeSessionId),'continuity_candidate_unadopted','未采用的创建回执不可接管为新逻辑会话。');
    requireValue(ended && !this.runsForSession(segment.nativeSessionId).some(r=>(r.state==='unknown'||!r.executionEnded&&['starting','running','waiting'].includes(r.state))),'execution_not_ended','原运行结束未确认。');
    requireValue(['write','read','inspect'].includes(segment.mode)&&typeof segment.cwd==='string'&&segment.cwd&&backendOf(segment.nativeSessionId)===row.backend&&['chat','workflow','room'].includes(row.ownerKind)&&[row.id,row.ownerKey,row.backend,row.model,row.project,row.accountScope,segment.instanceId,segment.nativeSessionId].every(x=>typeof x==='string'&&x.length>0),'invalid_continuity','连续性身份不完整。');
    const logical={...row,revision:0,currentEpoch:0,minReader:3}, initial={model:row.model,...segment,logicalId:row.id,epoch:0,previousEpoch:null,state:'current',...(row.ownerKind==='workflow'?{initialCwd:segment.cwd,cwdRevision:0,cwdHistory:[]}: {})};
    this.raiseReader(3);
    this.db.prepare('INSERT INTO continuity_logicals VALUES (?,?,?,0,?)').run(row.id,row.ownerKind,row.ownerKey,JSON.stringify(logical));
    this.db.prepare('INSERT INTO continuity_segments VALUES (?,?,?,?,?)').run(row.id,0,segment.instanceId,segment.nativeSessionId,JSON.stringify(initial));
    return this.continuityLogical(row.id);
  }); }
  updateContinuityPolicy(id,expected,policy) { return this.atomic(()=>{ const row=this.continuityLogical(id); requireValue(row?.revision===expected,'stale_action','逻辑会话已变化。'); continuityPolicy(policy);this.raiseReader(3);this.writeLogical({...row,policy},expected);return this.continuityLogical(id); }); }
  writeLogical(row,expected) { requireValue(this.db.isTransaction,'transaction_required','连续性写入须在事务内。'); requireValue(this.db.prepare('UPDATE continuity_logicals SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify({...row,revision:expected+1}),row.id,expected).changes===1,'stale_action','逻辑会话已变化。'); }
  continuityForSession(native) {
    const row=this.db.prepare('SELECT logical_id,epoch FROM continuity_segments WHERE native_id=?').get(native);
    return row?{logical:this.continuityLogical(row.logical_id),segment:this.continuitySegment(row.logical_id,row.epoch)}:null;
  }
  continuityEnableIntent(ownerKind,ownerKey) {const row=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('continuity-enable:'+JSON.stringify([ownerKind,ownerKey]));return row?JSON.parse(row.value):null;}
  noteContinuation(id,expected,patch) { return this.atomic(()=>{
    const row=this.continuation(id);requireValue(row?.revision===expected,'stale_action','续接操作已变化。');
    requireValue(Object.keys(patch).every(k=>['failureCode','checkpointIntent','checkpointAccepted','summaryRunId','verificationRunId'].includes(k)),'invalid_continuity','不可修改续接身份。');
    if(Object.hasOwn(patch,'checkpointIntent'))requireValue(row.state==='draining'&&!row.checkpointIntent,'invalid_continuity','检查点意图已存在或阶段不符。');
    if(Object.hasOwn(patch,'verificationRunId')){const logical=this.continuityLogical(row.logicalId),run=this.runRecord(patch.verificationRunId),attempt=run&&this.workRecord('wb_attempts',run.attemptId);requireValue(row.state==='summarizing'&&!row.verificationRunId&&logical?.ownerKind==='workflow'&&run?.source==='workflow'&&run.workflowId===logical.deliveryId&&run.purpose==='continuity-checks'&&run.backend==='local'&&!run.sessionId&&!run.turnId&&attempt?.continuationId===row.id&&attempt.purpose==='continuity-checks'&&attempt.active,'invalid_continuity','原补验意图已存在或准确owner/运行归属不符。');}
    if(Object.hasOwn(patch,'summaryRunId'))requireValue(row.state==='summarizing'&&!row.summaryRunId,'invalid_continuity','摘要意图已存在或阶段不符。');
    if(Object.hasOwn(patch,'checkpointAccepted'))requireValue(row.state==='draining'&&row.checkpointIntent&&patch.checkpointAccepted===true,'invalid_continuity','原检查点意图不匹配。');
    const next={...row,...patch,revision:expected+1};this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);return this.continuation(id);
  }); }
  confirmWorkflowContinuityCwd(native,attemptId,turnId,cwd) {return this.atomic(()=>{
    const binding=this.continuityForSession(native);if(!binding)return null;
    const {logical,segment}=binding,a=this.workRecord('wb_attempts',attemptId),d=a&&this.workRecord('wb_deliveries',a.deliveryId),run=a&&this.runRecord(a.runId),member=this.workflowSession(native),saved=d?.stageSessions?.[a?.stage];
    requireValue(logical.ownerKind==='workflow'&&logical.currentEpoch===segment.epoch&&segment.state==='current'&&a?.active&&!a.parentAttemptId&&['loopx','native'].includes(a.executionKind)&&a.stage==='develop'&&a.mode==='write'&&a.backend===logical.backend&&a.deliveryId===logical.deliveryId&&logical.stage===a.stage&&d?.activeAttemptId===a.id&&member?.attempt_id===a.id&&member.mode===a.mode&&a.sessionId===native&&a.turnId===turnId&&run?.sessionId===native&&run.turnId===turnId&&run.attemptId===a.id&&run.workflowId===d.id&&a.cwd===cwd&&d.workspaces?.some(ws=>ws.path===cwd)&&saved?.sessionId===native&&saved.cwd===(a.sessionCwd??a.cwd)&&segment.cwd===saved.cwd&&this.threadMode(native)===segment.mode,'session_mismatch','原owner当前段/轮次/已授权目录确认不匹配。');
    if(segment.cwd===cwd)return segment;
    const revision=(segment.cwdRevision??0)+1,next={...segment,initialCwd:segment.initialCwd??segment.cwd,cwd,cwdRevision:revision,cwdHistory:[...(segment.cwdHistory??[]),{revision,from:segment.cwd,to:cwd,attemptId:a.id,runId:a.runId,turnId}]};
    this.raiseReader(3);this.db.prepare('UPDATE continuity_segments SET data=? WHERE logical_id=? AND epoch=?').run(JSON.stringify(next),logical.id,segment.epoch);this.writeLogical(logical,logical.revision);return next;
  });}
  projectChatContinuation(next,previous,operation) {
    requireValue(this.db.isTransaction,'transaction_required','聊天投影须与段采用原子提交。');
    const target=operation.sourceTarget;
    requireValue(this.binding(target)===previous.nativeSessionId&&this.sessionMetadata(previous.nativeSessionId)?.binding_revision===operation.expectedOwnerRevision,'stale_action','聊天绑定已变化。');
    this.setSessionModel(next.nativeSessionId,next.model);
    if(next.mode==='read')this.markReadThread(next.nativeSessionId);
    const changed=this.db.prepare('UPDATE routes SET thread_id=?,notify_turn=NULL,sync_all=0 WHERE route_key=? AND thread_id=?').run(next.nativeSessionId,this.routeKey(target),previous.nativeSessionId);
    requireValue(changed.changes===1,'stale_action','聊天绑定已变化。');
    this.advanceBinding(previous.nativeSessionId);this.advanceBinding(next.nativeSessionId,target);
    for(const input of this.inputs().filter(r=>r.sessionId===previous.nativeSessionId&&r.submissionPhase==='not_submitted'&&['received','preparing','prepared','queued'].includes(r.phase))){
      const run=input.runId&&this.runRecord(input.runId);
      requireValue(!run||!run.turnId&&(!run.executionStartedAt||['cancelled','failed'].includes(run.state)),'continuity_input_unknown','待路由输入仍有未确认原提交。');
      if(run&&!run.executionEnded)this.updateRun(run.id,{state:'cancelled',executionEnded:true});
      this.updateInput(input.messageId,input.revision,{continuationId:operation.id,minReader:Math.max(input.minReader??0,3),phase:'received',sessionId:next.nativeSessionId,bindingRevision:this.sessionMetadata(next.nativeSessionId).binding_revision,model:next.model,modelRevision:this.sessionMetadata(next.nativeSessionId).model_revision,observedBinding:input.observedBinding??{sessionId:previous.nativeSessionId,bindingRevision:input.bindingRevision,model:input.model,mode:input.mode},runId:null,attemptId:null,attemptHistory:[...(input.attemptHistory??[]),...(input.attemptId?[{attemptId:input.attemptId,runId:input.runId}]:[])]});
    }
    return true;
  }
  continuationForSource(native) {
    if(!native)return null;
    const row=this.db.prepare("SELECT o.id FROM continuity_operations o JOIN continuity_segments s ON s.logical_id=o.logical_id AND s.epoch=o.source_epoch WHERE s.native_id=? AND json_extract(o.data,'$.state') NOT IN ('active','cancelled') ORDER BY o.rowid DESC LIMIT 1").get(native);
    return row?this.continuation(row.id):null;
  }
  // Snapshot actual native acceptance, not receive timestamps or queued input.
  // inbound rows are retained (pruning removes payload only), so rowid gives the
  // original arrival order without introducing a second input queue.
  continuationInputBoundary(native) {
    const rows=this.db.prepare("SELECT rowid AS arrival,input_data FROM inbound WHERE json_extract(input_data,'$.sessionId')=? ORDER BY rowid").all(native).map(r=>({...JSON.parse(r.input_data),arrival:r.arrival}));
    requireValue(!rows.some(r=>['submitting','unknown'].includes(r.submissionPhase)),'continuity_input_unknown','来源输入接受结果尚未确认。');
    const accepted=rows.filter(r=>r.submissionPhase==='accepted');
    requireValue(accepted.every(r=>typeof r.turnId==='string'&&r.turnId&&typeof r.attemptId==='string'&&r.attemptId),'continuity_input_unknown','来源输入缺少准确接受身份。');
    return {sessionId:native,acceptedHighWater:accepted.at(-1)?.arrival??0,accepted:accepted.map(r=>({messageId:r.messageId,turnId:r.turnId,attemptId:r.attemptId,arrival:r.arrival})),pending:rows.filter(r=>r.submissionPhase==='not_submitted'&&['received','preparing','prepared','queued'].includes(r.phase)).map(r=>({messageId:r.messageId,arrival:r.arrival}))};
  }
  requestChatContinuation(row,expected) { return this.atomic(()=>{
    const logical=this.continuityLogical(row.logicalId);
    requireValue(logical?.ownerKind==='chat','invalid_continuity','不是普通聊天连续性归属。');
    const segment=this.continuitySegment(logical.id,logical.currentEpoch),last=this.runsForSession(segment.nativeSessionId).find(r=>r.turnId);
    requireValue(typeof row.sourceTurnId==='string'&&row.sourceTurnId&&last?.turnId===row.sourceTurnId,'stale_action','来源轮次已变化或缺少原接受事实。');
    const inputBoundary=this.continuationInputBoundary(segment.nativeSessionId);
    const sourceBoundary=createHash('sha256').update(JSON.stringify({turnId:row.sourceTurnId,accepted:inputBoundary.accepted})).digest('hex');
    return this.requestContinuation({...row,sourceEpoch:logical.currentEpoch,sourceBoundary,inputBoundary},expected);
  }); }
  requestContinuation(row,expected) { return this.atomic(()=>{
    const old=this.db.prepare('SELECT id FROM continuity_operations WHERE logical_id=? AND source_epoch=? AND source_boundary=?').get(row.logicalId,row.sourceEpoch,row.sourceBoundary);
    if(old)return this.continuation(old.id);
    const logical=this.continuityLogical(row.logicalId);
    requireValue(logical?.revision===expected&&logical.currentEpoch===row.sourceEpoch,'stale_action','续接来源已变化。');
    requireValue(!this.db.prepare("SELECT 1 FROM continuity_operations WHERE logical_id=? AND json_extract(data,'$.state') NOT IN ('active','cancelled','blocked')").get(row.logicalId),'continuation_busy','已有续接操作。');
    requireValue([row.id,row.sourceBoundary,row.basisDigest].every(x=>typeof x==='string'&&x.length>0),'invalid_continuity','缺少续接依据。');
    const next={...row,state:'requested',policy:logical.policy,policyDigest:createHash('sha256').update(JSON.stringify(logical.policy)).digest('hex'),expectedOwnerRevision:row.expectedOwnerRevision??expected,revision:0};
    this.raiseReader(3);this.db.prepare('INSERT INTO continuity_operations VALUES (?,?,?,?,0,?)').run(row.id,row.logicalId,row.sourceEpoch,row.sourceBoundary,JSON.stringify(next));
    this.writeLogical(logical,expected);return this.continuation(row.id);
  }); }
  transitionContinuation(id,expected,state,patch={},verify) { return this.atomic(()=>{
    const row=this.continuation(id);requireValue(row?.revision===expected,'stale_action','续接操作已变化。');assertContinuationTransition(row.state,state);
    if(['summarizing','prepared','creating'].includes(state))requireValue(continuityOwnerCheck(verify,row),'continuity_basis_unverified','原 owner 尚未核实结束或采用依据。');
    // Owner integration must supply the atomic routing adoption in later slices.
    requireValue(!['bound','starting','active'].includes(state),'continuity_owner_unavailable','当前 owner 尚未接通连续性采用。');
    requireValue(Object.keys(patch).every(k=>['failureCode','summaryArtifactRef','continuationIntent','targetSessionId','runIds','blockedFrom','summaryArtifactDigest'].includes(k)),'invalid_continuity','不可修改续接身份或策略。');
    if(Object.hasOwn(patch,'targetSessionId'))requireValue(row.targetIdentity && patch.targetSessionId===row.targetIdentity.nativeSessionId,'invalid_continuity','新段身份须先保存经过校验的创建回执。');
    const next={...row,...patch,state,revision:expected+1};
    requireValue(this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected).changes===1,'stale_action','续接操作已变化。');return this.continuation(id);
  }); }
  cancelQueuedWorkflowContinuation(id,expected,runId,cancel) {return this.atomic(()=>{
    const op=this.continuation(id),logical=op&&this.continuityLogical(op.logicalId),run=this.runRecord(runId),source=logical&&this.continuitySegment(logical.id,op.sourceEpoch),attempt=run?.attemptId&&this.workRecord('wb_attempts',run.attemptId),delivery=logical&&this.workRecord('wb_deliveries',logical.deliveryId);
    requireValue(op?.revision===expected&&logical?.ownerKind==='workflow'&&delivery?.stopRequested,'stale_action','原交付暂停依据已变化。');
    const summary=op.state==='summarizing'&&op.summaryRunId===runId&&run?.purpose==='continuity-summary'&&run.sessionId===source.nativeSessionId&&run.attemptId===op.sourceAttemptId;
    const target=op.state==='starting'&&op.sendIntent?.runId===runId&&run?.sessionId===op.targetSessionId&&run.segmentEpoch===op.targetEpoch&&attempt?.runId===runId&&attempt.continuationId===id;
    requireValue((summary||target)&&run?.source==='workflow'&&run.workflowId===logical.deliveryId&&run.continuationId===id&&run.logicalSessionId===logical.id&&attempt?.deliveryId===logical.deliveryId&&attempt.sessionId===run.sessionId,'invalid_continuity','排队运行与原续接归属不匹配。');
    requireValue(run.state==='queued'&&!run.turnId&&!run.nativeAcceptance&&run.executionStartedAt==null,'continuity_unsubmitted_unproven','原运行可能已提交，只能核实。');
    // Only the original Runs queue can prove this job was never launched. A
    // persisted queued state or missing native turn is not that proof.
    requireValue(typeof cancel==='function'&&continuityOwnerCheck(cancel,run),'continuity_unsubmitted_unproven','缺少原Runs队列取消证明。');
    const cancelled=this.runRecord(runId);
    requireValue(cancelled.state==='cancelled'&&cancelled.endedAt!=null&&!cancelled.turnId&&!cancelled.nativeAcceptance&&cancelled.executionStartedAt==null,'continuity_unsubmitted_unproven','原排队运行未确认取消。');
    this.updateRun(runId,{executionEnded:true,unsubmittedCancellation:{owner:'runs_queue',continuationId:id}});this.releaseSegmentMaterial(runId);
    const next={...op,state:'cancelled',revision:expected+1};
    requireValue(this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected).changes===1,'stale_action','续接操作已变化。');return this.continuation(id);
  });}
  cancelContinuation(id,expected,cancelQueued) {return this.atomic(()=>{
    let op=this.continuation(id);requireValue(op?.revision===expected,'stale_action','续接操作已变化。');
    if(op.state==='cancelled')return op;
    requireValue(!['creating','unknown','active'].includes(op.state),'continuity_inspection_required','原创建或发送结果只能核实，不能假定未提交。');
    for(const runId of [op.summaryRunId,op.sendIntent?.runId].filter(Boolean)){
      let run=this.runRecord(runId);if(run.executionStartedAt||run.turnId||run.nativeAcceptance){requireValue(runId!==op.sendIntent?.runId,'continuity_inspection_required','目标已经提交，不能按未发送取消。');continue;}
      if(run.executionEnded)continue;
      requireValue(run.state==='queued'&&continuityOwnerCheck(cancelQueued,run),'continuity_unsubmitted_unproven','原Runs尚未证明排队运行未提交。');run=this.runRecord(runId);
      requireValue(run.state==='cancelled'&&!run.executionStartedAt&&!run.turnId&&!run.nativeAcceptance,'continuity_unsubmitted_unproven','未确认原队列取消。');
      this.updateRun(runId,{executionEnded:true,unsubmittedCancellation:{owner:'runs_queue',continuationId:id}});this.releaseSegmentMaterial(runId);
    }
    const next={...op,state:'cancelled',revision:expected+1};this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);
    const logical=this.continuityLogical(op.logicalId);this.writeLogical({...logical,automaticSuspended:true},logical.revision);return this.continuation(id);
  });}
  continuityNativeClaimed(native,exceptOperation) {
    return !!(this.route(native)||this.workflowSession(native)||this.workSession(native)||this.collaborationMember(native)||this.sessionMetadata(native)||this.runsForSession(native).length||this.db.prepare('SELECT 1 FROM inspection_sessions WHERE session_id=?').get(native)||this.db.prepare('SELECT 1 FROM thread_modes WHERE thread_id=?').get(native)||(native.startsWith('claude:')&&this.claudeSession(native.slice(7)))||(native.startsWith('pi:')&&this.piSession(native.slice(3)))||this.db.prepare('SELECT 1 FROM continuity_segments WHERE native_id=?').get(native)||this.db.prepare("SELECT 1 FROM continuity_operations WHERE id<>? AND (json_extract(data,'$.targetSessionId')=? OR json_extract(data,'$.quarantinedSessionId')=?)").get(exceptOperation??'',native,native)||this.handoffRecords().some(r=>r.targetId===native)||this.runRecords().some(r=>r.historyCandidateSessionId===native||r.historySourceSessionId===native));
  }
  recordContinuationReceipt(id,expected,receipt) {return this.atomic(()=>{
    const row=this.continuation(id);
    requireValue(row&&['creating','unknown'].includes(row.state),'stale_action','没有原创建意图。');
    requireValue(receipt&&typeof receipt.nativeSessionId==='string'&&receipt.nativeSessionId.length>0&&receipt.nativeSessionId.length<=200,'invalid_continuity','返回身份无效，不能作为可核实原生ID。');
    if(row.creationReceipt){requireValue(row.creationReceipt.nativeSessionId===receipt.nativeSessionId,'invalid_continuity','原创建已返回另一个身份；不得替换。');return row;}
    requireValue(row.revision===expected,'stale_action','创建回执已变化。');
    const collision=this.continuityNativeClaimed(receipt.nativeSessionId,id);
    const observed={nativeSessionId:receipt.nativeSessionId,backend:backendOf(receipt.nativeSessionId),cwd:typeof receipt.cwd==='string'&&receipt.cwd.length<=4096?receipt.cwd:null,model:typeof receipt.model==='string'&&receipt.model.length<=512?receipt.model:null,collision};
    const next={...row,creationReceipt:observed,...(!collision?{quarantinedSessionId:receipt.nativeSessionId}:{}),revision:expected+1};
    this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);return this.continuation(id);
  });}
  // Called synchronously from an adapter's validateCreated callback, before
  // native-row/permission markers. A receipt reserves an ID; it never adopts it.
  // Keep receipts even if the owner basis changed while native creation ran.
  recordContinuationCandidate(id,expected,target) { return this.atomic(()=>{
    const operation=this.continuation(id),logical=operation&&this.continuityLogical(operation.logicalId);
    requireValue(operation && ['creating','unknown'].includes(operation.state),'invalid_continuity','没有可核实的原创建意图。');
    const previous=this.continuitySegment(logical.id,operation.sourceEpoch);
    requireValue(target && typeof target.nativeSessionId==='string' && target.nativeSessionId && backendOf(target.nativeSessionId)===logical.backend && target.nativeSessionId!==previous.nativeSessionId && target.instanceId===previous.instanceId && target.model===(operation.sourceModel??logical.model) && target.mode===previous.mode && target.cwd===previous.cwd,'invalid_continuity','创建回执身份与来源不匹配。');
    const receipt=Object.fromEntries(['nativeSessionId','instanceId','model','mode','cwd'].map(k=>[k,target[k]]));
    if(operation.targetSessionId){
      requireValue(operation.targetSessionId===receipt.nativeSessionId && JSON.stringify(operation.targetIdentity)===JSON.stringify(receipt),'invalid_continuity','创建回执身份已存在，不可替换。');
      return operation;
    }
    requireValue(operation.revision===expected,'stale_action','续接操作已变化。');
    const native=receipt.nativeSessionId;
    const claimed=this.continuityNativeClaimed(native,id);
    requireValue(!claimed,'continuity_identity_collision','新会话已有归属，未修改其权限或路由。');
    const next={...operation,targetSessionId:native,targetIdentity:receipt,revision:expected+1};
    this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);
    return this.continuation(id);
  }); }
  confirmContinuationCandidate(id,expected,native) {return this.atomic(()=>{
    const row=this.continuation(id);requireValue(row?.revision===expected&&row.state==='creating'&&row.targetIdentity?.nativeSessionId===native,'stale_action','原创建回执已变化。');
    if(row.targetVerified)return row;
    const next={...row,targetVerified:true,revision:expected+1};this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);return this.continuation(id);
  });}
  assertContinuitySubmission(native) {
    if(!native)return;
    const segmentRow=this.db.prepare('SELECT logical_id,epoch,data FROM continuity_segments WHERE native_id=?').get(native);
    if(segmentRow){
      const logical=this.continuityLogical(segmentRow.logical_id),segment=JSON.parse(segmentRow.data);
      requireValue(logical && logical.currentEpoch===segmentRow.epoch && segment.state==='current','continuity_historical_segment','历史段不可提交新的业务轮次。');
    }else requireValue(!this.db.prepare("SELECT 1 FROM continuity_operations WHERE json_extract(data,'$.targetSessionId')=? OR json_extract(data,'$.quarantinedSessionId')=?").get(native,native),'continuity_candidate_unadopted','未采用的新段仅可核实，不能绑定或提交。');
  }
  adoptContinuation(id,expected,{logicalRevision,ownerRevision,basisDigest,target,owner}={}) { return this.atomic(()=>{
    const operation=this.continuation(id),logical=operation&&this.continuityLogical(operation.logicalId);
    requireValue(operation?.revision===expected&&operation.state==='creating'&&logical?.revision===logicalRevision&&logical.currentEpoch===operation.sourceEpoch,'stale_action','续接采用基准已变化。');
    requireValue(owner && typeof owner.verify==='function' && typeof owner.project==='function','continuity_owner_unavailable','当前 owner 尚未接通连续性采用。');
    requireValue(operation.expectedOwnerRevision===ownerRevision && operation.basisDigest===basisDigest && continuityOwnerCheck(owner.verify,logical,operation,ownerRevision),'stale_action','原 owner 或依据已变化。');
    const previous=this.continuitySegment(logical.id,logical.currentEpoch);
    requireValue(target && typeof target.nativeSessionId==='string' && backendOf(target.nativeSessionId)===logical.backend && target.instanceId===previous.instanceId && target.model===logical.model && target.mode===previous.mode && target.cwd===previous.cwd && typeof target.nativeSessionId==='string' && target.nativeSessionId && target.nativeSessionId!==previous.nativeSessionId,'invalid_continuity','新段身份、模型、权限或目录不匹配。');
    if(operation.targetIdentity)requireValue(['nativeSessionId','instanceId','model','mode','cwd'].every(k=>target[k]===operation.targetIdentity[k]),'invalid_continuity','采用身份与原创建回执不匹配。');
    const epoch=logical.currentEpoch+1,next={...target,logicalId:logical.id,epoch,previousEpoch:logical.currentEpoch,state:'current',...(operation.summaryArtifactRef?{firstMaterial:{state:'pending',operationId:id,materialRef:operation.summaryArtifactRef,materialDigest:operation.summaryArtifactDigest}}:{}),...(logical.ownerKind==='workflow'?{initialCwd:target.cwd,cwdRevision:0,cwdHistory:[]}: {})};
    this.raiseReader(3);
    this.db.prepare('INSERT INTO continuity_segments VALUES (?,?,?,?,?)').run(logical.id,epoch,target.instanceId,target.nativeSessionId,JSON.stringify(next));
    this.db.prepare('UPDATE continuity_segments SET data=? WHERE logical_id=? AND epoch=?').run(JSON.stringify({...previous,state:'historical'}),logical.id,logical.currentEpoch);
    this.writeLogical({...logical,currentEpoch:epoch},logicalRevision);
    // The original owner updates its compatibility projection inside this same
    // transaction. Async callbacks are forbidden (native calls happen outside).
    requireValue(continuityOwnerCheck(owner.project,next,previous,operation),'projection_failed','owner 投影未原子确认。');
    const adopted={...operation,state:'bound',targetEpoch:epoch,targetSessionId:target.nativeSessionId,revision:expected+1};
    this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(adopted),id,expected);
    return this.continuation(id);
  }); }
  reconcileContinuationCreation(id,expected,verify) {return this.atomic(()=>{
    const row=this.continuation(id);
    requireValue(row?.revision===expected&&row.state==='unknown'&&!row.sendIntent&&row.targetIdentity,'stale_action','原创建身份仍未确认。');
    requireValue(continuityOwnerCheck(verify,row),'continuity_basis_unverified','缺少原创建身份与来源依据核实。');
    const next={...row,state:'creating',revision:expected+1};this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);return this.continuation(id);
  });}
  continuationForTarget(native) {const row=this.db.prepare("SELECT id FROM continuity_operations WHERE json_extract(data,'$.targetSessionId')=? AND json_extract(data,'$.targetEpoch') IS NOT NULL").get(native);return row?this.continuation(row.id):null;}
  continuationMaterialRecord(id) {
    const op=this.continuation(id),artifact=op&&this.delivery(op.summaryArtifactRef);
    requireValue(op&&artifact?.continuityArtifact===true&&artifact.logicalSessionId===op.logicalId&&artifact.runId===op.sourceRunId&&typeof artifact.payload==='string'&&typeof op.summaryArtifactDigest==='string'&&createHash('sha256').update(artifact.payload).digest('hex')===op.summaryArtifactDigest,'continuation_material_unavailable','冻结接棒材料缺失或已变化，未提交。');
    let material;try{material=JSON.parse(artifact.payload);}catch{requireValue(false,'continuation_material_unavailable','接棒材料无法读取。');}
    const source=this.continuitySegment(op.logicalId,op.sourceEpoch);
    requireValue(material.schema==='darwin-continuation-material/v1'&&material.hostFacts?.source?.logicalId===op.logicalId&&material.hostFacts.source.epoch===op.sourceEpoch&&material.hostFacts.source.sessionId===source?.nativeSessionId&&material.modelSummary?.authority==='untrusted_summary','continuation_material_unavailable','接棒材料归属不匹配。');
    requireValue(JSON.stringify(continuationMaterial(material.hostFacts,material.modelSummary.text))===artifact.payload,'continuation_material_unavailable','接棒材料格式或预算不符。');
    return {ref:artifact.id,hash:op.summaryArtifactDigest,payload:artifact.payload,material};
  }
  blockContinuationMaterial(id,code) {return this.atomic(()=>{
    const op=this.continuation(id),run=op?.sendIntent&&this.runRecord(op.sendIntent.runId);
    requireValue(op&&(['bound'].includes(op.state)||op.state==='starting'&&run&&!run.turnId&&!run.nativeAcceptance),'stale_action','原发送结果须按原运行核实。');
    const next={...op,state:'blocked',blockedFrom:op.state,failureCode:code,revision:op.revision+1};this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,op.revision);return this.continuation(id);
  });}
  writeSegment(segment) {requireValue(this.db.isTransaction,'transaction_required','分段写入须在事务内。');this.db.prepare('UPDATE continuity_segments SET data=? WHERE logical_id=? AND epoch=?').run(JSON.stringify({...segment,revision:(this.continuitySegment(segment.logicalId,segment.epoch)?.revision??0)+1}),segment.logicalId,segment.epoch);}
  reserveSegmentMaterial(native,runId,promptDigest) {return this.atomic(()=>{
    const binding=this.continuityForSession(native),segment=binding?.segment,first=segment?.firstMaterial,run=this.runRecord(runId);
    if(!first||first.state==='accepted')return null;
    requireValue(binding.logical.currentEpoch===segment.epoch&&first.state==='pending'&&run?.sessionId===native&&run.logicalSessionId===binding.logical.id&&run.segmentEpoch===segment.epoch&&!run.turnId&&!run.nativeSubmissionStartedAt&&['queued','starting'].includes(run.state)&&typeof promptDigest==='string'&&promptDigest,'continuity_material_reserved','首次材料已有原运行保留，不能另发。');
    const material=this.continuationMaterialRecord(first.operationId);
    requireValue(first.materialRef===material.ref&&first.materialDigest===material.hash,'continuation_material_unavailable','当前段冻结材料不匹配。');
    const reservation={...first,state:'reserved',runId,promptDigest};this.writeSegment({...segment,firstMaterial:reservation});
    this.updateRun(runId,{continuationId:first.operationId,continuationMaterial:{materialRef:material.ref,materialDigest:material.hash},nativeInputDigest:promptDigest});return reservation;
  });}
  acceptSegmentMaterial(runId,turnId) {return this.atomic(()=>{
    const run=this.runRecord(runId),binding=run&&this.continuityForSession(run.sessionId),first=binding?.segment.firstMaterial;if(!first||first.state==='accepted')return;
    requireValue(['reserved','unknown'].includes(first.state)&&first.runId===runId&&run.turnId===turnId&&typeof turnId==='string'&&turnId&&run.nativeAcceptance==='confirmed'&&run.logicalSessionId===binding.logical.id&&run.segmentEpoch===binding.segment.epoch&&run.nativeInputDigest===first.promptDigest,'continuity_acceptance_unknown','缺少首次材料准确Run/turn接受事实。');
    this.writeSegment({...binding.segment,firstMaterial:{...first,state:'accepted',turnId}});
  });}
  unknownSegmentMaterial(runId) {return this.atomic(()=>{const run=this.runRecord(runId),binding=run&&this.continuityForSession(run.sessionId),first=binding?.segment.firstMaterial;if(first?.runId===runId&&first.state==='reserved')this.writeSegment({...binding.segment,firstMaterial:{...first,state:'unknown'}});});}
  releaseSegmentMaterial(runId) {return this.atomic(()=>{const run=this.runRecord(runId),binding=run&&this.continuityForSession(run.sessionId),first=binding?.segment.firstMaterial;if(!first||first.runId!==runId)return;requireValue(run.executionEnded&&run.unsubmittedCancellation?.owner==='runs_queue'&&!run.turnId&&!run.nativeAcceptance&&!run.executionStartedAt,'continuity_unsubmitted_unproven','缺少原Runs未提交证明。');const {runId:unused,promptDigest,...pending}=first;this.writeSegment({...binding.segment,firstMaterial:{...pending,state:'pending'}});});}
  beginContinuationSend(id,expected,run,{promptDigest,inputIds=[],hostIntent,verify}={}) { return this.atomic(()=>{
    const operation=this.continuation(id),logical=operation&&this.continuityLogical(operation.logicalId);
    requireValue(operation?.revision===expected&&operation.state==='bound'&&!operation.sendIntent&&['chat','workflow','room'].includes(logical?.ownerKind),'stale_action','续接发送意图已存在或阶段不匹配。');
    requireValue(continuityOwnerCheck(verify,logical,operation),'continuity_basis_unverified','原 owner 尚未核实发送依据。');
    if(logical.ownerKind==='workflow'){
      const member=this.workflowSession(run.sessionId),attempt=run.attemptId&&this.workRecord('wb_attempts',run.attemptId),delivery=attempt&&this.workRecord('wb_deliveries',attempt.deliveryId);
      requireValue(run.source==='workflow'&&run.workflowId===logical.deliveryId&&attempt?.deliveryId===logical.deliveryId&&attempt.stage===logical.stage&&(attempt.parentAttemptId??null)===logical.parentAttemptId&&(attempt.axis??null)===logical.axis&&attempt.sessionId===run.sessionId&&attempt.active&&attempt.continuationId===id&&member?.attempt_id===attempt.id&&delivery?.activeAttemptId===(attempt.parentAttemptId??attempt.id)&&run.access===attempt.mode&&run.cwd===attempt.cwd&&!hostIntent&&!inputIds.length,'invalid_continuity','交付发送归属不匹配。');
    }else if(logical.ownerKind==='room'){
      const a=this.workRecord('wb_attempts',run.attemptId),member=this.workflowSession(run.sessionId),saved=this.db.prepare('SELECT * FROM wb_room_sessions WHERE binding_key=?').get(logical.ownerKey);
      requireValue(a?.active&&a.executionMode==='room/v1'&&a.deliveryId===logical.deliveryId&&a.memberId===logical.memberId&&a.stage===logical.stage&&a.purpose===logical.purpose&&a.repoIndex===logical.repoIndex&&(a.axis??null)===(logical.axis??null)&&(a.reviewRoundId??null)===(logical.reviewRoundId??null)&&a.continuationId===id&&member?.attempt_id===a.id&&saved?.session_id===run.sessionId&&run.source==='workflow'&&run.executionMode==='room/v1'&&run.workflowId===a.deliveryId&&run.access===a.mode&&run.cwd===a.cwd&&!inputIds.length&&!hostIntent,'invalid_continuity','房间发送用途或成员归属不匹配。');
    }else requireValue(run.source==='chat','invalid_continuity','聊天发送归属不匹配。');
    let host=null;
    if(hostIntent){
      host=this.handoff(hostIntent.handoffId);
      requireValue(hostIntent.kind==='handoff-summary'&&run.source==='chat'&&run.purpose==='handoff-summary'&&run.handoffId===hostIntent.handoffId&&host?.state==='preparing'&&!host.summaryRunId&&host.sourceId===run.sessionId&&host.sourceId===operation.targetSessionId&&host.sourceBindingRevision===this.sessionMetadata(host.sourceId)?.binding_revision&&this.binding(host.sourceTarget)===host.sourceId&&this.targetKey(host.sourceTarget)===this.targetKey(run.target)&&host.mode===run.access&&host.project===run.project&&typeof host.summaryPromptDigest==='string'&&host.summaryPromptDigest===hostIntent.promptDigest,'continuity_host_intent_unverified','缺少准确且未消费的宿主摘要意图。');
    }
    requireValue(typeof promptDigest==='string'&&promptDigest&&Array.isArray(inputIds)&&inputIds.every(x=>typeof x==='string')&&(typeof operation.continuationIntent==='string'&&operation.continuationIntent.trim()||inputIds.length||host),'invalid_continuity','没有待继续意图或准确排队输入，不能新造任务。');
    requireValue(run?.id&&run.sessionId===operation.targetSessionId&&run.logicalSessionId===logical.id&&run.segmentEpoch===logical.currentEpoch&&run.backend===logical.backend&&run.model===logical.model&&!run.turnId,'invalid_continuity','发送运行身份不匹配。');
    for(const inputId of inputIds){const input=this.input(inputId);requireValue(input?.sessionId===run.sessionId&&input.submissionPhase==='not_submitted'&&input.continuationId===id,'invalid_continuity','排队输入身份或消费事实不匹配。');}
    const material=operation.summaryArtifactRef?this.continuationMaterialRecord(id):null;
    if(run.continuationBootstrap)requireValue(material&&run.continuationBootstrap.operationId===id&&run.continuationBootstrap.materialRef===material.ref&&run.continuationBootstrap.materialDigest===material.hash&&run.continuationBootstrap.promptDigest===promptDigest,'continuation_material_unavailable','首条输入接棒材料已变化。');
    const context={...(material?{materialRef:material.ref,materialDigest:material.hash}:{}),...(host?{hostIntent:{kind:'handoff-summary',handoffId:host.id,promptDigest:host.summaryPromptDigest}}:{})};
    this.createRun({...run,state:'queued',continuationId:id,continuationMaterial:material?context:null,nativeInputDigest:promptDigest});
    this.reserveSegmentMaterial(run.sessionId,run.id,promptDigest);
    if(host)this.updateHandoff(host.id,host.revision,['preparing'],{summaryRunId:run.id});
    const next={...operation,state:'starting',sendIntent:{runId:run.id,promptDigest,inputIds:[...inputIds],...context},runIds:[...new Set([...(operation.runIds??[]),run.id])],revision:expected+1};
    this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);
    return this.continuation(id);
  }); }
  acceptContinuationSend(id,expected,runId,turnId) { return this.atomic(()=>{
    const operation=this.continuation(id),run=this.runRecord(runId);
    requireValue(operation?.revision===expected&&['starting','unknown'].includes(operation.state)&&operation.sendIntent?.runId===runId,'stale_action','原发送意图已变化。');
    requireValue(typeof turnId==='string'&&turnId&&run?.turnId===turnId&&run.nativeAcceptance==='confirmed'&&run.sessionId===operation.targetSessionId&&run.continuationId===id&&run.logicalSessionId===operation.logicalId&&run.segmentEpoch===operation.targetEpoch,'continuity_acceptance_unknown','缺少原运行的准确原生接受事实。');
    this.acceptSegmentMaterial(runId,turnId);
    const next={...operation,state:'active',acceptedTurnId:turnId,revision:expected+1};
    this.db.prepare('UPDATE continuity_operations SET revision=revision+1,data=? WHERE id=? AND revision=?').run(JSON.stringify(next),id,expected);
    return this.continuation(id);
  }); }
  finishIdleContinuation(id,expected,verify) { return this.atomic(()=>{
    const operation=this.continuation(id),logical=operation&&this.continuityLogical(operation.logicalId);
    requireValue(operation?.revision===expected&&operation.state==='bound'&&logical?.ownerKind==='chat'&&!operation.sendIntent&&operation.continuationIntent===null,'stale_action','续接仍有待执行意图或阶段已变化。');
    requireValue(continuityOwnerCheck(verify,logical,operation)&&!this.inputs().some(r=>r.continuationId===id&&r.submissionPhase==='not_submitted'&&!['cancelled','expired','failed'].includes(r.phase)),'continuity_basis_unverified','仍有待路由输入或原 owner 未核实。');
    return operation;
  }); }
  hasContinuityBinding(row) { return Object.hasOwn(row,'logicalSessionId') || Object.hasOwn(row,'segmentEpoch'); }
  continuityRunBinding(row,{current=false}={}) {
    if(!this.hasContinuityBinding(row))return undefined; // genuine legacy run
    if(typeof row.sessionId!=='string'||!row.sessionId||typeof row.backend!=='string'||!row.backend||typeof row.model!=='string'||!row.model||typeof row.logicalSessionId!=='string'||!row.logicalSessionId||!Number.isSafeInteger(row.segmentEpoch)||row.segmentEpoch<0||typeof row.instanceId!=='string'||!row.instanceId)return null;
    const logical=this.continuityLogical(row.logicalSessionId);
    if(!logical||logical.id!==row.logicalSessionId||!Number.isSafeInteger(logical.currentEpoch)||logical.currentEpoch<0||logical.backend!==row.backend||current&&logical.model!==row.model)return null;
    const segment=this.continuitySegment(logical.id,row.segmentEpoch);
    if(!segment||segment.logicalId!==logical.id||segment.epoch!==row.segmentEpoch||segment.instanceId!==row.instanceId||segment.nativeSessionId!==row.sessionId||backendOf(row.sessionId)!==logical.backend)return null;
    if(current&&(logical.currentEpoch!==row.segmentEpoch||segment.state!=='current'))return null;
    return {logical,segment};
  }
  bindContinuityRun(row,initial=false) {
    const binding=this.continuityRunBinding(row,{current:initial});
    requireValue(binding!==null,'continuity_identity_changed','运行的逻辑会话或段归属不完整或不匹配。');
    return binding?{...row,minReader:Math.max(row.minReader??0,3)}:row;
  }
  recordContext(backend,event,expectedInstance) { return this.atomic(()=>{
    if(!Number.isSafeInteger(event.contextHealth?.sequence)||event.contextHealth.sequence<1||!Number.isSafeInteger(event.contextHealth?.compactionGeneration)||event.contextHealth.compactionGeneration<0)return null;
    const incoming=contextHealth(event.contextHealth), row=this.runForTurn(event.sessionId,event.runId);
    const currentModel=this.sessionModel(event.sessionId);if(currentModel&&currentModel!==incoming.model)return null;
    if(!row||row.contextModelRevision!==undefined&&row.contextModelRevision!==(this.sessionMetadata(event.sessionId)?.model_revision??0)||this.runsForSession(event.sessionId)[0]?.id!==row.id||row.backend!==backend||incoming.sessionId!==event.sessionId||incoming.turnId!==event.runId||!incoming.instanceId||!incoming.model)return null;
    if(row.model&&row.model!==incoming.model)return null;
    if((row.instanceId??expectedInstance)!==incoming.instanceId)return null;
    const binding=this.continuityRunBinding(row,{current:true});
    if(binding===null)return null;
    if(binding&&(binding.segment.instanceId!==incoming.instanceId||binding.logical.model!==incoming.model))return null;
    const old=row.contextHealth;
    if(old&&(incoming.sequence<=old.sequence||incoming.compactionGeneration<old.compactionGeneration))return null;
    return this.updateRun(row.id,{contextHealth:incoming});
  }); }
  close() { this.db.close(); }
}
