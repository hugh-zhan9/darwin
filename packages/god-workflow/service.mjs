import {captureSyntaxCheck,syntaxCheckUnchanged,hostSyntaxCheck} from '../god-core/native-check-profile.mjs';
import {WorkflowContinuity} from './continuity.mjs';
import {continuityPolicy} from '../god-core/continuity.mjs';
import { integrationSummary } from './integration-view.mjs';
import { methodFields, assertMethodCurrent, methodReview } from './methods.mjs';
import { isNativeExecution, supportsNativeExecution } from '../god-core/agent-execution.mjs';
import { integrationConfig, resolveIntegrations, validateProjectIntegrations, integrationHash, assertIntegrationConsumer } from '../god-core/integrations.mjs';
import { RoomStageRunner } from './room/runner.mjs';
import { Room2Runner } from './room2/runner.mjs';
import { RoomPreparation } from './room/prepare.mjs';
import { assertStateReadable, canExecute, assertExecutable, compatibilityError } from '../god-core/runtime-compat.mjs';
import {TestMerge} from '../god-integrations/test-merge.mjs';
import {Acceptance,normalizeAcceptance,acceptanceProtocol} from './acceptance.mjs';
import {Reviews,reviewSkill} from './reviews.mjs';
import {LoopxExecution} from './loopx-execution.mjs';
import {finishLoopxResult,readLoopxBaseline,assertLoopxExecutionEnded,holdLoopxExecution} from './loopx-result.mjs';
import {fileURLToPath} from 'node:url';
import {availableDisk,checkBuildDisk} from '../god-core/build-budget.mjs';
import {requirementContent} from '../../src/sources/requirement-content.mjs';
import {LarkDocuments,linkedDocuments,materialDigest} from '../god-integrations/lark-documents.mjs';
import {AutoRelease,autoReleaseIntent} from './auto-release.mjs';
import {PersonalSchedules} from './personal-schedules.mjs';
import { MeegleCatalog } from '../god-integrations/meegle-catalog.mjs';
import { GitHubCatalog } from '../god-integrations/github-catalog.mjs';
import { HindsightMemory, memoryRecallRecord } from '../god-integrations/hindsight.mjs';
import { LocalSourceProvider } from '../../src/sources/local.mjs';
import { sourceObjectKey } from '../god-core/ownership.mjs';
import { Releases } from './releases.mjs';
import { GitChanges } from '../god-integrations/git.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkflowStore, hash } from './store.mjs';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { RequirementSources } from '../god-integrations/sources.mjs';
import { createWorkspace, grantWorkspace, grantRepository, repository, git, discoverRepositories, projectDirectory, grantDirectory, within } from '../god-core/workspaces.mjs';
import { workspaceSnapshot, workspaceChanges } from '../../src/workspace.mjs';
import { runCommand,commandInputIdentity } from '../god-core/commands.mjs';
import { stagePrompt, parseStageResult } from './prompts.mjs';

