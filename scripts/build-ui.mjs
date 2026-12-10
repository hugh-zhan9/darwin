import { build } from 'esbuild';
import sharp from 'sharp';
import { mkdirSync, copyFileSync } from 'node:fs';
import { resolve,dirname,join } from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export async function buildUI(destination=resolve(root,'dist/workbench')) {
  mkdirSync(destination,{recursive:true});
  await build({absWorkingDir:root,entryPoints:['packages/god-ui/main.jsx'],bundle:true,format:'esm',platform:'browser',target:['chrome110','safari16'],outdir:destination,entryNames:'app',minify:true,legalComments:'none',define:{'process.env.NODE_ENV':'"production"'}});
  copyFileSync(join(root,'packages/god-ui/index.html'),resolve(destination,'index.html'));
  await sharp(join(root,'assets/darwin-finch.png'))
    .resize(64,64,{fit:'contain',background:{r:0,g:0,b:0,alpha:0}})
    .png({palette:true})
    .toFile(resolve(destination,'darwin-finch.png'));
  mkdirSync(join(destination,'licenses'),{recursive:true});
  for(const name of ['mermaid','dompurify'])copyFileSync(join(root,'node_modules',name,'LICENSE'),join(destination,'licenses',name+'-LICENSE'));
  copyFileSync(join(root,'node_modules/dompurify/LICENSE-MPL'),join(destination,'licenses/dompurify-LICENSE-MPL'));
  copyFileSync(join(root,'packages/god-ui/vendor/QRCODE-LICENSE'),join(destination,'licenses/qrcode-generator-LICENSE'));
  return destination;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(await buildUI(process.argv[2]));
