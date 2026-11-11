import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, lstatSync, readlinkSync, symlinkSync, unlinkSync, renameSync, rmSync, chmodSync, readdirSync, realpathSync, constants } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import { Service, plist, LABEL, serviceEnvironment } from '../src/service.mjs';
import { mutex } from '../src/instance.mjs';
import { loadConfig } from '../src/config.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const present=path=>{try{lstatSync(path);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}};
export function assertRenameTargets(target,root){if(present(target)||present(root))throw new Error('Darwin 应用或数据目录已存在，未覆盖。');}
function desktopPids(app){const entries=[join(app,'Contents/MacOS/god-desktop'),join(app,'Contents/MacOS/darwin-desktop')];return run('/bin/ps',['-axo','pid=,comm=']).split('\n').flatMap(line=>{const m=/^\s*(\d+)\s+(.+)$/.exec(line);return m&&entries.includes(m[2])?[Number(m[1])]:[];});}
async function stopDesktop(app){const pids=desktopPids(app);for(const pid of pids){try{process.kill(pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}}const deadline=Date.now()+10000;while(desktopPids(app).length){if(Date.now()>deadline)throw new Error('旧桌面进程未退出，未替换应用。');await new Promise(r=>setTimeout(r,100));}return pids.length>0;}
function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, { encoding: 'utf8', stdio: 'pipe', timeout: 60000, ...options });
  if (result.error || result.status !== 0) throw new Error(`${bin}: ${result.error?.message ?? result.stderr?.trim() ?? result.status}`);
  return result.stdout;
}
const copy = (source, destination) => cpSync(source, destination, { recursive: true, dereference: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
  filter: path => !lstatSync(path).isSocket() });

export function migratedConfig(raw, config, dataDir) {
  return { ...raw, projects: config.projects, stateDir: config.stateDir, socketPath: config.socketPath,
    ...(config.claudeBin ? { claudeBin: config.claudeBin } : {}), tasksDir: join(dataDir, 'tasks') };
}

// Restore persistent files without unlinking a shared backend's live Unix socket.
function restoreState(snapshot, target) {
  for (const item of readdirSync(target, { withFileTypes: true })) {
    const path = join(target, item.name);
    if (item.isSocket()) continue;
    if (item.isDirectory()) restoreState(snapshot && existsSync(join(snapshot, item.name)) ? join(snapshot, item.name) : '', path);
    else unlinkSync(path);
  }
  if (snapshot) copy(snapshot, target);
}

export function rollbackProjectMove(move){
  if(present(move.from)){
    if(!lstatSync(move.from).isSymbolicLink()||resolve(dirname(move.from),readlinkSync(move.from))!==move.to)throw new Error('原工程位置已被其他对象占用，保留迁移目录待核实。');
    unlinkSync(move.from);
  }
  renameSync(move.to,move.from);
}

export function rollbackAppData({root,oldDataRoot,backup,renaming,createdData,snapshot,swapped,stateDir}){
      if (createdData) renameSync(root, join(backup, 'failed-app-data'));
      if(renaming&&existsSync(join(backup,'previous-data'))){try{unlinkSync(oldDataRoot);}catch(e){if(e.code!=='ENOENT')throw e;}renameSync(join(backup,'previous-data'),oldDataRoot);}
      if (snapshot && swapped) restoreState(join(backup, 'state'), stateDir);
}

export async function verifyAppHealth(service, doctor) {
  // The initial heartbeat can precede the asynchronous Feishu handshake.
  await service.until(() => {
    const status = service.status();
    return status.ready && status.health?.state === 'current' && status.health.feishu === 'connected';
  }, '应用飞书连接未在启动期限内就绪。');
  const report = doctor();
  if (!report.ok || report.runtime?.feishu !== 'connected') throw new Error('应用健康检查未通过。');
}

