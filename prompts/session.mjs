// SESSION RULE UPDATES — a session keeps the system prompt it started with; later changes arrive as a 【规则更新】 note.
import {promptLocale} from './locale.mjs';
import {readFileSync,writeFileSync} from 'node:fs';

// A session keeps the system prompt it started with, so its cached conversation stays valid; rule changes made since
// (the owner's rules, or this file) are appended after the next message instead. A large change, or a new session,
// starts over with the current text at the top. record: a small JSON file in the session's own folder.
export function lineDiff(a,b){const A=new Set(String(a).split('\n').map(x=>x.trim()).filter(Boolean)),B=new Set(String(b).split('\n').map(x=>x.trim()).filter(Boolean));
 const added=[...B].filter(x=>!A.has(x)),removed=[...A].filter(x=>!B.has(x));return {added,removed,size:[...added,...removed].reduce((n,x)=>n+x.length,0)};}
export const updateNote=(d,locale)=>promptLocale(locale)==='en'
 ? `【Rules updated】The rules changed after this session started; the new version applies.\n${d.added.length?`Added or changed:\n${d.added.join('\n')}\n`:''}${d.removed.length?`Removed:\n${d.removed.join('\n')}`:''}`.trim()
 : `【规则更新】本会话开始后，规则有变化，以下以新版为准。\n${d.added.length?`新增或修改：\n${d.added.join('\n')}\n`:''}${d.removed.length?`已取消（不再适用）：\n${d.removed.join('\n')}`:''}`.trim();
export function sessionSystem(current,record,fresh){
 let rec=null;if(!fresh){try{rec=JSON.parse(readFileSync(record,'utf8'));}catch{}}
 const save=r=>{try{writeFileSync(record,JSON.stringify(r));}catch{}};
 if(!rec||typeof rec.system!=='string'){save({system:current,announced:current});return {system:current,update:''};}
 const d=lineDiff(rec.announced||rec.system,current);
 if(!d.size)return {system:rec.system,update:''};
 // A rewrite (more than half the prompt changed) starts over rather than appending a note as long as the prompt itself.
 if(d.size>Math.min(6000,current.length/2)){save({system:current,announced:current});return {system:current,update:''};}
 save({...rec,announced:current});return {system:rec.system,update:updateNote(d)};
}
