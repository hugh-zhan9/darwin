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
  return {
    setHeader(){},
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
