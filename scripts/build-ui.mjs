import { build } from 'esbuild';
import { mkdirSync, copyFileSync } from 'node:fs';
import { resolve,dirname,join } from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export async function buildUI(destination=resolve(root,'dist/workbench')) {
  mkdirSync(destination,{recursive:true});
  await build({absWorkingDir:root,entryPoints:['packages/god-ui/main.jsx'],bundle:true,format:'esm',platform:'browser',target:['chrome110','safari16'],outdir:destination,entryNames:'app',minify:true,legalComments:'none',define:{'process.env.NODE_ENV':'"production"'}});
  copyFileSync(join(root,'packages/god-ui/index.html'),resolve(destination,'index.html'));
  return destination;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(await buildUI(process.argv[2]));