// Only an explicitly requested, same-directory project rename may change the stored scope.
export function migrateRenamedProjectScope(config,move){
  if(realpathSync(move.from)!==realpathSync(move.to))throw new Error('工程迁移目录身份不匹配。');
  const next={...config,projects:relocatedConfig(config.projects,move.from,move.to)};
  const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const scope=c=>digest({targetScope:digest({legacyScope:digest({appId:c.appId,owner:c.ownerOpenId,bot:c.botOpenId,groups:c.allowedGroupIds,projects:c.projects,socket:c.socketPath}),targetSchema:1}),workitemSchema:4});
  const dbPath=join(config.stateDir,'gateway.sqlite');if(!lstatSync(dbPath).isFile())throw new Error('原数据库不存在，未迁移。');
  const db=new DatabaseSync(dbPath);
  try{
    db.exec('BEGIN IMMEDIATE');
    const read=key=>db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value;
    if(read('workitem_schema')!=='4'||read('target_schema')!=='1'||read('scope')!==scope(config))throw new Error('原数据库身份或版本与迁移前配置不匹配，未更新。');
    const changed=db.prepare("UPDATE metadata SET value=? WHERE key='scope' AND value=?").run(scope(next),scope(config));
    if(changed.changes!==1)throw new Error('数据库身份并发变化，未更新。');
    db.exec('COMMIT');return next;
  }catch(e){db.exec('ROLLBACK');throw e;}finally{db.close();}
}

export function relocatedConfig(value,from,to){
  if(typeof value==='string')return value===from||value.startsWith(from+'/')?to+value.slice(from.length):value;
  if(Array.isArray(value))return value.map(v=>relocatedConfig(v,from,to));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,relocatedConfig(v,from,to)]));
  return value;
}

export function installationEnvironment(current, previous, home, root) {
  return { ...serviceEnvironment(current, previous, home), GOD_DATA_DIR: root };
}

