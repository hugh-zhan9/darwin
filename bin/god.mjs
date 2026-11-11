#!/usr/bin/env node
// Historical source installations keep this entry while Darwin is the primary command.
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {main} from './darwin.mjs';
export {main,parse} from './darwin.mjs';
if(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
 try{await main();}catch(error){console.error(error.message);process.exitCode=1;}
}
