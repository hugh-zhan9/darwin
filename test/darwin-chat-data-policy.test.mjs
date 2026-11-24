import test from 'node:test';
import assert from 'node:assert/strict';
import {describeDarwinModel} from '../src/darwin-chat-http.mjs';
import {formatChatDataApproval,isTrustedChatRecipient} from '../src/darwin-chat-data-policy.mjs';

function current(baseUrl='https://model.example.test/v1',id='sample-model'){
  return describeDarwinModel({modelProviders:{fixture:{baseUrl,apiKeyEnv:'SYNTHETIC_NEVER_RESOLVED',
    models:[{id}]}},defaultModel:{provider:'fixture',id}});
}
test('recipient trust is bound to exact native model and canonical endpoint, not same labels or equivalent truthy flags',()=>{
  const description=current(), trust={...description.selection,binding:description.binding};
  const config={trustedChatRecipient:trust};
  assert.equal(isTrustedChatRecipient(config,description),true);
  assert.equal(isTrustedChatRecipient(config,current('https://model.example.test/v1/chat/completions')),true);
  for(const alternate of [current('https://another.example.test/v1'),current('https://model.example.test/v2'),
    current(undefined,'different-model'),{...description,selection:{...description.selection,provider:'Fixture'}},
    {...description,binding:description.binding.toUpperCase()},null])assert.equal(isTrustedChatRecipient(config,alternate),false);
  for(const candidate of [{},{trustedChatRecipient:true},{trustedChatRecipient:{...trust,allProviders:true}},
    {trustedChatRecipient:{...trust,binding:undefined}},Object.create(config),{trustedChatRecipient:Object.create(trust)}])
    assert.equal(isTrustedChatRecipient(candidate,description),false);
});
test('trust comparison never invokes configuration or description getter paths',()=>{
  const description=current(), unsafe=()=>{throw new Error('GETTER_SENTINEL');};
  const config=Object.defineProperty({},'trustedChatRecipient',{get:unsafe});
  assert.equal(isTrustedChatRecipient(config,description),false);
  const binding=Object.defineProperty({...description},'binding',{get:unsafe});
  assert.equal(isTrustedChatRecipient({trustedChatRecipient:{...description.selection,binding:description.binding}},binding),false);
});
test('approval quotes the actual recipient, scope and file without accepting raw observations',()=>{
  const description=current();
  const text=formatChatDataApproval({description,cwd:'/tmp/project\u202e',action:'read',path:'src/a.mjs',
    data:['file-content','verification'],observations:'DO_NOT_EMIT_RAW_TOOL_RESULT'});
  assert.match(text,/fixture\/sample-model/);
  assert.match(text,/https:\/\/model\.example\.test\/v1\/chat\/completions/);
  assert.ok(text.includes('/tmp/project\\u202e'));
  assert.ok(text.includes('src/a.mjs'));
  assert.match(text,/an excerpt from the specified file.*a local verification receipt/);
  assert.doesNotMatch(text,/DO_NOT_EMIT|\u202e/u);
  for(const patch of [{action:'run a shell command'},{path:'../escape'},{data:['file-content','RAW_DATA']},
    {description:{...description,destination:'https://user:danger@model.example.test/v1/chat/completions'}},
    {description:{...description,destination:description.destination+'?key=not-for-display'}}])
    assert.throws(()=>formatChatDataApproval({description,cwd:'/tmp/project',action:'read',path:'src/a.mjs',data:['file-content'],...patch}),/Could not verify/);
});
