import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { stableFileIdentity } from '../packages/god-core/file-identity.mjs';
import { repository, git, within } from '../packages/god-core/workspaces.mjs';
import { fingerprint, relativeFile } from './evolution-policy.mjs';
import { isSensitiveWorkspacePath } from './workspace.mjs';

// No free text in either the local summary or a model envelope. The host maps
// checked facts to these codes; the source owner's original evidence stays local.
const stages = ['analyze', 'design', 'develop', 'verify', 'release', 'acceptance'];
const expected = ['check_passed', 'assertion_met', 'review_passed', 'valid_result', 'stage_completed', 'plan_accepted', 'task_completed', 'integration_clean', 'decision_applied'];
const actual = ['check_failed', 'assertion_failed', 'review_returned', 'invalid_result', 'stage_failed', 'plan_rejected', 'task_blocked', 'integration_conflict', 'decision_returned', 'outcome_unverified'];
// Return a fresh JSON value, not a validated reference to caller-controlled data.
export function deliverySummaryValue(field, value) {
  if (field === 'stage') return stages.includes(value) ? value : undefined;
  if (field !== 'expected' && field !== 'actual') return;
  if ((field === 'expected' ? expected : actual).includes(value)) return value;
  if (field === 'actual' && typeof value === 'string' && /^exit:(?:0|[1-9][0-9]{0,2})$/.test(value) && Number(value.slice(5)) <= 255) return value;
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== 2) return;
  const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value, n = Object.getOwnPropertyDescriptor(value, 'value')?.value;
  if (kind === 'http_status' && Number.isInteger(n) && n >= 100 && n <= 599) return { kind, value: n };
}
export const validDeliverySummary = (field, value) => deliverySummaryValue(field, value) !== undefined;
const own = (o, k) => o != null && Object.hasOwn(o, k);
const name = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(v) && !own(Object.prototype, v);
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const project = (c, p) => name(p) && own(c, 'projects') && own(c.projects, p) && typeof c.projects[p] === 'string' && !!c.projects[p];
const list = v => Array.isArray(v) && v.length <= 256 ? v : [];
function policy(c) {
  const v = own(c, 'deliveryEvolution') && c.deliveryEvolution;
  return own(c, 'ownerOpenId') && typeof c.ownerOpenId === 'string' && c.ownerOpenId && own(v, 'enabled') && v.enabled === true ? v : null;
}
export function deliveryObservationAllowed(config, sourceProject) {
  const p = policy(config);
  return !!p && project(config, sourceProject) && own(p, 'observeProjects') && list(p.observeProjects).includes(sourceProject);
}
// Pass a Store observation and the host's actual recipient, not routing data
// from the evidence. No localhost/model-name heuristic or implicit local grant.
export function deliveryEgressSummary(config, route, observation) {
  const p = policy(config), source = observation?.project;
  if (!deliveryObservationAllowed(config, source) || !name(route?.recipient) || route.purpose !== 'attribution' || !own(p, 'egress')) return null;
  const matches = list(p.egress).filter(g => ['sourceProject', 'recipient', 'purpose', 'fields'].every(k => own(g, k)) && g.sourceProject === source && g.recipient === route.recipient && g.purpose === route.purpose);
  if (matches.length !== 1) return null;
  const fields = matches[0].fields;
  if (!Array.isArray(fields) || !fields.length || fields.length > 3 || new Set(fields).size !== fields.length) return null;
  const summary = {};
  for (const k of fields) {
    if (!['stage', 'expected', 'actual'].includes(k) || !own(observation, k)) return null;
    const value = deliverySummaryValue(k, observation[k]);
    if (value === undefined) return null;
    summary[k] = value;
  }
  return summary;
}

