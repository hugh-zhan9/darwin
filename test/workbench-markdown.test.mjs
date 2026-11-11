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

test('adopted Lark documents render tables, quote Markdown and honest media placeholders',()=>{
 const text='<quote-container> **基线**：保持范围。 </quote-container>\n\n<lark-table rows="2" cols="2" header-row="true"><lark-tr><lark-td>事项</lark-td><lark-td>说明</lark-td></lark-tr><lark-tr><lark-td>派息</lark-td>\n<lark-td>**核对** `cash_io`\n\n- 首项\n- 次项\n</lark-td></lark-tr></lark-table>\n\n<whiteboard token="private" width="820"/>\n<image token="private-image"/>\n\n```xml\n<lark-table>示例</lark-table>\n```';
 const html=renderToStaticMarkup(React.createElement(Markdown,{text,format:'lark'}));
 assert.match(html,/<blockquote><p><strong>基线/);assert.match(html,/<table>/);assert.match(html,/<th scope="col"><p>事项/);assert.match(html,/<strong>核对/);assert.match(html,/<li>首项/);assert.match(html,/画板内容尚未读取/);assert.match(html,/图片内容尚未读取/);assert.doesNotMatch(html,/private-image|token=|&lt;lark-tr/);assert.match(html,/<pre><code class="?[^>]*>|<pre><code>/);assert.match(html,/&lt;lark-table&gt;示例/);
});

test('Lark structural attributes cannot inject HTML and malformed content is retained',()=>{
 const lark=text=>renderToStaticMarkup(React.createElement(Markdown,{text,format:'lark'}));
 const html=lark('<lark-table header-row="true" onclick="evil()"><lark-tr><lark-td style="color:red"><script>evil()</script></lark-td><lark-td>[bad](javascript:evil)</lark-td></lark-tr><lark-tr><lark-td>保留</lark-td></lark-tr></lark-table>');
 assert.match(html,/&lt;script&gt;evil/);assert.doesNotMatch(html,/<script|onclick=|style=|href="javascript/);assert.match(html,/保留/);
 assert.match(lark('<lark-table><lark-tr>缺单元格</lark-tr></lark-table>'),/缺单元格/);
 assert.match(lark('<quote-container>未闭合'),/未闭合/);
 const nested=lark('<lark-table><lark-tr><lark-td><lark-table><lark-tr><lark-td>嵌套</lark-td></lark-tr></lark-table></lark-td></lark-tr></lark-table>');assert.equal((nested.match(/<table>/g)??[]).length,2);assert.match(nested,/嵌套/);
 assert.match(render('<whiteboard token="unchanged"/>'),/token=/);
});

test('Lark markup inside code stays literal and deep documents remain readable',()=>{
 const lark=text=>renderToStaticMarkup(React.createElement(Markdown,{text,format:'lark'}));
 const inline=lark('示例：`<image token="x"/>` 保留');assert.match(inline,/<code>&lt;image/);assert.doesNotMatch(inline,/document-media-note/);
 const fenced=lark('<quote-container>\n```xml\n</quote-container>\n```\n\n正文\n</quote-container>');assert.match(fenced,/<blockquote><pre><code>&lt;\/quote-container&gt;<\/code><\/pre><p>正文<\/p><\/blockquote>/);
 const deep=lark('<quote-container>'.repeat(2000)+'内容'+'</quote-container>'.repeat(2000));assert.match(deep,/内容/);
});

test('Lark parser respects multiline code spans and delimiter text inside fenced code',()=>{
 const lark=text=>renderToStaticMarkup(React.createElement(Markdown,{text,format:'lark'}));
 const span=lark('示例：`first\n<image token="x"/>\nlast` 保留');assert.match(span,/<code>first &lt;image/);assert.doesNotMatch(span,/document-media-note/);
 const fence=lark('<quote-container>\n```xml\ntext ``` text\n</quote-container>\n```\n\n正文\n</quote-container>');assert.match(fence,/text ``` text\n&lt;\/quote-container&gt;/);assert.match(fence,/<p>正文<\/p><\/blockquote>/);
});
