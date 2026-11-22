import { evolutionSettings, policyDigest, fingerprint, grantEvolutionWorkspace } from './evolution-policy.mjs';
import { createEvolutionWorkspace, validateEvolutionWorkspace, assertEvolutionVersion, evolutionChanges, assertInstallationCoverage, commitEvolution, artifactManifest, assertInstalledBaseline, createEvolutionBuild, validateEvolutionBuild, evolutionGit, assertCanonicalSource } from './evolution-repository.mjs';
import { evolutionWorkspaces, evolutionBuilds, evolutionReleases, installerAlive, releasePaths, releaseObservation, launchEvolutionInstaller, inspectEvolutionInstallation, readReleaseJson, writeReleaseJson } from './evolution-release.mjs';
import { runEvolutionCommand } from './evolution-command.mjs';
import { discoveryPrompt, parseEvolutionDiscovery, evolutionPlan } from './evolution-prompts.mjs';
import { workspaceSnapshot } from './workspace.mjs';
import { DeliveryEvolutionTools } from './delivery-evolution-tools.mjs';
import { DeliveryEvolutionPublication } from './delivery-evolution-publication.mjs';
import { isPrivateTarget } from './target.mjs';
import { loadConfig } from './config.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { usageText } from './usage.ts';
import { ExecutionOwnership, installationKeys, installationOverlap } from '../packages/god-core/ownership.mjs';

const activeInstallation = row => ['installing','unknown'].includes(row.state) && !!row.requestPath;
const installationWrite = {deliveryFindings:true};

