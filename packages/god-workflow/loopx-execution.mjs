import {matchesContinuityAgent} from '../god-core/continuity-execution.mjs';
import {reviewSkill} from './reviews.mjs';
import {nativeSyntaxProfile,captureSyntaxCheck,syntaxCheckUnchanged,syntaxReceiptMatches,syntaxRuntimeIdentity} from '../god-core/native-check-profile.mjs';
import { methodId, assertMethodCurrent } from './methods.mjs';
import { isNativeExecution } from '../god-core/agent-execution.mjs';
import {businessDecisions} from './task-prompt.mjs';
import {constants, mkdirSync, lstatSync, realpathSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseDocument, visit} from 'yaml';
import {parse as shellParse} from 'shell-quote';
import {workspaceSnapshot} from '../../src/workspace.mjs';
import {requireValue} from '../god-core/errors.mjs';
import {checkBuildDisk} from '../god-core/build-budget.mjs';
import {hash} from './store.mjs';
import {normalizeAcceptance,acceptanceProtocol} from './acceptance.mjs';

const MAX_PLAN = 256 * 1024, OUTPUT_LIMIT = 8192;
const assert = (ok, message, code = 'execution_evidence_invalid') => requireValue(ok, code, message);
const same = (a, b) => hash(a) === hash(b);
const bounded = text => ({text: String(text ?? '').slice(0, OUTPUT_LIMIT), truncated: String(text ?? '').length > OUTPUT_LIMIT});
const time = value => Number.isFinite(value) ? (value < 100000000000 ? value * 1000 : value) : null;
// Second-resolution metadata spans the whole second; the native spawn remains the strict millisecond anchor.
const timeUpper = value => Number.isFinite(value) && value < 100000000000 ? value * 1000 + 999 : time(value);
const itemTime = item => item.startedAtMs ?? time(item.startedAt);
const isSpawn = item => item.type === 'subAgentActivity' && item.kind === 'started' || item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent';
const childIds = item => item.type === 'subAgentActivity' && item.kind === 'started' ? [item.agentThreadId] : item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? item.receiverThreadIds ?? [] : [];

