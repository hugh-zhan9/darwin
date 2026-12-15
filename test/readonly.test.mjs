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

test('list and search visit sibling repositories before deeper files', t => {
  const cwd = mkdtempSync('/tmp/god-query-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(cwd + '/aaa-big/nested', { recursive: true });
  for (let i = 0; i < 120; i++) writeFileSync(cwd + `/aaa-big/file${i}`, 'unrelated');
  writeFileSync(cwd + '/aaa-big/nested/notes.txt', 'needle');
  mkdirSync(cwd + '/zzz-web');
  writeFileSync(cwd + '/zzz-web/package.json', 'needle');
  writeFileSync(cwd + '/README.md', 'needle');

  const list = projectQuery(cwd, { operation: 'list' });
  assert.deepEqual(list.results.slice(0, 3), ['README.md', 'aaa-big/', 'zzz-web/']);
  assert.equal(list.results.length, 100);
  assert.equal(list.truncated, true);
  const search = projectQuery(cwd, { operation: 'search', query: 'needle' });
  assert.deepEqual(search.results.map(result => result.path), ['README.md', 'zzz-web/package.json', 'aaa-big/nested/notes.txt']);
  assert.equal(search.truncated, false);
});

test('node_modules is listed but only traversed when explicitly selected', t => {
  const cwd = mkdtempSync('/tmp/god-query-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(cwd + '/node_modules/pkg', { recursive: true });
  writeFileSync(cwd + '/node_modules/pkg/index.js', 'needle');

  assert.deepEqual(projectQuery(cwd, { operation: 'list' }), { results: ['node_modules/'], truncated: false });
  assert.deepEqual(projectQuery(cwd, { operation: 'search', query: 'needle' }), { results: [], truncated: false });
  assert.deepEqual(projectQuery(cwd, { operation: 'list', path: 'node_modules' }), {
    results: ['node_modules/pkg/', 'node_modules/pkg/index.js'], truncated: false,
  });
  assert.deepEqual(projectQuery(cwd, { operation: 'search', path: 'node_modules', query: 'needle' }), {
    results: [{ path: 'node_modules/pkg/index.js', line: 1, text: 'needle' }], truncated: false,
  });
});

test('single-file queries and the exact result limit distinguish exhausted work from pending work', t => {
  const cwd = mkdtempSync('/tmp/god-query-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (let i = 0; i < 100; i++) writeFileSync(cwd + `/file${i}`, 'first line\nneedle\n');

  assert.deepEqual(projectQuery(cwd, { operation: 'list', path: 'file0' }), { results: ['file0'], truncated: false });
  assert.deepEqual(projectQuery(cwd, { operation: 'search', path: 'file0', query: 'needle' }), {
    results: [{ path: 'file0', line: 2, text: 'needle' }], truncated: false,
  });
  for (const operation of ['list', 'search']) {
    const { results, truncated } = projectQuery(cwd, { operation, query: 'needle' });
    assert.equal(results.length, 100);
    assert.equal(truncated, false);
  }
  writeFileSync(cwd + '/zzz.txt', 'unrelated');
  assert.equal(projectQuery(cwd, { operation: 'search', query: 'needle' }).truncated, true);
  rmSync(cwd + '/zzz.txt');
  mkdirSync(cwd + '/pending');
  assert.equal(projectQuery(cwd, { operation: 'search', query: 'needle' }).truncated, true);
  rmSync(cwd + '/file99');
  const list = projectQuery(cwd, { operation: 'list' });
  assert.equal(list.results.length, 100);
  assert.equal(list.truncated, true);

  writeFileSync(cwd + '/file0', 'needle\n'.repeat(100));
  assert.equal(projectQuery(cwd, { operation: 'search', path: 'file0', query: 'needle' }).truncated, false);
  writeFileSync(cwd + '/file0', 'needle\n'.repeat(101));
  assert.equal(projectQuery(cwd, { operation: 'search', path: 'file0', query: 'needle' }).truncated, true);
});

test('directories beyond depth 12 are listed but not expanded', t => {
  const cwd = mkdtempSync('/tmp/god-query-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const depth12 = Array(12).fill('d').join('/');
  const depth13 = depth12 + '/d';
  mkdirSync(cwd + '/' + depth13, { recursive: true });
  writeFileSync(cwd + `/${depth12}/visible.txt`, 'needle');
  writeFileSync(cwd + `/${depth13}/deeper.txt`, 'needle');

  const list = projectQuery(cwd, { operation: 'list' });
  assert.deepEqual(list.results.slice(-2), [`${depth13}/`, `${depth12}/visible.txt`]);
  assert.equal(list.truncated, true);
  const search = projectQuery(cwd, { operation: 'search', query: 'needle' });
  assert.deepEqual(search.results.map(result => result.path), [`${depth12}/visible.txt`]);
  assert.equal(search.truncated, true);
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