export async function installApp({ sourceRoot = repository, bundle = join(repository, 'dist/Darwin.app'), home = homedir(), label = LABEL, timeoutMs = 30000, projectMove } = {}) {
  if (process.platform !== 'darwin') throw new Error('应用安装仅支持 macOS。');
  sourceRoot = realpathSync(sourceRoot); bundle = realpathSync(bundle);
  if(projectMove&&(projectMove.from!==sourceRoot||!projectMove.to.startsWith(dirname(sourceRoot)+'/')||projectMove.to===sourceRoot||present(projectMove.to)))throw new Error('工程迁移目标无效或已占用。');
  const manifest = JSON.parse(readFileSync(join(bundle, 'Contents/Resources/app/build.json'), 'utf8'));
  if (manifest.appId !== LABEL || manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error('应用标识或架构不匹配。');
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  const target = join(home, 'Applications/Darwin.app');
  const legacyTarget=join(home,'Applications/God Gateway.app'),legacyRoot=join(home,'Library/Application Support/god');
  let oldTarget=target,oldDataRoot;
  // Never register temporary HOME/test-label fixtures with the real user's LaunchServices.
  const registerDesktop = home === userInfo().homedir && label === LABEL;
  const registrar = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  const root = join(home, 'Library/Application Support/darwin');oldDataRoot=root;
  const codeRoot = join(target, 'Contents/Resources/app'), executable = join(target, 'Contents/MacOS/darwin');
  mkdirSync(dirname(target), { recursive: true });
  const stage = mkdtempSync(join(dirname(target), '.god-install-'));
  const stagedApp = join(stage, 'Darwin.app');
  let release;
  try {
    // Node's copyFile clone flags are not implemented by every macOS Node build.
    // Native cp uses APFS copy-on-write and preserves relative dependency symlinks.
    run('/bin/cp', ['-cR', bundle, stagedApp]);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp]);
    run(join(stagedApp, 'Contents/MacOS/darwin'), ['--version'], { cwd: '/tmp', env: { HOME: home, PATH: '/usr/bin:/bin' } });
    release = mutex(join(home, '.local/state/god-service-control.sqlite'));
    const descriptorPath = join(home, 'Library/LaunchAgents', `${label}.plist`);
    let oldService, previous;
    if (existsSync(descriptorPath)) {
      previous = readFileSync(descriptorPath);
      const descriptor = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', descriptorPath]));
      const oldRoot = descriptor.EnvironmentVariables?.GOD_PROJECT_ROOT;
      if (oldRoot === legacyRoot) {
        oldTarget=legacyTarget;oldDataRoot=legacyRoot;
        if(lstatSync(oldTarget).isSymbolicLink()||lstatSync(oldDataRoot).isSymbolicLink())throw new Error('旧应用或数据目录不是独立目录，未迁移。');
        oldService=new Service({root:legacyRoot,codeRoot:join(legacyTarget,'Contents/Resources/app'),executable:join(legacyTarget,'Contents/MacOS/god'),home,label,timeoutMs});
      }
      else if (oldRoot === root) oldService = new Service({ root, codeRoot, executable, home, label, timeoutMs });
      else if (oldRoot === sourceRoot) oldService = new Service({ root: sourceRoot, home, label, timeoutMs });
      else throw new Error('已有服务不属于此应用或当前仓库，未覆盖。');
      oldService.descriptor(); oldService.assertLinks();
    }
    if (present(target) && (!oldService?.executable || lstatSync(target).isSymbolicLink())) throw new Error('应用位置已被其他文件占用，未覆盖。');
    const renaming=oldDataRoot!==root;
    if(renaming)assertRenameTargets(target,root);
    const migrating = !oldService?.executable;
    if (migrating && present(root)) throw new Error('应用数据目录已存在；未覆盖，请先核对已有安装。');
    const configRoot = migrating ? sourceRoot : oldDataRoot;
    let config = loadConfig(join(configRoot, 'config.json'), {}, false);
    if (!existsSync(join(configRoot, '.env'))) throw new Error('缺少 .env。');
    const links = ['darwin', '.darwin', 'god', '.god'].map(name => join(home, '.local/bin', name));
    const oldLinks = links.map(path => {
      try {
        if (!lstatSync(path).isSymbolicLink()) throw new Error(`命令入口已被其他文件占用：${path}`);
        const value = readlinkSync(path);
        if (!oldService || !oldService.ownsEntry(resolve(dirname(path), value))) throw new Error(`命令入口属于其他安装：${path}`);
        return value;
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    });
    const wasRunning = Boolean(oldService?.loaded());
    const serviceEnv = installationEnvironment(process.env, oldService?.descriptor()?.EnvironmentVariables, home, root);
    const codexBin = new Service({ root: configRoot, home, env: serviceEnv }).binary('codex');
    const backups = join(home, '.local/state/god-app-backups');
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    const backup = mkdtempSync(join(backups, new Date().toISOString().replaceAll(':', '-') + '-'));
    chmodSync(backup, 0o700);
    let newService, swapped = false, savedApp = false, touchedService = false, snapshot = false, createdData = false, registrationRecoveryIssue = false,desktopWasRunning=false,projectMoved=false;
    try {
      await oldService?.stopLoaded();
      if(registerDesktop){desktopWasRunning=desktopPids(oldTarget).length>0;await stopDesktop(oldTarget);}
      if (!oldService) await new Service({ root: sourceRoot, home }).stopLegacy();
      if (existsSync(config.stateDir)) { copy(config.stateDir, join(backup, 'state')); snapshot = true; }
      copy(join(configRoot, 'config.json'), join(backup, 'config.json'));
      copy(join(configRoot, '.env'), join(backup, '.env'));
      chmodSync(join(backup, '.env'), 0o600);
      if (existsSync(config.tasksDir)) copy(config.tasksDir, join(backup, 'tasks'));
      if (previous) writeFileSync(join(backup, 'service.plist'), previous, { mode: 0o600 });
      writeFileSync(join(backup, 'installation.json'), JSON.stringify({ configRoot, target, oldLinks, wasRunning, build: manifest }, null, 2), { mode: 0o600 });
      if(projectMove){
        if(present(projectMove.to))throw new Error('工程目标已被占用，未移动。');
        renameSync(projectMove.from,projectMove.to);projectMoved=true;symlinkSync(projectMove.to,projectMove.from);
        config=migrateRenamedProjectScope(config,projectMove);
      }
      if(renaming){
        mkdirSync(root,{mode:0o700});createdData=true;copy(oldDataRoot,root);
        const raw=JSON.parse(readFileSync(join(root,'config.json'),'utf8'));
        writeFileSync(join(root,'config.json'),JSON.stringify({...relocatedConfig(raw,oldDataRoot,root),projects:config.projects},null,2)+'\n',{mode:0o600});
      }
      if (migrating) {
        mkdirSync(root, { recursive: true, mode: 0o700 }); createdData = true;
        const raw = JSON.parse(readFileSync(join(configRoot, 'config.json'), 'utf8'));
        writeFileSync(join(root, 'config.json'), JSON.stringify(migratedConfig(raw, config, root), null, 2) + '\n', { mode: 0o600 });
        copy(join(configRoot, '.env'), join(root, '.env')); chmodSync(join(root, '.env'), 0o600);
        if (existsSync(config.tasksDir)) copy(config.tasksDir, join(root, 'tasks'));
        if (existsSync(join(configRoot, '.state'))) copy(join(configRoot, '.state'), join(root, '.state'));
      }
      mkdirSync(join(root, '.state'), { recursive: true, mode: 0o700 });
      if (existsSync(oldTarget)) { renameSync(oldTarget, join(backup, 'previous.app')); savedApp = true; }
      renameSync(stagedApp, target); swapped = true;
      if (registerDesktop) run(registrar, ['-f', target]);
      newService = new Service({ root, codeRoot, executable, home, env: serviceEnv, label, timeoutMs });
      mkdirSync(dirname(descriptorPath), { recursive: true, mode: 0o700 });
      mkdirSync(dirname(links[0]), { recursive: true });
      touchedService = true;
      writeFileSync(descriptorPath, plist({ root, executable, codexBin, env: serviceEnv, label }), { mode: 0o600 });
      for (const path of links) { try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } symlinkSync(executable, path); }
      await newService.startLoaded();
      await verifyAppHealth(newService, () => JSON.parse(run(executable, ['doctor', '--json'], { env: { ...serviceEnv, GOD_DATA_DIR: root } })));
      if(renaming){renameSync(oldDataRoot,join(backup,'previous-data'));symlinkSync(root,oldDataRoot);}
      if(registerDesktop&&desktopWasRunning)run('/usr/bin/open',[target]);
      console.log(`已安装：${target}\n配置：${root}\n备份：${backup}\n构建：${manifest.build.slice(0, 12)}\nPID：${newService.status().pid}；飞书已连接。`);
      return { target, root, backup, build: manifest.build };
    } catch (error) {
      // Never replace a bundle while its process might still be running.
      if (newService && touchedService) await newService.stopLoaded();
      if (swapped) { if(registerDesktop) {try {run(registrar,['-u',target]);} catch { registrationRecoveryIssue = true; }} renameSync(target, join(stage, 'failed.app')); }
      if (savedApp) { renameSync(join(backup, 'previous.app'), oldTarget); if(registerDesktop){try{run(registrar,['-f',oldTarget]);}catch{registrationRecoveryIssue=true;}} }
      if (touchedService) {
        if (previous) writeFileSync(descriptorPath, previous, { mode: 0o600 });
        else rmSync(descriptorPath, { force: true });
        for (const [index, path] of links.entries()) {
          try { unlinkSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          if (oldLinks[index] !== null) symlinkSync(oldLinks[index], path);
        }
      }
      if(projectMoved)rollbackProjectMove(projectMove);
      rollbackAppData({root,oldDataRoot,backup,renaming,createdData,snapshot,swapped:swapped||projectMoved,stateDir:config.stateDir});
      if (wasRunning) await oldService.startLoaded();
      if(registerDesktop&&desktopWasRunning)run('/usr/bin/open',[oldTarget]);
      throw new Error(`应用安装失败，已恢复原安装。备份：${backup}；原因：${error.message}${registrationRecoveryIssue ? '；桌面入口注册未确认，需重新核实。' : ''}`, { cause: error });
    }
  } finally { release?.(); rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 3) throw new Error('用法：npm run install:app -- [应用路径]');
    await installApp({ bundle: process.argv[2] ? resolve(process.argv[2]) : undefined });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
