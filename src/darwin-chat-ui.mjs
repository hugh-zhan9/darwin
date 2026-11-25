// Terminal presentation only. All model consent, approvals and session decisions remain in chat.
import { createInterface } from 'node:readline/promises';

export async function createDarwinChatUi({
  input=process.stdin,output=process.stdout,errorOutput=process.stderr,env=process.env,
  plain=false,commands=[],onInterrupt=()=>{},onEof=()=>{},onCyclePermission=()=>{},
}={}) {
  if(!plain&&input.isTTY&&output.isTTY&&env.TERM!=='dumb'){
    const {canUseDarwinTui,createDarwinTui}=await import('./darwin-tui.mjs');
    if(canUseDarwinTui({input,output,env})){
      const screen=createDarwinTui({input,output,commands,env});
      const offInterrupt=screen.onInterrupt(onInterrupt), offEof=screen.onEof(onEof), offCycle=screen.onCyclePermission(onCyclePermission);
      let closed=false;
      return {
        isTui:true,
        setHeader(fields){screen.setHeader(fields);},
        display(value){screen.append(value);},
        toolActivity({title,outcome,details}){screen.append('• '+title+'\n└ '+outcome+(details.length?' · Ctrl+O for details':''),{tone:'tool',details});},
        details(){screen.toggleDetails();},
        clearDetails(){screen.clearToolDetails();},
        answer(value){screen.append(value,{tone:'assistant'});},
        progress(value){screen.append(value,{tone:'tool'});},
        user(value){screen.append(value,{tone:'user'});},
        question(prompt,{signal,kind='choice',draft,echo}={}){
          return screen.question(prompt,{signal,kind:kind==='composer'?'compose':kind==='approval'?'approval':'select',draft,echo});
        },
        close(){if(closed)return;closed=true;offInterrupt();offEof();offCycle();screen.close();},
      };
    }
  }

  const rl=createInterface({input,output,completer(line){
    return [commands.filter(command=>command.startsWith(line)&&line.startsWith('/')),line];
  }});
  rl.on('SIGINT',onInterrupt);rl.once('close',onEof);
  const write=(destination,value)=>destination.write(String(value)+'\n');
  const latest=[];
  return {
    setHeader(){},
    toolActivity({title,outcome,details}){
      latest.push({title,details});
      if(latest.length>12)latest.shift();
      write(errorOutput,'• '+title+'\n  └ '+outcome+(details.length?' · /details for output':''));
    },
    clearDetails(){latest.length=0;},
    details(){
      const rows=latest.filter(card=>card.details.length);
      write(output,rows.length?rows.map(card=>card.title+'\n'+card.details.map(detail=>'  '+detail).join('\n')).join('\n'):'No tool output details in this terminal session.');
    },
    user(){},
    display(value){write(output,value);},
    answer(value){write(output,value);},
    progress(value){write(errorOutput,value);},
    async question(prompt,{signal}={}){
      try{return await rl.question(prompt,{signal});}
      catch(error){if(signal?.aborted||error.code==='ERR_USE_AFTER_CLOSE')return null;throw error;}
    },
    close(){rl.off('SIGINT',onInterrupt);rl.off('close',onEof);rl.close();},
  };
}