// Bind the grant to the actual origin, not a configurable display name. HTTP
// is accepted only for an explicit loopback receiver; it STILL needs egress.
export function attributionRecipient(origin) {
  try {
    const url = new URL(origin);
    if (url.origin !== origin || !(url.protocol === 'https:' || url.protocol === 'http:' && url.hostname === '127.0.0.1')) return null;
    return 'attr_' + fingerprint(origin);
  } catch { return null; }
}
export function attributionRoute(config, observation) {
  const origin = policy(config)?.attribution?.origin, recipient = attributionRecipient(origin);
  const summary = recipient && deliveryEgressSummary(config, {recipient, purpose:'attribution'}, observation);
  return summary ? {origin, recipient, summary} : null;
}
function attributionPolicyPaths(config, projects) {
  const raw = JSON.parse(readBoundedFile(config.configPath, 1024 * 1024));
  if (raw.ownerOpenId !== config.ownerOpenId || fingerprint(raw.deliveryEvolution) !== fingerprint(config.deliveryEvolution)) return;
  const paths = [];
  for (const p of projects) {
    if (!project(raw,p) || !project(config,p)) return;
    const declared = raw.projects[p].replace(/^~\//, homedir()+'/'), loaded = config.projects[p], canonical = realpathSync(loaded);
    if (realpathSync(declared) !== canonical) return;
    paths.push({declared,loaded,canonical});
  }
  return paths;
}
// The gateway retains its normal config lifecycle. A changed owner file can
// revoke a queued action, never give the running process additional authority.
export function attributionPolicyCurrent(config, projects) {
  if (!config.configPath) return true;
  try { return !!attributionPolicyPaths(config, projects); } catch { return false; }
}

// Fixed authority files can be rechecked without their contents in a writer.
// A missing control file is meaningful; a non-file is not an authority source.
export function authorityFileStamp(path) {
  const s = lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if (!s) return;
  if (!s.isFile()) throw Error('invalid authority file');
  return [s.dev,s.ino,s.birthtimeNs,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
export function prepareAttributionPolicy(config, projects) {
  const path = config.configPath;
  if (!path) return () => !config.configPath;
  try {
    const stamp = authorityFileStamp(path), paths = attributionPolicyPaths(config,projects);
    if (!stamp || !paths || authorityFileStamp(path) !== stamp) return null;
    return () => {
      try { return config.configPath === path && authorityFileStamp(path) === stamp && paths.every(({declared,loaded,canonical}) =>
        realpathSync(declared) === canonical && realpathSync(loaded) === canonical); }
      catch { return false; }
    };
  } catch { return null; }
}
export function githubRepository(remote) {
  if (typeof remote !== 'string') return null;
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))\/([a-zA-Z0-9_.-]{1,100})\.git$/.exec(remote);
  return match?.[0]===remote && !['.', '..'].includes(match[2]) ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}
export const githubReleaseRef = ref => typeof ref === 'string' && /^refs\/heads\/[\w./-]{1,160}$/.test(ref) &&
  !/[\r\n]/.test(ref) && !ref.includes('..') && !ref.endsWith('.') && ref.slice(11).split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));

export function githubInstanceScope({remote,releaseRef}, {pushOperationId,commit,instanceId}, bindingDigest) {
  return {kind:'github-instance',remote,releaseRef,pushOperationId,commit,instanceId,bindingDigest};
}

export function toolPublicationScope(binding) {
  if (binding.kind === 'github') return {kind:'github',remote:binding.remote,releaseRef:binding.releaseRef};
  return {remoteId:binding.remoteId,releaseRef:binding.releaseRef,channelId:binding.channelId,instanceId:binding.instanceId};
}

