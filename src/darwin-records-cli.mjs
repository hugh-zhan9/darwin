import { openDarwinRecords } from './darwin-records.mjs';
import { readDecisionInbox, readTaskIndex } from './darwin-decision-inbox.mjs';
import { checkHistoryEvidence } from './darwin-history-evidence.mjs';

const MAX_INPUT=16*1024;
const USAGE='用法：darwin agent records --project NAME [--config PATH] list [KIND] | inbox | tasks | show ID | check-history ID | export ID | add KIND --confirm | handoff-session SESSION --confirm | reopen ID REV --confirm | review ID REV --confirm | edit ID REV --confirm | resolve ID REV --confirm。修改内容从标准输入读取 JSON。';
const MUTATION=new Set(['add','handoff-session','reopen','review','edit','resolve']);

function parse(args) {
  const opts={}, positional=[];
  for(let i=0;i<args.length;i++) {
    const arg=args[i];
    if(arg==='--confirm') {
      if(opts.confirm)throw new Error(USAGE);
      opts.confirm=true;
    } else if(arg==='--project'||arg==='--config') {
      const key=arg.slice(2);
      if(opts[key]||!args[i+1]||args[i+1].startsWith('--'))throw new Error(USAGE);
      opts[key]=args[++i];
    } else if(arg.startsWith('--'))throw new Error(USAGE);
    else positional.push(arg);
  }
  const [command,target,rev,extra]=positional;
  const writes=MUTATION.has(command);
  if(!opts.project||writes!==!!opts.confirm||extra)throw new Error(USAGE);
  if(command==='inbox'||command==='tasks') {
    if(target||rev)throw new Error(USAGE);
  } else if(command==='list') {
    if(rev)throw new Error(USAGE);
  } else if(['show','export','check-history','add','handoff-session'].includes(command)) {
    if(!target||rev)throw new Error(USAGE);
  } else if(!writes||!target||!/^[1-9][0-9]{0,6}$/.test(rev??''))throw new Error(USAGE);
  return {...opts,command,target,revision:rev&&Number(rev),writes};
}

async function readInput(input) {
  const buffers=[];let size=0;
  for await(const chunk of input) {
    const buffer=Buffer.from(chunk);
    size+=buffer.length;
    if(size>MAX_INPUT)throw new Error('输入超过记录上限。');
    buffers.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(buffers).toString('utf8')); }
  catch { throw new Error('请输入有效的 JSON。'); }
}

export async function runDarwinRecordsCli(args, {
  loadConfig, inspectSession, input=process.stdin, output=console.log, openRecords=openDarwinRecords, clock=Date.now,
}={}) {
  if(args.length===1&&args[0]==='--help') { output(USAGE); return; }
  const {command,target,revision,writes,project,config}=parse(args);
  if(typeof loadConfig!=='function')throw new Error('未接入 Darwin 本机配置。');
  const loaded=loadConfig(config,project);
  const records=openRecords({...loaded,project});
  const data=writes?await readInput(input):undefined;
  const invoke={
    inbox:()=>readDecisionInbox({records,config:loaded,project,inspectSession,clock}),
    tasks:()=>readTaskIndex({config:loaded,project,clock}),
    list:()=>records.list(target), show:()=>records.get(target), export:()=>records.exportHandoff(target),
    add:()=>records.add(target,data),
    'check-history':()=>checkHistoryEvidence(loaded.root,records.get(target)),
    'handoff-session':()=>{
      if(!data||Object.keys(data).length!==1||typeof data.next!=='string'||typeof inspectSession!=='function')
        throw new Error('请用 JSON {"next":"下一步"}，并指定准确会话 ID。');
      const receipt=inspectSession(loaded,project,target);
      const turn=receipt.lastTurn;
      if(!turn)throw new Error('此会话没有可交接的目标回执。');
      const bounded=(value,limit=600)=>{
        const safe=String(value).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu,' ');
        let kept='',bytes=0;
        for(const ch of safe) {
          bytes+=Buffer.byteLength(ch);
          if(bytes>limit-3)return kept+'…';
          kept+=ch;
        }
        return kept;
      };
      const prefix='Darwin '+receipt.id+' / '+turn.id;
      const evidence=(turn.evidence??[]).filter(step=>step.fact);
      const verified=(turn.verifiedArtifacts??[]).slice(0,4).map((fact,i)=>({
        source:prefix+' / verification '+(i+1),
        finding:bounded('已核实单个文件的语法（不等于目标验收）：'+JSON.stringify(fact)),
      }));
      const observed=[...verified,...evidence.slice(-(8-verified.length)).map((step,i)=>({
        source:prefix+' / observation '+(i+1),
        finding:bounded(step.action+' '+step.state+': '+JSON.stringify(step.fact)),
      }))];
      const unknown=[prefix+' / 最近一轮状态为 '+turn.state+'；不等于已验收整个目标。',
        receipt.writerPresent?'会话写入者仍存在；不接管或重放。':null,
        ...evidence.filter(step=>step.state==='unknown'||step.fact.outcome==='unknown').slice(-6).map(step=>
          bounded('待人工核对、不重放：'+step.action+' '+JSON.stringify(step.fact))),
      ].filter(Boolean);
      return records.add('handoff',{goal:bounded(turn.prompt),observed,unknown,next:data.next});
    }, reopen:()=>records.reopenHistory(target,revision,data),
    review:()=>records.reviewRapport(target,revision,data), edit:()=>records.editRapport(target,revision,data),
    resolve:()=>records.resolveObjection(target,revision,data),
  };
  const result=await invoke[command]();
  output(JSON.stringify(result,null,2));
  return result;
}
