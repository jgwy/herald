// Offline checks for the Markdown shipped in the repository. Node alone is enough for a docs PR.
import {globSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {dirname,join,relative,resolve,sep} from 'node:path';

const root=realpathSync('.');
const files=globSync(['*.md','{docs,channels,examples,harnesses,prompts}/**/*.md'], {
 exclude:['**/node_modules/**','**/dist/**'],
}).sort();
const anchors=new Map();
const links=[];
const errors=[];
const outside=path=>relative(root,path).split(sep)[0]==='..';

for (const page of ['README.md',join('docs','en','README.md'),join('docs','zh','README.md')]) {
 if (!files.includes(page)) errors.push(page+': missing documentation entry point');
}
for (const file of files) {
 if (outside(realpathSync(file))) { errors.push(file+': out-of-tree document'); continue; }
 const match=/^docs[/\\](en|zh)[/\\](.+)$/.exec(file);
 if (match) {
  const peer=join('docs',match[1]==='en'?'zh':'en',match[2]);
  if (!files.includes(peer)) errors.push(file+': missing translation '+peer);
 }
 const ids=new Set();
 anchors.set(resolve(file),ids);
 let fence;
 for (const [index,line] of readFileSync(file,'utf8').split(/\r?\n/).entries()) {
  if (fence) {
   if (fence.test(line)) fence=undefined;
   continue;
  }
  const marker=/^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
  if (marker) {
   fence=new RegExp('^ {0,3}'+marker[0]+'{'+marker.length+',}\\s*$');
   continue;
  }
  const heading=/^ {0,3}#{1,6}\s+(.+)/.exec(line)?.[1];
  if (heading) {
   const base=heading.replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/<[^>]+>/g,'')
    .trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu,'').replace(/ /g,'-');
   let id=base;
   for (let n=1;ids.has(id);n++) id=base+'-'+n;
   ids.add(id);
  }
  // Markdown links, images, reference definitions and inline HTML. Ignore code examples.
  const text=line.replace(/(`+).+?\1/g,'');
  const add=href=>links.push({file,line:index+1,href});
  for (const m of text.matchAll(/(?:\]\(\s*|^ {0,3}\[[^\]]+\]:\s*)(?:<([^>]+)>|([^\s)]+))/g)) add(m[1]??m[2]);
  for (const m of text.matchAll(/<(?:a|img|source)\b[^>]*?\s(?:href|src)=["']([^"']+)["']/gi)) add(m[1]);
  for (const m of text.matchAll(/<a\b[^>]*?\s(?:id|name)=["']([^"']+)["']/gi)) ids.add(m[1]);
 }
}

let checked=0;
for (const {file,line,href} of links) {
 if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
 const fail=reason=>errors.push(file+':'+line+': '+reason+' '+href);
 const [url,fragment='']=href.split('#',2);
 let path,id;
 try {
  path=decodeURIComponent(url.split('?',1)[0]);
  id=decodeURIComponent(fragment);
 } catch { fail('invalid URL'); continue; }
 const target=path.startsWith('/') ? resolve(root,path.slice(1)) : path ? resolve(dirname(file),path) : resolve(file);
 if (outside(target) || !statSync(target,{throwIfNoEntry:false}) || outside(realpathSync(target))) {
  fail('missing or out-of-tree file');
 } else if (id && target.endsWith('.md') && !anchors.get(target)?.has(id)) {
  fail('missing heading');
 }
 checked++;
}
if (errors.length) {
 console.error(errors.join('\n'));
 process.exitCode=1;
} else console.log(files.length+' Markdown files, '+checked+' local links and assets checked');