const targetKeys = ['sourceProject', 'targetId', 'project', 'type', 'repositoryDigest'];
function publicationKeys(type, v) {
  if (!v || !own(v, 'bindingDigest') || !digest(v.bindingDigest)) return null;
  if (type === 'business') return ['test', 'qa'].includes(v.environment) && name(v.runnerId) && digest(v.resourceDigest) ? ['environment', 'runnerId', 'resourceDigest', 'bindingDigest'] : null;
  if (v.kind === 'github') return githubRepository(v.remote) && githubReleaseRef(v.releaseRef) ? ['kind','remote','releaseRef','bindingDigest'] : null;
  return [v.remoteId, v.channelId, v.instanceId].every(name) && typeof v.releaseRef === 'string' && /^refs\/heads\/[\w./-]{1,160}$/.test(v.releaseRef) && !v.releaseRef.includes('..') && !v.releaseRef.includes('//')
    ? ['remoteId', 'releaseRef', 'channelId', 'instanceId', 'bindingDigest'] : null;
}
// Owner prefixes describe policy; only individually checked files can be
// returned to an executor. Syntax/canonicalization has no filesystem access.
function namesOf(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 256) throw Error('invalid scope');
  for (const path of paths) {
    relativeFile(path);
    if (path.length > 1024 || !path.split('/').every(s => /^[\w.-]+$/.test(s) && s.toLowerCase() !== '.git')) throw Error('invalid scope');
  }
  return [...new Set(paths)].sort();
}
const covers = (prefix, path) => path === prefix || path.startsWith(prefix + '/');
function pathOwnerType(entry) {
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (stat?.isDirectory()) {
    if (lstatSync(join(entry,'.git'), {throwIfNoEntry:false}) ||
        lstatSync(join(entry,'HEAD'), {throwIfNoEntry:false}) && lstatSync(join(entry,'objects'), {throwIfNoEntry:false})) return;
    return 'directory';
  }
  if (!stat) return 'absent';
  if (stat.isFile()) return 'file';
}
function inspectPathOwners(root, declared, files) {
  const ancestors = new Map(), concrete = new Set(files); let specBytes = 0;
  for (const path of new Set([...declared, ...files])) {
    let rel = '';
    for (const part of path.split('/')) {
      rel = rel ? rel + '/' + part : part;
      let type = ancestors.get(rel);
      if (!type) {
        if ((specBytes += rel.length + 24) > 128*1024) return;
        type = pathOwnerType(join(root,rel));
        if (!type) return;
        ancestors.set(rel,type);
      }
      if (concrete.has(rel) && (type === 'directory' || rel !== path) || type === 'file' && rel !== path) return;
    }
  }
  return ancestors;
}
function inspectPathIndex(root, ancestors) {
  // A deinitialized submodule has no .git marker. Ask the *parent index*
  // about exact ancestor entries, not every file beneath a directory. The
  // single-character glob makes each generated pathspec nonrecursive; caller
  // strings cannot supply magic. Case aliases must not bypass a gitlink.
  const specs = [...ancestors.keys()].map(p => `:(top,icase,glob)[${p[0]}]${p.slice(1)}`);
  const entries = git(root, ['--no-literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...specs]).split('\0');
  return entries.every(row => !row || /^(?:100644|100755) [a-f0-9]+ 0\t/.test(row));
}
function inspectPaths(root, declared, files) {
  const ancestors = inspectPathOwners(root,declared,files);
  return !!ancestors && inspectPathIndex(root,ancestors);
}

function sharedIndexIdentity(path) {
  const stamp = authorityFileStamp(path);
  if (!stamp) throw Error('missing shared index');
  const {sha256} = stableFileIdentity(path);
  if (authorityFileStamp(path) !== stamp) throw Error('changed shared index');
  return {stamp,sha256};
}
function preparePathOwnership(root, declared, files) {
  const ancestors = inspectPathOwners(root,declared,files);
  if (!ancestors) return null;
  // Resolve the actual worktree index. Git refreshes a split index's shared
  // file timestamps while reading, so compare its contents around ls-files.
  // Only the resulting metadata and the bounded set of paths enter the writer.
  const index = git(root,['rev-parse','--path-format=absolute','--git-path','index']);
  const stamp = authorityFileStamp(index);
  const shared = git(root,['rev-parse','--path-format=absolute','--shared-index-path']);
  const before = shared && sharedIndexIdentity(shared);
  if (!inspectPathIndex(root,ancestors)) return null;
  const after = shared && sharedIndexIdentity(shared);
  if (before?.sha256 !== after?.sha256 || authorityFileStamp(index) !== stamp) return null;
  const paths = [...ancestors].map(([rel,type])=>[join(root,rel),type]);
  return () => {
    try {
      return authorityFileStamp(index) === stamp && (!shared || authorityFileStamp(shared) === after.stamp) &&
        paths.every(([path,type])=>pathOwnerType(path) === type);
    } catch { return false; }
  };
}
// Owner registration and live validation share the same local identity. A
// directory containing several Git repositories is not itself the target.
const repositoryKey = (root, common, stat) => fingerprint([root, common, String(stat.dev), String(stat.ino)]);
export function deliveryRepositoryDigest(config, projectName, root) {
  if (!project(config, projectName) || typeof root !== 'string' || !isAbsolute(root)) return null;
  try {
    const projectRoot = realpathSync(config.projects[projectName]);
    if (!within(projectRoot, root) || realpathSync(root) !== root) return null;
    const marker = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
    if (!(marker?.isDirectory() || marker?.isFile()) || repository(config, projectName, root) !== root) return null;
    const common = realpathSync(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (!within(projectRoot, common)) return null;
    const stat = lstatSync(common, { bigint: true });
    return stat.isDirectory() ? repositoryKey(root, common, stat) : null;
  } catch { return null; }
}
// repositoryDigest identifies the resolved authoritative repo, not its display
// name. bindingDigest covers the full release binding (including provider and
// endpoint); consumers compare it against the actual host binding before use.
function configuredGrant(config, request) {
  const p = policy(config);
  if (!targetKeys.every(k => own(request, k)) || !own(request, 'action') || !Object.keys(request).every(k => [...targetKeys, 'action', 'paths', 'publication'].includes(k)) || !deliveryObservationAllowed(config, request.sourceProject) || !project(config, request.project) || !name(request.targetId) || !digest(request.repositoryDigest) || !['business', 'darwin', 'skill', 'plugin'].includes(request.type) || !own(p, 'targets')) return null;
  const matches = list(p.targets).filter(t => t?.sourceProject === request.sourceProject && t.targetId === request.targetId);
  if (matches.length !== 1 || !targetKeys.every(k => own(matches[0], k) && matches[0][k] === request[k])) return null;
  const t = matches[0];
  if (request.action === 'repair') {
    if (!own(t, 'repair') || t.repair !== true || own(request, 'publication')) return null;
  } else if (['publish','install'].includes(request.action)) {
    const v = request.publication, keys = request.action==='install' ?
      t.type!=='business' && v?.kind==='github-instance' && githubRepository(v.remote) && githubReleaseRef(v.releaseRef) &&
      digest(v.pushOperationId) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.commit) && name(v.instanceId) && digest(v.bindingDigest) &&
      ['kind','remote','releaseRef','pushOperationId','commit','instanceId','bindingDigest'] : publicationKeys(t.type, v);
    if (!keys || !own(t, 'publications') || !list(t.publications).some(g => [g, v].every(x => x && Object.keys(x).length === keys.length && keys.every(k => own(x, k))) && keys.every(k => g[k] === v[k]))) return null;
  } else return null;
  let scope, declared, files;
  if (t.type === 'business') { if (own(request, 'paths')) return null; }
  else {
    if (!own(t, 'repositoryRoot') || typeof t.repositoryRoot !== 'string' || !isAbsolute(t.repositoryRoot) || !own(t, 'allowedPaths')) return null;
    try {
      declared = namesOf(t.allowedPaths); files = own(request,'paths') ? namesOf(request.paths) : [];
      const allowedPaths = declared.filter((path,i) => !declared.slice(0,i).some(prefix => covers(prefix,path)));
      if (!files.every(path => allowedPaths.some(prefix => covers(prefix,path)))) return null;
      scope = {root:t.repositoryRoot, allowedPaths};
    } catch { return null; }
  }
  const policyDigest = fingerprint([config.ownerOpenId, config.projects[request.sourceProject], config.projects[request.project], ...targetKeys.map(k => t[k]), request.action, request.publication ?? null, ...(scope ? [scope] : [])]);
  return { policyDigest, scope, declared, files };
}
// Fixed owner-config, file-evidence and Git-pointer reads. Never follow a leaf
// symlink, wait on a FIFO, or read a growing file without a bound.
function readBoundedFile(path, maxSize = 8192) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > maxSize) throw Error('invalid Git pointer');
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw Error('changed Git pointer');
    return bytes.subarray(0, stat.size);
  } finally { closeSync(fd); }
}

