// Produce a standalone ESM archive with declarations and both protocol guides.
import {execFileSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export function main(root) {
 const [command,dest='sdk-packages']=process.argv.slice(2);
 if (command!=='pack') throw Error('Usage: node scripts/client.mjs pack [output-directory]');
 const tmp=mkdtempSync(join(tmpdir(),'herald-client-'));
 try {
  const output=resolve(dest), pkg=join(tmp,'package');
  mkdirSync(output,{recursive:true});
  const {version,license}=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  const source=join(import.meta.dirname,'client');
  const project=join(tmp,'tsconfig.json');
  writeFileSync(project,JSON.stringify({
   compilerOptions:{strict:true,module:'ESNext',target:'ES2022',rootDir:source,outDir:pkg,
    types:[],lib:['ES2022','DOM'],declaration:true,noEmitOnError:true},
   files:[join(source,'index.ts')],
  }));
  execFileSync(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'-p',project],{stdio:'inherit'});
  writeFileSync(join(pkg,'package.json'),JSON.stringify({
   name:'@herald/client',version,license,type:'module',types:'./index.d.ts',
   exports:{'.':{types:'./index.d.ts',import:'./index.js'}},
  },null,2)+'\n');
  copyFileSync(join(root,'LICENSE'),join(pkg,'LICENSE'));
  for (const locale of ['en','zh']) copyFileSync(join(import.meta.dirname,'../docs',locale,'client.md'),
   join(pkg,locale==='en'?'README.md':'README.zh-CN.md'));
  execFileSync('npm',['pack','--offline','--cache',join(tmp,'cache'),'--ignore-scripts','--silent','--pack-destination',output],
   {cwd:pkg,stdio:'inherit'});
 } finally { rmSync(tmp,{recursive:true,force:true}); }
}

if (resolve(process.argv[1])===fileURLToPath(import.meta.url)) main(fileURLToPath(new URL('../',import.meta.url)));
