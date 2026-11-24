// Terminal presentation only. All model consent, approvals and session decisions remain in chat.
import { createInterface } from 'node:readline/promises';

export async function createDarwinChatUi({
  input=process.stdin,output=process.stdout,errorOutput=process.stderr,env=process.env,
  plain=false,commands=[],onInterrupt=()=>{},onEof=()=>{},
}={}) {
  if(!plain&&input.isTTY&&output.isTTY&&env.TERM!=='dumb'){
    const {canUseDarwinTui,createDarwinTui}=await import('./darwin-tui.mjs');
    if(canUseDarwinTui({input,output,env})){
      const screen=createDarwinTui({input,output,commands});
      const offInterrupt=screen.onInterrupt(onInterrupt), offEof=screen.onEof(onEof);
      let closed=false;
      return {
        isTui:true,
        setHeader({project,cwd,model,state}){screen.setHeader({project,cwd,model,mode:state});},
        display(value){screen.append(value,{tone:'assistant'});},
        progress(value){screen.append(value,{tone:'tool'});},
        question(prompt,{signal,kind='choice',draft}={}){
          return screen.question(prompt,{signal,kind:kind==='composer'?'compose':kind==='approval'?'approval':'select',draft});
        },
        close(){if(closed)return;closed=true;offInterrupt();offEof();screen.close();},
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
    display(value){write(output,value);},
    progress(value){write(errorOutput,value);},
    async question(prompt,{signal}={}){
      try{return await rl.question(prompt,{signal});}
      catch(error){if(signal?.aborted||error.code==='ERR_USE_AFTER_CLOSE')return null;throw error;}
    },
    close(){rl.off('SIGINT',onInterrupt);rl.off('close',onEof);rl.close();},
  };
}