function prepareGitWorktree(root, admin, common) {
  const canonical = realpathSync.native;
  const configStamp = path => {
    if (!lstatSync(path,{throwIfNoEntry:false})) return;
    const real = canonical(path), stamp = authorityFileStamp(real);
    if (!stamp) throw Error('missing Git configuration');
    return `${real}\0${stamp}`;
  };
  // Git's repository setup reads these two files directly, without includes.
  // Track absent config.worktree too: enabling it or creating it changes setup.
  const configs = [join(common,'config'),join(admin,'config.worktree')];
  const stamps = configs.map(configStamp);
  const directSetting = (i, key, ...options) => {
    if (!stamps[i]) return;
    try {
      const exact = `^${key.replace('.','\\.')}$`;
      const rows = git(root,['config','--file',configs[i],'--no-includes','-z',...options,'--get-regexp',exact]).split('\0');
      return rows.at(-2)?.slice(key.length+1);
    } catch (error) {
      if (error.status !== 1 || error.stdout || error.stderr) throw error;
    }
  };
  const resolveWorktree = path => {
    try { return canonical(path); }
    catch (error) { if (!['ENOENT','ENOTDIR'].includes(error.code)) throw error; }
  };
  // A configured worktree path can move without a config edit (e.g. an alias).
  // Let Git decide which setting applies; retain only these direct path facts.
  const perWorktree = stamps[1] && directSetting(0,'extensions.worktreeconfig','--type=bool') === 'true';
  const paths = [...new Set([directSetting(0,'core.worktree'),perWorktree && directSetting(1,'core.worktree')].filter(Boolean))]
    .map(path=>isAbsolute(path) ? path : `${admin}/${path}`);
  const resolved = paths.map(resolveWorktree);
  const current = () => configs.every((path,i)=>configStamp(path)===stamps[i]) &&
    paths.every((path,i)=>resolveWorktree(path)===resolved[i]);
  return git(root,['rev-parse','--show-toplevel'])===root && current() ? current : null;
}

