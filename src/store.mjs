import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { backendOf } from './agents/identity.mjs';
import { chatOf, keyOf } from './target.mjs';

const targetOf = row => row.topic_id ? { chatId: row.chat_id, topicId: row.topic_id, rootMessageId: row.root_message_id } : row.chat_id;

export class Store {
  constructor(dir, config = {}) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'gateway.sqlite'));
    chmodSync(join(dir, 'gateway.sqlite'), 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bindings (chat_id TEXT PRIMARY KEY, thread_id TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS inbound (message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, state TEXT NOT NULL, received_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const scope = createHash('sha256').update(JSON.stringify({ appId: config.appId, owner: config.ownerOpenId, bot: config.botOpenId, groups: config.allowedGroupIds, projects: config.projects, socket: config.socketPath })).digest('hex');
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='scope'").get();
    if (previous && previous.value !== scope) {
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
      CREATE UNIQUE INDEX IF NOT EXISTS collaboration_topic ON collaborations(json_extract(data,'$.target.chatId'),json_extract(data,'$.target.topicId')) WHERE json_extract(data,'$.target.topicId') IS NOT NULL;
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
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error; }
  }
  claim(messageId, target) {
    return this.db.prepare("INSERT OR IGNORE INTO inbound (message_id, chat_id, state, received_at, target_json) VALUES (?, ?, 'received', ?, ?)").run(messageId, chatOf(target), Date.now(), JSON.stringify(target)).changes === 1;
  }
  retarget(messageId, target) { this.db.prepare('UPDATE inbound SET target_json=? WHERE message_id=?').run(JSON.stringify(target), messageId); }
  messageTarget(messageId) { const row = this.db.prepare('SELECT chat_id, target_json FROM inbound WHERE message_id=?').get(messageId); return row && (row.target_json ? JSON.parse(row.target_json) : row.chat_id); }
  finish(messageId, state) { this.db.prepare('UPDATE inbound SET state=? WHERE message_id=?').run(state, messageId); }
  incomplete() { return this.db.prepare("SELECT message_id, chat_id, target_json FROM inbound WHERE state='received'").all(); }
  group(chatId) { return this.db.prepare('SELECT project_name FROM project_groups WHERE chat_id=?').get(chatId)?.project_name; }
  bindGroup(chatId, project) {
    const current = this.group(chatId);
    if (current === project) return;
    if (current) throw new Error('此群已绑定其他项目，不能覆盖。');
    this.db.prepare('INSERT INTO project_groups VALUES (?, ?)').run(chatId, project);
  }
  topic(chatId, topicId) { const row = this.db.prepare('SELECT * FROM routes WHERE route_key=?').get(keyOf({ chatId, topicId })); return row && targetOf(row); }
  selected(target) { return typeof target === 'string' ? this.db.prepare('SELECT backend_id FROM agent_preferences WHERE chat_id=?').get(target)?.backend_id ?? 'codex' : this.db.prepare('SELECT backend_id FROM routes WHERE route_key=?').get(keyOf(target))?.backend_id ?? 'codex'; }
  groupAgent(chatId) { return this.db.prepare('SELECT backend_id FROM group_agent_preferences WHERE chat_id=?').get(chatId)?.backend_id ?? 'codex'; }
  sessionModel(id) { return this.db.prepare('SELECT model FROM session_models WHERE session_id=?').get(id)?.model; }
  setSessionModel(id, model) { if (model !== undefined) this.db.prepare('INSERT INTO session_models VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET model=excluded.model').run(id, model); }
  modelDefault(target, backend) { return this.db.prepare('SELECT model FROM model_preferences WHERE entry_type=? AND chat_id=? AND backend_id=?').get(typeof target === 'string' ? 'private' : 'group', chatOf(target), backend)?.model; }
  chooseModel(target, id, model) {
    if (this.binding(target) !== id) throw new Error('会话绑定已变化，未修改模型。');
    this.db.exec('BEGIN');
    try {
      this.setSessionModel(id, model);
      this.db.prepare('INSERT INTO model_preferences VALUES (?,?,?,?) ON CONFLICT(entry_type,chat_id,backend_id) DO UPDATE SET model=excluded.model')
        .run(typeof target === 'string' ? 'private' : 'group', chatOf(target), backendOf(id), model);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  selectGroup(chatId, backend) {
    if (!this.group(chatId) || !['codex', 'pi'].includes(backend)) throw new Error('群默认仅支持 Codex/pi，且需先绑定项目。');
    this.db.prepare('INSERT INTO group_agent_preferences VALUES (?,?) ON CONFLICT(chat_id) DO UPDATE SET backend_id=excluded.backend_id').run(chatId, backend);
  }
  select(chatId, backend) {
    if (typeof chatId !== 'string') throw new Error('群聊不能切换 agent。');
    this.db.prepare('INSERT INTO agent_preferences VALUES (?,?) ON CONFLICT(chat_id) DO UPDATE SET backend_id=excluded.backend_id').run(chatId, backend);
  }
  routeKey(target, backend = this.selected(target)) { return typeof target !== 'string' || backend === 'codex' ? keyOf(target) : JSON.stringify([chatOf(target), '', backend]); }
  binding(target, backend = this.selected(target)) { return this.db.prepare('SELECT thread_id FROM routes WHERE route_key=?').get(this.routeKey(target, backend))?.thread_id; }
  route(threadId) { const row = this.db.prepare('SELECT * FROM routes WHERE thread_id=?').get(threadId); return row && targetOf(row); }
  bindings() { return this.db.prepare('SELECT * FROM routes').all().map(row => ({ ...row, target: targetOf(row) })); }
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
    this.db.prepare('INSERT INTO routes (route_key,chat_id,topic_id,root_message_id,mode,backend_id) VALUES (?,?,?,?,?,?)').run(keyOf(target), target.chatId, target.topicId, target.rootMessageId, mode, backend);
  }
  bind(target, threadId) {
    if (this.collaborationMember(threadId) || this.threadMode(threadId) === 'inspect') throw new Error('协作成员只能在原协作话题使用，不能接管为普通会话。');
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
      WHERE routes.topic_id='' OR routes.thread_id IS NULL OR routes.thread_id=excluded.thread_id`).run(this.routeKey(target), chatOf(target), target.topicId ?? '', target.rootMessageId ?? null, threadId, mode, backend);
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
    if (this.collaborationMember(next)) throw new Error('不能接管协作成员。');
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
      .run(typeof target === 'string' ? 'private' : 'group', chatOf(target), id);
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
  createHandoff({ id, state = 'preparing', ...data }) {
    this.db.prepare('INSERT INTO handoffs VALUES (?,0,?,?)').run(id, state, JSON.stringify(data));
    return this.handoff(id);
  }
  updateHandoff(id, revision, states, patch) {
    const row = this.handoff(id);
    if (!row || row.revision !== revision || !states.includes(row.state)) throw new Error('交接状态已变化，请重新打开交接记录。');
    const { id: ignoredId, revision: ignoredRevision, state, ...data } = { ...row, ...patch };
    const result = this.db.prepare('UPDATE handoffs SET revision=revision+1,state=?,data=? WHERE id=? AND revision=? AND state=?')
      .run(state, JSON.stringify(data), id, revision, row.state);
    if (!result.changes) throw new Error('交接状态已变化，请重新打开交接记录。');
    return this.handoff(id);
  }
  collaboration(id) {
    const row = this.db.prepare('SELECT * FROM collaborations WHERE id=?').get(id);
    return row && { ...JSON.parse(row.data), id: row.id, revision: row.revision, state: row.state };
  }
  collaborationRecords() { return this.db.prepare('SELECT id FROM collaborations ORDER BY rowid').all().map(row => this.collaboration(row.id)); }
  collaborationTopic(target) {
    if (!target || typeof target === 'string') return undefined;
    const row = this.db.prepare("SELECT id FROM collaborations WHERE json_extract(data,'$.target.chatId')=? AND json_extract(data,'$.target.topicId')=?").get(target.chatId, target.topicId);
    return row && this.collaboration(row.id);
  }
  createCollaboration({ id, state = 'creating', ...data }) {
    this.db.prepare('INSERT INTO collaborations VALUES (?,0,?,?)').run(id, state, JSON.stringify(data));
    return this.collaboration(id);
  }
  updateCollaboration(id, revision, patch) {
    const row = this.collaboration(id);
    if (!row || row.revision !== revision) throw new Error('协作已变化，请刷新后操作。');
    const { id: ignoredId, revision: ignoredRevision, state, ...data } = { ...row, ...patch };
    const result = this.db.prepare('UPDATE collaborations SET revision=revision+1,state=?,data=? WHERE id=? AND revision=?').run(state, JSON.stringify(data), id, revision);
    if (!result.changes) throw new Error('协作已变化，请刷新后操作。');
    return this.collaboration(id);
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
    if (!this.collaboration(id) || this.route(sessionId) || this.collaborationMember(sessionId)) throw new Error('成员已占用或协作不存在。');
    this.atomic(() => {
      if (mode === 'inspect') this.markInspectThread(sessionId);
      if (this.threadMode(sessionId) !== mode) throw new Error('成员权限不匹配。');
      this.db.prepare('INSERT INTO collaboration_members VALUES (?,?,?,?)').run(sessionId, id, mode, role);
    });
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
    const previous = this.claudeSession(row.id);
    const next = { materialized: 0, state: 'idle', run_status: 'completed', run_id: null, pid: null, last_text: '', last_model: null, error: null, ...previous, ...row, updated_at: Date.now() };
    this.db.prepare(`INSERT INTO claude_sessions (id,cwd,materialized,state,run_id,pid,last_text,error,updated_at,run_status,last_model) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET materialized=excluded.materialized,state=excluded.state,run_id=excluded.run_id,pid=excluded.pid,last_text=excluded.last_text,error=excluded.error,updated_at=excluded.updated_at,run_status=excluded.run_status,last_model=excluded.last_model`)
      .run(next.id,next.cwd,next.materialized,next.state,next.run_id,next.pid,next.last_text,next.error,next.updated_at,next.run_status,next.last_model);
    return next;
  }
  claudeSessions(cwd) { return this.db.prepare('SELECT * FROM claude_sessions WHERE cwd=? ORDER BY updated_at DESC,id').all(cwd); }
  configurePi(identity) {
    const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const old = this.db.prepare("SELECT value FROM metadata WHERE key='pi_scope'").get();
    if (old && old.value !== fingerprint) return false;
    this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('pi_scope',?)").run(fingerprint);
    return true;
  }
  piSession(id) { return this.db.prepare('SELECT * FROM pi_sessions WHERE id=?').get(id); }
  savePi(row) {
    const next = { mode: 'write', materialized: 0, session_file: null, state: 'idle', run_status: 'completed', run_id: null, pid: null, last_text: '', last_model: null, error: null, ...this.piSession(row.id), ...row, updated_at: Date.now() };
    this.db.prepare(`INSERT INTO pi_sessions (id,cwd,mode,materialized,session_file,state,run_id,run_status,pid,last_text,error,updated_at,last_model) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET materialized=excluded.materialized,session_file=excluded.session_file,state=excluded.state,run_id=excluded.run_id,run_status=excluded.run_status,pid=excluded.pid,last_text=excluded.last_text,error=excluded.error,updated_at=excluded.updated_at,last_model=excluded.last_model`)
      .run(next.id,next.cwd,next.mode,next.materialized,next.session_file,next.state,next.run_id,next.run_status,next.pid,next.last_text,next.error,next.updated_at,next.last_model);
    return next;
  }
  piSessions(cwd) { return this.db.prepare('SELECT * FROM pi_sessions WHERE cwd=? ORDER BY updated_at DESC,id').all(cwd); }
  runRecord(id) { const row = this.db.prepare('SELECT data FROM run_records WHERE id=?').get(id); return row && JSON.parse(row.data); }
  runForTurn(sessionId, turnId) { if (!sessionId || !turnId) return undefined; const row = this.db.prepare("SELECT data FROM run_records WHERE json_extract(data,'$.sessionId')=? AND json_extract(data,'$.turnId')=?").get(sessionId, turnId); return row && JSON.parse(row.data); }
  runRecords() { return this.db.prepare('SELECT data FROM run_records ORDER BY rowid DESC').all().map(row => JSON.parse(row.data)); }
  createRun(row) { this.db.prepare('INSERT INTO run_records VALUES (?,?)').run(row.id, JSON.stringify(row)); return row; }
  updateRun(id, patch, states) {
    const row = this.runRecord(id);
    if (!row || (states && !states.includes(row.state))) return null;
    const next = { ...row, ...patch, id };
    return this.db.prepare('UPDATE run_records SET data=? WHERE id=? AND data=?').run(JSON.stringify(next), id, JSON.stringify(row)).changes ? next : null;
  }
  delivery(id) { const row = this.db.prepare('SELECT data FROM deliveries WHERE id=?').get(id); return row && JSON.parse(row.data); }
  deliveries(runId) { return this.db.prepare('SELECT data FROM deliveries WHERE run_id=? ORDER BY rowid').all(runId).map(row => JSON.parse(row.data)); }
  saveDelivery(row) { this.db.prepare('INSERT INTO deliveries VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(row.id, row.runId, JSON.stringify(row)); return row; }
  cachedFiles() { return this.db.prepare('SELECT data FROM cached_files').all().map(row => JSON.parse(row.data)); }
  cachedFile(id) { const row = this.db.prepare('SELECT data FROM cached_files WHERE id=?').get(id); return row && JSON.parse(row.data); }
  saveCachedFile(row) { this.db.prepare('INSERT INTO cached_files VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(row.id, JSON.stringify(row)); return row; }
  deleteCachedFile(id) { this.db.prepare('DELETE FROM cached_files WHERE id=?').run(id); }
  taskRecord(id) { const row = this.db.prepare('SELECT data FROM task_records WHERE id=?').get(id); return row && JSON.parse(row.data); }
  taskRecords() { return Object.fromEntries(this.db.prepare('SELECT id,data FROM task_records').all().map(row => [row.id, JSON.parse(row.data)])); }
  saveTask(id, row) { this.db.prepare('INSERT INTO task_records VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(row)); }
  close() { this.db.close(); }
}