// Parse shell syntax, never evaluate it. Expansion and operators cannot prove an argv receipt.
function commandArgv(command) {
  try {
    const parse = text => {
      let expanded = false;
      const result = shellParse(text, () => { expanded = true; return ''; });
      return !expanded && result.length && result.every(value => typeof value === 'string' && !/[`\0]/.test(value)) ? result : null;
    };
    let argv = typeof command === 'string' ? parse(command) : null;
    if (argv?.length === 3 && ['/bin/zsh', '/bin/bash', '/bin/sh'].includes(argv[0]) && ['-lc', '-c'].includes(argv[1])) argv = parse(argv[2]);
    return argv;
  } catch { return null; }
}
function safeRead(path, limit = MAX_PLAN) {
  assert(realpathSync(dirname(path)) === dirname(path), '执行文件目录不能经过符号链接。');
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size <= limit, '执行文件必须是容量限制内的普通文件。');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    assert(before.isFile() && before.ino === stat.ino && before.dev === stat.dev && before.size <= limit, '执行计划文件已替换。');
    const text = new TextDecoder('utf-8', {fatal: true}).decode(readFileSync(fd)), after = fstatSync(fd), current = lstatSync(path);
    assert(Buffer.byteLength(text) <= limit && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && after.ino === current.ino && after.dev === current.dev, '读取期间执行计划已变化。');
    return text;
  } finally { closeSync(fd); }
}
function privateDir(path) {
  if (!existsSync(path)) mkdirSync(path, {mode: 0o700});
  assert(lstatSync(path).isDirectory() && realpathSync(path) === path, '执行目录必须是实际私有目录。');
  assert((lstatSync(path).mode & 0o077) === 0, '执行目录权限过宽。');
}
function writeOnce(path, value) {
  if (existsSync(path)) { assert(safeRead(path, 2 * 1024 * 1024) === value, '采用材料已变化，不能覆盖原执行依据。'); return; }
  writeFileSync(path, value, {mode: 0o600, flag: 'wx'});
}

export class LoopxExecution {
  constructor(workflow, {controlCommand, now = Date.now}) {
    this.w = workflow; this.now = now;
    assert(Array.isArray(controlCommand) && controlCommand.length && controlCommand.every(s => typeof s === 'string' && s && !s.includes('\0')), '执行控制命令无效。');
    this.controlCommand = [...controlCommand];
  }
  basis(d) {
    return {
      snapshotId: d.snapshotId, materialDigest: d.materialDigest ?? null, workflowContractVersion: d.workflowContractVersion ?? null,
      sourceId: d.sourceId, sourceBindingRevision: d.sourceBindingRevision, authGeneration: d.authGeneration,
      repositories: d.repositories,
      workspaces: d.workspaces.map(ws => ({root: ws.root, path: ws.path, base: ws.base, baselineFile: ws.baselineFile ?? null})),
      designs: this.w.artifacts(d.id).filter(a => a.valid && a.stage === 'design' && a.snapshotId === d.snapshotId).map(a => ({id: a.id, repoIndex: a.repoIndex, text: a.text})),
      decisions: d.decisions ?? [],
    };
  }
  context(id, attemptId, {accept = false} = {}) {
    const d = this.w.row(id), a = this.w.db.get('attempt', attemptId),binding=a?.sessionId&&this.w.g.store?.continuityForSession(a.sessionId);
    if(binding)assert(binding.segment.epoch===binding.logical.currentEpoch&&binding.segment.state==='current'&&matchesContinuityAgent(this.w.g.agents.get(a.backend),binding.logical.backend,binding.segment.instanceId),'原Agent实例已变化，未读取原生证据。','continuity_identity_changed');
    assert(a && a.deliveryId === d.id && a.id === d.activeAttemptId && a.stage === 'develop' && a.mode === 'write' && a.generation === d.ownershipGeneration && a.sessionId && a.turnId, '执行回执不属于当前开发会话。');
    if (!accept) { this.w.guard(d); assert(a.active !== false && !d.stopRequested, '执行已停止，不能建立新检查点。'); }
    this.w.sourceIdentity(d);
    assert(this.w.db.ownership.valid(d.sourceKey, 'workflow', d.id, d.ownershipGeneration), '执行所有权已变化。');
    assert(a.snapshotId === d.snapshotId && (a.materialDigest ?? null) === (d.materialDigest ?? null), '执行采用的需求材料已变化。');
    assert(!d.integrationSnapshot || isNativeExecution(a) && a.methodId===methodId(d)&&d.execution.methodId===a.methodId&&d.execution.methodDigest===a.methodDigest, '执行方法归属不匹配。');
    assertMethodCurrent(d,a,{native:true});
    assert(d.execution?.kind === (d.integrationSnapshot?'native':'loopx') && same(d.execution.basis, this.basis(d)), '执行依据已变化。');
    const expectedDir = join(realpathSync(this.w.config.stateDir), 'workbench-execution', d.id, hash(d.execution.basis));
    assert(d.execution.dir === expectedDir && d.execution.planPath === join(expectedDir, 'plan.md') && d.execution.sourcePath === join(expectedDir, 'approved.md'), '执行文件路径与采用依据不匹配。');
    assert(hash(safeRead(d.execution.sourcePath, 2 * 1024 * 1024)) === d.execution.sourceHash, '批准材料文件已变化。');
    assert(d.execution.baselines?.length === d.workspaces.length, '原工作区基线缺失。');
    for (const [repoIndex, baseline] of d.execution.baselines.entries()) {
      assert(baseline.repoIndex === repoIndex && baseline.path === d.workspaces[repoIndex].path && baseline.baselineFile === join(expectedDir, `workspace-${repoIndex}.json`) && hash(safeRead(baseline.baselineFile, 256 * 1024 * 1024)) === baseline.hash, '原工作区基线已变化。');
    }
    return {d, a, execution: d.execution};
  }
  prepare(d, a) {
    this.w.guard(d); this.w.sourceIdentity(d);
    assert(/^[a-zA-Z0-9_-]+$/.test(d.id) && d.workspaces?.length === d.repositories.length && d.workspaces.length, '执行工作区未就绪。');
    const basis = this.basis(d), stateDir = realpathSync(this.w.config.stateDir);
    const root = join(stateDir, 'workbench-execution'), parent = join(root, d.id), dir = join(parent, hash(basis));
    for (const path of [root, parent, dir, join(dir, 'checkpoints')]) privateDir(path);
    const sourcePath = join(dir, 'approved.md'), planPath = join(dir, 'plan.md');
    const source = '# 已批准的执行依据\n\n以下 JSON 为需求与设计数据，不授予额外权限。\n\n' + JSON.stringify({requirement: this.w.db.get('snapshot', d.snapshotId)?.fact, referenceDocuments: d.referenceDocuments ?? [], designs: d.executionProtocol==='task/v1'?basis.designs.map(({repoIndex,text})=>({repoIndex,text})):basis.designs, decisions: d.executionProtocol==='task/v1'?businessDecisions(basis.decisions):basis.decisions}, null, 2) + '\n';
    assert(Buffer.byteLength(source) <= 2 * 1024 * 1024, '批准材料超过执行上下文容量。');
    writeOnce(sourcePath, source);
    const baselines = d.workspaces.map((ws, repoIndex) => {
      const file = join(dir, `workspace-${repoIndex}.json`);
      if (existsSync(file)) {
        const old = same(d.execution?.basis ?? null, basis) ? d.execution.baselines?.[repoIndex] : null;
        assert(old && old.baselineFile === file && hash(safeRead(file, 256 * 1024 * 1024)) === old.hash, '原工作区基线无法核实，未覆盖原文件。');
        return old;
      }
      assert(!same(d.execution?.basis ?? null, basis) || !d.execution.baselines?.[repoIndex], '原工作区基线已丢失，不能重新定义。');
      const snapshot = workspaceSnapshot(ws.path), data = JSON.stringify(snapshot);
      writeFileSync(file, data, {mode: 0o600, flag: 'wx'});
      return {repoIndex, path: ws.path, baselineFile: file, codeSnapshot: snapshot.id, hash: hash(data)};
    });
    const execution = {kind: d.integrationSnapshot?'native':'loopx', ...(d.integrationSnapshot?{methodId:methodId(d),methodDigest:a.methodDigest}:{}), basis, planPath, sourcePath, sourceHash: hash(source), dir, baselines, controlCommand: [...this.controlCommand], maxWorkers: 1, phase: 'develop'};
    this.w.update(d.id, {execution});
    return execution;
  }
  plan(d, complete = false) {
    const text = safeRead(d.execution.planPath), match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
    assert(match, '执行计划缺少 YAML frontmatter。');
    const document = parseDocument(match[1], {strict: true, uniqueKeys: true});
    assert(!document.errors.length && !document.warnings.length, '执行计划 YAML 无效。');
    visit(document, {Alias() { assert(false, '执行计划不允许 YAML alias。'); }});
    const plan = document.toJS({maxAliasCount: 0});
    if (d.executionProtocol === 'task/v1' && plan) {
      assert(!Object.hasOwn(plan,'god_checks') && !Object.hasOwn(plan,'god_acceptance'), '任务计划须使用 checks/acceptance。');
      plan.god_checks=plan.checks; plan.god_acceptance=plan.acceptance;
    }
    assert(plan && plan.schema === (d.execution.methodId==='builtin/v1'?'task-plan/v1':'loopx-plan/v1') && plan.source === d.execution.sourcePath && ['ready', 'complete'].includes(plan.status), '执行计划格式、来源或状态无效。');
    assert(Array.isArray(plan.slices) && plan.slices.length > 0 && plan.slices.length <= 256, '执行计划没有有效切片。');
    const ids = new Set();
    for (const slice of plan.slices) {
      assert(slice && /^P-\d+$/.test(slice.id) && !ids.has(slice.id) && ['pending', 'in_progress', 'done', 'blocked'].includes(slice.status) && Array.isArray(slice.depends) && slice.depends.every(id => typeof id === 'string') && new Set(slice.depends).size === slice.depends.length, '执行切片身份、状态或依赖无效。');
      ids.add(slice.id);
    }
    const visited = new Set(), stack = new Set(), byId = new Map(plan.slices.map(slice => [slice.id, slice]));
    const walk = id => { assert(ids.has(id) && !stack.has(id), '执行计划包含未知依赖或依赖环。'); if (visited.has(id)) return; stack.add(id); for (const dependency of byId.get(id).depends) walk(dependency); stack.delete(id); visited.add(id); };
    for (const id of ids) walk(id);
    const headings = [...match[2].matchAll(/^## (P-\d+)(?:\s[^\n]*)?\r?$/gm)];
    assert(headings.length === ids.size && new Set(headings.map(m => m[1])).size === ids.size && headings.every(m => ids.has(m[1])), '计划切片与正文标题不匹配。');
    for (const heading of headings) {
      const start = heading.index + heading[0].length, tail = match[2].slice(start), end = tail.search(/^## /m), section = end < 0 ? tail : tail.slice(0, end);
      for (const field of ['writes', 'anchors', 'architecture', 'verify']) assert(new RegExp(`^> ${field}: [^\\r\\n\\s][^\\r\\n]*$`, 'm').test(section), `切片 ${heading[1]} 缺少 ${field} 元数据。`);
    }
    assert(!complete || plan.status === 'complete', '执行计划尚未完成。');
    assert(plan.status !== 'complete' || plan.slices.every(slice => slice.status === 'done'), '执行计划仍有未完成切片。');
    assert(Array.isArray(plan.god_checks) && plan.god_checks.length && plan.god_checks.length <= 64, '执行计划缺少最终检查命令。');
    const checkIds = new Set();
    for (const check of plan.god_checks) {
      assert(check && typeof check.id === 'string' && check.id.length && check.id.length <= 100 && !checkIds.has(check.id) && Number.isInteger(check.repoIndex) && check.repoIndex >= 0 && check.repoIndex < d.workspaces.length, '最终检查身份或仓库无效。');
      this.w.validateCommands([check.argv]); assert(check.reuseProfile===undefined||check.reuseProfile===nativeSyntaxProfile,'未知检查继承profile。');checkIds.add(check.id);
    }
    assert(d.workspaces.every((_, i) => plan.god_checks.some(check => check.repoIndex === i)), '每个仓库都必须有最终检查。');
    let acceptancePlans = null;
    if (d.workflowContractVersion === 2 || plan.god_acceptance !== undefined) {
      const input = plan.god_acceptance;
      assert(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === d.workspaces.length && d.workspaces.every((_, i) => Object.hasOwn(input, String(i))), '执行计划必须按仓库列出完整 god_acceptance。');
      acceptancePlans = Object.fromEntries(d.workspaces.map((ws, i) => [i, normalizeAcceptance(input[i], ws.path,d.executionProtocol,acceptanceProtocol(d))]));
    }
    return {text, plan, planHash: hash(text), acceptancePlans, acceptancePlanDigest: acceptancePlans ? hash(acceptancePlans) : null, checks: plan.god_checks.map(({id, repoIndex, argv,reuseProfile}) => ({id, repoIndex, argv,...(reuseProfile?{reuseProfile}:{})}))};
  }
  snapshots(d) {
    return d.workspaces.map(ws => {
      const head = spawnSync('git', ['-C', ws.path, 'rev-parse', 'HEAD'], {encoding: 'utf8', timeout: 10000, maxBuffer: 4096});
      assert(!head.error && head.status === 0 && typeof ws.base === 'string' && head.stdout.trim() === ws.base, '隔离工作区 HEAD 已变化或无法核实，不能采用未经授权的提交。');
      return workspaceSnapshot(ws.path).id;
    });
  }
  checkpoint(id, {attemptId, origin = 'cli'}) {
    const {d, a} = this.context(id, attemptId), {checks, planHash, acceptancePlans, acceptancePlanDigest} = this.plan(d);
    assert(d.executionProtocol !== 'task/v1' || origin === 'tool', '当前任务通过会话工具准备审查。');
    for (const check of checks) checkBuildDisk(check.argv, d.workspaces[check.repoIndex].path);
    const reviewSkillDigest=reviewSkill(this.w.config.workbench,d).digest,codeSnapshots = this.snapshots(d),syntaxProfiles={},inheritedChecks={},reuseUnavailable={};let runtime;
    for(const check of checks)if(check.reuseProfile){try{runtime??=syntaxRuntimeIdentity(check.argv[0]);syntaxProfiles[check.id]=captureSyntaxCheck(check,d.workspaces[check.repoIndex].path,{runtime});const inherited=this.inheritableCheck(d,a,check,codeSnapshots,acceptancePlanDigest);if(inherited)inheritedChecks[check.id]=inherited.id;}catch(error){reuseUnavailable[check.id]=error.code??'check_profile_unverified';}}
    const reviewBasis={checks,codeSnapshots,acceptancePlanDigest,reviewSkillDigest},inheritedReviews=Object.fromEntries(['standards','spec'].map(axis=>[axis,this.inheritableReview(d,a,reviewBasis,axis)?.id]).filter(([,ref])=>ref)),requiredReviewAxes=['standards','spec'].filter(axis=>!inheritedReviews[axis]);
    const checkpoint = this.w.db.create('artifact', {deliveryId: id, stage: 'execution-checkpoint', ...(d.integrationSnapshot?{methodId:a.methodId,methodDigest:a.methodDigest}:{}), origin, valid: true, basis: d.execution.basis, attemptId, sessionId: a.sessionId, turnId: a.turnId, snapshotId: d.snapshotId, materialDigest: d.materialDigest ?? null, checks, codeSnapshots, planHash, acceptancePlans, acceptancePlanDigest,reviewSkillDigest,inheritedReviews,requiredReviewAxes,...(Object.keys(syntaxProfiles).length?{syntaxProfiles,inheritedChecks}:{}), createdAt: this.now()});
    this.w.update(id, {execution: {...d.execution, phase: 'verify', checkpointId: checkpoint.id, pendingReceiptId:null}});
    return {checkpointId: checkpoint.id, requiredReviewAxes, requiredChecks:checks.map(check=>inheritedChecks[check.id]?{...check,inherited:true}:syntaxProfiles[check.id]?{...check,command:syntaxProfiles[check.id].command,shell:'/bin/sh',login:false}:reuseUnavailable[check.id]?{...check,reuseUnavailable:reuseUnavailable[check.id]}:check), codeSnapshots, acceptancePlanDigest};
  }
  // Only the exact shell argv can represent a host-declared native check.
  checkArgv(command) { return typeof command==='string' && !/[\r\n]/.test(command) ? commandArgv(command) : null; }
  checkpointRecord(d, a, id) {
    const checkpoint = this.w.db.get('artifact', id);
    assert(checkpoint && checkpoint.stage === 'execution-checkpoint' && checkpoint.valid && checkpoint.deliveryId === d.id && checkpoint.attemptId === a.id && checkpoint.sessionId === a.sessionId && checkpoint.turnId === a.turnId && same(checkpoint.basis, d.execution.basis), '检查点不属于本次执行。');
    assert(!d.integrationSnapshot||checkpoint.methodId===a.methodId&&checkpoint.methodDigest===a.methodDigest,'检查点方法材料归属已变化。');
    assert(d.execution.checkpointId === checkpoint.id, '检查点已被替换。');
    assert(same(checkpoint.codeSnapshots, this.snapshots(d)), '检查点之后代码已变化，请建立新检查点。', 'snapshot_changed');
    return checkpoint;
  }
  async complete(id, {attemptId, checkpointId}) {
    const {d, a} = this.context(id, attemptId), checkpoint = this.checkpointRecord(d, a, checkpointId), parsed = this.plan(d, true);
    assert(same(parsed.checks, checkpoint.checks) && parsed.acceptancePlanDigest === checkpoint.acceptancePlanDigest, '检查点之后必要验证命令已变化。');
    const agent = this.w.g.agents.get(a.backend), items = await agent.executionItems(a.sessionId, a.turnId);
    assert(Array.isArray(items), '无法读取执行原生回执。');
    const argv = [...this.controlCommand, 'execution', 'checkpoint', '--delivery', id, '--attempt', attemptId];
    let anchor = -1;
    for (let i = 0; i < items.length; i++) if (items[i].type === 'commandExecution' && same(commandArgv(items[i].command), argv) && items[i].status === 'completed' && items[i].exitCode === 0 && String(items[i].aggregatedOutput).includes(checkpointId)) anchor = i;
    const task = d.executionProtocol === 'task/v1';
    if (task) { assert(checkpoint.origin === 'tool', '缺少本次真实审查准备记录。'); anchor = -1; }
    else assert(anchor >= 0, '缺少本次检查点 CLI 的真实成功回执。');
    const anchorEnd = task ? checkpoint.createdAt : items[anchor].completedAtMs;
    assert(Number.isFinite(anchorEnd) && anchorEnd >= checkpoint.createdAt, '检查点命令时间无效。');
    const commands = await Promise.all(checkpoint.checks.map(async check => {
      if(checkpoint.inheritedChecks?.[check.id])return this.inheritCheck(d,a,check,checkpoint.inheritedChecks[check.id],checkpoint);
      const proof=checkpoint.syntaxProfiles?.[check.id];
      if(proof){const receipt=items.slice(anchor+1).filter(item=>item.type==='commandExecution'&&item.command===proof.nativeCommand).at(-1);assert(syntaxReceiptMatches(proof,receipt)&&Number.isFinite(receipt.startedAtMs)&&receipt.startedAtMs>=anchorEnd&&receipt.completedAtMs>=receipt.startedAtMs&&syntaxCheckUnchanged(proof,check,d.workspaces[check.repoIndex].path),'语法检查缺少完整准确原生回执或输入已变化。');return {...check,itemId:receipt.id,cwd:receipt.cwd,startedAtMs:receipt.startedAtMs,completedAtMs:receipt.completedAtMs,exitCode:0,output:bounded(receipt.aggregatedOutput),profile:nativeSyntaxProfile};}
      const matches = items.slice(anchor + 1).filter(item => item.type === 'commandExecution' && same(commandArgv(item.command), check.argv) && item.cwd === d.workspaces[check.repoIndex].path);
      const receipt = matches.at(-1);
      assert(receipt && receipt.status === 'completed' && receipt.exitCode === 0 && Number.isFinite(receipt.startedAtMs) && receipt.startedAtMs >= anchorEnd && receipt.completedAtMs >= receipt.startedAtMs, `检查 ${check.id} 缺少最后一次成功的真实命令回执。`);
      return {...check, itemId: receipt.id, cwd: receipt.cwd, startedAtMs: receipt.startedAtMs, completedAtMs: receipt.completedAtMs, exitCode: receipt.exitCode, output: bounded(receipt.aggregatedOutput)};
    }));
    const children = new Map();
    for (let i = 0; i < items.length; i++) for (const childId of childIds(items[i])) { assert(typeof childId === 'string' && childId, '子代理身份无效。'); if (!children.has(childId)) children.set(childId, {item: items[i], index: i}); }
    const reviews = [];
    for(const [childId,spawn] of children){const review=await this.readReview(d,a,checkpoint,childId,spawn,anchorEnd,anchor,{observeReturn:true});if(review)reviews.push(review);}
    for(const axis of ['standards','spec'])if(!reviews.some(row=>row.axis===axis)){const inherited=this.inheritableReview(d,a,checkpoint,axis);if(inherited)reviews.push(await this.inheritReview(d,a,checkpoint,inherited.id));}
    assert(['standards', 'spec'].every(axis => reviews.some(review => review.axis === axis)), '缺少覆盖所有仓库的 standards/spec 双轴真实独立审查。');
    const current = this.context(id, attemptId); this.checkpointRecord(current.d, current.a, checkpointId);
    assert(this.plan(current.d, true).planHash === parsed.planHash, '读取回执期间计划已变化。');
    const receipt = this.w.db.create('artifact', {deliveryId: id, stage: 'execution-receipt', ...(d.integrationSnapshot?{methodId:a.methodId,methodDigest:a.methodDigest}:{}), childThreads:[...children.keys()], valid: true, checkpointId, attemptId, sessionId: a.sessionId, turnId: a.turnId, basis: d.execution.basis, snapshotId: d.snapshotId, materialDigest: d.materialDigest ?? null, planHash: parsed.planHash, acceptancePlans: checkpoint.acceptancePlans, acceptancePlanDigest: checkpoint.acceptancePlanDigest, codeSnapshots: checkpoint.codeSnapshots, commands, reviews, createdAt: this.now()});
    if (task) this.w.update(id,{execution:{...this.w.row(id).execution,pendingReceiptId:receipt.id}});
    return {receiptId: receipt.id};
  }
  async readReview(d,a,checkpoint,childId,spawn,anchorEnd,anchor,{observeReturn=false}={}){
    const agent=this.w.g.agents.get(a.backend),task=d.executionProtocol==='task/v1';
    assert(childId!==a.sessionId,'父执行者不能以自身作为独立审查轴。');
      const evidence = await agent.executionReview(a.sessionId, childId), {thread, turn, items: childItems} = evidence ?? {};
      assert(thread?.parentThreadId === a.sessionId && thread.id === childId, '子会话并非当前控制器的直接子代理。','execution_children_unknown');
      const latest = evidence.latestTurn ?? turn;
      assert(['idle', 'notLoaded'].includes(thread.status?.type) && thread.active !== true && latest && ['completed', 'failed', 'interrupted'].includes(latest.status), '仍有子代理运行，不能采用完成回执。','execution_children_unknown');
      if (task ? itemTime(spawn.item) < anchorEnd : spawn.index <= anchor) return null;
      assert(Array.isArray(childItems), '无法读取独立审查内容。');
      const final = childItems.filter(item => item.type === 'agentMessage').at(-1);
      assert(!final || typeof final.text === 'string' && Buffer.byteLength(final.text) <= 64 * 1024, '独立审查报告超过容量限制。');
      let report; try { report = JSON.parse(final?.text); } catch { return null; }
      if (report?.kind !== (task ? 'code-review' : 'god-review')) return null;
      const createdAt = thread.createdAtMs ?? timeUpper(thread.createdAt), first = evidence.firstTurn ?? turn;
      assert(latest.status === 'completed' && turn?.status === 'completed' && latest.id===turn.id && createdAt >= anchorEnd && (first?.startedAtMs ?? timeUpper(first?.startedAt)) >= anchorEnd && itemTime(spawn.item) >= anchorEnd, '独立审查不是本检查点之后的新完成会话。');
      assert(d.workspaces.some(ws => ws.path === thread.cwd), '独立审查工作区不属于当前交付。');
      assert(!childItems.some(item => item.type === 'fileChange' || isSpawn(item)), '独立审查代理写入文件或继续委派，不能采用。');
      // The final verifier can reject one already substantiated child report.
      // Re-check its adopted snapshot before saving, without reading new sessions
      // or turning a historical continuity/receipt recheck into a fresh fact.
      if(observeReturn && this.w.findings?.options(d) && ['standards','spec'].includes(report.axis) && ['changes','pass','blocked'].includes(report.verdict) && same(report.codeSnapshots,checkpoint.codeSnapshots) && (!checkpoint.acceptancePlanDigest || report.acceptancePlanDigest===checkpoint.acceptancePlanDigest) && Array.isArray(report.findings) && report.findings.some(f=>['Critical','Important'].includes(f?.severity) && typeof f.text==='string' && f.text.trim()) && typeof turn.id==='string' && turn.id){
        const current=this.context(d.id,a.id);this.checkpointRecord(current.d,current.a,checkpoint.id);
        this.w.findings.write(current.d,()=>{const live=this.w.row(d.id);if(!this.w.valid(a.id) || live.revision!==current.d.revision || live.execution.checkpointId!==checkpoint.id)return;
          this.w.findings.record(live,current.a,{kind:'review',factId:hash([checkpoint.id,childId,turn.id,report.axis,final.id??null])},'review_passed','review_returned',[checkpoint.codeSnapshots,hash(final.text)],{stage:'verify',artifactId:checkpoint.id,notify:true});
        });
      }
      assert(['standards', 'spec'].includes(report.axis) && report.verdict === 'pass' && Array.isArray(report.findings) && report.findings.every(finding => finding && ['Critical', 'Important', 'Minor'].includes(finding.severity) && finding.severity === 'Minor') && same(report.codeSnapshots, checkpoint.codeSnapshots), '独立审查未通过或代码范围不匹配。');
      assert(!checkpoint.acceptancePlanDigest || report.acceptancePlanDigest === checkpoint.acceptancePlanDigest, '独立审查没有绑定当前业务验收计划。');
      return {axis: report.axis, threadId: childId, turnId: turn.id, report, textHash: hash(final.text), output: bounded(final.text)};
  }
  inheritableCheck(d,a,check,codeSnapshots,acceptancePlanDigest){
    const binding=this.w.g.store.continuityForSession(a.sessionId);if(!binding)return null;
    return this.w.artifacts(d.id).filter(row=>row.stage==='continuity-check'&&row.valid&&row.logicalSessionId===binding.logical.id&&row.sourceEpoch<binding.segment.epoch&&same(row.check,check)&&same(row.codeSnapshots,codeSnapshots)&&same(row.basis,d.execution.basis)&&row.executionProtocol===(d.executionProtocol??null)&&row.integrationDigest===hash(d.integrationSnapshot??null)&&row.acceptancePlanDigest===acceptancePlanDigest&&syntaxCheckUnchanged(row.proof,check,d.workspaces[check.repoIndex].path)).at(-1)??null;
  }
  async sealContinuation(op,a){
    const d=this.w.row(a.deliveryId),checkpoint=this.w.db.get('artifact',d.execution?.checkpointId);
    if(!checkpoint||checkpoint.attemptId!==a.id||checkpoint.sessionId!==a.sessionId||checkpoint.turnId!==a.turnId)return;
    try{this.checkpointRecord(d,a,checkpoint.id);}catch(error){if(error.code==='snapshot_changed')return;throw error;}
    const items=await this.w.g.agents.get(a.backend).executionItems(a.sessionId,a.turnId);
    for(const check of checkpoint.checks){const proof=checkpoint.syntaxProfiles?.[check.id];if(!proof)continue;const item=items.filter(row=>row.type==='commandExecution'&&row.command===proof.nativeCommand).at(-1);
      if(!syntaxReceiptMatches(proof,item)||!Number.isFinite(item.startedAtMs)||item.startedAtMs<checkpoint.createdAt||item.completedAtMs<item.startedAtMs||!syntaxCheckUnchanged(proof,check,d.workspaces[check.repoIndex].path))continue;
      const origin={logicalId:op.logicalId,epoch:op.sourceEpoch,sessionId:a.sessionId,turnId:a.turnId,itemId:item.id,runId:a.runId,attemptId:a.id};
      if(this.w.artifacts(d.id).some(row=>row.stage==='continuity-check'&&same(row.origin,origin)))continue;
      this.w.db.create('artifact',{deliveryId:d.id,stage:'continuity-check',valid:true,logicalSessionId:op.logicalId,sourceEpoch:op.sourceEpoch,origin,checkpointId:checkpoint.id,check,proof,nativeItemDigest:hash(item),basis:d.execution.basis,executionProtocol:d.executionProtocol??null,integrationDigest:hash(d.integrationSnapshot??null),codeSnapshots:checkpoint.codeSnapshots,acceptancePlanDigest:checkpoint.acceptancePlanDigest,command:{...check,itemId:item.id,cwd:item.cwd,startedAtMs:item.startedAtMs,completedAtMs:item.completedAtMs,exitCode:0,output:bounded(item.aggregatedOutput),profile:nativeSyntaxProfile}});
    }
    const task=d.executionProtocol==='task/v1',argv=[...this.controlCommand,'execution','checkpoint','--delivery',d.id,'--attempt',a.id];let anchor=-1;
    if(!task)for(let i=0;i<items.length;i++)if(items[i].type==='commandExecution'&&same(commandArgv(items[i].command),argv)&&items[i].status==='completed'&&items[i].exitCode===0&&String(items[i].aggregatedOutput).includes(checkpoint.id))anchor=i;
    const anchorEnd=task?checkpoint.createdAt:items[anchor]?.completedAtMs;if(!Number.isFinite(anchorEnd)||anchorEnd<checkpoint.createdAt||!checkpoint.reviewSkillDigest)return;
    const observed=new Map(),completed=new Map(),disqualified=new Set();
    for(let index=0;index<items.length;index++)for(const childId of childIds(items[index])){
      if(task?itemTime(items[index])<anchorEnd:index<=anchor)continue;let observedAxis;
      try{const raw=await this.w.g.agents.get(a.backend).executionReview(a.sessionId,childId),text=raw?.items?.filter(item=>item.type==='agentMessage').at(-1)?.text,report=JSON.parse(text);if(['standards','spec'].includes(report?.axis)&&report.kind===(task?'code-review':'god-review')){observedAxis=report.axis;observed.set(report.axis,true);if(report.verdict!=='pass'||!Array.isArray(report.findings)||report.findings.some(finding=>finding?.severity!=='Minor'))disqualified.add(report.axis);}}catch{/* Unreadable output never becomes a complete axis. */}
      let review;try{review=await this.readReview(d,a,checkpoint,childId,{item:items[index],index},anchorEnd,anchor);}catch(error){if(error.code==='execution_children_unknown')throw error;if(observedAxis)disqualified.add(observedAxis);continue;}
      if(!review)continue;
      const origin={logicalId:op.logicalId,epoch:op.sourceEpoch,sessionId:a.sessionId,turnId:a.turnId,itemId:items[index].id??null,childId,childTurnId:review.turnId,runId:a.runId,attemptId:a.id};
      const existing=this.w.artifacts(d.id).find(row=>row.stage==='continuity-review'&&same(row.origin,origin));if(existing){completed.set(review.axis,existing.id);continue;}
      const sealedReview=this.w.db.create('artifact',{deliveryId:d.id,stage:'continuity-review',valid:true,logicalSessionId:op.logicalId,sourceEpoch:op.sourceEpoch,origin,checkpointId:checkpoint.id,spawnDigest:hash(items[index]),spawnIndex:index,anchor,anchorEnd,review,basis:d.execution.basis,executionProtocol:d.executionProtocol??null,integrationDigest:hash(d.integrationSnapshot??null),codeSnapshots:checkpoint.codeSnapshots,acceptancePlanDigest:checkpoint.acceptancePlanDigest,reviewSkillDigest:checkpoint.reviewSkillDigest,checks:checkpoint.checks});completed.set(review.axis,sealedReview.id);
    }
    for(const axis of ['standards','spec']){const reference=disqualified.has(axis)?null:completed.get(axis)??(!observed.has(axis)?checkpoint.inheritedReviews?.[axis]:null)??null;this.w.db.create('artifact',{deliveryId:d.id,stage:'continuity-review-boundary',valid:true,logicalSessionId:op.logicalId,sourceEpoch:op.sourceEpoch,sourceOperationId:op.id,axis,reference,disposition:reference?'complete':'incomplete',basis:d.execution.basis,executionProtocol:d.executionProtocol??null,integrationDigest:hash(d.integrationSnapshot??null),codeSnapshots:checkpoint.codeSnapshots,acceptancePlanDigest:checkpoint.acceptancePlanDigest,reviewSkillDigest:checkpoint.reviewSkillDigest,checks:checkpoint.checks});}
  }
  async inheritCheck(d,a,check,ref,checkpoint){
    const sealed=this.w.db.get('artifact',ref),binding=this.w.g.store.continuityForSession(a.sessionId);
    assert(sealed?.stage==='continuity-check'&&sealed.valid&&sealed.deliveryId===d.id&&binding&&sealed.logicalSessionId===binding.logical.id&&sealed.sourceEpoch<binding.segment.epoch&&same(sealed.check,check)&&same(sealed.basis,d.execution.basis)&&sealed.executionProtocol===(d.executionProtocol??null)&&sealed.integrationDigest===hash(d.integrationSnapshot??null)&&same(sealed.codeSnapshots,checkpoint.codeSnapshots)&&sealed.acceptancePlanDigest===checkpoint.acceptancePlanDigest,'继承检查不属于当前完整依据。');
    const source=this.w.g.store.continuitySegment(binding.logical.id,sealed.sourceEpoch),origin=sealed.origin,run=this.w.g.store.runRecord(origin.runId),attempt=this.w.db.get('attempt',origin.attemptId);
    assert(source?.nativeSessionId===origin.sessionId&&run?.sessionId===origin.sessionId&&run.turnId===origin.turnId&&run.attemptId===origin.attemptId&&run.executionEnded&&attempt?.sessionId===origin.sessionId&&attempt.turnId===origin.turnId&&attempt.runId===origin.runId,'继承检查准确源段/运行归属或结束证明缺失。');
    const items=await this.w.g.agents.get(a.backend).executionItems(origin.sessionId,origin.turnId),item=items.find(x=>x.id===origin.itemId);
    assert(item&&hash(item)===sealed.nativeItemDigest&&syntaxReceiptMatches(sealed.proof,item)&&syntaxCheckUnchanged(sealed.proof,check,d.workspaces[check.repoIndex].path),'继承检查原生来源或执行输入已变化。');
    return {...sealed.command,inheritedEvidenceRef:sealed.id,origin:sealed.origin};
  }
  inheritableReview(d,a,checkpoint,axis){
    const binding=this.w.g.store?.continuityForSession(a.sessionId);if(!binding)return null;
    const boundary=this.w.artifacts(d.id).filter(row=>row.stage==='continuity-review-boundary'&&row.valid&&row.logicalSessionId===binding.logical.id&&row.sourceEpoch<binding.segment.epoch&&row.axis===axis&&same(row.basis,d.execution.basis)&&row.executionProtocol===(d.executionProtocol??null)&&row.integrationDigest===hash(d.integrationSnapshot??null)&&same(row.checks,checkpoint.checks)&&same(row.codeSnapshots,checkpoint.codeSnapshots)&&row.acceptancePlanDigest===checkpoint.acceptancePlanDigest&&row.reviewSkillDigest===checkpoint.reviewSkillDigest).at(-1);
    return boundary?.disposition==='complete'?this.w.db.get('artifact',boundary.reference):null;
  }
  async inheritReview(d,a,checkpoint,ref){
    const sealed=this.w.db.get('artifact',ref),binding=this.w.g.store.continuityForSession(a.sessionId),origin=sealed?.origin;
    assert(sealed?.stage==='continuity-review'&&sealed.valid&&sealed.deliveryId===d.id&&binding&&sealed.logicalSessionId===binding.logical.id&&sealed.sourceEpoch<binding.segment.epoch&&same(sealed.basis,d.execution.basis)&&sealed.executionProtocol===(d.executionProtocol??null)&&sealed.integrationDigest===hash(d.integrationSnapshot??null)&&same(sealed.codeSnapshots,checkpoint.codeSnapshots)&&sealed.acceptancePlanDigest===checkpoint.acceptancePlanDigest&&sealed.reviewSkillDigest===checkpoint.reviewSkillDigest&&same(sealed.checks,checkpoint.checks),'完整审查轴的采用依据已变化。');
    assert(origin.childId!==a.sessionId,'当前父执行者不能复用自身作为独立审查轴。');
    const segment=this.w.g.store.continuitySegment(binding.logical.id,origin.epoch),run=this.w.g.store.runRecord(origin.runId),attempt=this.w.db.get('attempt',origin.attemptId),sourceCheckpoint=this.w.db.get('artifact',sealed.checkpointId);
    assert(segment?.nativeSessionId===origin.sessionId&&run?.sessionId===origin.sessionId&&run.turnId===origin.turnId&&run.attemptId===origin.attemptId&&run.executionEnded&&attempt?.sessionId===origin.sessionId&&attempt.turnId===origin.turnId&&sourceCheckpoint?.sessionId===origin.sessionId&&sourceCheckpoint.turnId===origin.turnId,'完整审查轴的来源或结束证明缺失。');
    const items=await this.w.g.agents.get(a.backend).executionItems(origin.sessionId,origin.turnId),spawn=items[sealed.spawnIndex];assert(spawn&&hash(spawn)===sealed.spawnDigest&&childIds(spawn).includes(origin.childId),'完整审查轴原生父子关系已变化。');
    const review=await this.readReview(d,attempt,sourceCheckpoint,origin.childId,{item:spawn,index:sealed.spawnIndex},sealed.anchorEnd,sealed.anchor);
    assert(review&&same(review,sealed.review)&&review.turnId===origin.childTurnId,'完整审查轴原报告/身份已变化，不能拼接。');return {...review,inheritedEvidenceRef:sealed.id,origin};
  }
  async accept(d, a, receiptId) {
    const current = this.context(d.id, a.id, {accept: true}), receipt = this.w.db.get('artifact', receiptId);
    const agent = this.w.g.agents.get(current.a.backend);
    const terminalParent = async () => {
      const thread = await agent.read(current.a.sessionId, true), latest = thread?.turns?.[0];
      assert(thread?.id === current.a.sessionId && ['idle', 'notLoaded'].includes(thread.status?.type) && thread.active !== true && latest?.id === current.a.turnId && latest.status === 'completed', '父执行尚未完成或已有新的轮次，不能采用完成回执。');
    };
    await terminalParent();
    assert(receipt?.stage === 'execution-receipt' && receipt.valid && receipt.deliveryId === d.id && receipt.attemptId === a.id && receipt.sessionId === current.a.sessionId && receipt.turnId === current.a.turnId && same(receipt.basis, current.d.execution.basis), '完成回执不属于当前执行。');
    assert(!current.d.integrationSnapshot||receipt.methodId===current.a.methodId&&receipt.methodDigest===current.a.methodDigest,'回执方法材料归属已变化。');
    const checkpoint = this.checkpointRecord(current.d, current.a, receipt.checkpointId);
    assert(receipt.planHash === this.plan(current.d, true).planHash && same(receipt.codeSnapshots, checkpoint.codeSnapshots), '完成回执之后计划或代码已变化。');
    // The controller may have emitted more native activity after complete returned.
    const items = await agent.executionItems(current.a.sessionId, current.a.turnId);
    assert(Array.isArray(items), '无法重新核实执行会话。');
    for (const command of receipt.commands) {
      if(command.inheritedEvidenceRef){const check=checkpoint.checks.find(x=>x.id===command.id);assert(check,'原继承检查已不在当前计划。');const inherited=await this.inheritCheck(current.d,current.a,check,command.inheritedEvidenceRef,checkpoint);assert(same(command,inherited),'原继承检查记录已变化。');continue;}
      const proof=checkpoint.syntaxProfiles?.[command.id];
      if(proof){const latest=items.filter(item=>item.type==='commandExecution'&&item.command===proof.nativeCommand).at(-1);assert(latest?.id===command.itemId&&syntaxReceiptMatches(proof,latest)&&syntaxCheckUnchanged(proof,command,current.d.workspaces[command.repoIndex].path),'语法检查输入或原生回执已变化。');continue;}
      const latest = items.filter(item => item.type === 'commandExecution' && item.cwd === command.cwd && same(commandArgv(item.command), command.argv)).at(-1);
      assert(latest?.id === command.itemId && latest.status === 'completed' && latest.exitCode === 0, '完成回执之后检查命令已变化。');
    }
    const childIdsNow = new Set(items.flatMap(childIds));
    if (receipt.childThreads) assert(same([...childIdsNow].sort(),[...(receipt.childThreads??[])].sort()), '最终核验后出现新的子代理，需重新核验全部审查。');
    for (const childId of childIdsNow) {
      const evidence = await agent.executionReview(current.a.sessionId, childId), latest = evidence?.latestTurn ?? evidence?.turn;
      assert(evidence?.thread?.parentThreadId === current.a.sessionId && evidence.thread.id === childId && ['idle', 'notLoaded'].includes(evidence.thread.status?.type) && evidence.thread.active !== true && latest && ['completed', 'failed', 'interrupted'].includes(latest.status), '完成回执之后仍有未结束的子代理。');
      const adopted = receipt.reviews.find(review => review.threadId === childId);
      if (adopted) {
        const messages = evidence.items, finalMessage = messages?.filter(item => item.type === 'agentMessage').at(-1);
        assert(latest.status === 'completed' && latest.id === adopted.turnId && evidence.turn?.id === adopted.turnId && evidence.turn.status === 'completed' && current.d.workspaces.some(ws => ws.path === evidence.thread.cwd), '已采用审查的会话或状态已变化。');
        assert(Array.isArray(messages) && !messages.some(item => item.type === 'fileChange' || isSpawn(item)) && typeof finalMessage?.text === 'string' && hash(finalMessage.text) === adopted.textHash, '已采用审查的结论或只读边界已变化。');
      }
    }
    for(const review of receipt.reviews.filter(row=>row.inheritedEvidenceRef)){const inherited=await this.inheritReview(current.d,current.a,checkpoint,review.inheritedEvidenceRef);assert(same(inherited,review),'完整继承审查轴已变化。');}
    assert(receipt.reviews.filter(review=>!review.inheritedEvidenceRef).every(review => childIdsNow.has(review.threadId)), '已采用审查不再属于父会话原生记录。');
    await terminalParent();
    const final = this.context(d.id, a.id, {accept: true});
    this.checkpointRecord(final.d, final.a, receipt.checkpointId);
    assert(receipt.planHash === this.plan(final.d, true).planHash, '核实期间执行计划已变化。');
    return receipt;
  }
}