const terminal = new Set(['installed', 'skipped', 'blocked', 'failed']);
const active = new Set(['discovering', 'executing', 'verifying', 'reviewing', 'preparing', 'held', 'install_pending', 'installing', 'unknown']);
export class Evolution {
  constructor({ gateway, launchInstaller = launchEvolutionInstaller }) {
    this.g = gateway; this.store = gateway.store; this.settings = evolutionSettings(gateway.config); this.digest = policyDigest(gateway.config);
    this.launchInstaller = launchInstaller; this.operations = new Set(); this.closed = false;
    this.controller = new AbortController(); this.tools = new DeliveryEvolutionTools(gateway);
    this.ownership = new ExecutionOwnership(this.store);
    this.publication = new DeliveryEvolutionPublication(this);
    this.g.runs.setInstallationMaintenance?.(() => this.installationMaintenance());
    for (const row of this.records()) if (row.workspace) {
      try { this.register(row); } catch (error) { if (!terminal.has(row.state)) this.change(row.id, { state: 'unknown', error: this.g.safeError(error) }); }
    }
    this.syncMaintenance();
  }
  records() { return this.store.evolutionRecords().filter(row => row.id !== 'control'); }
  versions() { return Object.fromEntries(['god', 'loopx', 'flux'].map(kind => [kind, this.records().filter(row => row.kind === kind && row.state === 'installed').at(-1)?.commit]).filter(([, commit]) => commit)); }
  row(id) { const row = this.store.evolution(id); if (!row || row.id === 'control') throw new Error('自迭代记录不存在。'); return row; }
  change(id, patch) { const row = this.row(id); return this.store.saveEvolution({ ...row, ...patch, updatedAt: Date.now() }, row.revision); }
  control() { return this.g.config.stateDir ? readReleaseJson(join(evolutionReleases(this.g.config), 'control.json')) ?? { paused: false } : { paused: false }; }
  paused() { return this.control().paused; }
  hold(id, next) { if (!this.paused()) return false; this.change(id, { state: 'held', next }); return true; }
  track(work) { this.operations.add(work); void work.finally(() => this.operations.delete(work)).catch(() => {}); return work; }
  async idle() { while (this.operations.size) await Promise.allSettled([...this.operations]); }
  assertPolicy(row) {
    const config = this.g.config.configPath ? loadConfig(this.g.config.configPath, {}, false) : this.g.config;
    if (!this.settings.enabled || !evolutionSettings(config).enabled || policyDigest(config) !== (row?.digest ?? this.digest) || this.closed || this.g.stopped) throw new Error('自迭代配置、授权或服务状态已变化。');
    if (row?.workspace) assertCanonicalSource(this.settings.targets[row.kind], row.sourceHead);
  }
  assertStage(id) { this.assertPolicy(this.row(id)); if (this.paused()) throw new Error('自迭代已暂停，未提交下一阶段。'); }
  register(row) {
    const recipe = this.settings.targets[row.kind];
    if (!recipe || recipe.project !== row.project) throw new Error('自迭代目标已变化。');
    validateEvolutionWorkspace(recipe, evolutionWorkspaces(this.g.config), row);
    grantEvolutionWorkspace(this.g.config, row.id, row.workspace);
    return row.workspace;
  }
  workspace(id) { const row = this.row(id); return row.workspace ? this.register(row) : this.g.project(row.project); }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.track(this.tick()).catch(error => this.g.diagnostic('evolution.tick_failed', {}, error)); }, 5000); this.timer.unref();
    this.track(this.tick()).catch(error => this.g.diagnostic('evolution.tick_failed', {}, error));
  }
  close() { this.closed = true; clearInterval(this.timer); this.controller.abort(); }
  recover() {
    for (const row of this.records()) {
      if (['executing', 'verifying', 'reviewing', 'preparing', 'discovering'].includes(row.state)) this.change(row.id, { state: 'unknown', error: '网关重启，原运行结果未确认；未重发。' });
    }
    this.syncMaintenance();
  }
  installationMaintenance() {
    return this.records().some(row => row.kind==='god' && activeInstallation(row) && !row.maintenanceReleased) ||
      this.ownership.installations().some(row => row.owner_kind==='tool-installation');
  }
  syncMaintenance() {
    if(!this.g.runs.setInstallationMaintenance)this.g.runs.maintenance = this.installationMaintenance();
  }
  // Older rows did not carry a lease. Reserve their configured destinations (or
  // conservatively any destination if the old operation cannot be identified).
  legacyInstallationBasis() {
    return this.records().filter(activeInstallation).map(row=>{
      let keys;
      try {
        const files=this.settings.targets[row.kind]?.files;
        keys=row.installationLeases?.map(lease=>lease.key)??(row.digest===this.digest&&files?installationKeys(files.map(unit=>unit.to)):null);
      }catch{keys=null;}
      return {id:row.id,revision:row.revision,keys};
    });
  }
  legacyInstallationClear(keys,basis) {
    const live=this.records().filter(activeInstallation);
    return live.length===basis.length && live.every((row,i)=>row.id===basis[i].id && row.revision===basis[i].revision &&
      basis[i].keys && !basis[i].keys.some(a=>keys.some(b=>installationOverlap(a,b))));
  }
  installationIdle() {
    return !this.g.runs.queue.length && !this.store.runRecords().some(run=>!run.executionEnded&&['starting','running','waiting','unknown'].includes(run.state));
  }
  async observe(record) {
    if (!this.settings.enabled || this.paused() || !record || record.source !== 'chat' || record.purpose || !record.inputIds?.length || record.state !== 'completed') return;
    const inputs = record.inputIds.map(id => this.store.input(id));
    if (inputs.some(input => !input || input.senderId !== this.g.config.ownerOpenId || input.mode !== 'write' || !input.payload || input.expiresAt <= Date.now())) return;
    this.assertPolicy();
    const id = fingerprint('discovery:' + record.id);
    if (this.store.evolution(id) || this.records().filter(row => !terminal.has(row.state)).length >= this.settings.maxPending) return;
    if (this.records().some(row => row.type === 'discovery' && Date.now() - row.createdAt < this.settings.cooldownMs)) return;
    const result = this.store.deliveries(record.id).filter(item => item.kind === 'text' && typeof item.payload === 'string').map(item => item.payload).join('\n');
    const source = { id, type: 'discovery', state: 'queued', sourceRunId: record.id, project: record.project, input: this.g.safeError(inputs.map(input => input.payload.text).join('\n')),
      result: this.g.safeError(result), taskStartedAt: record.startedAt, knownVersionSnapshot: record.installedToolVersions !== undefined, availableVersions: record.installedToolVersions ?? {}, digest: this.digest, createdAt: Date.now() };
    this.store.saveEvolution(source); await this.tick();
  }
  enqueue(value, source) {
    this.assertPolicy();
    if (!Object.hasOwn(this.settings.targets, value.target)) throw new Error('未配置该自迭代目标。');
    const recipe = this.settings.targets[value.target];
    const relevant = this.records().filter(row => row.type === 'candidate' && row.kind === value.target && row.digest === this.digest);
    const history = relevant.filter(row => row.state === 'installed'), installed = history.at(-1);
    let sourceHead = null; try { sourceHead = evolutionGit(recipe.root, ['rev-parse', 'HEAD']); } catch { /* The queued task will report the missing baseline. */ }
    const id = fingerprint({ target: value.target, key: value.key, digest: this.digest, installedCommit: installed?.commit ?? null, sourceHead });
    const old = relevant.find(row => row.key === value.key && (active.has(row.state) || row.state === 'queued')) ?? this.store.evolution(id);
    if (old) { this.change(old.id, { evidence: [...new Set([...(old.evidence ?? []), value.evidence])].slice(-10) }); return old; }
    if (this.records().filter(row => !terminal.has(row.state)).length >= this.settings.maxPending) throw new Error('自迭代队列已满。');
    return this.store.saveEvolution({ id, type: 'candidate', kind: value.target, project: recipe.project, key: value.key, title: value.title, requirement: value.requirement,
      evidence: [value.evidence], sourceRunId: source?.sourceRunId ?? null, digest: this.digest, state: 'queued', createdAt: Date.now() });
  }
  createCollaboration(row, discovery = false) {
    const target = this.store.target(this.g.config.ownerOpenId), id = 'evolution-' + row.id;
    this.store.createCollaboration({ id, evolutionId: row.id, project: row.project, scope: { type: 'private', target }, target, state: 'waiting_project',
      requirement: discovery ? '根据本人真实任务寻找有证据的工具改进。' : row.requirement, requirementRevision: 1, approvedRevision: 1,
      executor: this.settings.executor, reviewer: this.settings.reviewer, generation: 0, repairCount: 0, cursor: 0, transcript: [],
      workspacePaths:[this.workspace(row.id)], projectTicket: discovery ? null : this.store.collaborationTicket(), plan: discovery ? '' : evolutionPlan(row), createdAt: Date.now() });
    this.change(row.id, { collaborationId: id, state: discovery ? 'discovering' : 'executing', phaseAt: Date.now() });
    return id;
  }
  async startCandidate(row) {
    this.assertPolicy(row);
    const previous = this.records().filter(item => item.kind === row.kind && item.state === 'installed').at(-1);
    row = this.change(row.id, createEvolutionWorkspace(this.settings.targets[row.kind].root, evolutionWorkspaces(this.g.config), row.id, previous));
    this.register(row);
    const initial = workspaceSnapshot(row.workspace);
    const id = this.createCollaboration(row);
    row = this.row(row.id);
    await this.localChecks(row, this.settings.targets[row.kind].setup, 'setup');
    assertEvolutionVersion(row.workspace, row.base, initial.id);
    this.assertPolicy(row); this.g.collaborations.execute(id);
  }
  async tick() {
    if (this.ticking || this.closed || this.g.stopped) return;
    this.ticking = true;
    try {
      await this.pollInstallations();
      await this.publication.tick();
      if (!this.settings.enabled || this.paused()) return;
      const held = this.records().find(row => row.state === 'held');
      if (held) {
        try {
          this.assertPolicy(held);
          if (held.next === 'verify') await this.executed(held.id);
          else if (held.next === 'prepare') await this.prepare(held);
          else if (held.next === 'commit') await this.reviewed(held.id, this.store.collaboration(held.collaborationId).review);
          else if (held.next === 'execute') { this.change(held.id, { state: 'executing', phaseAt: Date.now() }); this.g.collaborations.execute(held.collaborationId); }
        } catch (error) { await this.fail(held.id, error); }
        return;
      }
      for (const row of this.records().filter(row => ['executing', 'reviewing', 'discovering'].includes(row.state))) {
        const collab = this.store.collaboration(row.collaborationId);
        if (collab?.state === 'unknown' || collab?.state === 'paused') this.change(row.id, { state: collab.state === 'unknown' ? 'unknown' : 'blocked', error: collab.error });
        else if (Date.now() - row.phaseAt > this.settings.timeoutMs) { await this.g.collaborations.pause(row.collaborationId, '自迭代阶段达到时间预算。'); this.change(row.id, { state: 'unknown', error: '阶段超时，等待原运行结束确认。' }); }
      }
      if (this.records().some(row => active.has(row.state))) {
        for (const row of this.records().filter(row => row.state === 'install_pending')) { try { await this.install(row); } catch (error) { await this.fail(row.id, error); } }
        return;
      }
      const row = this.records().find(row => row.state === 'queued');
      if (!row) return;
      try {
        this.assertPolicy(row);
        if (row.type === 'discovery') {
          const id = this.createCollaboration(row, true);
          this.g.collaborations.stage(id, { backend: this.settings.executor, role: 'discuss', kind: 'evolution-discover', label: '复盘', prompt: discoveryPrompt(row, this.settings.targets, this.versions()) });
        } else await this.startCandidate(row);
      } catch (error) { await this.fail(row.id, error); }
    } finally { this.ticking = false; }
  }
  async discovered(id, result) {
    const row = this.row(id); this.assertPolicy(row);
    const candidates = parseEvolutionDiscovery(result, row, this.settings.targets);
    this.change(id, { state: 'skipped', input: null, result: null });
    for (const value of candidates) this.enqueue(value, row);
    this.g.collaborations.change(row.collaborationId, { state: 'completed', projectTicket: null, activeRunId: null });
    queueMicrotask(() => { this.track(this.tick()).catch(error => this.g.diagnostic('evolution.tick_failed', {}, error)); });
  }
  async localChecks(row, commands, stage, cwd = row.workspace) {
    if (!commands.length) return [];
    const collaboration = this.store.collaboration(row.collaborationId);
    const run = this.g.runs.create({ source: 'collaboration', collaborationId: collaboration.id, project: row.project, backend: 'local', target: collaboration.target, stage,
      access: 'write', protected: true, executionEnded: false });
    const evidence = [];
    const job = this.g.runs.schedule(run, async () => {
      const deadline = Date.now() + this.settings.timeoutMs;
      this.store.updateRun(run.id, { localAdmission: true, localPids: [] });
      try {
        for (const argv of commands) {
          this.assertPolicy(row);
          if (this.paused()) throw new Error('自迭代已暂停后续检查。');
          if (Date.now() >= deadline) throw new Error('本阶段检查总时限已用尽。');
          this.workspace(row.id);
          if (cwd !== row.workspace) validateEvolutionBuild(this.settings.targets[row.kind], evolutionBuilds(this.g.config), row);
          evidence.push(await runEvolutionCommand(argv, { cwd, values: { workspace: cwd, commit: row.commit ?? row.base, project: this.settings.targets[row.kind].root, release: releasePaths(this.g.config, row.id).dir }, timeoutMs: Math.min(this.settings.commandTimeoutMs, deadline - Date.now()), signal: this.controller.signal,
            onSpawn: pid => this.store.updateRun(run.id, { localPids: [...(this.store.runRecord(run.id).localPids ?? []), pid] }) }));
        }
        this.store.updateRun(run.id, { executionEnded: true, evidence }); this.g.runs.finish(run.id, 'completed'); return evidence;
      } catch (error) { this.store.updateRun(run.id, { executionEnded: !error.uncertain, evidence: [...evidence, ...(error.evidence ? [error.evidence] : [])] }); this.g.runs.finish(run.id, error.uncertain ? 'unknown' : 'failed'); throw error; }
    }, () => !this.closed && !this.paused());
    return job.done;
  }
  async executed(id) {
    let row = this.row(id); this.assertPolicy(row);
    if (this.hold(id, 'verify')) return;
    this.change(id, { state: 'verifying', phaseAt: Date.now() });
    const before = workspaceSnapshot(this.workspace(id));
    try {
      const checks = await this.localChecks(row, this.settings.targets[row.kind].verify, 'verify');
      assertEvolutionVersion(row.workspace, row.base, before.id);
      assertInstallationCoverage(this.settings.targets[row.kind], evolutionChanges(row.workspace, row.base));
      if (this.hold(id, 'verify')) return;
      row = this.change(id, { state: 'reviewing', checks, phaseAt: Date.now() });
      this.g.collaborations.change(row.collaborationId, { frameworkVerification: checks });
      this.g.collaborations.review(row.collaborationId);
    } catch (error) {
      if (!this.closed && this.hold(id, 'verify')) return;
      const collab = this.store.collaboration(row.collaborationId);
      if (!this.closed && !this.paused() && !error.uncertain && error.evidence?.code && collab.repairCount < 3) {
        this.g.collaborations.change(collab.id, { repairCount: collab.repairCount + 1, executionFeedback: this.g.safeError(error) });
        this.change(id, { state: 'executing', phaseAt: Date.now() }); this.g.collaborations.execute(collab.id);
      } else await this.fail(id, error);
    }
  }
  async reviewed(id, review) {
    let row = this.row(id);
    this.assertPolicy(row);
    if (this.hold(id, review.verdict === 'pass' ? 'commit' : 'execute')) return false;
    if (review.verdict !== 'pass') { this.change(id, { state: review.verdict === 'changes' ? 'executing' : 'blocked', phaseAt: Date.now() }); return; }
    try {
      this.assertPolicy(row);
      this.register(row);
      const collab = this.store.collaboration(row.collaborationId), recipe = this.settings.targets[row.kind];
      assertInstallationCoverage(recipe, evolutionChanges(row.workspace, row.base));
      const commit = commitEvolution(row.workspace, row.base, collab.reviewSnapshot.id, row.title, row.commitChecks);
      row = this.change(id, { commit, snapshotId: collab.reviewSnapshot.id, state: 'preparing', phaseAt: Date.now() });
      await this.prepare(row);
    } catch (error) { await this.fail(id, error); }
  }
  async prepare(row) {
    if (this.hold(row.id, 'prepare')) return;
    try {
      assertEvolutionVersion(row.workspace, row.commit, row.snapshotId);
      const recipe = this.settings.targets[row.kind];
      row = this.change(row.id, createEvolutionBuild(recipe.root, evolutionBuilds(this.g.config), row.id, row.commit));
      const setup = await this.localChecks(row, recipe.setup, 'build-setup', row.buildWorkspace);
      const verified = await this.localChecks(row, recipe.verify, 'build-verify', row.buildWorkspace);
      const prepared = await this.localChecks(row, recipe.prepare, 'prepare', row.buildWorkspace);
      validateEvolutionBuild(recipe, evolutionBuilds(this.g.config), row); this.assertPolicy(row);
      if (this.hold(row.id, 'prepare')) return;
      const previous = this.records().filter(item => item.kind === row.kind && item.state === 'installed').at(-1);
      const expectedInstalled = assertInstalledBaseline(row.workspace, row.base, recipe, previous?.manifest);
      this.change(row.id, { manifest: artifactManifest(row.buildWorkspace, recipe), expectedInstalled, prepared, buildChecks: [...setup, ...verified], state: 'install_pending', phaseAt: Date.now() });
      await this.install(this.row(row.id));
    } catch (error) { if (!this.closed && !error.uncertain && this.hold(row.id, 'prepare')) return; throw error; }
  }
  async fail(id, error) {
    const row = this.change(id, { state: error.uncertain ? 'unknown' : 'blocked', error: this.g.safeError(error) });
    if (row.collaborationId) this.g.collaborations.change(row.collaborationId, { state: error.uncertain ? 'unknown' : 'paused', ...(error.uncertain ? {} : { projectTicket: null }), error: row.error });
    this.g.runs.drain();
    await this.notify(row);
  }
  async notify(row) { try { await this.g.say(this.store.target(this.g.config.ownerOpenId), `自迭代 ${row.kind ?? '复盘'} · ${row.state}\n${row.title ?? ''}\n编号：${row.id}${row.commit ? '\n提交：' + row.commit : ''}${row.error ? '\n' + row.error : ''}`); } catch (error) { this.g.diagnostic('evolution.delivery_failed', {}, error); } }
  async install(row) {
    row = this.row(row.id);
    if (row.state !== 'install_pending' || this.paused()) return;
    this.assertPolicy(row);
    const keys=installationKeys(this.settings.targets[row.kind].files.map(unit=>unit.to)),basis=this.legacyInstallationBasis();
    try {
      row=this.store.atomic(()=>{
        const live=this.row(row.id);
        if(live.revision!==row.revision || !this.legacyInstallationClear(keys,basis) || row.kind==='god' && !this.installationIdle())return;
        const installationLeases=keys.map(key=>({key,generation:this.ownership.claim(key,'legacy-installation',live.id).generation}));
        return this.change(live.id,{state:'installing',requestPath:releasePaths(this.g.config,live.id).request,installationLeases});
      },installationWrite);
    }catch(error){if(error.code!=='resource_busy')throw error;return;}
    if(!row)return;
    this.syncMaintenance();
    try { await this.launchInstaller(this.g.config, { id: row.id, kind: row.kind, root: this.settings.targets[row.kind].root, sourceHead: row.sourceHead, digest: row.digest, workspace: row.workspace, buildId: row.buildId, buildWorkspace: row.buildWorkspace, commit: row.commit, snapshotId: row.snapshotId, manifest: row.manifest, expectedInstalled: row.expectedInstalled, installationLeases:row.installationLeases }); }
    catch (error) {
      const failed=error.submitted===false;
      const settled=this.finishInstallation(row,{state:failed?'failed':'unknown',error:this.g.safeError(error)});
      if(settled && failed)this.releaseProject(settled);
    }
    this.syncMaintenance();
  }
  finishInstallation(row,patch) {
    return this.store.atomic(()=>{
      const live=this.row(row.id);
      if(live.revision!==row.revision || !activeInstallation(live))return;
      const completed=this.store.saveEvolution({...live,...patch,updatedAt:Date.now()},live.revision);
      if(['installed','failed'].includes(patch.state))for(const {key,generation} of live.installationLeases??[])
        this.ownership.release(key,'legacy-installation',row.id,generation);
      return completed;
    },installationWrite);
  }
  async pollInstallations() {
    for (const row of this.records().filter(row => ['installing', 'unknown'].includes(row.state) && row.requestPath)) {
      const observed = releaseObservation(this.g.config, row.id);
      if (observed.alive !== false) continue;
      if (!observed.receipt) {
        const admitted = existsSync(observed.paths.admission);
        const settled = this.finishInstallation(row, { state: admitted ? 'unknown' : 'failed', error: admitted ? '安装执行方已结束但没有终态回执，未重放。' : '安装执行方在接收前结束，未执行安装。' });
        if (settled && !admitted) this.releaseProject(settled);
        continue;
      }
      const matches = observed.receipt.id === row.id && observed.receipt.commit === row.commit;
      if (matches && observed.receipt.state === 'installed') {
        try { await this.completeInstallation(row); } catch (error) { this.finishInstallation(row, { state: 'unknown', error: this.g.safeError(error) }); }
      } else if (matches && ['failed', 'unknown'].includes(observed.receipt.state)) {
        const settled = this.finishInstallation(row, { state: observed.receipt.state, error: observed.receipt.error });
        if (settled && observed.receipt.state === 'failed') this.releaseProject(settled);
      } else this.finishInstallation(row, { state: 'unknown', error: '原安装进程组已结束，但缺少终态回执；未重放安装。' });
    }
    this.syncMaintenance();
  }
  releaseProject(row) { if (row.collaborationId) this.g.collaborations.change(row.collaborationId, { projectTicket: null }); this.g.runs.drain(); }
  async completeInstallation(row) {
    if (this.row(row.id).state === 'installed') return;
    if (!['installing', 'unknown'].includes(this.row(row.id).state)) throw new Error('该安装已经结束，不改写历史安装结论。');
    this.assertPolicy(row); await inspectEvolutionInstallation(this.g.config, row.id);
    if (this.row(row.id).state === 'installed') return;
    if (this.row(row.id).revision !== row.revision) throw new Error('安装记录已变化，请重新核对。');
    const completed = this.finishInstallation(row, { state: 'installed', installedAt: Date.now(), error: null });
    if (!completed) throw new Error('安装记录已变化，请重新核对。');
    this.releaseProject(completed); this.syncMaintenance(); await this.notify(completed);
  }
  async recoverNative(row) {
    if (!row.collaborationId || row.state !== 'unknown') throw new Error('该记录没有待核实的原生运行。');
    for (const run of this.store.runRecords().filter(run => run.collaborationId === row.collaborationId && run.backend === 'local' && !run.executionEnded)) {
      if (run.localAdmission && (!run.localPids?.length || run.localPids.some(pid => installerAlive(pid) !== false))) throw new Error('原本机检查进程组仍存活或身份不明，未释放。');
      this.store.updateRun(run.id, { executionEnded: true }); this.g.runs.finish(run.id, 'interrupted');
    }
    await this.g.collaborations.reconcile(row.collaborationId);
    if (this.g.collaborations.outstanding(row.collaborationId).length || this.g.collaborations.launchesFor(row.collaborationId)) throw new Error('原 agent 运行尚未确认结束，未重发或释放。');
    this.g.collaborations.change(row.collaborationId, { state: 'paused', projectTicket: null, activeRunId: null });
    this.change(row.id, { state: row.type === 'discovery' ? 'skipped' : 'blocked', error: '原运行已核实结束，未重发；如需重新实现，请用 /evolve retry 编号。' });
    this.g.runs.drain();
  }
  summary() {
    const rows = this.records();
    if (!this.settings.enabled) return '自迭代未启用：目前不会自动发现或安装改进。';
    const installed = rows.filter(row => row.state === 'installed');
    const blocked = rows.filter(row => ['failed', 'blocked', 'unknown'].includes(row.state));
    const pending = rows.filter(row => !terminal.has(row.state) && row.state !== 'unknown');
    return `自迭代${this.paused() ? '已暂停' : '已启用'} · ${pending.length} 项处理中 · ${blocked.length} 项需处理 · ${installed.length} 项已安装${installed.length ? `\n最近生效：${installed.at(-1).title ?? installed.at(-1).kind}` : '\n尚无已安装改进。'}`;
  }
  describe(id) {
    const rows = id ? [this.row(id)] : this.records().slice(-10).reverse();
    const usage = row => id ? '\n' + (this.store.runRecords().filter(run => row.collaborationId && run.collaborationId === row.collaborationId && run.backend !== 'local').reverse().map(run => `${run.label ?? run.stage ?? run.id} · ${run.backend}\n${usageText(run.usage)}`).join('\n') || '用量：未知') : '';
    return `自迭代：${this.settings.enabled ? (this.paused() ? '已暂停' : '自动运行') : '未启用'}\n` + (rows.map(row => `${row.id}\n${row.kind ?? '复盘'} · ${row.state} · ${row.title ?? ''}${row.commit ? '\n源码提交：' + row.commit : ''}${row.installedAt ? '\n安装已核对：' + new Date(row.installedAt).toISOString() : ''}${row.error ? '\n' + row.error : ''}${usage(row)}`).join('\n\n') || '暂无改进记录。');
  }
  async command(target, args, context) {
    if (!isPrivateTarget(target) || context.senderId !== this.g.config.ownerOpenId) throw new Error('/evolve 仅本人私聊可管理。');
    if (!args.length || args[0] === 'status') return this.g.say(target, this.describe(args[1]));
    if (args.length === 1 && ['pause', 'resume'].includes(args[0])) {
      writeReleaseJson(join(evolutionReleases(this.g.config), 'control.json'), { paused: args[0] === 'pause' });
      if (args[0] === 'resume') this.track(this.tick()).catch(error => this.g.diagnostic('evolution.tick_failed', {}, error));
      return this.g.say(target, this.describe());
    }
    if (args[0] === 'recover' && args.length === 2) {
      const row = this.row(args[1]);
      if (row.requestPath) await this.completeInstallation(row); else await this.recoverNative(row);
      return this.g.say(target, this.describe(row.id));
    }
    if (args[0] === 'release' && args.length === 2) {
      const row = this.row(args[1]);
      if (row.kind !== 'god' || !row.requestPath || !['installing', 'unknown'].includes(row.state)) throw new Error('该记录不需要解除自更新维护。');
      if (releaseObservation(this.g.config, row.id).alive !== false) throw new Error('安装进程组仍存活或结束未确认，不能解除维护。');
      // Releasing chat is not an installed verdict and never executes a revoked recipe.
      this.change(row.id, { state: 'unknown', maintenanceReleased: true, error: '本人已在安装进程结束后解除聊天维护；更新结果仍未知，未重放安装。' });
      this.syncMaintenance(); this.g.runs.drain(); return this.g.say(target, this.describe(row.id));
    }
    if (args[0] === 'retry' && args.length === 2) {
      const old = this.row(args[1]);
      if (old.type !== 'candidate' || !['blocked', 'failed'].includes(old.state) || (old.collaborationId && this.g.collaborations.outstanding(old.collaborationId).length)) throw new Error('请先核实原运行和安装已结束，再重新实现。');
      const sequence = this.records().filter(row => row.retryOf === old.id).length;
      const next = this.enqueue({ target: old.kind, key: fingerprint({ retryOf: old.id, sequence }), title: old.title, requirement: old.requirement, evidence: '本人明确重新实现已结束的改进；前次结果：' + (old.error ?? old.state) });
      this.change(next.id, { retryOf: old.id }); this.track(this.tick()).catch(error => this.g.diagnostic('evolution.tick_failed', {}, error));
      return this.g.say(target, this.describe(next.id));
    }
    if (args[0] === 'run' && args.length >= 3) {
      const requirement = args.slice(2).join(' ');
      if (requirement.length > 8000) throw new Error('改进需求超过 8000 字符。');
      const row = this.enqueue({ target: args[1], key: fingerprint(requirement), title: requirement.slice(0, 120), requirement, evidence: '本人通过 /evolve run 明确提出。' });
      this.track(this.tick()).catch(error => this.g.diagnostic('evolution.tick_failed', {}, error));
      return this.g.say(target, this.describe(row.id));
    }
    throw new Error('用法：/evolve [status [编号]|pause|resume|run god|loopx|flux 改进要求|recover 编号|retry 编号|release 编号]。');
  }
}
