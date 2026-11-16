import { integrationHash, validateIntegrations, validateRunners } from '../packages/god-core/integrations.mjs';
import { requireValue } from '../packages/god-core/errors.mjs';
import { assertStateReadable, assertExecutable, canExecute } from '../packages/god-core/runtime-compat.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { backendOf } from './agents/identity.mjs';
import { chatOf, keyOf, normalizeTarget, rootTarget, isPrivateTarget, messageKey, nativeMessageId, legacyIdentity } from './target.mjs';

export class Store {
  constructor(dir, config = {}) {
    assertStateReadable(dir);
    if (Object.hasOwn(config, 'integrations')) validateIntegrations(config.integrations);
    validateRunners(config.releaseRunners);
    this.dir = dir;
    this.topicScopes = new Map();
    this.legacyGroupIds = new Set(config.allowedGroupIds ?? []);
    this.identity = Object.freeze({ channel: 'feishu', accountId: config.appId ?? legacyIdentity.accountId });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'gateway.sqlite'));
    chmodSync(join(dir, 'gateway.sqlite'), 0o600);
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
        CREATE INDEX IF NOT EXISTS run_session ON run_records(json_extract(data,'$.sessionId')) WHERE json_extract(data,'$.sessionId') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS wb_ownership (resource_key TEXT PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, generation INTEGER NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)));
        CREATE TABLE IF NOT EXISTS wb_sessions (session_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE, mode TEXT NOT NULL CHECK(mode IN ('inspect','write')));
        CREATE TABLE IF NOT EXISTS wb_deliveries (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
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
  inputs() { return this.db.prepare('SELECT input_data FROM inbound WHERE input_data IS NOT NULL').all().map(row => JSON.parse(row.input_data)); }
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
      if (this.sessionModel(id) !== model) { this.ensureSessionMetadata(id); this.db.prepare('UPDATE session_metadata SET model_revision=model_revision+1 WHERE session_id=?').run(id); }
      this.db.prepare('INSERT INTO session_models VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET model=excluded.model').run(id, model);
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
  markInspectThread(id) { if (this.route(id)) throw new Error('已绑定会话不能改为审查角色。'); this.db.prepare('INSERT OR IGNORE INTO inspection_sessions VALUES (?)').run(id); }
  threadMode(threadId) { if (this.db.prepare('SELECT 1 FROM inspection_sessions WHERE session_id=?').get(threadId)) return 'inspect'; return this.db.prepare('SELECT mode FROM thread_modes WHERE thread_id=?').get(threadId)?.mode ?? 'write'; }
  createTopic(target, mode = 'write', backend = 'codex') {
    target = this.target(target);
    if (isPrivateTarget(target) || !target.topicId) throw new Error('普通话题仅允许已确认的群话题目标。');
    this.db.prepare('INSERT INTO routes (route_key,chat_id,topic_id,root_message_id,mode,backend_id) VALUES (?,?,?,?,?,?)').run(this.targetKey(target), this.chatKey(target), target.topicId, target.rootMessageId, mode, backend);
  }
  bind(target, threadId) {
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
  atomic(work) {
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
  workRows(table) { return this.db.prepare(`SELECT id FROM ${table} ORDER BY rowid`).all().map(row=>this.workRecord(table,row.id)); }
  canExecuteRecord(row) {
    if (!canExecute(row)) return false;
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
    if (previous) this.assertRecordWritable(previous);
    if (table === 'wb_deliveries' && previous?.executionMode === 'room/v1') {
      requireValue(['teamSnapshot','teamHash','roomId','sourceKey','executionMode','minReader'].every(key => JSON.stringify(previous[key]) === JSON.stringify(row[key])), 'team_frozen', '启动后的团队与房间身份不可修改。');
    }
    if (table === 'wb_deliveries') {
      if (previous) requireValue(['integrationSnapshot','integrationDigest',...(binding?[]:['releaseBinding'])].every(k=>JSON.stringify(previous[k])===JSON.stringify(row[k])), 'integration_snapshot_changed', '交付集成选择不可修改。');
      if (row.integrationSnapshot) { requireValue(row.integrationDigest===integrationHash(row.integrationSnapshot)&&row.minReader===2,'integration_snapshot_changed','交付集成摘要或 reader 下限无效。'); this.raiseReader(); }
    }
    if (table === 'wb_projects' && ['integrations','deliveryRules','releaseTargets'].some(k=>Object.hasOwn(row,k))) { if(Object.hasOwn(row,'integrations'))validateIntegrations(row.integrations,{project:true}); this.raiseReader(); }
    if (table === 'wb_attempts' && row.deliveryId) { const owner=this.workRecord('wb_deliveries',row.deliveryId); if(owner?.integrationSnapshot){requireValue(row.integrationDigest===undefined||row.integrationDigest===owner.integrationDigest,'integration_snapshot_changed','运行集成归属不匹配。');row={...row,integrationDigest:owner.integrationDigest,minReader:2};this.raiseReader();} }
    if (table === 'wb_releases' && row.providerId === 'command') this.raiseReader();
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
  createRun(row) { return this.atomic(()=>{ this.assertRunWritable(row); if(row.source==='chat'&&row.access==='read'){this.raiseReader();row={...row,minReader:Math.max(row.minReader??0,2)};} row=this.bindRunIntegrations(row); row = this.normalizeData(row); this.db.prepare('INSERT INTO run_records VALUES (?,?)').run(row.id, JSON.stringify(row)); return row; }); }
  bindRunIntegrations(row) { const owner=row.workflowId&&this.workRecord('wb_deliveries',row.workflowId); if(!owner?.integrationSnapshot)return row;requireValue(row.integrationDigest===undefined||row.integrationDigest===owner.integrationDigest,'integration_snapshot_changed','运行集成归属不匹配。');this.raiseReader();return {...row,integrationDigest:owner.integrationDigest,minReader:2}; }
  updateRun(id, patch, states) {
    const row = this.runRecord(id);
    if (!row || (states && !states.includes(row.state))) return null;
    this.assertRunWritable(row); this.assertRunWritable({ ...row, ...patch });
    requireValue(['integrationDigest','minReader','workflowId'].every(k=>row.integrationDigest===undefined||!Object.hasOwn(patch,k)||patch[k]===row[k]),'integration_snapshot_changed','运行集成归属不可修改。');
    if(row.source==='chat'&&row.access==='read'&&row.minReader>=2)requireValue(!Object.hasOwn(patch,'minReader')||Number.isSafeInteger(patch.minReader)&&patch.minReader>=row.minReader,'integration_snapshot_changed','工具策略 reader 下限不可降低。');
    if(row.toolPolicy)requireValue(!Object.hasOwn(patch,'toolPolicy')||JSON.stringify(row.toolPolicy)===JSON.stringify(patch.toolPolicy),'integration_snapshot_changed','工具策略不可修改。');
    const next = this.normalizeData({ ...row, ...patch, id });
    return this.db.prepare('UPDATE run_records SET data=? WHERE id=? AND data=?').run(JSON.stringify(next), id, JSON.stringify(row)).changes ? next : null;
  }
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
  close() { this.db.close(); }
}
