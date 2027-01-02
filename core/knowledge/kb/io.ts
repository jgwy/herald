// Knowledge library file I/O: write/update/move pages, attach files, delete pages, index files, container mounts.
import {existsSync, readFileSync, statSync} from 'node:fs';
import {join, extname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AGENT} from '../../profile.mjs';
import {db, hash, event} from '../../store.ts';
import {libraryScopes, readableScopes, type LibraryReader} from '../../access/disclosure.ts';
import {MAX_PAGE_CHARS, MAX_TEXT_FILE_BYTES, TEXT, httpError, index, indexContents, parse, render} from './fts.ts';
import {editLibrary, libRoot, prepareLibrary} from './git.ts';

const clean = (s: string) => s.replace(/[^\w.\-一-龥]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'page';

function normalize(path: string, scope: string) {
 let rel = String(path).replace(/^\/?library\//, '').replace(/^\/+/, '');
 if (rel.startsWith(scope + '/')) rel = rel.slice(scope.length + 1);
 const parts = rel.split('/').filter(Boolean).map(clean);
 if (!parts.length || parts.some(x => x === '..' || x.startsWith('.'))) throw httpError('路径无效', 400);
 let r = parts.join('/');
 if (!extname(r)) r += '.md';
 if (r === 'INDEX.md') throw httpError('INDEX.md 自动生成', 400);
 return r;
}

export function indexFile(scope: string, rel: string) {
 const file = join(libRoot, scope, rel);
 const ext = extname(rel).toLowerCase();
 const st = statSync(file);
 const text = TEXT.has(ext) && st.size <= MAX_TEXT_FILE_BYTES ? readFileSync(file, 'utf8') : '';
 indexContent(scope, rel, text, hash(text || `${st.size}:${st.mtimeMs}`));
}

/** Apply a scanned file inside the caller's transaction. */
export function indexContent(scope: string, rel: string, text: string, h: string) {
 const path = `${scope}/${rel}`;
 const old: any = db.prepare('SELECT id,hash FROM documents WHERE path=?').get(path);
 if (old?.hash === h) return;
 if (extname(rel).toLowerCase() === '.md') {
  const {meta, body, title} = parse(text);
  const id = old?.id || (meta.id && !db.prepare('SELECT id FROM documents WHERE id=?').get(meta.id) ? meta.id : randomUUID());
  index({id, scope, path, title: title || rel, summary: meta.summary || '', tags: meta.tags || '', body, source: meta.source || '文件', kind: 'page', hash: h});
 } else {
  const name = rel.split('/').pop()!;
  const folders = rel.split('/').slice(0, -1).join(' ');
  index({id: old?.id || randomUUID(), scope, path, title: name, summary: '', tags: folders, body: text, source: '文件', kind: 'asset', hash: h}, false);
 }
}

/** Write or update a page; attachments are copied next to it under assets/. */
export function kbWrite(
 p: {
  scope: string, id?: string, path?: string, move?: string, title?: string, summary?: string,
  tags?: string | string[], body?: string, append?: string, source?: string,
  files?: {path: string, name: string, data?: Buffer}[],
 },
 author = AGENT,
 taskId?: string,
) {
 if (!libraryScopes().includes(p.scope)) throw httpError('知识库范围不存在', 400);
 return editLibrary([p.scope], change => {
  let old: any = p.id ? db.prepare('SELECT * FROM documents WHERE id=?').get(p.id) : null;
  if (!p.id && p.path) {
   const rel = normalize(p.path, p.scope);
   old = db.prepare('SELECT * FROM documents WHERE path=?').get(`${p.scope}/${rel}`);
  }
  if (p.id && !old) throw httpError('要更新的资料不存在', 404);
  if (old && old.space_id !== p.scope) throw httpError(`该页属于 ${old.space_id}，不能写到 ${p.scope}`, 403);
  let title = (p.title || old?.title || '').trim();
  if (!title) throw httpError('缺少标题', 400);
  if (!old && !p.path && /^[\w\u4e00-\u9fa5.-]+\/[^/]+$/.test(title)) {
   p.path = title;
   title = title.split('/').pop()!;
  }
  const original = old?.path as string | undefined;
  let rel = original ? original.slice(p.scope.length + 1) : normalize(p.path || `notes/${clean(title)}.md`, p.scope);
  if (old && p.move) rel = normalize(p.move, p.scope);
  const path = `${p.scope}/${rel}`;
  const file = join(libRoot, path);
  if (path !== original && (db.prepare('SELECT id FROM documents WHERE path=?').get(path) || existsSync(file))) {
   throw httpError('目标路径已有页面，请先合并', 409);
  }
  const id = old?.id || randomUUID();
  const files = p.files || [];
  const assetDir = join('assets', clean(rel.replace(/\.md$/, '')));
  const assets = files.map(f => {
   const name = clean(f.name.replace(/(\.[\w]+)$/, '')) + extname(f.name).toLowerCase();
   return join(assetDir, name);
  });
  let body = p.body !== undefined ? p.body : (old?.body || '');
  if (p.append) body = (body.trim() + '\n\n' + p.append.trim()).trim();
  const missing = assets.filter(a => !body.includes(a));
  if (missing.length) {
   const up = '../'.repeat(rel.split('/').length - 1);
   body += '\n\n附件：\n' + missing.map(a => `- [${a.split('/').pop()}](${up}${a})`).join('\n');
  }
  if (body.length > MAX_PAGE_CHARS) throw httpError('单页超过 40 万字，请拆分', 400);
  const tags = Array.isArray(p.tags) ? p.tags.join(', ') : (p.tags ?? old?.tags ?? '');
  const summary = p.summary ?? old?.summary ?? '';
  const source = p.source || old?.source || author;
  const text = render({id, title, summary, tags, source, body});
  files.forEach((f, i) => {
   change(join(libRoot, p.scope, assets[i]), f.data ?? readFileSync(f.path));
   indexFile(p.scope, assets[i]);
  });
  change(file, text);
  const version = index({id, scope: p.scope, path, title, summary, tags, body, source, kind: 'page', hash: hash(text)});
  if (original && original !== path) change(join(libRoot, original), null);
  change(join(libRoot, p.scope, 'INDEX.md'), indexContents(p.scope));
  event('knowledge', `${old ? '更新' : '新建'}知识：${title}`, p.scope === 'shared' ? null : p.scope, taskId);
  const result = {id, version, path: `/library/${path}`, assets: assets.map(a => `/library/${p.scope}/${a}`)};
  return {result, message: `${author}: ${title}`};
 });
}

export function kbDelete(id: string, allowed: string[]) {
 editLibrary(allowed, change => {
  const row: any = db.prepare('SELECT path,space_id,title FROM documents WHERE id=?').get(id);
  if (!row?.path) throw httpError('资料不存在', 404);
  if (!allowed.includes(row.space_id)) throw httpError('无权删除该范围的资料', 403);
  change(join(libRoot, row.path), null);
  db.prepare('DELETE FROM documents WHERE id=?').run(id);
  db.prepare('DELETE FROM kb_fts WHERE doc_id=?').run(id);
  change(join(libRoot, row.space_id, 'INDEX.md'), indexContents(row.space_id));
  return {result: undefined, message: `删除：${row.title}`};
 });
}

/** Read-only library mounts. Private pages require an owner session or explicit Web membership. */
export function kbMounts(space: LibraryReader, withPrivate: boolean) {
 const visible = readableScopes(space).filter(s => s !== 'private' || withPrivate);
 prepareLibrary(visible);
 return visible.flatMap(s => ['-v', `${join(libRoot, s)}:/library/${s}:ro`]);
}