// Bind the working directory, its Git directory and its registered common
// directory. Keep only fixed lookups: never enumerate files or invoke Git in
// the writer. Recheck pointers before following their *prepared* destinations.
function bindRepository(projectPath, root, registeredDigest, recheckWorktree = false) {
  const checks = [], canonical = realpathSync.native;
  const directory = path => {
    const real = canonical(path), stat = lstatSync(real, {bigint:true});
    if (!stat.isDirectory()) throw Error('invalid Git directory');
    checks.push(() => {
      if (canonical(path) !== real) return false;
      const now = lstatSync(real, {bigint:true});
      return now.isDirectory() && now.dev === stat.dev && now.ino === stat.ino && now.birthtimeNs === stat.birthtimeNs;
    });
    return {real, stat};
  };
  const pointer = (path, base, prefix) => {
    const bytes = readBoundedFile(path), text = bytes.toString('utf8').replace(/[\r\n]+$/, '');
    if (!text.startsWith(prefix) || text.length === prefix.length) throw Error('invalid Git pointer');
    checks.push(() => bytes.equals(readBoundedFile(path)));
    const target = text.slice(prefix.length);
    return isAbsolute(target) ? target : `${base}/${target}`;
  };
  const projectRoot = canonical(projectPath);
  checks.push(() => canonical(projectPath) === projectRoot);
  if (directory(root).real !== root || !within(projectRoot, root)) return null;
  const marker = join(root, '.git'), markerIsDir = lstatSync(marker).isDirectory();
  const admin = directory(markerIsDir ? marker : pointer(marker, root, 'gitdir: '));
  const verifiedAdmin = markerIsDir ? marker : canonical(git(root, ['rev-parse', '--absolute-git-dir']));
  if (admin.real !== verifiedAdmin) return null;
  const link = join(admin.real, 'commondir');
  let common = admin;
  if (lstatSync(link, {throwIfNoEntry:false})) {
    const file = canonical(link);
    checks.push(() => canonical(link) === file);
    common = directory(pointer(file, admin.real, ''));
  } else checks.push(() => !lstatSync(link, {throwIfNoEntry:false}));
  if (!within(projectRoot, common.real) || repositoryKey(root, common.real, common.stat) !== registeredDigest) return null;
  if (recheckWorktree) {
    const current = prepareGitWorktree(root,admin.real,common.real);
    if (!current) return null;
    checks.push(current);
  }
  return () => {
    try { return checks.every(check => check()); } catch { return false; }
  };
}

