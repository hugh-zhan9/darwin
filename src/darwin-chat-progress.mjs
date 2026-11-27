// Deliberately projects observed host facts (not provider reasoning or raw events).
const captions={
  read:['Read','Reading'],list:['Listed files','Listing files'],search:['Searched files','Searching files'],
  edit:['Edited','Editing'],check:['Checked syntax','Checking syntax'],
  worker_create:['Subagent creation receipt','Dispatching subagent'],worker_list:['Listed subagents','Listing subagents'],
  worker_status:['Checked subagent status','Checking subagent status'],worker_stop:['Recorded subagent stop request','Handling subagent stop request'],
  worker_collect:['Collected subagent receipt','Collecting subagent receipt'],worker_follow_up:['Subagent follow-up receipt','Dispatching subagent follow-up'],
  objection:['Reviewed objection','Reviewing objection'],
  peer_list:['Listed peers','Listing peers'],peer_inbox:['Inspected peer inbox','Inspecting peer inbox'],
  peer_status:['Checked peer receipt','Checking peer receipt'],
  peer_propose_send:['Queued peer message','Preparing peer message'],peer_propose_reply:['Submitted peer reply','Preparing peer reply'],
};
const own=(x,k)=>Object.hasOwn(x,k);
const scrub=text=>String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2060-\u206f]/gu,'�');
const compact=(value,size=300)=>Array.from(scrub(value)).slice(0,size).join('');
const text=v=>typeof v==='string'&&v?compact(v):'';
const quote=(value,limit=600)=>JSON.stringify(compact(value,limit));
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
const ms=n=>Number.isFinite(n)&&n>=0?Math.round(n):null;
export function toolWaitTitle(action){
  return own(captions,action)?captions[action][1]+'…':'Checking tool proposal…';
}
export function describeToolProgress({action,state,fact={},result,edit,durationMs}){
  if(!own(captions,action))return null;
  const [verb,active]=captions[action];
  const details=[];
  const millis=ms(durationMs), elapsed=millis===null?'':millis>=1000?' · '+(millis/1000).toFixed(1)+'s':' · '+millis+' ms';
  if(state==='unknown'||state==='writing')return {title:active+' result unconfirmed',outcome:'No replay'+elapsed,details};
  if(state==='rejected'||fact.outcome==='denied')return {title:active+' not completed',outcome:'No tool result'+elapsed,details};
  if(state!=='observed')return null;
  const path=text(fact.path);
  let title=path?verb+' '+path:verb, outcome='Receipt recorded';
  if(action==='read') {
    outcome=text(result?.excerpt)?'Excerpt starts at line '+(count(fact.from)??1):'No text in this excerpt';
    if(count(result?.totalLines)!==null)outcome+=' · '+result.totalLines+' total';
    if(text(result?.excerpt))details.push('Excerpt:',compact(result.excerpt,1200));
  }else if(action==='list'||action==='search'){
    const total=count(fact.count)??0;
    outcome=total+(action==='list'?' file(s)':' match(es)')+(fact.limited?' · bounded results':'');
    if(action==='list'&&Array.isArray(result?.paths))for(const item of result.paths.slice(0,12))if(text(item))details.push(text(item));
    if(action==='search'&&Array.isArray(result?.matches))for(const item of result.matches.slice(0,10)) {
      if(text(item?.path))details.push(text(item.path)+(count(item.line)===null?'':':'+item.line)+(text(item.excerpt)?'  '+text(item.excerpt):''));
    }
  }else if(action==='edit'){
    if(fact.outcome!=='applied')return {title:active+' not applied',outcome:'No confirmed edit'+elapsed,details};
    outcome='Local write recorded (not task verification)';
    if(edit&&edit.path===fact.path)details.push('- '+quote(edit.find),'+ '+quote(edit.replace));
  }else if(action==='check'){
    outcome=fact.outcome==='pass'?'Syntax passed (not a task or feature test)':fact.outcome==='fail'?'Syntax failed':'Syntax result unconfirmed';
    if(count(fact.line)!==null)details.push('Line '+fact.line);
  }else if(fact.outcome==='queued')outcome='Queued locally · delivery not confirmed';
  else if(fact.outcome==='replied')outcome='Reply recorded locally';
  else if(fact.outcome==='stop')outcome='Stopped by operator';
  else if(fact.outcome==='continue')outcome='Operator chose to continue';
  return {title,outcome:outcome+elapsed,details};
}
