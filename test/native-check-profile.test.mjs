import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,lstatSync,realpathSync,symlinkSync,unlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {captureSyntaxCheck,syntaxCheckUnchanged} from '../packages/god-core/native-check-profile.mjs';
test('unrelated shared-directory entry changes do not change the declared input path, while replacement and ignored bytes do',t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'darwin-profile-inputs-'))),cwd=join(root,'repo'),target=join(cwd,'ignored.mjs');mkdirSync(cwd);writeFileSync(join(cwd,'.gitignore'),'ignored.mjs\n');writeFileSync(target,'export const value=1;\n');let unrelated;t.after(()=>{rmSync(root,{recursive:true,force:true});if(unrelated)rmSync(unrelated,{recursive:true,force:true});});
 const check={id:'syntax',argv:[process.execPath,'--check',target],reuseProfile:'node-mjs-syntax/v1'};
 // D-008 qualifies only this runtime; unqualified packages must reject reuse,
 // not manufacture a proof or skip checking their runtime capability.
 if(process.platform!=='darwin'||process.arch!=='arm64'||process.version!=='v26.8.2'){
  assert.throws(()=>captureSyntaxCheck(check,cwd),error=>error.code==='check_profile_unverified');
  t.diagnostic(`node-mjs-syntax/v1 unavailable on ${process.platform}/${process.arch}/${process.version}; explicit rejection verified`);return;
 }
 const proof=captureSyntaxCheck(check,cwd),beforeTarget=lstatSync(target,{bigint:true}),beforeRoot=lstatSync(cwd,{bigint:true}),beforeShared=lstatSync(realpathSync(tmpdir()),{bigint:true});
 unrelated=mkdtempSync(join(tmpdir(),'darwin-unrelated-sibling-'));const afterShared=lstatSync(realpathSync(tmpdir()),{bigint:true});assert.notEqual(afterShared.ctimeNs,beforeShared.ctimeNs);assert.equal(lstatSync(target,{bigint:true}).ctimeNs,beforeTarget.ctimeNs);assert.equal(lstatSync(cwd,{bigint:true}).ctimeNs,beforeRoot.ctimeNs);assert.equal(syntaxCheckUnchanged(proof,check,cwd),true);
 t.diagnostic(JSON.stringify({changedField:'shared /private/tmp directory ctimeNs',sourceTargetCtimeUnchanged:true,workspaceRootCtimeUnchanged:true,sharedBefore:String(beforeShared.ctimeNs),sharedAfter:String(afterShared.ctimeNs)}));
 writeFileSync(target,'export const value=2;\n');assert.equal(syntaxCheckUnchanged(proof,check,cwd),false);writeFileSync(target,'export const value=1;\n');assert.equal(syntaxCheckUnchanged(proof,check,cwd),false,'same bytes cannot erase observed file replacement/ctime');
 const next=captureSyntaxCheck(check,cwd),other=join(cwd,'other.mjs');writeFileSync(other,'export const value=1;\n');unlinkSync(target);symlinkSync(other,target);assert.equal(syntaxCheckUnchanged(next,check,cwd),false);
});
