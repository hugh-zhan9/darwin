import test from 'node:test';
import assert from 'node:assert/strict';
import {describeToolProgress} from '../src/darwin-chat-progress.mjs';
test('tool cards distinguish observed edits from denied or indeterminate ones without claiming task verification',()=>{
  const packet={action:'edit',fact:{path:'example.mjs',outcome:'applied'},edit:{path:'example.mjs',find:'line before',replace:'line after'},durationMs:15};
  const observed=describeToolProgress({...packet,state:'observed'});
  assert.equal(observed.title,'Edited example.mjs');
  assert.match(observed.outcome,/not task verification/);
  assert.deepEqual(observed.details,['- "line before"','+ "line after"']);
  for(const state of ['rejected','unknown','writing']){
    const item=describeToolProgress({...packet,state});
    assert.doesNotMatch(item.title,/^Edited/);
    assert.deepEqual(item.details,[]);
  }
  assert.match(describeToolProgress({...packet,state:'unknown'}).outcome,/No replay/);
  assert.equal(describeToolProgress({action:'finish',state:'observed',reasoning_content:'private'}),null);
});
test('read details use bounded sanitized excerpts and do not retain arbitrary event fields',()=>{
  const read=describeToolProgress({action:'read',state:'observed',fact:{path:'example.mjs',from:1},
    result:{excerpt:'\x1b[clear'+ 'x'.repeat(3000),totalLines:2,reasoning_content:'provider private'}});
  assert.equal(read.title,'Read example.mjs');
  assert.ok(read.details[1].length<=1200);
  assert.doesNotMatch(JSON.stringify(read),/provider private|\\u001b/);
});
