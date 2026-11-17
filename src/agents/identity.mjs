import {realpathSync,existsSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
export const canonicalInstancePath = p => {try{return realpathSync(p);}catch{return resolve(p);}};
export function bundledAgentRoot(backend){let p=dirname(fileURLToPath(import.meta.resolve(backend==='pi'?'@earendil-works/pi-coding-agent':'@anthropic-ai/claude-agent-sdk')));while(!existsSync(join(p,'package.json'))&&dirname(p)!==p)p=dirname(p);return canonicalInstancePath(p);}
export function captureAgentInstance(kind,entry,profileRoot){return Object.freeze({kind,...(entry?{executable:canonicalInstancePath(entry)}:{}),...(profileRoot?{profileRoot:canonicalInstancePath(profileRoot)}:{})});}
// Keep legacy Codex IDs byte-for-byte stable; other adapters own a namespace.
export const backendOf = id => id?.includes(':') ? id.slice(0, id.indexOf(':')) : 'codex';
export const nativeId = id => id?.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
export const sessionId = (backend, id) => backend === 'codex' ? id : `${backend}:${id}`;

export const displayId = id => backendOf(id) === 'pi' ? id : nativeId(id);

export function validateCreatedSession(validate,session){const result=validate?.(session);if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new Error('创建身份校验必须同步完成。');}}
