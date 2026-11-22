import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.mjs';
import { attributionRecipient, deliveryRepositoryDigest, githubInstanceScope, githubReleaseRef, githubRepository } from '../src/delivery-evolution-policy.mjs';
import { githubPushBinding } from '../src/delivery-evolution-channel.mjs';
import { githubPublicationReader } from '../packages/god-core/runtime-compat.mjs';
import { fingerprint } from '../src/evolution-policy.mjs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const name = value => typeof value === 'string' && /^[\w-]{1,96}$/.test(value) && !Object.hasOwn(Object.prototype, value);
const objectId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const requireValue = (value, message) => { if (!value) throw Error(message); };

function targetDraft(configPath, inputPath) {
  const config = loadConfig(configPath, {}, false);
  const { sourceProject, project, type, targetId, repositoryRoot, allowedPaths, attributionOrigin } = readJson(inputPath);
  requireValue(Object.hasOwn(config.projects, sourceProject) && name(targetId) && ['darwin', 'skill', 'plugin'].includes(type), '请填写已登记的来源项目、工具目标编号和类型。');
  const root = realpathSync(repositoryRoot);
  const repositoryDigest = deliveryRepositoryDigest(config, project, root);
  requireValue(repositoryDigest, '无法识别权威 Git 仓库，请核对 projects 与 repositoryRoot。');
  requireValue(Array.isArray(allowedPaths) && allowedPaths.length > 0 && allowedPaths.every(path => typeof path === 'string' &&
    path.split('/').every(part => /^[\w.-]+$/.test(part) && !['.', '..', '.git'].includes(part.toLowerCase()))), '请填写仓库内相对路径 allowedPaths。');
  const recipient = attributionRecipient(attributionOrigin);
  requireValue(attributionOrigin === undefined || recipient, '归因地址须是精确的 HTTPS origin 或 127.0.0.1 HTTP origin。');
  return { deliveryEvolution: { enabled: false, observeProjects: [sourceProject],
    ...(recipient && { attribution: { origin: attributionOrigin } }), egress: [], formalPublications: [],
    targets: [{ sourceProject, project, type, targetId, repositoryRoot: root, repositoryDigest, allowedPaths, repair: false, publications: [] }] },
    ...(recipient && { attributionScope: { sourceProject, recipient, purpose: 'attribution', fields: ['stage', 'expected', 'actual'] } }) };
}

function pushDraft(inputPath) {
  const { targetId, sourceProject, remote, releaseRef, expectedOldHead } = readJson(inputPath);
  requireValue(name(targetId) && name(sourceProject) && githubRepository(remote) && githubReleaseRef(releaseRef) && objectId(expectedOldHead),
    '请填写工具目标编号、来源项目、合法 GitHub remote、完整目标分支 ref 和已核对的旧头。');
  const formalPublication = { kind: 'github', targetId, sourceProject, remote, releaseRef, expectedOldHead };
  return { formalPublication, publicationScope: { kind: 'github', remote, releaseRef, bindingDigest: fingerprint(formalPublication) } };
}

function verifiedPush(config, findingId) {
  requireValue(name(findingId), '请使用配对工作台显示的问题编号。');
  const db = new DatabaseSync(join(config.stateDir, 'gateway.sqlite'), { readOnly: true });
  let row;
  try {
    row = db.prepare(`SELECT o.id, o.state, o.min_reader, o.intent, o.receipt, o.formal_evidence,
      f.target_id, f.repository_digest, e.data AS observation
      FROM delivery_evo_findings f JOIN delivery_evo_claims c ON c.finding_id=f.id
      JOIN delivery_evo_observations e ON e.event_key=c.event_key AND e.finding_id=f.id
      JOIN delivery_evo_operations o ON o.repair_ref=f.repair_ref AND o.step='push'
      WHERE f.id=? AND f.owner='independent_repair' AND f.target_type IN ('darwin','skill','plugin')
        AND f.progress IN ('published','installed','verified','resolved')
      ORDER BY o.generation DESC LIMIT 1`).get(findingId);
  } finally { db.close(); }
  const unavailable = '未找到可用于授权的已核实 GitHub 推送回执。';
  requireValue(row?.state === 'verified' && row.min_reader === githubPublicationReader, unavailable);
  const { binding, expectedVersion } = JSON.parse(row.intent);
  const receipt = JSON.parse(row.receipt), evidence = JSON.parse(row.formal_evidence);
  const bindingDigest = fingerprint(binding);
  requireValue(binding.kind === 'github' && binding.targetId === row.target_id && binding.repositoryDigest === row.repository_digest &&
    objectId(expectedVersion) && receipt?.operationId === row.id && receipt.state === 'verified' && receipt.expectedVersion === expectedVersion &&
    receipt.externalRef === expectedVersion && receipt.bindingDigest === bindingDigest &&
    receipt.receiptDigest === fingerprint([row.id, bindingDigest, expectedVersion, evidence]) &&
    evidence?.head === expectedVersion && evidence.remote === binding.remote && evidence.releaseRef === binding.releaseRef &&
    evidence.expectedOldHead === binding.expectedOldHead && evidence.approvedTree === binding.approvedTree, unavailable);
  const sourceProject = JSON.parse(row.observation).project;
  return { pushOperationId: row.id, receiptDigest: receipt.receiptDigest, commit: expectedVersion, remote: binding.remote,
    releaseRef: binding.releaseRef, targetId: row.target_id, sourceProject, pushBindingDigest: binding.githubBindingDigest };
}

function instanceDraft(configPath, findingId, inputPath) {
  const config = loadConfig(configPath, {}, false);
  const push = verifiedPush(config, findingId);
  const bindings = config.deliveryEvolution?.formalPublications?.filter(row => row.targetId === push.targetId && row.sourceProject === push.sourceProject);
  requireValue(bindings?.length === 1 && fingerprint(githubPushBinding(bindings[0])) === push.pushBindingDigest,
    '当前仓库、分支或旧头与原推送绑定不符，请先核对原绑定。');
  const { instanceId, instance, version, buildInputs, builder } = readJson(inputPath);
  requireValue(name(instanceId) && instance?.entry && instance?.sha256 && instance?.destination && instance?.assertionPath &&
    version && Array.isArray(buildInputs) && buildInputs.length && builder?.entry && builder?.sha256 && builder?.scratchRoot &&
    builder.entry !== instance.entry, '请填写独立构建器、指定实例、构建输入和版本。');
  const { pushOperationId, commit, receiptDigest } = push;
  const deployment = { instanceId, instance, version, buildInputs, builder, pushOperationId, commit, receiptDigest };
  return { deployment, publicationScope: githubInstanceScope(bindings[0], deployment, fingerprint(deployment)) };
}

try {
  const [command, ...args] = process.argv.slice(2);
  let draft;
  if (command === 'target' && args.length === 2) draft = targetDraft(...args);
  else if (command === 'push' && args.length === 1) draft = pushDraft(...args);
  else if (command === 'receipt' && args.length === 2) draft = verifiedPush(loadConfig(args[0], {}, false), args[1]);
  else if (command === 'instance' && args.length === 3) draft = instanceDraft(...args);
  else throw Error(`用法（只读输入并输出 JSON 草稿）
  target <config.json> <target.json>
  push <binding.json>
  receipt <config.json> <finding-id>
  instance <config.json> <finding-id> <deployment.json>`);
  console.log(JSON.stringify(draft, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
