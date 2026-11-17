import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCommand,commandInputIdentity} from '../packages/god-core/commands.mjs';
test('host command inputs attest actual filtered environment and interpolated argv without exposing values',async t=>{
 const cwd=mkdtempSync(join(tmpdir(),'darwin-command-inputs-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));const argv=[process.execPath,'-e','process.stdout.write(process.argv[1])','{project}'],options={cwd,values:{project:'fixture'},env:{PATH:process.env.PATH,LANG:'C',UNRELATED_SECRET:'never-record'}};
 const result=await runCommand(argv,options);assert.equal(result.stdout,'fixture');assert.equal(result.executionInputs.digest,commandInputIdentity(argv,options).digest);assert.ok(result.completedAt>=result.startedAt);assert.doesNotMatch(JSON.stringify(result.executionInputs),/never-record|fixture/);
 assert.equal(result.executionInputs.digest,commandInputIdentity(argv,{...options,env:{...options.env,UNRELATED_SECRET:'changed'}}).digest);assert.notEqual(result.executionInputs.digest,commandInputIdentity(argv,{...options,env:{...options.env,LANG:'en_US.UTF-8'}}).digest);assert.notEqual(result.executionInputs.digest,commandInputIdentity(argv,{...options,values:{project:'other'}}).digest);
});
test('failed commands retain input provenance without becoming success evidence',async t=>{
 const cwd=mkdtempSync(join(tmpdir(),'darwin-command-failure-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));await assert.rejects(runCommand([process.execPath,'-e','process.exit(7)'],{cwd}),error=>error.evidence?.code===7&&!!error.evidence.executionInputs&&error.evidence.completedAt>=error.evidence.startedAt);
});
test('tool identity changes invalidate reuse even at the same path',t=>{
 const cwd=mkdtempSync(join(tmpdir(),'darwin-command-tool-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));const path=join(cwd,'tool');writeFileSync(path,'#!/bin/sh\nexit 0\n');chmodSync(path,0o700);const original=commandInputIdentity([path],{cwd});writeFileSync(path,'#!/bin/sh\nexit 1\n');assert.notEqual(commandInputIdentity([path],{cwd}).digest,original.digest);assert.equal(commandInputIdentity(['missing-darwin-test-tool'],{cwd,env:{PATH:cwd}}),null);
});
test('partial direct executable identity does not attest ignored functional inputs or an indirect tool',async t=>{
 const cwd=mkdtempSync(join(tmpdir(),'darwin-partial-inputs-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));writeFileSync(join(cwd,'.gitignore'),'fixture-data\n');writeFileSync(join(cwd,'fixture-data'),'A');const argv=[process.execPath,'-e','process.stdout.write(require("fs").readFileSync("fixture-data","utf8"))'];const first=await runCommand(argv,{cwd});writeFileSync(join(cwd,'fixture-data'),'B');const second=await runCommand(argv,{cwd});assert.equal(first.executionInputs.digest,second.executionInputs.digest);assert.notEqual(first.stdout,second.stdout);
 const runner=join(cwd,'runner'),indirect=join(cwd,'indirect');writeFileSync(runner,'#!/bin/sh\nexec "'+indirect+'"\n');writeFileSync(indirect,'#!/bin/sh\nprintf A\n');chmodSync(runner,0o700);chmodSync(indirect,0o700);const a=await runCommand([runner],{cwd});writeFileSync(indirect,'#!/bin/sh\nprintf B\n');const b=await runCommand([runner],{cwd});assert.equal(a.executionInputs.digest,b.executionInputs.digest);assert.notEqual(a.stdout,b.stdout);
});