// Capture an observed repository binding outside SQLite; its consumer only
// rechecks the prepared directory identities (including for business targets).
export function prepareAttributionRepository(config, target, root) {
  if (!digest(target.repositoryDigest) || deliveryRepositoryDigest(config,target.project,root)!==target.repositoryDigest) return null;
  try { return bindRepository(config.projects[target.project],root,target.repositoryDigest); } catch { return null; }
}
// A read witness is not a repair grant. Check the concrete file against both
// Git indexes when the workflow observed a linked worktree: a path prefix or a
// common Git directory alone does not exclude a nested repository or gitlink.
export function attributionFileAllowed(config,target,root,path,workspace=root) {
  return targetFilesAllowed(config,target,root,[path],workspace);
}
function targetFilesAllowed(config,target,root,paths,workspace,requireRegistered=false) {
  try {
    if (!deliveryObservationAllowed(config,target.sourceProject) || !list(policy(config)?.targets).includes(target) ||
        !digest(target.repositoryDigest) || deliveryRepositoryDigest(config,target.project,root)!==target.repositoryDigest) return false;
    const files=namesOf(paths), tool=target.type!=='business', declared=tool?namesOf(target.allowedPaths):[];
    if (tool ? target.repositoryRoot!==root || !files.every(path=>declared.some(prefix=>covers(prefix,path))) : target.project!==target.sourceProject) return false;
    if (requireRegistered && workspace!==root && !git(root,['worktree','list','--porcelain','-z']).split('\0\0').some(record=>record.split('\0',1)[0]==='worktree '+workspace)) return false;
    if (workspace!==root && (realpathSync(workspace)!==workspace || git(workspace,['rev-parse','--show-toplevel'])!==workspace ||
        realpathSync(git(workspace,['rev-parse','--path-format=absolute','--git-common-dir']))!==realpathSync(git(root,['rev-parse','--path-format=absolute','--git-common-dir'])))) return false;
    return inspectPaths(root,declared,files) && (workspace===root || inspectPaths(workspace,[],files));
  } catch { return false; }
}
// A database claim is not execution authority. The executor supplies the actual
// claimed source, input workspace and file list; only the owner can bind its entry.
export function deliveryExecutionPolicy(config,finding,root,workspace,paths,phase) {
  const {claimSourceProject:sourceProject,targetProject:project,targetType:type,targetId,repositoryDigest}=finding;
  if (!config.configPath || !attributionPolicyCurrent(config,[sourceProject,project])) return null;
  const request={sourceProject,project,type,targetId,repositoryDigest,action:'repair'};
  const grant=configuredGrant(config,request);
  if (!grant || grant.policyDigest!==finding.repairPolicyDigest || paths.some(isSensitiveWorkspacePath)) return null;
  const target=policy(config).targets.find(t=>t?.sourceProject===sourceProject && t.targetId===targetId);
  if (!own(target,'executor') || !targetFilesAllowed(config,target,root,paths,workspace,true)) return null;
  if (phase==='review') {
    const r=target.reviewer, e=target.executor;
    if (type==='business' || !own(target,'reviewer') || !r || !e || r.entry===e.entry || !digest(r.sha256) || !digest(e.sha256) || r.sha256===e.sha256) return null;
    return r;
  }
  return target.executor;
}
// For a node --check argument the executable receipt identifies node, not its
// input. Require the permitted path (including its directories) to predate the
// launch and still contain the bytes witnessed in the batch snapshot.
function predatesLaunch(workspace,path,startedAt) {
  if(!Number.isSafeInteger(startedAt)||startedAt<=0)return false;
  for(let p=path;;p=dirname(p)){
    if(lstatSync(p,{bigint:true}).ctimeNs>=BigInt(startedAt)*1000000n)return false;
    if(p===workspace)return true;
  }
}
export function attributionFileText(config,target,root,path,expectedDigest,workspace=root,startedAt) {
  const rel=relative(workspace,path),business=target.type==='business';
  if (!digest(expectedDigest) || !within(workspace,path) || business && isSensitiveWorkspacePath(rel) ||
      !attributionFileAllowed(config,target,root,rel,workspace)) return null;
  const stable=()=>startedAt===undefined || predatesLaunch(workspace,path,startedAt);
  try {
    if(realpathSync(path)!==path || !stable() || !attributionPolicyCurrent(config,[target.sourceProject,target.project]))return null;
    const bytes=readBoundedFile(path,1024*1024);
    if (fingerprint(bytes)!==expectedDigest || business && bytes.includes(0) || realpathSync(path)!==path || !stable()) return null;
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  } catch { return null; } // The current source is not provable; the original receipt is still readable.
}