const stages = ['analyze', 'design', 'develop', 'verify'];
const finished = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const phaseNames = { analyze: '分析', design: '设计', develop: '开发', verify: '代码审查', release: '发布', acceptance: '业务验证', room: '小黑屋' };
const presentation = (d, stage = d.stage) => d.testDeliveryPurpose === 'integration' && ['develop','verify'].includes(d.stage) && d.autoRelease?.enabled && d.autoRelease.mode === 'test_pipeline' && d.autoRelease.status === 'integration_review' ? {displayStage:'release',phaseLabel:'test 整合检查'} : {displayStage:stage,phaseLabel:phaseNames[stage]};
export class Workflow extends EventEmitter {
  constructor({ gateway, sources, command = runCommand }) {
    super(); this.availableDisk=availableDisk; this.g = gateway; this.config = gateway.config; this.config.stateDir ??= gateway.store.dir;
    this.integrationDefaults = integrationConfig(this.config);
    if(this.integrationDefaults.explicit)gateway.store.atomic(()=>gateway.store.raiseReader());
    this.db = new WorkflowStore(gateway.store); this.rooms = new RoomPreparation(this); this.roomRunner = new RoomStageRunner(this); this.room2 = new Room2Runner(this); this.sources = sources ?? new RequirementSources(gateway); this.command = command; this.documents=new LarkDocuments();
    this.localSources = new LocalSourceProvider({ store: gateway.store });
    this.githubCatalog = new GitHubCatalog({ config: gateway.config, store: gateway.store, provider: gateway.workitems?.providers?.github });
    this.memory = new HindsightMemory({ config: gateway.config, store: gateway.store, log: gateway.log });
    if (gateway.workitems?.providers) gateway.workitems.providers.local ??= this.localSources;
    const bundled=typeof GOD_BUNDLED!=='undefined'&&GOD_BUNDLED;
    this.execution=new LoopxExecution(this,{controlCommand:[process.execPath,fileURLToPath(new URL(bundled?'./darwin.mjs':'../../bin/darwin.mjs',import.meta.url))]});
    this.continuity=new WorkflowContinuity(this);this.acceptance=new Acceptance(this);this.reviews=new Reviews(this); this.operations = new Set(); this.completions = new Map(); this.closed = false; this.controllers = new Map(); this.requests = new Map(); this.releases = new Releases(this); this.gitChanges = new GitChanges(this); this.testMerge = new TestMerge(this); this.autoRelease = new AutoRelease(this); this.catalog = new MeegleCatalog(this); this.personalSchedules = new PersonalSchedules(this);
    for (const d of this.db.all('delivery').filter(d=>this.supported(d.id))) for (const [i, workspace] of (d.workspaces ?? []).entries()) {
      try { grantWorkspace(this.config, `${d.id}-${i}`, workspace.path); } catch { /* Recovery will expose missing workspace instead of replacing it. */ }
    }
    for(const d of this.db.all('delivery').filter(d=>this.supported(d.id)))for(const [stage,session]of Object.entries(d.stageSessions??{})){
      try{this.sessionDirectory(d,stage,session.cwd);}catch{/* Missing original directories block resume; never replace the conversation. */}
    }
  }
  sessionDirectory(d,stage,cwd){
    if(['analyze','design'].includes(stage))return grantDirectory(this.config,d.project,cwd);
    requireValue([...(d.workspaces??[]),...(d.workspaceHistory??[])].some(ws=>ws?.path===cwd),'session_mismatch','原阶段会话目录不属于本任务已有工作区，未创建替代会话。');
    return grantWorkspace(this.config,`${d.id}-session-${stage}`,cwd);
  }
  track(promise) { this.operations.add(promise); void promise.finally(() => this.operations.delete(promise)).catch(() => {}); return promise; }
  async idle() { while (this.operations.size) await Promise.allSettled([...this.operations]); }
  close() { this.closed = true; this.room2.close(); this.acceptance.close(); this.releases.close(); this.personalSchedules.close(); this.catalog.close(); for (const controller of this.controllers.values()) controller.abort(); }
  changed(id) { const data={deliveryId:id??null};this.g.store.db.prepare('INSERT INTO wb_events(data) VALUES (?)').run(JSON.stringify(data));queueMicrotask(()=>{if(!this.closed)this.emit('changed',data);}); }
  readable(id) { const d = this.db.get('delivery', id); requireValue(d, 'not_found', '交付记录不存在。', 404); return d; }
  supported(id) { const d=this.db.get('delivery',id); return canExecute(d)&&d.executionMode===undefined; }
  row(id) { const d = this.readable(id); assertExecutable(d); requireValue(d.executionMode===undefined,'execution_unavailable','此旧操作尚未支持小黑屋，未改变原交付。'); return d; }
  executionRow(id) { const row=this.roomRunner.owns(id)?this.roomRunner.row(id):this.row(id); assertIntegrationConsumer(row,'methods'); return row; }
  executionUpdate(id,patch) { return this.roomRunner.owns(id)?this.roomRunner.update(id,patch):this.update(id,patch); }
  update(id, patch) { const d = this.row(id), next = this.db.update('delivery', id, d.revision, patch); this.changed(id); return next; }
  project(id) {
    requireValue(Object.hasOwn(this.config.projects, id), 'project_missing', '项目不在本机授权配置内。', 404);
    const executor = this.config.defaultAgent ?? 'codex';
    return this.db.get('project', id) ?? { id, revision: -1, repositories: [], sourceId: null, executor, analyst: 'codex', reviewer: executor === 'claude' ? 'codex' : 'claude', verificationCommands: [], environments: [] };
  }
  effectiveIntegrations(project) { return resolveIntegrations(this.integrationDefaults, project); }
  projects() { return Object.keys(this.config.projects).map(id => ({ ...this.project(id), root: this.config.projects[id],effectiveIntegrations:integrationSummary(this,this.project(id)) })); }
  saveProject(id, expected, input) {
    const old = this.project(id); requireValue(old.revision === expected, 'stale_action', '项目设置已变化。');
    requireValue(input?.notifyFeishu===undefined||typeof input.notifyFeishu==='boolean','invalid_project','通知设置无效。',400);
    const directory=input.directoryMode===true?projectDirectory(this.config,id,input.directory):null;
    requireValue(input && Array.isArray(input.repositories) && (directory||input.repositories.length > 0) && input.repositories.length <= 20, 'invalid_project', '请选择 1～8 个仓库。', 400);
    const repositories = input.repositories.map(path => repository(this.config, id, path));
    requireValue(new Set(repositories).size === repositories.length, 'invalid_project', '仓库不能重复。', 400);
    requireValue(['codex','claude','pi','agy'].includes(input.executor) && ['codex','claude'].includes(input.reviewer) && input.executor !== input.reviewer, 'invalid_project', '执行与审查须选择不同的 Agent；审查须支持 inspect。', 400);
    requireValue(['codex','claude'].includes(input.analyst??'codex'),'invalid_project','分析与设计须使用支持 inspect 的 Agent。',400);
    const source = this.g.store.sourceBinding(input.sourceId); requireValue(!input.sourceId || source?.config.project === id, 'source_missing', '需求来源必须关联当前项目。');
    this.validateCommands(input.verificationCommands ?? []);
    requireValue(Array.isArray(input.environments ?? []) && (input.environments ?? []).length <= 12, 'invalid_project', '环境配置无效。', 400);
    const environments=(input.environments??[]).map(env=>{
      const previous=old.environments?.find(e=>e.id===env?.id);
      if(!previous)return env;
      const path=old.repositories[previous.repoIndex],repoIndex=repositories.indexOf(path);
      requireValue(repoIndex>=0,'environment_repository_missing','此仓库已有发布目标；请保留该仓库，或先在高级设置中移除对应发布目标。',400);
      return {...env,repoIndex};
    });
    for (const env of environments) requireValue(env && typeof env.id === 'string' && /^[\w.-]+$/.test(env.id) && typeof env.environment === 'string' && /^[\w.-]+$/.test(env.environment) && typeof env.job === 'string' && /^[\w.-]+$/.test(env.job) && Number.isSafeInteger(env.repoIndex) && repositories[env.repoIndex] && typeof env.host === 'string' && typeof env.tenant === 'string', 'invalid_project', '发布目标须明确环境、job、host、tenant 和仓库。', 400);
    for (const env of environments) this.validateCommands(env.healthCommands ?? []);
    const integrationFields = validateProjectIntegrations(input,old,this.config,id);
    let sessionContinuity;try{sessionContinuity=Object.hasOwn(input,'sessionContinuity')?continuityPolicy(input.sessionContinuity,{partial:true}):old.sessionContinuity;}catch{requireValue(false,'invalid_continuity_policy','续接策略无效。',400);}
    const data = { id, ...(sessionContinuity!==undefined?{sessionContinuity}:{}), ...integrationFields, ...(directory?{directoryMode:true,directory}:{}), notifyFeishu:input.notifyFeishu===true, repositories, sourceId: input.sourceId || null, executor: input.executor, analyst: input.analyst??'codex', reviewer: input.reviewer, verificationCommands: input.verificationCommands ?? [], environments, updatedAt: Date.now() };
    const value = this.db.save('project', data, expected === -1 ? undefined : expected); this.changed(); return value;
  }
  ensureLocalSource(projectId) {
    const project = this.project(projectId), id = `local-${projectId}`;
    const binding = this.g.store.sourceBinding(id);
    if (binding) {
      requireValue(binding.config.provider === 'local' && binding.config.project === projectId && binding.config.container === projectId,
        'source_conflict', '本地需求来源 ID 已被其他来源使用。');
      return binding;
    }
    const config = { id, manualOnly: true, provider: 'local', host: 'local', account: 'owner', profile: 'local',
      cliPath: '/local', container: projectId, types: ['requirement'], project: projectId, agent: project.executor,
      mode: 'write', initialSync: 'baseline', trustedActors: ['owner'], filters: { states: ['open'] },
      pollIntervalSeconds: 3600, maxPages: 1, maxItems: 1000, enabled: true };
    this.db.atomic(() => {
      this.db.save('connection', { id, config });
      this.g.workitems.configure([...(this.config.sources ?? []), ...this.db.all('connection').map(c => c.config)]);
    });
    return this.g.store.sourceBinding(id);
  }
  listLocalRequirements(query) { return this.localSources.list(query); }
  createLocalRequirement(input) {
    return this.db.atomic(() => {
      const source = this.ensureLocalSource(input.project), item = this.localSources.create(input);
      const existing = this.db.active(sourceObjectKey(source.config, { id: item.id, type: 'requirement' }));
      return { ...item, sourceId: source.id, existingDeliveryId: existing?.id ?? null };
    });
  }
  updateLocalRequirement(id, expectedRevision, patch) { return this.localSources.update(id, expectedRevision, patch); }
  async prepareLocalRequirement(id, options) {
    const item = this.g.store.localRequirements().find(row => row.id === id);
    requireValue(item, 'source_missing', '本地需求不存在。', 404);
    const source = this.ensureLocalSource(item.project);
    return this.prepare(item.project, id, 'requirement', source.id, undefined, options);
  }
  validateCommands(commands) {
    requireValue(Array.isArray(commands) && commands.length <= 8 && commands.every(args => Array.isArray(args) && args.length > 0 && args.every(a => typeof a === 'string' && a && !a.includes('\0'))), 'invalid_commands', '检查命令须为明确的参数数组。', 400);
    for (const args of commands) requireValue(!/(^|\/)go$/.test(args[0]) || !['build','test','vet'].includes(args[1]), 'invalid_commands', 'Go 重检查须使用本机 agent-go 入口。', 400);
  }
  async listRequirements(projectId, query='',cursor) { const project = this.project(projectId); requireValue(project.sourceId, 'source_missing', '先关联飞书需求来源。'); const source=this.g.store.sourceBinding(project.sourceId);const result=source?.config.manualOnly&&source.config.provider==='meegle'?await this.catalog.requirements(source,query,cursor):{items:await this.sources.list(project.sourceId,query),nextCursor:null};requireValue(this.project(projectId).revision===project.revision&&this.g.store.sourceBinding(project.sourceId)?.bindingRevision===source?.bindingRevision&&this.g.store.sourceBinding(project.sourceId)?.authGeneration===source?.authGeneration,'stale_action','读取期间项目或来源已变化。');return {...result,items:result.items.map(r=>({...r,deliveryId:this.db.active(r.sourceKey)?.id??null}))}; }
  async prepare(projectId, objectId, type, sourceId, selectionId,options={}) {
    let p = this.project(projectId);
    const directory=options.directoryMode===true?projectDirectory(this.config,projectId,options.directory??p.directory):null;
    if(!directory&&!p.repositories.length){
      const found=discoverRepositories(this.config,projectId);
      requireValue(found.repositories.length===1&&!found.truncated,'mapping_missing',found.repositories.length?'项目包含多个仓库，请勾选本次需要的仓库。':'未识别到 Git 仓库，请选择项目内的代码目录。');
      p=this.saveProject(projectId,p.revision,{...p,repositories:found.repositories.map(r=>r.path)});
    }
    if(selectionId) sourceId=(await this.catalog.deliverySource(projectId,selectionId,objectId,type)).id;
    sourceId??=p.sourceId;
    requireValue(this.g.store.sourceBinding(sourceId)?.config.project===projectId,'source_missing','需求来源不属于当前工程项目。');
    const selection = this.effectiveIntegrations(p);
    const { source, fact, sourceKey } = await this.sources.read(sourceId, objectId, type);
    requireValue(this.project(projectId).revision===p.revision,'stale_action','读取期间项目设置已变化。');
    const snapshot = this.db.snapshot(source, fact), existing = this.db.active(sourceKey);
    return { ...selection, ...(selection.integrationSnapshot?{prepareHash:integrationHash([selection,p.revision])}:{}), projectId, sourceId, mappingRevision: p.revision, snapshotId: snapshot.id, sourceKey, requirement: { title: fact.title, body: fact.body, state: fact.state, requirementContext:fact.requirementContext??null, version: fact.version ?? null }, existingDeliveryId: existing?.id ?? null, ...(directory?{directoryMode:true,directory}:{}), repositories: directory?[]:p.repositories };
  }
  async start(input) {
    assertExecutable(input); requireValue(input.executionMode===undefined,'unsupported_execution_mode','小黑屋公开启动尚未启用。');
    const previous=this.db.get('operation',hash(['start',input.requestKey]));
    if(previous){requireValue(previous.inputHash===hash(input),'idempotency_conflict','同一操作标识对应了不同内容。');return this.view(previous.result.id);}
    const prepared = await this.prepare(input.projectId, input.objectId, input.type, input.sourceId,undefined,input), p = this.project(input.projectId);
    requireValue(prepared.snapshotId === input.snapshotId && p.revision === input.mappingRevision, 'stale_action', '需求或项目映射已变化，请查看新内容。');
    if(prepared.integrationSnapshot)requireValue(input.integrationDigest===prepared.integrationDigest && input.prepareHash===prepared.prepareHash,'integration_snapshot_changed','集成设置已变化，请重新准备。');
    const source = this.g.store.sourceBinding(prepared.sourceId);
    const op = this.db.operation('start', input.requestKey, input, () => {
      requireValue(this.project(p.id).revision===p.revision && this.effectiveIntegrations(this.project(p.id)).integrationDigest===prepared.integrationDigest,'stale_action','启动前配置已变化。');
      const existing = this.db.active(prepared.sourceKey); if (existing) return { id: existing.id, created: false };
      const choice=input.agent??p.executor;
      requireValue(['codex','claude','pi','agy'].includes(choice),'invalid_agent','请选择 Codex、Claude、Pi 或 AGY。',400);
      const analyst=input.agent&&!['pi','agy'].includes(choice)?choice:(p.analyst??'codex');
      const reviewer=p.reviewer!==choice?p.reviewer:(choice==='codex'?'claude':'codex');
      const requiredAgents=[[choice,false],[analyst,true],...(supportsNativeExecution(prepared,this.g.agents.get(choice))?[]:[[reviewer,true]])];
      for(const [backend,inspect] of requiredAgents){
        const agent=this.g.agents.get(backend);
        requireValue(agent?.available&&(!inspect||agent.capabilities.inspect),'agent_unavailable','所选 Agent 当前不可用，请检查本机连接或切换 Agent。');
      }
      requireValue(input.notifyFeishu===undefined||typeof input.notifyFeishu==='boolean','invalid_notification','提醒开关无效。',400);
      const autoRelease=autoReleaseIntent(input.autoRelease);if(autoRelease.mode==='test_pipeline')requireValue(supportsNativeExecution(prepared,this.g.agents.get(choice))||prepared.integrationSnapshot&&this.g.agents.get(reviewer)?.capabilities?.inspect===true,'execution_capability_missing','自动 test 交付需要原生 exec 执行器。');requireValue(!autoRelease.enabled||prepared.directoryMode,'invalid_auto_release','自动发布需要项目目录模式。',400);
      const id = randomUUID(), owner = this.db.ownership.claim(prepared.sourceKey, 'workflow', id);
      this.db.save('delivery', { id, ...(prepared.integrationSnapshot?{integrationSnapshot:prepared.integrationSnapshot,integrationDigest:prepared.integrationDigest,releaseBinding:prepared.releaseBinding,minReader:2}:{}), project: p.id, sourceId: prepared.sourceId, sourceBindingRevision: source.bindingRevision, authGeneration: source.authGeneration, sourceKey: prepared.sourceKey, snapshotId: input.snapshotId,
        workflowContractVersion:2,executionProtocol:'task/v1',title: prepared.requirement.title, ...(input.notifyFeishu===undefined?{}:{notifyFeishu:input.notifyFeishu}),autoRelease, mappingRevision: p.revision, ...(prepared.directoryMode?{directoryMode:true,directory:prepared.directory,branchName:'task/'+id.slice(0,12),scopeSelected:false}:{}), repositories: prepared.repositories, executor: choice, analyst, reviewer,
        sessionContinuity:this.g.store.continuityPolicyFor(p.id??input.projectId), verificationCommands: p.verificationCommands, environments: p.environments, active: true, ownershipGeneration: owner.generation, stage: 'analyze', state: 'ready', repoIndex: 0, activeAttemptId: null, workspaces: [], decisions: [], questions: [], createdAt: Date.now() });
      return { id, created: true };
    });
    if (!op.duplicate && op.result.created) this.track(this.schedule(op.result.id).catch(e => this.block(op.result.id, e)));
    this.changed(op.result.id); return this.view(op.result.id);
  }
  guard(d) { assertExecutable(d); assertIntegrationConsumer(d,'methods');  requireValue(!this.closed && !this.g.stopped && d.active && this.db.ownership.valid(d.sourceKey, 'workflow', d.id, d.ownershipGeneration), 'stale_action', '交付所有权或服务状态已变化。'); }
  sourceIdentity(d) {
    const source=this.g.store.sourceBinding(d.sourceId);
    requireValue(source&&source.bindingRevision===d.sourceBindingRevision&&source.authGeneration===d.authGeneration,'identity_changed','需求来源身份或映射已变化。');
    return source;
  }
  pinnedSource(d) {
    const pin=d.sourcePin,source=this.g.store.sourceBinding(d.sourceId);
    return !!pin&&pin.snapshotId===d.snapshotId&&(pin.materialDigest??null)===(d.materialDigest??null)&&pin.sourceBindingRevision===d.sourceBindingRevision&&pin.authGeneration===d.authGeneration&&source?.bindingRevision===pin.sourceBindingRevision&&source?.authGeneration===pin.authGeneration;
  }
  sourceIssue(d,kind,newSnapshotId=null) {
    const current=this.executionRow(d.id);
    requireValue(current.snapshotId===d.snapshotId&&(current.materialDigest??null)===(d.materialDigest??null),'stale_action','采用的需求依据已变化。');
    const previous=current.sourceIssue;
    if(previous?.kind===kind&&previous.snapshotId===d.snapshotId&&previous.newSnapshotId===newSnapshotId)return current;
    return this.executionUpdate(d.id,{sourceIssue:{id:randomUUID(),kind,snapshotId:d.snapshotId,newSnapshotId,observedAt:Date.now()},newSnapshotId,sourceChanged:kind==='changed'&&!this.pinnedSource(current)});
  }
  async sourceCurrent(d,{allowPinned=true}={}) {
    this.sourceIdentity(d);
    if(allowPinned&&this.pinnedSource(d)){
      await this.sources.provider(d.sourceId);
      const current=this.executionRow(d.id);this.sourceIdentity(current);
      requireValue(this.pinnedSource(current)&&current.snapshotId===d.snapshotId&&(current.materialDigest??null)===(d.materialDigest??null),'stale_action','沿用版本的确认已变化。');
      this.guard(current);return;
    }
    const old=this.db.get('snapshot',d.snapshotId);let current;
    try {current=await this.sources.read(d.sourceId,old.objectId,old.type,{contentOnly:true});}
    catch(error){
      if(error.code!=='revision_changed')throw error;
      this.sourceIdentity(this.executionRow(d.id));this.sourceIssue(d,'unstable');
      throw new WorkbenchError('source_unstable','读取期间需求内容前后不一致。已有工作已保留，可重新核对，或确认沿用当前需求版本。');
    }
    const latest=this.executionRow(d.id);this.sourceIdentity(latest);
    requireValue(latest.snapshotId===d.snapshotId&&(latest.materialDigest??null)===(d.materialDigest??null),'stale_action','采用的需求依据已变化。');
    const sameContent=current.source.config.provider==='meegle'&&hash(requirementContent(old.fact))===hash(requirementContent(current.fact));
    if(!sameContent){const snapshot=this.db.snapshot(current.source,current.fact);if(snapshot.id!==d.snapshotId){this.sourceIssue(d,'changed',snapshot.id);throw new WorkbenchError('source_changed','需求内容有新版本。可核对并采用新版，或确认沿用当前版本继续。');}}
    this.guard(this.executionRow(d.id));
  }
  sourcePinBusy(id) {
    return this.db.all('release').some(r=>{
      if(r.deliveryId!==id)return false;
      if(['approval_required','deployed'].includes(r.state))return this.releases.executions.has(r.id)||r.steps.some(step=>!['pending','verified','approval_required','deployed'].includes(step.state)||(step.state!=='pending'&&!this.releases.localEnded(step))||step.pendingLocal||step.state==='approval_required'&&step.executionRequested);
      return ['submitting','unknown','running','verifying','finalizing','accepting'].includes(r.state);
    });
  }
  async keepSource(id,input) {
    const before=this.executionRow(id);this.sourceIdentity(before);await this.sources.provider(before.sourceId);
    this.db.operation(id+':keep_source',input.requestKey,input,()=>{
      const d=this.executionRow(id);this.guard(d);this.sourceIdentity(d);
      requireValue(d.revision===input.expectedRevision&&d.snapshotId===input.snapshotId&&(d.materialDigest??null)===(input.materialDigest??null),'stale_action','需求依据已变化，请重新核对。');
      requireValue(d.sourceIssue&&d.sourceIssue.id===input.issueId&&d.sourceIssue.snapshotId===d.snapshotId&&['changed','unstable'].includes(d.sourceIssue.kind),'stale_action','本次来源提示已变化。');
      requireValue(!d.activeAttemptId&&(!this.roomRunner.owns(id)||!this.roomRunner.active(id).length),'busy','先等待或核实当前运行结束，原运行不会重复发送。');
      requireValue(!this.sourcePinBusy(id),'release_busy','先核实原提交或发布结果，不能借沿用版本重新发送。');
      const sourcePin={snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,sourceBindingRevision:d.sourceBindingRevision,authGeneration:d.authGeneration,issueId:d.sourceIssue.id,acceptedAt:Date.now()};
      this.executionUpdate(id,{sourcePin,sourceChanged:false,...(['source_changed','source_unstable'].includes(d.errorCode)?{error:null,errorCode:null}:{}),decisions:[...d.decisions,{stage:d.stage,snapshotId:d.snapshotId,kind:'source_pin',text:'明确沿用当前需求快照及已采用文档版本，允许继续研发和原已授权的提交、发布；飞书回写仍核对最新内容。',at:sourcePin.acceptedAt}]});
      const completed=this.db.all('release').filter(r=>r.kind==='deploy'&&r.deliveryId===id&&r.state==='verified'&&r.snapshotId===d.snapshotId&&(r.materialDigest??null)===(d.materialDigest??null)).at(-1);
      if(completed&&d.stage==='release')this.releases.finalize(completed.id);
      return {id};
    });
    return this.view(id);
  }
  context(sessionId) {
    const member = this.db.session(sessionId), a = member && this.db.get('attempt', member.attempt_id);
    if(a&&this.roomRunner.owns(a.deliveryId))return this.roomRunner.context(sessionId);
    if (a && !this.supported(a.deliveryId)) return {mode:'inspect',active:false,acceptsRun:()=>false};
    const execution = isNativeExecution(a) && a.stage === 'develop' && member.mode === 'write' && this.valid(a.id);
    const managedExecution=this.continuity.managed(sessionId);
    const summary=this.g.store.runsForSession(sessionId).find(r=>r.purpose==='continuity-summary'&&!r.executionEnded);
    if(summary)return {managedExecution,mode:member?.mode??'inspect',active:!!a?.active&&!this.closed,runId:summary.turnId,queryCwd:a?.cwd,acceptsRun:id=>id===this.g.store.runRecord(summary.id)?.turnId&&!!a?.active};
    return { ...(managedExecution?{managedExecution}:{}), ...(execution && this.row(a.deliveryId).executionProtocol === 'task/v1' ? {prepareReview: turnId => {
      requireValue(this.valid(a.id) && this.db.get('attempt',a.id)?.turnId===turnId, 'stale_action', '执行轮次已变化。');
      const {requiredChecks,requiredReviewAxes,codeSnapshots,acceptancePlanDigest}=this.execution.checkpoint(a.deliveryId,{attemptId:a.id,origin:'tool'});
      return {requiredChecks,requiredReviewAxes,codeSnapshots,acceptancePlanDigest};
    },verifyReview: async turnId => {
      requireValue(this.valid(a.id) && this.db.get('attempt',a.id)?.turnId===turnId,'stale_action','执行轮次已变化。');
      const d=this.row(a.deliveryId);
      this.update(d.id,{execution:{...d.execution,pendingReceiptId:null}});
      await this.execution.complete(a.deliveryId,{attemptId:a.id,checkpointId:d.execution?.checkpointId});
      return {verified:true};
    }} : {}), ...(execution && (a.turnId || a.sessionCwd!==a.cwd || this.g.store.runsForSession(sessionId).some(run=>run.turnId)) ? { executionCwd: a.cwd, sessionCwd: a.sessionCwd ?? a.cwd } : {}), runId: a?.turnId, queryCwd: a?.cwd, mode: member?.mode ?? 'inspect', active: !!a?.active && !this.closed, acceptsRun: runId => a?.turnId === runId && a.active };
  }
  async schedule(id) {
    if(this.roomRunner.owns(id))return this.roomRunner.schedule(id);
    let d = this.row(id); this.guard(d); requireValue(d.state === 'ready' && !d.activeAttemptId, 'stale_action', '当前交付不能开始新的运行。');requireValue(!d.sourceChanged,'source_changed','需求内容有新版本，请选择采用新版或沿用当前版本。');
    await this.sourceCurrent(d); d = this.row(id); this.guard(d);
    const stage = d.stage, backend = stage === 'verify' ? (d.workflowContractVersion===2?'local':d.reviewer) : stage === 'develop' ? d.executor : d.analyst, agent = this.g.agents.get(backend), mode = stage === 'develop' ? 'write' : 'inspect';
    requireValue(backend==='local'||agent?.available && (mode === 'write' || agent.capabilities.inspect), 'agent_unavailable', '所选 Agent 当前不可用，原任务已保留。');
    const reservation = this.db.atomic(() => {
      d = this.row(id); this.guard(d); requireValue(d.state === 'ready' && !d.activeAttemptId, 'stale_action', '已有新的执行。');
      const attempt = this.db.create('attempt', { deliveryId: id, ...methodFields(d,stage,{native:stage==='develop'&&supportsNativeExecution(d,agent)}), stage, repoIndex: d.repoIndex, snapshotId: d.snapshotId, materialDigest:d.materialDigest??null, ...(stage==='develop'&&supportsNativeExecution(d,agent)?{executionKind:d.integrationSnapshot?'native':'loopx'}:{}), mode, backend, state: 'queued', active: true, submitted: false, output: '', generation: d.ownershipGeneration });
      const run = this.g.runs.create({ source: 'workflow', workflowId: id, attemptId: attempt.id, project: d.project, backend, access: mode, protected: mode === 'write', target: this.g.store.target(this.g.config.ownerOpenId) });
      this.db.update('attempt', attempt.id, attempt.revision, { runId: run.id });
      this.update(id, { activeAttemptId: attempt.id, state: 'queued', error: null, projectTicket: mode === 'write' || stage === 'verify' ? (d.projectTicket ?? this.g.store.collaborationTicket()) : null });
      return { attempt, run };
    });
    try { const job = this.g.runs.schedule(reservation.run, () => this.launch(reservation.attempt.id), () => this.valid(reservation.attempt.id)); this.track(job.done.catch(e => this.failAttempt(reservation.attempt.id, e))); }
    catch (error) { await this.failAttempt(reservation.attempt.id, Object.assign(error, { submitted: false })); }
  }
  valid(id) { const a = this.db.get('attempt', id); if(a?.stage==='acceptance'&&a.backend==='local'&&this.roomRunner.owns(a.deliveryId))return this.acceptance.valid(a); if(a&&this.roomRunner.owns(a.deliveryId))return this.roomRunner.valid(id); const d = a && this.db.get('delivery', a.deliveryId); return !!a?.active && !!d && canExecute(d) && d.activeAttemptId === (a.parentAttemptId??id) && (!a.parentAttemptId||this.db.get('attempt',a.parentAttemptId)?.active) && a.snapshotId === d.snapshotId && (a.materialDigest===undefined||(a.materialDigest??null)===(d.materialDigest??null)) && a.generation === d.ownershipGeneration && !d.sourceChanged && !d.stopRequested && !this.closed && !this.g.stopped; }
  async loadDocuments(attemptId) {
    let a=this.db.get('attempt',attemptId),d=this.executionRow(a.deliveryId);this.guard(d);
    if(d.materialSnapshotId===d.snapshotId&&Array.isArray(d.referenceDocuments))return d;
    const snapshot=this.db.get('snapshot',d.snapshotId);if(!linkedDocuments(snapshot.fact.requirementContext).length)return d;
    requireValue(!d.decisions.some(r=>r.implementationAuthorized&&r.snapshotId===d.snapshotId),'materials_unadopted','此任务尚未采用文档正文版本，请重新读取文档并分析，核对方案后再继续开发。');
    const controller=new AbortController();this.controllers.set(a.id,controller);
    try{
      this.db.update('attempt',a.id,a.revision,{state:'preparing',progress:'正在通过本机飞书CLI读取需求文档。'});this.executionUpdate(d.id,{state:'ready'});
      const documents=await this.documents.read(snapshot.fact.requirementContext,{signal:controller.signal});
      if(!this.valid(a.id)||controller.signal.aborted||this.executionRow(d.id).snapshotId!==d.snapshotId)throw Object.assign(new Error('文档读取对应的运行已停止。'),{status:'cancelled',code:'cancelled',submitted:false});
      const digest=materialDigest(documents);
      return this.db.atomic(()=>{
        requireValue(this.valid(a.id)&&this.executionRow(d.id).snapshotId===d.snapshotId,'stale_action','文档读取期间任务已变化。');
        const source=this.g.store.sourceBinding(d.sourceId);requireValue(source?.bindingRevision===d.sourceBindingRevision&&source.authGeneration===d.authGeneration,'identity_changed','文档读取期间来源身份已变化。');
        this.db.create('artifact',{deliveryId:d.id,attemptId:a.id,stage:'materials',repoIndex:a.repoIndex,snapshotId:d.snapshotId,materialDigest:digest,summary:'采用的飞书文档资料',text:documents.map(doc=>`## ${doc.title??doc.labels.join(' / ')}\n来源：${doc.url}\n读取状态：${doc.status}\n${doc.markdown??doc.error??''}`).join('\n\n'),valid:true});
        this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{materialDigest:digest});
        return this.executionUpdate(d.id,{referenceDocuments:documents,materialDigest:digest,materialSnapshotId:d.snapshotId});
      });
    }finally{if(this.controllers.get(a.id)===controller)this.controllers.delete(a.id);}
  }
  archiveDecisions(d,summary){
    if(!d.decisions?.length)return;
    this.db.create('artifact',{deliveryId:d.id,stage:'decision',snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,summary,text:d.decisions.map(item=>`### ${phaseNames[item.stage]??item.stage}阶段 · ${new Date(item.at).toLocaleString('zh-CN')}\n${item.text}`).join('\n\n'),valid:false});
  }
  notificationsEnabled(d){return typeof d.notifyFeishu==='boolean'?d.notifyFeishu:this.project(d.project).notifyFeishu===true;}
  setNotifications(id,expected,enabled){
    const room2=this.room2.owns(id),d=room2?this.readable(id):this.executionRow(id);
    requireValue(d.revision===expected,'stale_action','任务设置已更新。');
    requireValue(typeof enabled==='boolean','invalid_notification','提醒开关无效。',400);
    if(!room2)return this.executionUpdate(id,{notifyFeishu:enabled});
    const next=this.db.update('delivery',id,expected,{notifyFeishu:enabled});this.changed(id);return next;
  }
  async retryDocuments(id,expected){
    const d=this.row(id);requireValue(d.revision===expected&&!d.activeAttemptId,'stale_action','先确认原阶段已结束，再重新读取文档。');
    requireValue(!this.db.all('release').some(r=>r.deliveryId===id&&['submitting','unknown','running','approval_required','deployed','verifying','finalizing','accepting'].includes(r.state)),'release_busy','原外部操作尚未核实，不能替换文档依据。');
    await this.sourceCurrent(d);requireValue(this.row(id).revision===expected,'stale_action','读取期间任务发生变化。');
    this.db.atomic(()=>{const current=this.row(id);requireValue(current.revision===expected&&!current.activeAttemptId,'stale_action','任务已变化，未替换文档依据。');requireValue(!this.db.all('release').some(r=>r.deliveryId===id&&['submitting','unknown','running','approval_required','deployed','verifying','finalizing','accepting'].includes(r.state)),'release_busy','原外部操作尚未核实，不能替换文档依据。');for(const preview of this.db.all('release').filter(r=>r.deliveryId===id&&r.state==='prepared'))this.db.update('release',preview.id,preview.revision,{state:'failed',error:'文档依据重新读取，旧操作预览已失效。'});for(const artifact of this.artifacts(id).filter(a=>a.valid))this.db.update('artifact',artifact.id,artifact.revision,{valid:false});this.archiveDecisions(current,'重新读取文档前的历史决定');this.update(id,{sourcePin:null,sourceIssue:null,referenceDocuments:null,materialDigest:null,materialSnapshotId:null,autoRelease:{enabled:false,status:'off'},state:'ready',stage:'analyze',repoIndex:0,questions:[],decisions:[],approvalReady:false,execution:null,acceptedReceiptId:null,verificationSet:null,checkEvidence:{},error:null});});
    this.track(this.schedule(id).catch(error=>this.block(id,error)));return this.view(id);
  }
  startupProgress(id, text) {
    const a=this.db.get('attempt',id);
    this.db.update('attempt',id,a.revision,{progress:text});this.changed(a.deliveryId);
  }
  isStarting(d, a=d.activeAttemptId&&this.db.get('attempt',d.activeAttemptId)) {
    return d.state==='queued'&&a?.active&&this.g.runs.slots.has(a.runId)&&this.g.store.runRecord(a.runId)?.state==='starting';
  }
  async launch(id) {
    const roomAttempt=this.db.get('attempt',id);if(roomAttempt&&this.roomRunner.owns(roomAttempt.deliveryId))return this.roomRunner.launch(id);
    let a = this.db.get('attempt', id), d = this.row(a.deliveryId); requireValue(this.valid(id), 'stale_action', '阶段输入或状态已变化。');
    assertMethodCurrent(d,a,{native:isNativeExecution(a)});
    this.startupProgress(id,'正在核对需求');
    await this.sourceCurrent(d); requireValue(this.valid(id), 'stale_action', '需求已变化。');
    this.startupProgress(id,'正在读取需求文档');
    d=await this.loadDocuments(id);requireValue(this.valid(id),'stale_action','文档读取后阶段已变化。');
    let cwd = d.directoryMode&&['analyze','design'].includes(a.stage)?grantDirectory(this.config,d.project,d.directory):grantRepository(this.config, d.project, d.repositories[a.repoIndex]);
    if (a.stage === 'develop') {
      this.startupProgress(id,'正在准备开发工作区');
      const indexes=d.directoryMode||isNativeExecution(a)?d.repositories.map((_,i)=>i):[a.repoIndex];
      for(const index of indexes){
        if(!d.workspaces[index]){
          const root=grantRepository(this.config,d.project,d.repositories[index]),workspaces=[...d.workspaces],workspace=createWorkspace(this.config,d.id,index,root,d.directoryMode?d.branchName:undefined);
          workspaces[index]={...workspace};d=this.update(d.id,{workspaces});
        }
        const workspace=d.workspaces[index];if(workspace.baselineFile)continue;
        const path=grantWorkspace(this.config,`${d.id}-${index}`,workspace.path);
        requireValue(!this.db.all('attempt').some(attempt=>attempt.deliveryId===d.id&&attempt.stage==='develop'&&attempt.sessionId&&(attempt.cwd===path||!attempt.cwd&&attempt.repoIndex===index)),'workspace_incomplete','该工作区已执行过开发，不能重新定义缺失的原始基线。');
        const clean=()=>git(path,['rev-parse','HEAD'])===workspace.base&&!git(path,['ls-files','-v','-z']).split('\0').some(row=>/^[a-zS] /.test(row))&&!git(path,['-c','core.fsmonitor=false','-c','core.untrackedCache=false','status','--porcelain','--untracked-files=normal']);
        requireValue(clean(),'workspace_incomplete','基线尚未建立，隔离工作区已有修改或版本变化；请先核对，现有文件不会被覆盖。');
        const baseline=workspaceSnapshot(path);requireValue(clean(),'workspace_incomplete','建立基线期间隔离工作区发生修改，未采用新的基线。');
        const folder=join(this.config.stateDir,'workbench-evidence');mkdirSync(folder,{recursive:true,mode:0o700});
        const baselineFile=join(folder,`${d.id}-${index}.baseline.json`),data=JSON.stringify(baseline);
        if(existsSync(baselineFile)){const stat=lstatSync(baselineFile);requireValue(stat.isFile()&&!stat.isSymbolicLink()&&readFileSync(baselineFile,'utf8')===data,'evidence_changed','已有基线文件与当前完整快照不一致，未覆盖。');}
        else writeFileSync(baselineFile,data,{mode:0o600,flag:'wx'});
        const workspaces=[...d.workspaces];workspaces[index]={...workspace,baselineFile,baselineHash:hash(data),baselineId:baseline.id};d=this.update(d.id,{workspaces});
      }
      for(const ws of d.workspaces)requireValue(ws?.baselineFile,'workspace_incomplete','工作区证据尚未确认，请核实已有工作区，不会重建或覆盖。');
    }
    if(isNativeExecution(a)&&a.stage==='develop'){
      requireValue(supportsNativeExecution(d,this.g.agents.get(a.backend)),'execution_capability_missing','执行器不再具备原生 exec 能力，不能改为内联执行。');
      for(const [index,ws] of d.workspaces.entries()){const path=grantWorkspace(this.config,`${d.id}-${index}`,ws.path);requireValue(git(path,['rev-parse','HEAD'])===ws.base,'unexpected_commit','执行者改变了工作区提交，需核实后继续。');readLoopxBaseline(ws);}
      if(d.autoRelease?.enabled&&d.autoRelease.mode==='test_pipeline')d=await this.autoRelease.test.beforeDevelopment(d);
      this.execution.prepare(d,a);d=this.row(d.id);
      a=this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{materialDigest:d.materialDigest??null});
    }
    if (['develop','verify'].includes(a.stage)) { const ws = d.workspaces[a.repoIndex]; requireValue(ws, 'workspace_missing', '交付工作区缺失，未创建替代工作区。'); cwd = grantWorkspace(this.config, `${d.id}-${a.repoIndex}`, ws.path); requireValue(git(cwd, ['rev-parse','HEAD']) === ws.base, 'unexpected_commit', '执行者改变了工作区提交，需核实后继续。'); }
    if (a.stage === 'verify'&&!a.parentAttemptId) {
      this.startupProgress(id,'正在执行本机检查');
      if(d.directoryMode||d.workflowContractVersion===2){
        if(!d.verificationSet){
          const frozen=d.workspaces.map(ws=>workspaceSnapshot(ws.path).id);
          try{for(let i=0;i<d.workspaces.length;i++){
            this.assertVerificationSet({...this.row(d.id),verificationSet:frozen});
            await this.checks(this.row(d.id),{...a,repoIndex:i},grantWorkspace(this.config,`${d.id}-${i}`,d.workspaces[i].path));
            this.assertVerificationSet({...this.row(d.id),verificationSet:frozen});
          }}catch(error){if(error.code==='verification_set_changed')this.resetVerification(d.id);throw error;}
          d=this.update(d.id,{verificationSet:frozen});
        }
        try{this.assertVerificationSet(d);}catch(error){this.resetVerification(d.id);throw error;}
        this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{codeSnapshot:d.verificationSet[a.repoIndex]});
      }else await this.checks(d,a,cwd);
      d=this.row(d.id);
    }
    if(a.stage==='verify'&&!a.parentAttemptId&&d.workflowContractVersion===2){await this.reviews.start(this.db.get('attempt',a.id),cwd);return;}
    requireValue(this.valid(id), 'stale_action', '阶段已停止或输入已变化。');
    let agent = this.g.agents.get(a.backend);
    // A stage owns a native conversation; attempts own individual turns.
    const old = !a.parentAttemptId && this.db.all('attempt').filter(row=>row.deliveryId===d.id&&row.stage===a.stage&&!row.parentAttemptId&&row.sessionId).at(-1);
    const saved = !a.parentAttemptId && (this.row(d.id).stageSessions?.[a.stage] ?? (old && {sessionId:old.sessionId,backend:old.backend,mode:old.mode,cwd:old.sessionCwd??old.cwd}));
    let session;
    if(saved){
      agent=this.continuity.agentForSession(saved.sessionId,a.backend);
      requireValue(saved.backend===a.backend&&saved.mode===a.mode&&saved.cwd,'session_mismatch','原阶段会话的 Agent、权限或目录不匹配，未创建替代会话。');
      this.sessionDirectory(this.row(d.id),a.stage,saved.cwd);
      this.db.atomic(()=>{
        requireValue(this.valid(id),'stale_action','阶段输入已变化。');
        this.db.reuseSession(saved.sessionId,id,a.mode);
        a=this.db.update('attempt',id,this.db.get('attempt',id).revision,{state:'preparing',sessionId:saved.sessionId,sessionCwd:saved.cwd,cwd,materialDigest:d.materialDigest??null});
        const current=this.row(d.id);this.update(d.id,{stageSessions:{...current.stageSessions,[a.stage]:saved}});
      });
      session={id:saved.sessionId,cwd:saved.cwd};
    }else{
      this.db.update('attempt', id, this.db.get('attempt', id).revision, { state: 'creating' });
      this.startupProgress(id,'正在创建会话');
      session=await agent.create(cwd,a.mode,{taskExecution:isNativeExecution(a)&&d.executionProtocol==='task/v1'});
      this.db.atomic(()=>{
        this.db.addSession(session.id,id,a.mode);
        a=this.db.update('attempt',id,this.db.get('attempt',id).revision,{state:'preparing',sessionId:session.id,sessionCwd:cwd,cwd,materialDigest:d.materialDigest??null});
        if(!a.parentAttemptId){const current=this.row(d.id);this.update(d.id,{stageSessions:{...current.stageSessions,[a.stage]:{sessionId:session.id,backend:a.backend,mode:a.mode,cwd}}});}
      });
    }
    const continuity=await this.continuity.enable(a,session,{fresh:!saved&&!!d.sessionContinuity,policy:!saved?d.sessionContinuity:undefined});
    this.g.store.updateRun(a.runId,{sessionId:session.id,cwd,sessionCwd:session.cwd,...continuity,contextModelRevision:this.g.store.sessionMetadata(session.id)?.model_revision??0});
    this.changed(d.id);
    this.startupProgress(id,saved?'正在恢复阶段原会话':'正在准备会话');
    const ready = await agent.resume(session.id);
    requireValue(ready.id === session.id && (ready.cwd === session.cwd || isNativeExecution(a) && ready.cwd === cwd) && (ready.status.type === 'idle' || isNativeExecution(a) && ready.status.type === 'systemError' && ready.turns?.[0]?.status === 'failed') && !this.g.activeTurn(ready) && this.valid(id), 'session_not_ready', '原生会话未确认空闲，未提交任务。');
    const snapshot = this.db.get('snapshot', d.snapshotId);
    let memoryContext, details;
    if (['analyze', 'design'].includes(a.stage)) {
      const args = { title: snapshot.fact.title, body: snapshot.fact.body, stage: a.stage };
      if (this.memory.recallStageDetails) {
        details = await this.memory.recallStageDetails(d.project, args);
        memoryContext = details.text;
      } else memoryContext = await this.memory.recallContextForStage(d.project, args);
    }
    requireValue(this.valid(id), 'stale_action', '提交前需求已变化。');
    if (details && details.status !== 'disabled') this.update(d.id, { memoryRecall: memoryRecallRecord(a.stage, details) });
    this.startupProgress(id,'正在核对最新需求');
    await this.sourceCurrent(this.row(d.id)); requireValue(this.valid(id), 'stale_action', '提交前需求已变化。');
    assertMethodCurrent(d,a,{native:isNativeExecution(a)});
    const stageText = stagePrompt(this.row(d.id), snapshot, this.artifacts(d.id), a.stage, a.repoIndex, this.config.workbench?.skillRoot,a.parentAttemptId?{axis:a.axis,skill:this.db.get('attempt',a.parentAttemptId).skill}:null,isNativeExecution(a)?{attemptId:a.id,reviewSkill:reviewSkill(this.config.workbench,d)}:null,cwd);
    const prompt = this.continuity.firstPrompt(a, stageText + (memoryContext ? `\n\n## 项目历史记忆（仅供参考）\n${memoryContext}` : ''));
    this.db.update('attempt', id, this.db.get('attempt', id).revision, { state: 'submitting', submitted: true, progress:'正在提交执行任务' });
    this.changed(d.id);
    await this.g.submitTurn(session.id, accepted => agent.start(session.id, [{ type: 'text', text: prompt }], accepted, this.g.store.sessionModel(session.id)??undefined), null, this.g.store.runRecord(a.runId), undefined, (turnId, phase) => {
      if (phase === 'cwd-confirmed') this.confirmSessionCwd(id, session.id, turnId, cwd);
    });
  }
  confirmSessionCwd(id, sessionId, turnId, cwd) {
    this.db.atomic(() => {
      const a = this.db.get('attempt', id), d = a && this.row(a.deliveryId), saved = d?.stageSessions?.[a.stage];
      requireValue(isNativeExecution(a) && a.stage === 'develop' && a.mode === 'write' && a.sessionId === sessionId && a.turnId === turnId && a.cwd === cwd && this.valid(id) && saved?.sessionId === sessionId && d.workspaces.some(ws => ws.path === cwd), 'session_mismatch', '执行目录确认与当前任务绑定不符，保留原运行等待核实。');
      this.g.store.confirmWorkflowContinuityCwd(sessionId,id,turnId,cwd);
      if(a.sessionCwd===cwd&&saved.cwd===cwd)return;
      this.db.update('attempt', id, a.revision, { sessionCwd: cwd });
      this.update(d.id, { stageSessions: { ...d.stageSessions, [a.stage]: { ...saved, cwd } } });
    });
  }
  accepted(record, sessionId, turnId) {
    if(this.roomRunner.owns(record.workflowId))return this.roomRunner.accepted(record,sessionId,turnId);
    if(this.continuity.accepted(record,sessionId,turnId))return;
    const a = this.db.get('attempt', record.attemptId);
    requireValue(a?.active && a.sessionId === sessionId && a.runId === record.id, 'stale_action', '原生运行归属不匹配。');
    this.db.update('attempt', a.id, a.revision, { turnId, state: 'running', progress:null }); this.update(a.deliveryId, { state: 'running' });
  }
  async checks(d, a, cwd,{supplement=false}={}) {
    const room=d.executionMode==='room/v1',commands=room||d.directoryMode?(d.verificationPlans?.[a.repoIndex]?.commands??[]):d.verificationCommands;
    requireValue(room||d.directoryMode||commands.length > 0, 'checks_missing', '项目尚未配置可重复检查命令。请配置后明确继续，不能将模型判断当作验证。');
    const before = workspaceSnapshot(cwd), controller = new AbortController(); this.controllers.set(a.id, controller);
    const previous=d.checkEvidence?.[a.repoIndex]??[],evidence = [];
    if(room||d.directoryMode)this.executionUpdate(d.id,{checkEvidence:{...(this.executionRow(d.id).checkEvidence??{}),[a.repoIndex]:[]},verificationNotes:{...(d.verificationNotes??{}),[a.repoIndex]:d.verificationPlans?.[a.repoIndex]?.reason??''}});
    try {
      for (const argv of commands) {
        requireValue(this.valid(a.id), 'stale_action', '检查期间状态已变化。');
        const reusable=supplement&&previous.find(check=>hash(check.argv)===hash(argv)&&this.hostCheckCurrent(d,a.repoIndex,check,{ended:true,inherit:true}));if(reusable){evidence.push(reusable);continue;}
        checkBuildDisk(argv,cwd,this.availableDisk);
        const syntax=hostSyntaxCheck(argv);let inheritanceProof=null;try{if(syntax)inheritanceProof=captureSyntaxCheck(syntax,cwd);}catch{/* Optional eligibility never prevents the original check. */}
        let result;
        try { result = await this.command(argv, { cwd, values: { workspace: cwd, project: d.project }, signal: controller.signal, maxBytes: 65536, onSpawn: pid=>this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{commandPid:pid,commandStartedAt:Date.now(),commandEnded:false,...(room?{submitted:true}:{})}) }); }
        catch(error){if(!error.uncertain)this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{commandEnded:true});if(error.evidence){evidence.push({...error.evidence,snapshotId:before.id});this.executionUpdate(d.id,{checkEvidence:{...(this.executionRow(d.id).checkEvidence??{}),[a.repoIndex]:evidence}});}throw error;}
        this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{commandEnded:true});
        if(inheritanceProof&&!syntaxCheckUnchanged(inheritanceProof,syntax,cwd))inheritanceProof=null;
        evidence.push({ itemId:randomUUID(),inheritanceProof,inheritanceReason:inheritanceProof?null:syntax?'syntax_inputs_unverified':'complete_inputs_not_declared', argv, cwd, code: result.code, status:result.code===0&&!result.error?'completed':'failed', stdout: result.stdout, stderr: result.stderr, startedAt: result.startedAt??null, completedAt:result.completedAt??null, executionInputs:result.executionInputs??null,inputProofReason:result.inputProofReason??'execution_inputs_unverified', origin:{attemptId:a.id,runId:a.runId,sessionId:a.sessionId??null,turnId:a.turnId??null},materialDigest:d.materialDigest??null, snapshotId: before.id });
        this.executionUpdate(d.id, { checkEvidence: { ...(this.executionRow(d.id).checkEvidence ?? {}), [a.repoIndex]: evidence } });
        requireValue(result.code === 0 && !result.error, 'checks_failed', '实际检查未通过，结果已保存。');
      }
      const after = workspaceSnapshot(cwd); requireValue(after.id === before.id, 'snapshot_changed', '检查期间代码变化，验证结果未采用。');
      if(!room){
        const sealed=evidence.map(check=>{
          if(check.evidenceRef)return check;
          if(!check.executionInputs||check.status!=='completed'||check.code!==0)return check;
          const receipt=this.db.create('artifact',{deliveryId:d.id,stage:'host-check',valid:true,attemptId:a.id,repoIndex:a.repoIndex,snapshotId:d.snapshotId,materialDigest:d.materialDigest??null,codeSnapshot:after.id,check,checkDigest:hash(check),commandEnded:true});
          return {...check,evidenceRef:receipt.id,evidenceDigest:receipt.checkDigest};
        });
        this.executionUpdate(d.id,{checkEvidence:{...(this.executionRow(d.id).checkEvidence??{}),[a.repoIndex]:sealed}});
      }
      const ws = d.workspaces[a.repoIndex], text = room?null:readFileSync(ws.baselineFile, 'utf8'); if(!room)requireValue(hash(text) === ws.baselineHash, 'evidence_changed', '原始代码快照变化。');
      const changes = workspaceChanges(room?this.roomRunner.workspaces.files.load(ws.roomBaseline):JSON.parse(text), after);
      this.db.create('artifact', { deliveryId: d.id, stage: 'changes', repoIndex: a.repoIndex, snapshotId: d.snapshotId, codeSnapshot: after.id, text: changes, valid: true });
      this.db.update('attempt', a.id, this.db.get('attempt', a.id).revision, { codeSnapshot: after.id });
    } finally { this.controllers.delete(a.id); }
  }
  hostCheckCurrent(d,index,check,{ended=false,inherit=false}={}) {
    try {
      const {evidenceRef,evidenceDigest,...raw}=check,receipt=this.db.get('artifact',evidenceRef),origin=check.origin,source=origin&&this.db.get('attempt',origin.attemptId),run=origin&&this.g.store.runRecord(origin.runId);
      if(!check.executionInputs||!receipt||receipt.stage!=='host-check'||!receipt.valid||receipt.deliveryId!==d.id||receipt.commandEnded!==true||receipt.checkDigest!==evidenceDigest||hash(raw)!==evidenceDigest||hash(receipt.check)!==evidenceDigest||receipt.codeSnapshot!==check.snapshotId||source?.deliveryId!==d.id||source.runId!==origin.runId||run?.workflowId!==d.id||run.attemptId!==origin.attemptId||ended&&!run.executionEnded)return false;
      const cwd=d.workspaces[index]?.path;if(inherit){const syntax=hostSyntaxCheck(check.argv);if(!syntax||!check.inheritanceProof||!syntaxCheckUnchanged(check.inheritanceProof,syntax,cwd))return false;}
      const current=commandInputIdentity(check.argv,{cwd,values:{workspace:cwd,project:d.project}});
      return check.code===0&&check.status==='completed'&&current?.digest===check.executionInputs.digest&&workspaceSnapshot(cwd).id===check.snapshotId&&(check.materialDigest??null)===(d.materialDigest??null);
    }catch{return false;}
  }
  assertVerificationSet(d) {
    if(d.executionMode==='room/v1')return this.roomRunner.stages.assertChecks(d);
    for(const [index,rows] of Object.entries(d.checkEvidence??{}))for(const check of rows)if(check.executionInputs)requireValue(this.hostCheckCurrent(d,Number(index),check),'verification_set_changed','原宿主检查来源、代码、工具、环境、参数或材料已变化，需要补验受影响检查。');
    requireValue(d.verificationSet?.length===d.workspaces.length&&d.workspaces.every((ws,i)=>workspaceSnapshot(ws.path).id===d.verificationSet[i]),'verification_set_changed','验证期间仓库内容变化，继续后重新验证全部仓库。');
  }
  resetVerification(id) {
    for(const artifact of this.artifacts(id).filter(a=>a.valid&&['verify','changes'].includes(a.stage)))this.db.update('artifact',artifact.id,artifact.revision,{valid:false});
    this.update(id,{verificationSet:null,repoIndex:0,stage:'verify'});
  }
  scopeRepositories(d,paths) {
    requireValue(Array.isArray(paths)&&paths.length>0&&paths.length<=20,'scope_missing','分析需要明确本次涉及的仓库，范围尚未采用。');
    const rows=paths.map(path=>{requireValue(typeof path==='string'&&path.length<=8192,'invalid_repository','分析返回的仓库路径无效。',400);const root=repository(this.config,d.project,resolve(d.directory,path));requireValue(within(d.directory,root),'invalid_repository','分析返回的仓库超出本次项目目录。',400);return root;});
    requireValue(new Set(rows).size===rows.length,'invalid_repository','分析返回的仓库重复。',400);return rows;
  }
  artifacts(id) { return this.db.all('artifact').filter(a => a.deliveryId === id); }
  async event(agent, event) {
    const member = this.db.session(event.sessionId); if (!member) return;
    const roomAttempt=this.db.get('attempt',member.attempt_id);if(roomAttempt&&this.roomRunner.owns(roomAttempt.deliveryId))return this.roomRunner.event(agent,event);
    await this.g.submissions.get(event.sessionId);
    if(await this.continuity.event(agent,event))return;
    let a = this.db.get('attempt', member.attempt_id); if (!a?.active || !this.supported(a.deliveryId) || a.backend !== agent.id || a.turnId !== event.runId) return;
    if(event.type==='requestResolved'){
      for(const [token,request]of this.requests)if(request.attemptId===a.id&&request.id===event.requestId)this.requests.delete(token);
      this.syncQuestions(a.deliveryId);return;
    }
    if (event.type === 'message') { requireValue(Buffer.byteLength(event.text) <= 1024 * 1024, 'output_limit', '阶段输出过大。'); this.db.update('attempt', a.id, a.revision, { output: event.text }); this.changed(a.deliveryId); return; }
    if (event.type === 'progress') { this.db.update('attempt', a.id, a.revision, { progress: String(event.text).slice(0, 1000) }); this.changed(a.deliveryId); return; }
    if (event.type !== 'completed') return;
    for(const [token,request]of this.requests)if(request.attemptId===a.id)this.requests.delete(token);
    this.syncQuestions(a.deliveryId);
    if(a.parentAttemptId){await this.reviews.complete(a,event);return;}
    await this.completeAttempt(a,event);
  }
  async completeAttempt(a,event){
    if(this.roomRunner.owns(a.deliveryId))return this.roomRunner.event(this.g.agents.get(a.backend),{...event,sessionId:a.sessionId,runId:a.turnId});
    if (!this.supported(a.deliveryId)) return;
    const pending=this.completions.get(a.id);if(pending)return pending;
    const completion=this.settleAttempt(a,event);this.completions.set(a.id,completion);
    try{return await completion;}finally{if(this.completions.get(a.id)===completion)this.completions.delete(a.id);}
  }
  async settleAttempt(a,event){
    const agent=this.g.agents.get(a.backend);
    if(a.continuationSourceId)return this.continuity.event(agent,{...event,type:'completed',sessionId:a.sessionId,runId:a.turnId});
    let scheduleNext=false;
    if(isNativeExecution(a)){try{await assertLoopxExecutionEnded(this,a);}catch(error){holdLoopxExecution(this,a,error);return;}}
    if(event.status==='unknown'){
      const error=event.error?this.g.agentError(event.error,agent.id):'原运行终态未确认，请先核实。';
      this.db.atomic(()=>{
        const current=this.db.get('attempt',a.id);
        if(current?.active)this.db.update('attempt',a.id,current.revision,{state:'unknown',active:true,error});
        this.update(a.deliveryId,{state:'unknown',activeAttemptId:a.id,nativeQuestion:null,error});
      });
      this.g.runs.finish(a.runId,'unknown');
      return;
    }
    try {
      if(event.status!=='completed'){
        this.db.atomic(()=>{const current=this.db.get('attempt',a.id);this.db.update('attempt',a.id,current.revision,{state:event.status,active:false,error:event.error?this.g.agentError(event.error,agent.id):'原运行已停止。'});this.update(a.deliveryId,{state:event.status==='interrupted'?'paused':'blocked',activeAttemptId:null,projectTicket:null,stopRequested:false,nativeQuestion:null,error:event.error?this.g.agentError(event.error,agent.id):'原运行已停止，可核对后继续。'});});
      } else {
        const result=parseStageResult(a.output);
        if(isNativeExecution(a)&&a.stage==='develop'&&result.verdict==='pass'&&!result.questions.length){
          await finishLoopxResult(this,a,result);
        }else{
        if((this.row(a.deliveryId).directoryMode||this.row(a.deliveryId).workflowContractVersion===2)&&a.stage==='verify')this.assertVerificationSet(this.row(a.deliveryId));
        if(a.codeSnapshot)requireValue(workspaceSnapshot(a.cwd).id===a.codeSnapshot,'snapshot_changed','审查期间代码变化，旧结论不再有效。');
        let selected,plan,acceptancePlan;
        if(this.row(a.deliveryId).workflowContractVersion===2&&a.stage==='develop'&&result.verdict==='pass'&&!result.questions.length)acceptancePlan=normalizeAcceptance(result.acceptance,a.cwd,this.row(a.deliveryId).executionProtocol,acceptanceProtocol(this.row(a.deliveryId)));
        if(this.row(a.deliveryId).directoryMode&&a.stage==='develop'&&result.verdict==='pass'&&!result.questions.length){this.validateCommands(result.checks);requireValue(typeof result.checkReason==='string'&&result.checkReason.trim(),'checks_missing','实现结果需要说明检查依据；无适用检查也须明确说明。');plan={commands:result.checks,reason:result.checkReason};}
        if(this.row(a.deliveryId).directoryMode&&a.stage==='analyze'&&result.verdict==='pass'&&!result.questions.length)selected=this.scopeRepositories(this.row(a.deliveryId),result.repositories);
        const outcome=this.db.atomic(()=>{
          const d=this.row(a.deliveryId);a=this.db.get('attempt',a.id);requireValue(a.active,'stale_action','原阶段已经处理。');
          this.db.create('artifact',{deliveryId:d.id,attemptId:a.id,stage:a.stage,repoIndex:a.repoIndex,snapshotId:a.snapshotId,codeSnapshot:a.codeSnapshot??null,...(a.reviewGroup?{acceptancePlanDigest:hash(d.acceptancePlans??{}),skillDigest:a.skill.digest}:{}),summary:result.summary,text:result.document,verdict:result.verdict,valid:d.snapshotId===a.snapshotId&&(a.materialDigest??null)===(d.materialDigest??null)});
          this.db.update('attempt',a.id,a.revision,{state:'completed',active:false});
          const ended={activeAttemptId:null,nativeQuestion:null};
          if(!this.validDeliveryResult(d,a)){if(d.activeAttemptId===a.id)this.update(d.id,{...ended,state:'blocked',projectTicket:null,error:'需求或阶段已变化，原结果仅作为历史保留。'});return;}
          if(a.stage==='develop'&&!result.questions.length&&result.verdict!=='pass'){this.update(d.id,{...ended,state:result.verdict==='blocked'?'blocked':'paused',projectTicket:null,questions:[],approvalReady:false,summary:result.summary,error:`执行未完成：${result.summary}`,stopRequested:false});return;}
          if(result.questions.length||result.verdict!=='pass'){this.update(d.id,{...ended,state:'needs_decision',projectTicket:null,questions:result.questions,approvalReady:false,summary:result.summary});return;}
          if(acceptancePlan)this.update(d.id,{acceptancePlans:{...(d.acceptancePlans??{}),[a.repoIndex]:acceptancePlan}});
          if(plan)this.update(d.id,{verificationPlans:{...(d.verificationPlans??{}),[a.repoIndex]:plan},verificationSet:null});
          if(selected){const all=[...(d.workspaces??[]),...(d.workspaceHistory??[])].filter(Boolean),workspaces=selected.map(root=>all.find(ws=>ws.root===root)??null);this.update(d.id,{...ended,repositories:selected,scopeSelected:true,workspaces,workspaceHistory:all.filter(ws=>!selected.includes(ws.root)),stage:'design',repoIndex:0,state:d.stopRequested||this.closed?'paused':'ready',summary:result.summary,stopRequested:false});scheduleNext=!d.stopRequested&&!this.closed;return;}
          if(a.repoIndex+1<d.repositories.length){this.update(d.id,{...ended,state:d.stopRequested||this.closed?'paused':'ready',repoIndex:a.repoIndex+1,summary:result.summary,stopRequested:false});scheduleNext=!d.stopRequested&&!this.closed;return;}
          const next={analyze:'design',design:'design',develop:'verify',verify:'release'}[a.stage];
          this.update(d.id,{...ended,stage:next,repoIndex:0,projectTicket:null,questions:[],summary:result.summary,approvalReady:a.stage==='design',state:a.stage==='design'?'needs_decision':a.stage==='verify'?'verified':d.stopRequested||this.closed?'paused':'ready',stopRequested:false});
          scheduleNext=['analyze','develop'].includes(a.stage)&&!d.stopRequested&&!this.closed;
          if (a.stage === 'design' || a.stage === 'verify') return d;
        });
        if (outcome) void this.memory.retainDeliveryOutcome(outcome.project, { deliveryId: outcome.id, title: outcome.title,
          stage: a.stage, summary: result.summary, decisions: outcome.decisions });
        }
      }
    }catch(error){
      if(isNativeExecution(a)){try{await assertLoopxExecutionEnded(this,a);}catch(closureError){holdLoopxExecution(this,a,closureError);return;}}
      if(error.code==='verification_set_changed')this.resetVerification(a.deliveryId);
      this.db.atomic(()=>{const current=this.db.get('attempt',a.id);if(current.active)this.db.update('attempt',a.id,current.revision,{active:false,state:'failed'});this.db.create('artifact',{deliveryId:a.deliveryId,attemptId:a.id,stage:a.stage,repoIndex:a.repoIndex,snapshotId:a.snapshotId,text:a.output||'未收到完整阶段输出。',summary:'阶段输出未通过核对',valid:false,verdict:'blocked'});this.update(a.deliveryId,{state:'blocked',activeAttemptId:null,projectTicket:null,nativeQuestion:null,error:this.g.safeError(error)});});
    }
    this.g.store.updateRun(a.runId,{executionEnded:true});this.g.runs.finish(a.runId,event.status);if(a.sessionId){this.g.forget(a.sessionId,a.turnId);this.g.store.finishTurn(a.sessionId,a.turnId);}
    if(a.sessionId)await this.g.continuityOwners.reconcileHistorical(a.sessionId);
    const currentDelivery=this.row(a.deliveryId);if(!this.closed&&!this.g.stopped&&!currentDelivery.sourceChanged&&!currentDelivery.stopRequested&&currentDelivery.state==='verified'&&currentDelivery.autoRelease?.enabled)this.track(this.autoRelease.run(a.deliveryId));
    if(scheduleNext&&!this.closed)try{await this.schedule(a.deliveryId);}catch(error){this.block(a.deliveryId,error);}
  }
  validDeliveryResult(d, a) { return d.activeAttemptId === a.id && d.snapshotId === a.snapshotId && (a.materialDigest??null)===(d.materialDigest??null) ; }
  block(id, error) { if(this.roomRunner.owns(id))return this.roomRunner.block(id,error); if (!this.supported(id)) return; const d = this.row(id), a = d.activeAttemptId && this.db.get('attempt', d.activeAttemptId); if(a?.active||error.code==='stale_action')return; if(d.state==='paused'&&!d.activeAttemptId)return; this.update(id, { state: 'blocked', error: this.g.safeError(error), errorCode:error.code??null, activeAttemptId: a?.active ? a.id : null, projectTicket: null }); }
  async failAttempt(id, error) {
    const roomAttempt=this.db.get('attempt',id);if(roomAttempt?.stage==='acceptance'&&roomAttempt.backend==='local'&&this.roomRunner.owns(roomAttempt.deliveryId))return this.acceptance.fail(id,error);if(roomAttempt&&this.roomRunner.owns(roomAttempt.deliveryId))return this.roomRunner.fail(id,error);
    let a = this.db.get('attempt', id); if (!a?.active || !this.supported(a.deliveryId)) return;
    if (error.submitted === false && !a.turnId && !error.nativeAccepted && !error.uncertain) a = this.db.update('attempt', id, a.revision, { submitted: false });
    if(error.nativeAccepted&&error.nativeSessionId===a.sessionId&&typeof error.nativeTurnId==='string'){this.g.store.updateRun(a.runId,{sessionId:a.sessionId,turnId:error.nativeTurnId});a=this.db.update('attempt',id,a.revision,{turnId:error.nativeTurnId,submitted:true});}
    if(a.parentAttemptId)return this.reviews.fail(id,error);
    if(a.stage==='acceptance')return this.acceptance.fail(id,error);
    if(isNativeExecution(a)&&a.sessionId&&a.turnId){try{await assertLoopxExecutionEnded(this,a);}catch(closureError){holdLoopxExecution(this,a,closureError);return;}}
    for(const [token,request]of this.requests)if(request.attemptId===id)this.requests.delete(token);
    const unknown = a.submitted || a.state === 'creating' || error.uncertain === true;
    this.db.update('attempt', id, a.revision, { state: unknown ? 'unknown' : error.status==='cancelled'?'cancelled':'failed', active: unknown, error: this.g.safeError(error) });
    if (!unknown) this.g.store.updateRun(a.runId, { executionEnded: true });
    this.g.runs.finish(a.runId, unknown ? 'unknown' : 'failed');
    this.update(a.deliveryId, { state: unknown ? 'unknown' : error.status==='cancelled'?'paused':'blocked', stopRequested:unknown?this.row(a.deliveryId).stopRequested:false, nativeQuestion:null, activeAttemptId: unknown ? id : null, projectTicket: unknown ? this.row(a.deliveryId).projectTicket : null, errorCode:error.code??null,error: this.g.safeError(error) });
  }
  async decide(id, input) {
    if(this.roomRunner.owns(id)){const d=this.roomRunner.row(id);if(d.approvalReady)return this.roomRunner.decide(id,input);requireValue(input.approveImplementation!==true&&input.reviseDesign!==true&&input.autoRelease===undefined,'execution_unavailable','此决定不能新增实现或发布权限。');this.roomRunner.inputs.post(id,{requestKey:input.requestKey,expectedRevision:input.expectedRevision,text:input.note,...(input.replyToMessageId?{replyToMessageId:input.replyToMessageId}:this.roomRunner.messages(id).filter(m=>m.classification==='needs_clarification'&&!m.resolvedBy).length===1?{replyToMessageId:this.roomRunner.messages(id).find(m=>m.classification==='needs_clarification'&&!m.resolvedBy).id}:{})});return this.view(id);}
    const d = this.row(id),repairable=d.stage==='acceptance'&&d.state==='blocked'&&d.acceptanceReleaseId&&['blocked',...(d.autoRelease?.mode==='test_pipeline'?['failed']:[])].includes(this.releases.row(d.acceptanceReleaseId).acceptanceState); requireValue(d.revision === input.expectedRevision && (d.state === 'needs_decision'||repairable) && !d.activeAttemptId, 'stale_action', '待决事项已变化。');this.guard(d);this.sourceIdentity(d);
    const result = this.db.operation(id + ':decide', input.requestKey, input, () => {
      const current = this.row(id); requireValue(current.revision === input.expectedRevision && !current.sourceChanged, 'stale_action', '需求或决定已变化。');
      requireValue(typeof input.note === 'string' && input.note.trim() && input.note.length <= 20000, 'answer_required', '请明确本次决定。', 400);
      const designReady=!!current.approvalReady&&current.stage==='design';
      if(designReady)requireValue((input.approveImplementation===true)!==(input.reviseDesign===true),'implementation_approval','请明确选择开始开发或修改方案。');
      const startDevelopment=designReady&&input.approveImplementation===true;
      const fixReview = ['verify','acceptance'].includes(current.stage) && current.decisions.some(decision=>decision.implementationAuthorized&&decision.snapshotId===current.snapshotId);
      const preserveTest=current.autoRelease?.enabled&&current.autoRelease.mode==='test_pipeline'&&!!current.autoRelease.authorization&&!designReady&&current.stage!=='acceptance';
      const pendingTest=current.autoRelease?.enabled&&current.autoRelease.mode==='test_pipeline'&&!current.autoRelease.authorization&&current.autoRelease.status==='awaiting_approval'&&!designReady&&['analyze','design'].includes(current.stage);
      if(preserveTest)this.autoRelease.test.guard(current,{allowStopped:true});
      const autoRelease=preserveTest||pendingTest?current.autoRelease:current.directoryMode?((startDevelopment||fixReview)?this.autoRelease.authorize(current,input.autoRelease===undefined?(current.autoRelease??{enabled:false,status:'off'}):autoReleaseIntent(input.autoRelease)):{...(current.autoRelease??{}),enabled:false,authorization:null,status:'off'}):current.autoRelease;
      const next = this.update(id, { ...(current.directoryMode||preserveTest||pendingTest?{autoRelease,verificationSet:null}:{}),...(fixReview&&current.stage==='acceptance'?{acceptanceReleaseId:null,workspaces:current.workspaces.map(ws=>({...ws,base:git(ws.path,['rev-parse','HEAD'])})),autoRelease:{enabled:false,status:'off'}}:{}),stage: startDevelopment || fixReview ? 'develop' : current.stage, repoIndex: 0, state: 'ready', summary:'决定已保存，正在核对来源版本并准备继续。',questions: [], decisions: [...current.decisions, { stage: current.stage, snapshotId: current.snapshotId, text: input.note, implementationAuthorized: startDevelopment, at: Date.now() }] });
      return { id: next.id };
    });
    if (!result.duplicate) {
      if (d.stage === 'design' && d.approvalReady && input.approveImplementation === true) {
        const next = this.row(id);
        void this.memory.retainDeliveryOutcome(next.project, { deliveryId: next.id, title: next.title,
          stage: next.stage, summary: input.note, decisions: next.decisions });
      }
      this.track(this.schedule(id).catch(e => this.block(id,e)));
    }
    return this.view(id);
  }
  async pause(id, expected) {
    if (this.room2.owns(id)) {
      requireValue(this.readable(id).revision === expected, 'stale_action', '房间状态已变化。');
      return this.room2.pause(id);
    }
    if(this.roomRunner.owns(id))return this.roomRunner.recovery.pause(id,expected);
    const d = this.row(id); requireValue(d.revision === expected, 'stale_action', '任务状态已变化。');
    if (!d.activeAttemptId) return this.update(id, { state: 'paused', stopRequested: false, projectTicket: null });
    const a = this.db.get('attempt', d.activeAttemptId); this.update(id, { stopRequested: true }); this.controllers.get(a.id)?.abort();this.continuity.cancelVerification(id);
    const continuation=this.continuity.pending(a);if(continuation){await this.continuity.pause(continuation.id);return this.view(id);}
    if(a.reviewGroup)return this.reviews.pause(a);
    if(a.stage==='acceptance'){this.acceptance.controllers.get(a.id)?.abort();if(this.g.store.runRecord(a.runId)?.state==='queued')this.g.runs.cancel(a.runId);return this.view(id);}
    if (a.state === 'queued') { this.g.runs.cancel(a.runId); return; }
    if (a.sessionId && a.turnId) await this.g.agents.get(a.backend).interrupt(a.sessionId, a.turnId);
    return this.view(id);
  }
  async cancel(id, expected) {
    if (this.room2.owns(id)) {
      requireValue(this.readable(id).revision === expected, 'stale_action', '房间状态已变化。');
      return this.room2.cancel(id);
    }
    const room = this.roomRunner.owns(id);
    const d = room ? this.roomRunner.row(id) : this.row(id);
    requireValue(d.revision === expected, 'stale_action', '任务状态已变化。');
    if (d.state === 'completed') throw new WorkbenchError('already_completed', '已完成的交付不能取消。');
    if (d.state === 'cancelled') return this.view(id);

    const releases = this.db.all('release').filter(r => r.deliveryId === id);
    if (releases.some(r => ['submitting', 'unknown', 'running', 'approval_required', 'finalizing', 'accepting'].includes(r.state))) {
      throw new WorkbenchError('release_busy', '存在尚未结束的外部发布或验收操作，请先核实后再取消。');
    }

    const attempts = this.db.all('attempt').filter(a => a.deliveryId === id && a.active);
    const interrupts = attempts.map(async a => {
      this.controllers.get(a.id)?.abort();
      this.acceptance.controllers.get(a.id)?.abort();
      if (a.sessionId && a.turnId) {
        try { await this.g.agents.get(a.backend).interrupt(a.sessionId, a.turnId); }
        catch { /* Native interruption is best effort. */ }
      }
    });
    this.db.atomic(() => {
      for (const a of attempts) this.db.update('attempt', a.id, a.revision, { active: false, state: 'cancelled' });
      for (const r of releases) {
        if (r.state === 'prepared') this.db.update('release', r.id, r.revision, { state: 'cancelled', error: '任务已取消。' });
      }
      if (room) {
        for (const task of this.roomRunner.tasks(id)) {
          if (!['accepted', 'completed', 'cancelled'].includes(task.state)) this.db.update('roomTask', task.id, task.revision, { state: 'cancelled', activeAttemptId: null });
        }
      }
      this.executionUpdate(id, { state: 'cancelled', active: false, activeAttemptId: null, projectTicket: null, stopRequested: false, nativeQuestion: null, error: null, errorCode: null, cancelledAt: Date.now() });
      // Fence every attempt before Runs can drain the queue.
      for (const a of attempts) {
        const run = this.g.store.runRecord(a.runId);
        if (!run || run.executionEnded) continue;
        this.g.store.updateRun(a.runId, { executionEnded: true });
        if (run.state === 'queued') this.g.runs.cancel(a.runId);
        else this.g.runs.finish(a.runId, 'cancelled');
      }
    });
    for (const [token, request] of this.requests) {
      if (this.db.get('attempt', request.attemptId)?.deliveryId === id) this.requests.delete(token);
    }
    await Promise.all(interrupts);
    return this.view(id);
  }
  async interaction(agent, request) {
    await this.g.submissions.get(request.sessionId);
    const member=this.db.session(request.sessionId),a=member&&this.db.get('attempt',member.attempt_id);
    if(!a?.active || !this.valid(a.id) || a.turnId!==request.runId || a.backend!==agent.id)return;
    if(this.roomRunner.owns(a.deliveryId)){await agent.respond(request.id,{decision:'deny'});return;}
    if(request.kind!=='question'){await agent.respond(request.id,{decision:'deny'});return;}
    const token=randomUUID();this.requests.set(token,{...request,attemptId:a.id,backend:agent.id});
    if(!this.row(a.deliveryId).nativeQuestion)this.update(a.deliveryId,{state:'waiting',nativeQuestion:{token,questions:request.questions}});
  }
  syncQuestions(id){
    for(const [token,r] of this.requests){const a=this.db.get('attempt',r.attemptId);if(!a?.active)this.requests.delete(token);}
    const d=this.row(id),next=[...this.requests.entries()].find(([,r])=>this.db.get('attempt',r.attemptId)?.deliveryId===id);
    if(next)this.update(id,{state:'waiting',nativeQuestion:{token:next[0],questions:next[1].questions}});
    else if(d.nativeQuestion)this.update(id,{nativeQuestion:null,...(d.activeAttemptId?{state:'running'}:{})});
  }
  async answerNative(id, expected, token, answers) {
    const d=this.row(id),request=this.requests.get(token),a=request&&this.db.get('attempt',request.attemptId);
    requireValue(d.revision===expected&&a?.active&&d.activeAttemptId===(a.parentAttemptId??a.id)&&a.turnId===request.runId,'stale_action','原问题或运行已变化。');
    requireValue(answers&&typeof answers==='object'&&!Array.isArray(answers)&&Object.keys(answers).length===request.questions.length&&request.questions.every(q=>Array.isArray(answers[q.id])&&answers[q.id].length&&answers[q.id].every(v=>typeof v==='string'&&v.length<=20000)),'invalid_answer','请回答每个问题。',400);
    this.requests.delete(token);
    try{await this.g.agents.get(a.backend).respond(request.id,{decision:'answer',answers});this.syncQuestions(id);}
    catch(error){if(this.row(id).nativeQuestion?.token===token)this.update(id,{nativeQuestion:null});await this.failAttempt(a.id,error);throw error;}
    return this.view(id);
  }
  async inspect(id) {
    if(this.roomRunner.owns(id))return this.roomRunner.recovery.inspect(id);
    const d = this.row(id), a = d.activeAttemptId && this.db.get('attempt', d.activeAttemptId);
    if (!a?.active) { await this.sourceCurrent(d); return this.view(id); }
    if(a.reviewGroup)return this.reviews.inspect(a);
    if(a.stage==='acceptance')return this.acceptance.inspect(a);
    return this.inspectAttempt(a);
  }
  async inspectAttempt(a){
    if(this.roomRunner.owns(a.deliveryId))return this.roomRunner.inspectAttempt(a);
    const id=a.deliveryId;
    const continuation=this.continuity.pending(a);if(continuation){await this.continuity.inspect(continuation.id);return this.view(id);}
    if(a.commandPid&&!a.commandEnded){
      let gone=false;try{process.kill(-a.commandPid,0);}catch(error){gone=error.code==='ESRCH';}
      requireValue(gone,'command_unknown','原检查命令的进程组仍存活或无法确认，不能释放或重复检查。');
      this.db.update('attempt',a.id,a.revision,{commandEnded:true,active:false,state:'interrupted'});this.g.store.updateRun(a.runId,{executionEnded:true});this.g.runs.finish(a.runId,'interrupted');this.update(id,{state:'paused',activeAttemptId:null,projectTicket:null,error:'已核实原检查进程组结束，原检查结果仍未确认；可明确重新检查。'});return this.view(id);
    }
    requireValue(a.sessionId, 'creation_unknown', '原生会话创建结果未确认，不能再次创建；请核实后端会话。');
    const agent = this.continuity.agentForSession(a.sessionId,a.backend);let thread = await agent.read(a.sessionId, true, true);
    if(thread.status?.type==='notLoaded'&&!isNativeExecution(a)){await agent.resume(a.sessionId);thread=await agent.read(a.sessionId,true,true);}
    if(isNativeExecution(a)&&a.state==='unknown'&&a.submitted&&!this.row(id).stopRequested&&thread.status?.type==='active'&&thread.turns?.[0]?.id===a.turnId&&thread.turns[0].status==='inProgress'){
      await agent.resume(a.sessionId,a.turnId);thread=await agent.read(a.sessionId,true,true);
      const current=this.db.get('attempt',a.id);
      if(current?.active&&current.state==='unknown'&&this.valid(a.id)&&!this.row(id).stopRequested&&thread.id===a.sessionId&&thread.cwd===a.cwd&&thread.status?.type==='active'&&thread.turns?.[0]?.id===a.turnId&&thread.turns[0].status==='inProgress'){
        this.db.atomic(()=>{this.confirmSessionCwd(a.id,a.sessionId,a.turnId,thread.cwd);this.db.update('attempt',a.id,this.db.get('attempt',a.id).revision,{state:'running',error:null});this.g.store.updateRun(a.runId,{state:'running',executionEnded:false,endedAt:null,expiresAt:null});this.update(id,{state:this.row(id).nativeQuestion?'waiting':'running',error:null,errorCode:null});});return this.view(id);
      }
    }
    const turn = thread.turns?.find(t => t.id === a.turnId);
    if (turn && finished.has(turn.status)) {
      const output = turn.items?.filter(i => i.type === 'agentMessage').at(-1)?.text;
      if (output) this.db.update('attempt', a.id, this.db.get('attempt', a.id).revision, { output });
      await this.event(agent, { type: 'completed', sessionId: a.sessionId, runId: a.turnId, status: turn.status, error: turn.error });
    } else if (!a.submitted && thread.status?.type === 'idle'&&a.parentAttemptId){await this.reviews.fail(a.id,Object.assign(new Error('原子审查未提交，已取消。'),{status:'cancelled'}));
    } else if (!a.submitted && thread.status?.type === 'idle') { this.db.update('attempt', a.id, a.revision, { active: false, state: 'cancelled' }); this.g.store.updateRun(a.runId, { executionEnded: true }); this.g.runs.finish(a.runId,'cancelled'); this.update(id,{state:'paused',activeAttemptId:null,projectTicket:null,error:null}); }
    return this.view(id);
  }
  async continue(id, expected) {
    if (this.room2.owns(id)) {
      requireValue(this.readable(id).revision === expected, 'stale_action', '房间状态已变化。');
      return this.room2.resume(id);
    }
    if(this.roomRunner.owns(id)){const d=this.roomRunner.row(id);requireValue(d.revision===expected,'stale_action','房间状态已变化。');if(d.stage==='acceptance'){await this.acceptance.retry(d);return this.view(id);}if(d.stage==='release'&&d.autoRelease?.enabled)return this.autoRelease.run(id,{explicit:true,expectedRevision:expected});return this.roomRunner.recovery.resume(id,expected);}
    const d = this.row(id); requireValue(d.revision === expected && !d.activeAttemptId && ['blocked','paused'].includes(d.state) && !d.sourceChanged, 'stale_action', '原任务尚未核实结束或已变化。');
    if(d.autoRelease?.enabled&&d.autoRelease.mode==='test_pipeline'&&d.stage==='release')return this.autoRelease.run(id,{explicit:true,expectedRevision:expected});
    if(d.stage==='acceptance'){await this.acceptance.retry(d);return this.view(id);}
    await this.sourceCurrent(d); requireValue(this.row(id).revision === expected, 'stale_action', '核实期间任务变化。');
    if(d.stage==='release'&&d.acceptedReceiptId){
      this.guard(this.row(id));this.releases.assertCode({...this.row(id),state:'verified'});
      this.update(id,{state:'verified',error:null,stopRequested:false});
      if(this.row(id).autoRelease?.enabled&&!this.closed&&!this.g.stopped)this.track(this.autoRelease.run(id));
      return this.view(id);
    }
    if(d.reviewResumeId){await this.reviews.resume(d);return this.view(id);}
    // Explicitly refreshed owner checks can be configured after a missing-checks failure.
    const project = this.project(d.project);
    this.update(id, { state: 'ready', error: null, stopRequested: false, verificationCommands: project.verificationCommands });
    this.track(this.schedule(id).catch(e=>this.block(id,e))); return this.view(id);
  }
  async upgradeWorkflow(id,expected){
    const d=this.row(id);requireValue(d.revision===expected&&d.workflowContractVersion!==2&&!d.activeAttemptId&&!d.sourceChanged&&!this.sourcePinBusy(id),'stale_action','旧任务仍在执行或有未知操作，不能切换验收合同。');
    requireValue(d.workspaces.length&&d.decisions.some(r=>r.implementationAuthorized&&r.snapshotId===d.snapshotId),'implementation_approval','请先确认本次实现方案。');
    await this.sourceCurrent(d);
    this.db.atomic(()=>{
      const current=this.row(id);this.guard(current);this.sourceIdentity(current);
      requireValue(current.revision===expected&&current.workflowContractVersion!==2&&!current.activeAttemptId&&!current.sourceChanged&&!this.sourcePinBusy(id),'stale_action','等待期间任务或外部操作已变化。');
      for(const a of this.artifacts(id).filter(a=>a.valid&&['verify','review-axis','acceptance'].includes(a.stage)))this.db.update('artifact',a.id,a.revision,{valid:false});
      this.update(id,{workflowContractVersion:2,workspaces:d.workspaces.map(ws=>({...ws,base:git(ws.path,['rev-parse','HEAD'])})),stage:'develop',state:'ready',repoIndex:0,verificationSet:null,acceptancePlans:{},acceptanceReleaseId:null,autoRelease:{enabled:false,status:'off'},summary:'保留原实现，补齐 test 验收脚本并重新审查；后续发布仍按准确目标授权。'});
    });this.track(this.schedule(id).catch(e=>this.block(id,e)));return this.view(id);
  }
  async reauthorizeSource(id,expected) {
    const d=this.executionRow(id);requireValue(d.revision===expected&&!d.activeAttemptId&&(!this.roomRunner.owns(id)||!this.roomRunner.active(id).length),'stale_action','先核实原运行结束，再恢复需求连接。');
    requireValue(!this.db.all('release').filter(r=>r.deliveryId===id).some(r=>['submitting','unknown','running','approval_required','deployed','verifying','finalizing','accepting'].includes(r.state)),'release_busy','原发布未结束或未核实，不能替换来源身份。');
    const old=this.db.get('snapshot',d.snapshotId),current=await this.sources.read(d.sourceId,old.objectId,old.type);
    requireValue(old.sourceIdentity&&old.sourceIdentity.provider===current.source.config.provider&&old.sourceIdentity.account===current.source.config.account&&current.sourceKey===d.sourceKey,'identity_changed','当前连接不是原来源身份，未将旧任务交给另一个账号。');
    const snapshot=this.db.snapshot(current.source,current.fact);
    this.db.atomic(()=>{requireValue(this.executionRow(id).revision===expected,'stale_action','核实期间交付变化。');const binding=this.g.store.sourceBinding(d.sourceId);requireValue(binding.authGeneration===current.source.authGeneration&&binding.bindingRevision===current.source.bindingRevision,'identity_changed','核实期间来源身份变化。');this.g.workitems.updateSource(d.sourceId,{authConflict:false});if(this.roomRunner.owns(id))this.roomRunner.inputs.fenceChange(id);for(const row of this.db.all('release').filter(r=>r.deliveryId===id&&r.state==='prepared'))this.db.update('release',row.id,row.revision,{state:'failed',error:'来源重新核实，旧预览已失效。'});this.executionUpdate(id,{...(d.directoryMode?{autoRelease:{enabled:false,status:'off'}}:{}),sourceBindingRevision:current.source.bindingRevision,authGeneration:current.source.authGeneration,sourceChanged:snapshot.id!==d.snapshotId,newSnapshotId:snapshot.id!==d.snapshotId?snapshot.id:null,state:['verified','completed','needs_decision'].includes(d.state)?d.state:'paused',error:null});});return this.view(id);
  }
  async refreshSource(id) { try { await this.sourceCurrent(this.executionRow(id),{allowPinned:false});const d=this.executionRow(id);if(d.sourceIssue||d.sourceChanged)this.executionUpdate(id,{sourceIssue:null,sourceChanged:false,newSnapshotId:null}); } catch (error) { if (!['source_changed','source_unstable'].includes(error.code)) throw error; } return this.view(id); }
  adopt(id, expected, snapshotId) {
    const d = this.executionRow(id); requireValue(d.revision === expected && (d.sourceChanged||this.pinnedSource(d)) && d.newSnapshotId === snapshotId && !d.activeAttemptId && (!this.roomRunner.owns(id)||!this.roomRunner.active(id).length), 'stale_action', '先确认原运行已结束，再采用新需求。');
    requireValue(!this.db.all('release').some(r=>r.deliveryId===id&&['submitting','unknown','running','approval_required','deployed','verifying','finalizing','accepting'].includes(r.state)), 'release_busy', '原发布仍在执行或结果未确认。');
    this.db.atomic(()=>{ if(this.roomRunner.owns(id)){requireValue(!this.db.all('roomIntegration').some(i=>i.deliveryId===id&&['applying','unknown'].includes(i.state)),'resource_busy','先核实原整合。');for(const task of this.roomRunner.tasks(id))this.db.update('roomTask',task.id,task.revision,{state:'cancelled'});this.executionUpdate(id,{roomEpoch:d.roomEpoch+1,planVersion:d.planVersion+1,implementationApproval:null,inputVersion:d.inputVersion+1,inputDigest:null,inputHeadId:null,roomAttention:null,roomNeedsCoordinate:true,roomChange:null});} for (const a of this.artifacts(id)) if (a.valid) this.db.update('artifact',a.id,a.revision,{valid:false}); this.archiveDecisions(d,'采用新需求前的历史决定');this.executionUpdate(id,{sourcePin:null,sourceIssue:null,snapshotId,title:this.db.get('snapshot',snapshotId).fact.title,sourceChanged:false,newSnapshotId:null,stage:'analyze',repoIndex:0,state:'ready',stopRequested:false,approvalReady:false,decisions:[],questions:[],execution:null,acceptedReceiptId:null,checkEvidence:{},verificationSet:null,acceptancePlans:{},acceptanceReleaseId:null,referenceDocuments:null,materialDigest:null,materialSnapshotId:null,...(d.directoryMode?{autoRelease:{enabled:false,status:'off'},scopeSelected:false,...(this.roomRunner.owns(id)?{repositories:[],workspaces:[]}: {})}: {})}); });
    this.track(this.schedule(id).catch(e=>this.block(id,e))); return this.view(id);
  }
  recover() {
    assertStateReadable(this.g.store.dir);
    this.roomRunner.recover();
    this.room2.recover();
    this.gitChanges.recover(); this.testMerge.recover(); this.releases.recover();
    for (const a of this.db.all('attempt')) {
      if(a.stage==='acceptance'&&a.backend==='local'&&this.roomRunner.owns(a.deliveryId)){if(a.active)this.acceptance.recover(a);else if(finished.has(a.state)&&this.g.store.runRecord(a.runId)?.executionEnded)this.g.runs.finish(a.runId,a.state);continue;}
      if (!this.supported(a.deliveryId)) continue;
      if(a.purpose==='continuity-checks'){this.continuity.recoverVerification(a);continue;}
      if(a.parentAttemptId)continue;
      if(this.continuity.pending(a))continue;
      if(a.stage==='acceptance'&&a.active){this.acceptance.recover(a);continue;}
      if(a.reviewGroup&&a.active){this.reviews.recover(a);continue;}
      if (!a.active) {
        const run=this.g.store.runRecord(a.runId);
        // The attempt's durable terminal receipt is authoritative even if the
        // process died before acknowledging it to Runs and releasing its slot.
        if(finished.has(a.state)&&run?.source==='workflow'&&run.attemptId===a.id&&run.workflowId===a.deliveryId&&(!run.executionEnded||this.g.runs.slots.has(run.id)||run.state==='unknown')){this.g.store.updateRun(run.id,{executionEnded:true});this.g.runs.finish(run.id,a.state);}
        continue;
      }
      const unknown=a.submitted||a.state==='creating'||!!a.commandPid&&!a.commandEnded;
      this.db.update('attempt',a.id,a.revision,{state:unknown?'unknown':'cancelled',active:unknown});
      if(!unknown){this.g.store.updateRun(a.runId,{executionEnded:true});this.g.runs.finish(a.runId,'cancelled');}
      this.update(a.deliveryId,{state:unknown?'unknown':'paused',activeAttemptId:unknown?a.id:null,error:'服务重启，原工作保留；先核实再继续。',projectTicket:unknown?this.row(a.deliveryId).projectTicket:null});
    }
    for(const d of this.db.all('delivery').filter(d=>this.supported(d.id)))if(d.active&&d.stage==='develop'&&d.state==='needs_decision'&&!d.questions?.length&&!d.approvalReady&&!d.nativeQuestion&&!d.activeAttemptId)this.update(d.id,{state:'paused',error:'原执行尚未完成且没有待决业务问题；已有工作保留，可继续原任务。'});
    for(const d of this.db.all('delivery').filter(d=>this.supported(d.id)))if(d.active&&d.state==='ready'&&!d.activeAttemptId)this.update(d.id,{state:'paused',error:'上次尚未启动下一阶段；已保存，请明确继续。'});
    for(const d of this.db.all('delivery').filter(d=>this.supported(d.id)||this.roomRunner.owns(d.id)))if(d.active&&d.state==='verified'&&d.autoRelease?.enabled&&d.autoRelease.authorization&&!d.activeAttemptId)this.autoRelease.patch(d.id,{status:'needs_inspection',error:'自动发布原操作在服务重启后需要核实，请明确继续原操作。'});
  }
  platformEvidence(item,run) {
    const footprint=run?.workflowWriteback,d=run?.workflowId&&this.db.get('delivery',run.workflowId);
    requireValue(item&&d&&d.state==='completed'&&!d.sourceChanged&&run.state==='completed'&&footprint?.itemId===item.id&&footprint.snapshotId===d.snapshotId,'evidence_missing','交付缺少完整发布与验收证据。');
    this.releases.assertCode(d);
    if(d.workflowContractVersion===2)this.acceptance.assertCompleted(d);
    const releases=this.releases.list(d.id).filter(r=>r.state==='verified');
    requireValue(hash(releases.map(r=>[r.id,r.revision,r.payloadHash]))===footprint.releaseHash,'stale_action','发布证据已变化，旧回写预览失效。');
    const source=this.g.store.sourceBinding(d.sourceId),snapshot=this.db.get('snapshot',d.snapshotId);
    requireValue(item.sourceId===d.sourceId&&item.objectId===snapshot.objectId&&item.type===snapshot.type&&source.bindingRevision===footprint.bindingRevision&&source.authGeneration===footprint.authGeneration,'identity_changed','来源或交付身份已变化。');
    const attempt={sourceRevision:footprint.sourceRevision,bindingRevision:footprint.bindingRevision,policyRevision:footprint.policyRevision,authGeneration:footprint.authGeneration};
    return {item,attempt,run:{...run,snapshotId:footprint.codeSnapshot,result:footprint.result},resultHash:hash(footprint)};
  }
  async writebackContext(id) {
    const d=this.row(id);requireValue(d.state==='completed','not_completed','请先完成目标环境发布与验收。');await this.sourceCurrent(d,{allowPinned:false});this.releases.assertCode(d);
    const snapshot=this.db.get('snapshot',d.snapshotId),{source,fact}=await this.sources.read(d.sourceId,snapshot.objectId,snapshot.type);
    requireValue(source.config.provider!=='meegle'||hash(requirementContent(snapshot.fact))===hash(requirementContent(fact)),'source_changed','需求内容已变化，不能把旧交付结果回写到新版需求。');
    requireValue(source.config.enabled&&!source.config.operatorPaused,'source_paused','平台回写要求该来源已启用且未暂停。');
    if(d.workflowContractVersion===2)this.acceptance.assertCompleted(d);
    const {item,revision}=this.g.workitems.captureWorkflowFact(source,fact);
    const attempt=this.db.all('attempt').filter(a=>a.deliveryId===id&&a.snapshotId===d.snapshotId&&(a.materialDigest??null)===(d.materialDigest??null)&&a.state==='completed'&&!a.parentAttemptId&&(d.workflowContractVersion===2?a.stage==='acceptance':d.acceptedReceiptId?a.stage==='develop'&&isNativeExecution(a)&&a.acceptedReceiptId===d.acceptedReceiptId:a.stage==='verify')).at(-1);
    requireValue(attempt,'evidence_missing','缺少对应的验证运行。');
    const releases=this.releases.list(id).filter(r=>r.state==='verified'),footprint={itemId:item.id,sourceRevision:revision.id,snapshotId:d.snapshotId,releaseHash:hash(releases.map(r=>[r.id,r.revision,r.payloadHash])),bindingRevision:source.bindingRevision,policyRevision:source.policyRevision,authGeneration:source.authGeneration,codeSnapshot:hash(d.workspaces.map(ws=>workspaceSnapshot(ws.path).id)),result:{summary:d.summary,releases:releases.map(r=>({id:r.id,steps:r.steps.map(step=>({target:step.target,commit:step.commit,verifiedAt:step.verifiedAt}))}))}};
    this.g.store.updateRun(attempt.runId,{workflowWriteback:footprint});
    return {itemId:item.id,runId:attempt.runId,options:await this.g.workitems.actionOptions(item.id,attempt.runId)};
  }
  async previewWriteback(id,specs){const c=await this.writebackContext(id);const draft=await this.g.workitems.previewAction(c.itemId,c.runId,specs);return {...draft,actions:draft.actionIds.map(key=>this.g.store.externalAction(key))};}
  view(id) {
    const d = this.readable(id);
    if (canExecute(d) && d.executionMode === 'room/v2') return this.room2.view(id);
    if(canExecute(d)&&d.executionMode==='room/v1') {
      const room = this.roomRunner.view(id);
      if (!['completed', 'cancelled'].includes(d.state)) room.availableActions.push({ id: 'cancel', label: '取消任务', expectedRevision: d.revision });
      return room;
    }
    if (!canExecute(d) || d.executionMode==='room/v1') {
      const source=this.db.get('snapshot',d.snapshotId),message=d.executionMode==='room/v1'?'小黑屋公开操作尚未启用。':compatibilityError().message;
      return {...d,readOnly:true,compatibilityError:message,permissionNote:message,availableActions:[],canKeepSource:false,canChangeTestBranch:false,sessions:[],
        ...presentation(d),requirement:{title:source?.fact?.title??d.title,body:source?.fact?.body??'',requirementContext:source?.fact?.requirementContext??null,version:source?.platformVersion??null},
        artifacts:this.artifacts(id),releases:this.db.all('release').filter(r=>r.deliveryId===id)};
    }
    const attempt = d.activeAttemptId && this.db.get('attempt',d.activeAttemptId), source=this.db.get('snapshot',d.snapshotId);
    const starting=this.isStarting(d,attempt),displayedState=starting?'ready':d.state;
    const queueOwner=displayedState==='queued'&&this.g.runs.projectOwner({source:'workflow',workflowId:d.id,project:d.project});
    const queueReason=displayedState==='queued'?(queueOwner&&queueOwner.ownerId!==d.id?'等待冲突工作区的任务结束或完成核实':'正在排队，等待其他任务结束后自动开始'):null;
    const actions=[];
    if(d.nativeQuestion&&this.requests.has(d.nativeQuestion.token))actions.push({id:'answer_native',label:'回答当前问题'});
    else if(d.activeAttemptId)actions.push({id:d.state==='unknown'?'inspect':'pause',label:d.state==='unknown'?'核实原运行':'暂停任务'});
    else if(this.g.store.sourceBinding(d.sourceId)?.authGeneration!==d.authGeneration||this.g.store.sourceBinding(d.sourceId)?.bindingRevision!==d.sourceBindingRevision)actions.push({id:'reauthorize_source',label:'核实原需求连接'});
    else if(d.sourceChanged)actions.push({id:'adopt',label:'核对并采用新需求'});
    else if(d.state==='needs_decision')actions.push({id:'decide',label:d.approvalReady?'确认范围并开始开发':'补充决定并继续'});
    else if(d.state==='blocked'&&d.stage==='acceptance'&&d.acceptanceReleaseId&&['blocked',...(d.autoRelease?.mode==='test_pipeline'?['failed']:[])].includes(this.releases.row(d.acceptanceReleaseId).acceptanceState))actions.push({id:'decide',label:'补齐验收条件并修复'});
    else if(['blocked','paused'].includes(d.state))actions.push({id:'continue',label:'继续原任务'});
    else if(['verified','published'].includes(d.state))actions.push({id:'prepare_release',label:d.state==='published'?'查看发布结果':d.autoRelease?.enabled?'查看自动发布进度':'准备发布'});
    if(d.workflowContractVersion!==2&&!d.activeAttemptId&&!d.sourceChanged&&!this.sourcePinBusy(id)&&d.workspaces.length&&d.decisions.some(r=>r.implementationAuthorized&&r.snapshotId===d.snapshotId))actions.push({id:'upgrade_workflow',label:'补齐 test 业务验证'});
    if (!['completed', 'cancelled'].includes(d.state)) actions.push({ id: 'cancel', label: '取消任务' });
    const uniqueSessions=new Map();for(const a of this.db.all('attempt').filter(a=>a.deliveryId===id&&a.sessionId)){uniqueSessions.delete(a.sessionId);uniqueSessions.set(a.sessionId,{id:a.id,sessionId:a.sessionId,backend:a.backend,axis:a.axis,role:a.parentAttemptId?'reviewer':'main',stage:a.stage,repoIndex:a.repoIndex,state:a.state});}const sessions=[...uniqueSessions.values()];
    const incoming=d.newSnapshotId&&this.db.get('snapshot',d.newSnapshotId);
    const acceptanceEvidence=this.db.all('attempt').filter(a=>a.deliveryId===id&&a.stage==='acceptance').map(a=>({id:a.id,state:a.state,error:a.error,targets:a.targets,evidence:this.acceptance.evidence(a)}));
    const displayedStage=d.stage==='develop'&&attempt?.active&&isNativeExecution(attempt)&&d.execution?.phase==='verify'?'verify':d.stage;
    return {...d,canChangeTestBranch:this.autoRelease.test.canChangeBranch(d),state:displayedState,stage:displayedStage,acceptanceEvidence,sourcePinned:this.pinnedSource(d),canKeepSource:!!d.sourceIssue&&!this.pinnedSource(d)&&!d.activeAttemptId&&!this.sourcePinBusy(id)&&this.g.store.sourceBinding(d.sourceId)?.authGeneration===d.authGeneration&&this.g.store.sourceBinding(d.sourceId)?.bindingRevision===d.sourceBindingRevision,notifyFeishu:this.notificationsEnabled(d),queueReason,sessions,incomingRequirement:incoming?{title:incoming.fact.title,body:incoming.fact.body,requirementContext:incoming.fact.requirementContext??null,version:incoming.platformVersion,id:incoming.id}:null,...presentation(d,displayedStage),requirement:{title:source.fact.title,body:source.fact.body,requirementContext:source.fact.requirementContext??null,version:source.platformVersion},attempt:attempt?{id:attempt.id,sessionId:attempt.sessionId??null,backend:attempt.backend,state:starting&&attempt.state==='queued'?'preparing':attempt.state,progress:attempt.progress,error:attempt.error}:null,artifacts:this.artifacts(id),releases:this.db.all('release').filter(r=>r.deliveryId===id),availableActions:actions.map(a=>({...a,expectedRevision:d.revision})),permissionNote:'test 业务验证允许隔离造数和接口调用，数据保留、不自动清理。开发 Agent 沿用本机 write 权限；独立工作区不等于 OS 隔离。工作台管理的 Git、部署和平台回写另行确认。'};
  }
  async sessionDetails(id) {
    const sessions=this.view(id).sessions;
    return {sessions:await Promise.all(sessions.map(async session=>{
      try {
        const thread=await this.continuity.agentForSession(session.sessionId,session.backend).read(session.sessionId,false);
        requireValue(thread.id===session.sessionId,'session_mismatch','会话信息不匹配。');
        return {...session,model:typeof thread.model==='string'?thread.model:null,reasoningEffort:typeof thread.reasoningEffort==='string'?thread.reasoningEffort:null,metadataState:'available'};
      } catch { return {...session,model:null,reasoningEffort:null,metadataState:'unavailable'}; }
    }))};
  }
  list() { return this.db.all('delivery').reverse().map(d=>({id:d.id,title:d.title,project:d.project,stage:d.stage,...presentation(d),state:this.isStarting(d)?'ready':d.state,summary:d.summary,error:d.error,revision:d.revision,sourceChanged:d.sourceChanged,...(d.executionMode?{executionMode:d.executionMode}:{}),...(d.roomId?{roomId:d.roomId}:{}),...(d.requirementRef?{requirementRef:d.requirementRef}:{}),...(!canExecute(d)?{readOnly:true,executionMode:d.executionMode,compatibilityError:compatibilityError().message}:{})})); }
}
