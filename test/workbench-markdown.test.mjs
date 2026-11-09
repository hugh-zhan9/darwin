import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
const dir=mkdtempSync('/tmp/god-markdown-test-');symlinkSync(resolve('node_modules'),join(dir,'node_modules'));
buildSync({entryPoints:['packages/god-ui/markdown.jsx'],outfile:join(dir,'markdown.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
const {Markdown}=await import(pathToFileURL(join(dir,'markdown.mjs')));test.after(()=>rmSync(dir,{recursive:true,force:true}));
const render=text=>renderToStaticMarkup(React.createElement(Markdown,{text}));
test('GFM renders tables, inline emphasis, links, lists, task lists and fenced code',()=>{
 const html=render('# 标题\n\n| 关注点 | 证据 |\n| --- | --- |\n| **日期** | `record_date` |\n\n[飞书文档](https://example.test/prd)\n\n- [x] 完成\n- 普通项\n  - 子项\n\n3. 第三项\n\n> *引用*与~~删除~~\n\n```go\nx := "<tag>"\n```');
 for(const pattern of [/<h1>标题/,/<table>/,/<th scope="col">关注点/,/<strong>日期/,/<code>record_date/,/href="https:\/\/example.test\/prd"/,/<ul>/,/<ol start="3">/,/type="checkbox" disabled=""[^>]*checked=""/,/<blockquote>/,/<em>引用/,/<del>删除/,/<pre><code>x := &quot;&lt;tag&gt;&quot;/])assert.match(html,pattern);
 assert.doesNotMatch(html,/\| ---/);
});
test('source HTML is inert and dangerous links never create active URLs or images',()=>{
 const html=render('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert%281%29) [bad](data:text/html,evil) [bad](jav&#x61;script:alert%281%29) [bad](file:///etc/passwd) ![remote](https://example.test/image.png)');
 assert.doesNotMatch(html,/<script|<img|href="(?:javascript|data|file):|dangerouslySetInnerHTML/);assert.match(html,/&lt;script&gt;/);assert.match(html,/图片：remote/);assert.match(html,/rel="noopener noreferrer"/);
});
test('empty, escaped pipes, uneven table rows and unclosed code fences render without losing text',()=>{
 assert.equal(render(''),'<div class="markdown"></div>');
 const html=render('| A | B |\n|---|---|\n| x\\|y | z |\n| only |\n\n```\nunfinished <code>');
 assert.match(html,/x\|y/);assert.match(html,/only/);assert.match(html,/unfinished &lt;code&gt;/);
});

test('Mermaid fences have a diagram preview and safe empty anchors work without enabling arbitrary HTML',()=>{
 const html=render('<a id="d-cash-boundary"></a> **边界**\n\n[返回](#d-cash-boundary)\n\n```mermaid\nflowchart LR\nA-->B\n```\n\n<a id="bad" onclick="alert(1)"></a>');
 assert.match(html,/aria-label="Mermaid 图表"/);assert.match(html,/查看图表源码/);assert.doesNotMatch(html,/&lt;a id=&quot;d-cash-boundary/);assert.match(html,/id="markdown-[^"]+-d-cash-boundary"/);assert.match(html,/href="#markdown-[^"]+-d-cash-boundary"/);assert.doesNotMatch(html,/<a[^>]*onclick/);assert.match(html,/&lt;a id=&quot;bad&quot;/);
});