function inspectGrant(config, request, {bind = false, recheckPaths = false} = {}) {
  const checked = configuredGrant(config, request);
  if (!checked) return null;
  const {scope, declared, files} = checked;
  if (scope) {
    try {
      if (deliveryRepositoryDigest(config, request.project, scope.root) !== request.repositoryDigest) return null;
      if (bind && !(checked.stillBound = bindRepository(config.projects[request.project], scope.root, request.repositoryDigest,recheckPaths))) return null;
      if (recheckPaths) {
        checked.pathsCurrent = preparePathOwnership(scope.root,declared,files);
        if (!checked.pathsCurrent) return null;
      } else if (!inspectPaths(scope.root,declared,files)) return null;
    } catch { return null; }
  }
  return checked;
}
// Check concrete executor files immediately before use. A configured prefix
// alone is never returned as a verified directory or a recursive write grant.
export function deliveryTargetGrant(config, request) {
  const checked = inspectGrant(config,request);
  return checked && { policyDigest:checked.policyDigest, ...(checked.files?.length && { verifiedPaths: [...checked.files] }) };
}
// Store-only preparation for one local claim/intent, never an executor path
// grant. SQLite does not lock the filesystem; external work must independently
// verify the same repository and concrete paths immediately before acting.
export function prepareDeliveryGrant(config, request, {recheckPaths = false} = {}) {
  if (own(request,'paths')) return null;
  const checked = inspectGrant(config,request,{bind:true,recheckPaths});
  if (!checked) return null;
  const key = fingerprint(request), declaredKey = checked.scope && fingerprint(checked.declared);
  return liveRequest => {
    if (fingerprint(liveRequest) !== key) return null;
    const live = configuredGrant(config, liveRequest);
    if (live?.policyDigest !== checked.policyDigest || live.scope && fingerprint(live.declared) !== declaredKey) return null;
    if (checked.stillBound && !checked.stillBound()) return null;
    if (checked.pathsCurrent && !checked.pathsCurrent()) return null;
    return {policyDigest:checked.policyDigest};
  };
}
