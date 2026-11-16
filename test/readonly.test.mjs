import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { projectQuery } from '../src/readonly.mjs';

test('project queries allow bounded text only and deny traversal, hidden data, symlinks and command arguments', t => {
  const root = mkdtempSync('/tmp/god-query-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = root + '/project'; mkdirSync(cwd);
  writeFileSync(cwd + '/app.js', 'line 1\nfind this\n');
  writeFileSync(root + '/private.txt', 'PRIVATE');
  writeFileSync(cwd + '/.env', 'SECRET');
  writeFileSync(cwd + '/config.json', 'CREDENTIAL');
  symlinkSync(root + '/private.txt', cwd + '/link');
  symlinkSync(root, cwd + '/outside');
  assert.deepEqual(projectQuery(cwd, { operation: 'list' }), { results: ['app.js'], truncated: false });
  assert.equal(projectQuery(cwd, { operation: 'read', path: 'app.js' }).text, 'line 1\nfind this\n');
  assert.equal(projectQuery(cwd, { operation: 'search', query: 'find' }).results[0].line, 2);
  for (const path of ['../private.txt', root + '/private.txt', '.env', 'config.json', 'link', 'outside/private.txt']) {
    for (const operation of ['list', 'read', 'search']) assert.throws(() => projectQuery(cwd, { operation, path, query: 'PRIVATE' }));
  }
  assert.throws(() => projectQuery(cwd, { operation: 'read', path: 'app.js', cmd: 'touch pwned' }));
  assert.throws(() => projectQuery(cwd, { operation: 'exec', path: 'app.js' }));
  assert.throws(() => projectQuery(cwd, { operation: 'search', query: '' }));
  assert.throws(() => projectQuery(cwd, { operation: 'read', path: '.', offset: -1 }));
  writeFileSync(cwd + '/large.txt', 'a'.repeat(1024 * 1024 + 1));
  assert.throws(() => projectQuery(cwd, { operation: 'read', path: 'large.txt' }));
  writeFileSync(cwd + '/binary', Buffer.from([0, 1, 2]));
  assert.throws(() => projectQuery(cwd, { operation: 'read', path: 'binary' }));
  writeFileSync(cwd + '/long.txt', 'a'.repeat(30000));
  const chunk = projectQuery(cwd, { operation: 'read', path: 'long.txt' });
  assert.equal(chunk.text.length, 24000); assert.equal(chunk.truncated, true);
  assert.equal(projectQuery(cwd, { operation: 'read', path: 'long.txt', offset: chunk.nextOffset }).text.length, 6000);
  mkdirSync(cwd + '/empty');
  assert.deepEqual(projectQuery(cwd, { operation: 'list', path: 'empty' }), { results: [], truncated: false });
  for (let i = 0; i < 101; i++) writeFileSync(cwd + `/empty/file${i}`, 'match');
  assert.equal(projectQuery(cwd, { operation: 'list', path: 'empty' }).results.length, 100);
  assert.equal(projectQuery(cwd, { operation: 'list', path: 'empty' }).truncated, true);
});

test('host-selected query roots permit only a bounded index and preserve all single-root safety rules', async t => {
  const { projectQueryRoots } = await import('../src/readonly.mjs');
  const root=mkdtempSync('/tmp/god-query-roots-');t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const name of ['a','b']){mkdirSync(root+'/'+name);writeFileSync(root+'/'+name+'/file.txt',name);}
  writeFileSync(root+'/outside.txt','private');writeFileSync(root+'/b/.env','secret');symlinkSync(root+'/outside.txt',root+'/b/link');
  const roots=[root+'/a',root+'/b'];
  assert.equal(projectQueryRoots(roots[0],{operation:'read',path:'file.txt'},roots).text,'a');
  assert.equal(projectQueryRoots(roots[0],{operation:'read',path:'file.txt',repoIndex:1},roots).text,'b');
  for(const repoIndex of [-1,2,0.5,'1'])assert.throws(()=>projectQueryRoots(roots[0],{operation:'list',repoIndex},roots));
  for(const path of ['../outside.txt','.env','link'])assert.throws(()=>projectQueryRoots(roots[0],{operation:'read',path,repoIndex:1},roots));
  assert.throws(()=>projectQueryRoots(roots[0],{operation:'list',repoIndex:0}));
  assert.deepEqual(projectQueryRoots(roots[0],{operation:'list'}),projectQuery(roots[0],{operation:'list'}));
});
