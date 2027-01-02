// Pure TypeScript GFM Markdown parser (AST-only, zero dependencies, zero HTML string injection).

export type TableAlign = 'left' | 'center' | 'right' | null;
export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export type InlineNode =
  | { type: 'text'; value: string }
  | { type: 'break' }
  | { type: 'code'; value: string; color?: string }
  | { type: 'math'; value: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'del'; children: InlineNode[] }
  | { type: 'link'; href: string; children: InlineNode[] }
  | { type: 'image'; src: string; alt: string };

export interface ListItemNode {
  checked?: boolean;
  inline: InlineNode[];
  children: BlockNode[];
}

export type BlockNode =
  | { type: 'frontmatter'; entries: { key: string; value: string }[] }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: InlineNode[] }
  | { type: 'paragraph'; children: InlineNode[] }
  | { type: 'code'; lang: string; value: string }
  | { type: 'math'; value: string }
  | { type: 'blockquote'; callout?: CalloutKind; children: BlockNode[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: 'table'; headers: InlineNode[][]; alignments: TableAlign[]; rows: InlineNode[][][] }
  | { type: 'hr' };

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;

/** Allow only safe http(s), mailto, hash, or single-slash/dot relative paths. */
export function sanitizeUrl(raw: string): string | null {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('#') || cleaned.startsWith('./') || cleaned.startsWith('../')) return cleaned;
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) return cleaned;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return cleaned;
    }
    return null;
  } catch {
    return null;
  }
}

function splitTableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlign[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('-') || !trimmed.includes('|')) return null;
  const cells = splitTableCells(trimmed);
  if (!cells.length) return null;
  const aligns: TableAlign[] = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null);
  }
  return aligns;
}

function isHorizontalRule(line: string): boolean {
  const t = line.trim();
  return /^(?:-\s*){3,}$/.test(t) || /^(?:\*\s*){3,}$/.test(t) || /^(?:_\s*){3,}$/.test(t);
}

function matchFenceOpen(line: string): { marker: string; len: number; lang: string } | null {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
  if (!m) return null;
  const marker = m[1][0];
  const rest = m[2].trim();
  if (marker === '`' && rest.includes('`')) return null;
  return { marker, len: m[1].length, lang: rest.split(/\s+/)[0] || '' };
}

function matchHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
  if (!m) return null;
  return { level: m[1].length as 1 | 2 | 3 | 4 | 5 | 6, text: m[2].trim() };
}

function matchListLine(line: string): { indent: number; ordered: boolean; start: number; body: string } | null {
  const ul = line.match(/^(\s*)[-*+•]\s+(.*)$/);
  if (ul) return { indent: ul[1].replace(/\t/g, '  ').length, ordered: false, start: 1, body: ul[2] };
  const ol = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
  if (ol) return { indent: ol[1].replace(/\t/g, '  ').length, ordered: true, start: Number(ol[2]), body: ol[3] };
  return null;
}

function matchBlockMath(lines: string[], startIdx: number): { value: string; nextIndex: number } | null {
  const line = lines[startIdx];
  const dollarOpen = line.match(/^\s{0,3}\$\$(.*)$/);
  if (dollarOpen) {
    const rest = dollarOpen[1];
    const trimmed = rest.trim();
    if (trimmed.endsWith('$$') && trimmed.length > 2) {
      const inner = trimmed.slice(0, -2).trim();
      if (inner) return { value: inner, nextIndex: startIdx + 1 };
    }
    const body: string[] = [];
    if (trimmed) body.push(rest);
    for (let j = startIdx + 1; j < lines.length; j++) {
      const l = lines[j];
      if (/^\s{0,3}\$\$\s*$/.test(l)) {
        const val = body.join('\n').trim();
        return val ? { value: val, nextIndex: j + 1 } : null;
      }
      const endMatch = l.match(/^(.*)\$\$\s*$/);
      if (endMatch && !endMatch[1].endsWith('\\')) {
        if (endMatch[1].trim()) body.push(endMatch[1]);
        const val = body.join('\n').trim();
        return val ? { value: val, nextIndex: j + 1 } : null;
      }
      body.push(l);
    }
    return null;
  }

  const bracketOpen = line.match(/^\s{0,3}\\\[(.*)$/);
  if (bracketOpen) {
    const rest = bracketOpen[1];
    const trimmed = rest.trim();
    if (trimmed.endsWith('\\]') && trimmed.length > 2) {
      const inner = trimmed.slice(0, -2).trim();
      if (inner) return { value: inner, nextIndex: startIdx + 1 };
    }
    const body: string[] = [];
    if (trimmed) body.push(rest);
    for (let j = startIdx + 1; j < lines.length; j++) {
      const l = lines[j];
      if (/^\s{0,3}\\\]\s*$/.test(l)) {
        const val = body.join('\n').trim();
        return val ? { value: val, nextIndex: j + 1 } : null;
      }
      const endMatch = l.match(/^(.*)\\\]\s*$/);
      if (endMatch) {
        if (endMatch[1].trim()) body.push(endMatch[1]);
        const val = body.join('\n').trim();
        return val ? { value: val, nextIndex: j + 1 } : null;
      }
      body.push(l);
    }
  }
  return null;
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (matchFenceOpen(line) || matchBlockMath(lines, idx) || matchHeading(line)) return true;
  if (isHorizontalRule(line) || /^\s{0,3}>/.test(line) || matchListLine(line)) return true;
  if (idx + 1 < lines.length && line.includes('|') && parseTableAlignments(lines[idx + 1])) return true;
  return false;
}

function extractFrontmatter(lines: string[]): { node: BlockNode; nextIndex: number } | null {
  if (lines.length < 3 || lines[0].trim() !== '---') return null;
  const entries: { key: string; value: string }[] = [];
  const limit = Math.min(lines.length, 25);
  for (let i = 1; i < limit; i++) {
    const t = lines[i].trim();
    if (t === '---') {
      return entries.length ? { node: { type: 'frontmatter', entries }, nextIndex: i + 1 } : null;
    }
    const m = lines[i].match(/^([A-Za-z0-9_\u4e00-\u9fff.-]+)\s*:\s*(.*)$/);
    if (!m) return null;
    entries.push({ key: m[1].trim(), value: m[2].trim().replace(/^["']|["']$/g, '') });
  }
  return null;
}

function nextLineIndent(line: string): number {
  const m = line.match(/^(\s*)/);
  return m ? m[1].replace(/\t/g, '  ').length : 0;
}

function stripIndent(line: string, count: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < count) {
    if (line[idx] === '\t') { removed += 2; idx++; }
    else if (line[idx] === ' ') { removed += 1; idx++; }
    else break;
  }
  return line.slice(idx);
}

function parseBlocks(lines: string[], allowFrontmatter = false): BlockNode[] {
  const blocks: BlockNode[] = [];
  let i = 0;

  if (allowFrontmatter) {
    const fm = extractFrontmatter(lines);
    if (fm) { blocks.push(fm.node); i = fm.nextIndex; }
  }

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      const closeRe = new RegExp(`^\\s{0,3}${fence.marker}{${fence.len},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang: fence.lang, value: codeLines.join('\n') });
      continue;
    }

    const mathBlock = matchBlockMath(lines, i);
    if (mathBlock) {
      blocks.push({ type: 'math', value: mathBlock.value });
      i = mathBlock.nextIndex;
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, children: parseInline(heading.text) });
      i++;
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      let callout: CalloutKind | undefined;
      const alert = quoteLines[0]?.trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
      if (alert) {
        callout = alert[1].toLowerCase() as CalloutKind;
        quoteLines.shift();
      }
      blocks.push({ type: 'blockquote', callout, children: parseBlocks(quoteLines, false) });
      continue;
    }

    if (i + 1 < lines.length && line.includes('|')) {
      const alignments = parseTableAlignments(lines[i + 1]);
      if (alignments) {
        const rawHeaders = splitTableCells(line);
        const colCount = Math.max(rawHeaders.length, alignments.length);
        const headers: InlineNode[][] = [];
        const normAlign: TableAlign[] = [];
        for (let c = 0; c < colCount; c++) {
          headers.push(parseInline(rawHeaders[c] || ''));
          normAlign.push(alignments[c] ?? null);
        }
        i += 2;
        const rows: InlineNode[][][] = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          if (matchFenceOpen(lines[i]) || matchHeading(lines[i])) break;
          const cells = splitTableCells(lines[i]);
          const row: InlineNode[][] = [];
          for (let c = 0; c < colCount; c++) row.push(parseInline(cells[c] || ''));
          rows.push(row);
          i++;
        }
        blocks.push({ type: 'table', headers, alignments: normAlign, rows });
        continue;
      }
    }

    const firstList = matchListLine(line);
    if (firstList) {
      const { indent: baseIndent, ordered, start } = firstList;
      const items: ListItemNode[] = [];

      while (i < lines.length) {
        const cur = matchListLine(lines[i]);
        if (!cur || cur.indent !== baseIndent || cur.ordered !== ordered) break;

        let itemHead = cur.body;
        let checked: boolean | undefined;
        const taskMatch = itemHead.match(/^\[([ xX])\]\s+(.*)$/);
        if (!ordered && taskMatch) {
          checked = taskMatch[1].toLowerCase() === 'x';
          itemHead = taskMatch[2];
        }

        const extraLines: string[] = [];
        i++;
        while (i < lines.length) {
          const nextLine = lines[i];
          if (!nextLine.trim()) {
            let peek = i + 1;
            while (peek < lines.length && !lines[peek].trim()) peek++;
            if (peek < lines.length) {
              const peekIndent = nextLineIndent(lines[peek]);
              const peekList = matchListLine(lines[peek]);
              if (peekIndent > baseIndent && (!peekList || peekList.indent > baseIndent)) {
                extraLines.push('');
                i++;
                continue;
              }
            }
            if (peek === i + 1 && peek < lines.length) {
              const sibling = matchListLine(lines[peek]);
              if (sibling && sibling.indent === baseIndent && sibling.ordered === ordered) {
                i++;
                break;
              }
            }
            break;
          }

          const nextItem = matchListLine(nextLine);
          if (nextItem) {
            if (nextItem.indent > baseIndent) {
              extraLines.push(stripIndent(nextLine, baseIndent + 2));
              i++;
              continue;
            }
            break;
          }

          if (nextLineIndent(nextLine) > baseIndent) {
            extraLines.push(stripIndent(nextLine, baseIndent + 2));
            i++;
            continue;
          }
          break;
        }

        const hasNestedBlock = extraLines.some(
          (l, k) => Boolean(l.trim()) && (matchListLine(l) || matchFenceOpen(l) || /^\s{0,3}>/.test(l) || Boolean(matchBlockMath(extraLines, k))),
        );
        let children: BlockNode[] = [];
        let inlineText = itemHead;
        if (extraLines.length > 0) {
          if (hasNestedBlock) children = parseBlocks(extraLines, false);
          else {
            const trimmedExtra = extraLines.map(l => l.trim()).filter(Boolean);
            if (trimmedExtra.length) inlineText = `${itemHead}\n${trimmedExtra.join('\n')}`;
          }
        }
        items.push({ checked, inline: parseInline(inlineText), children });
      }
      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'paragraph', children: parseInline(paraLines.join('\n')) });
  }

  return blocks;
}

function findClosingBracket(src: string, openIdx: number): number {
  let depth = 0;
  let inCode = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\' && !inCode) { i++; continue; }
    if (ch === '`') { inCode = !inCode; continue; }
    if (inCode) continue;
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseLinkDestination(src: string, openParenIdx: number): { url: string; endIdx: number } | null {
  if (src[openParenIdx] !== '(') return null;
  let i = openParenIdx + 1;
  while (i < src.length && src[i] === ' ') i++;
  if (i >= src.length) return null;

  if (src[i] === '<') {
    const closeAngle = src.indexOf('>', i + 1);
    if (closeAngle === -1) return null;
    const url = src.slice(i + 1, closeAngle).trim();
    const closeParen = src.indexOf(')', closeAngle + 1);
    if (closeParen === -1) return null;
    return { url, endIdx: closeParen };
  }

  let depth = 1;
  const start = i;
  let endUrl = -1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) { i += 2; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        if (endUrl === -1) endUrl = i;
        return { url: src.slice(start, endUrl).trim(), endIdx: i };
      }
    } else if ((ch === ' ' || ch === '\t') && depth === 1 && endUrl === -1) {
      endUrl = i;
    } else if (ch === '\n') {
      return null;
    }
    i++;
  }
  return null;
}

function findDelimEnd(src: string, start: number, delim: string, requireWordBoundary: boolean): number {
  let i = start;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '`') {
      const nextTick = src.indexOf('`', i + 1);
      if (nextTick !== -1) { i = nextTick + 1; continue; }
    }
    if (src.startsWith(delim, i) && i > start && src[i - 1] !== ' ' && src[i - 1] !== '\t' && src[i - 1] !== '\n') {
      if (!requireWordBoundary || !WORD_CHAR_RE.test(src[i + delim.length] || '')) return i;
    }
    i++;
  }
  return -1;
}

function trimBareUrl(raw: string): string {
  let url = raw;
  const trailingRe = /[.,;:!?'"，。；：！？）》」』】]+$/;
  while (url.length > 0) {
    if (trailingRe.test(url)) { url = url.replace(trailingRe, ''); continue; }
    if (url.endsWith(')')) {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) { url = url.slice(0, -1); continue; }
    }
    break;
  }
  return url;
}

function pushText(out: InlineNode[], value: string) {
  if (!value) return;
  const prev = out[out.length - 1];
  if (prev && prev.type === 'text') prev.value += value;
  else out.push({ type: 'text', value });
}

export function parseInline(src: string): InlineNode[] {
  const out: InlineNode[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '\n') { out.push({ type: 'break' }); i++; continue; }

    if (ch === '\\' && src[i + 1] === '(') {
      let j = i + 2;
      let found = -1;
      while (j < src.length) {
        if (src[j] === '\\' && src[j + 1] === ')') { found = j; break; }
        if (src[j] === '\\' && j + 1 < src.length) { j += 2; continue; }
        j++;
      }
      if (found !== -1) {
        const expr = src.slice(i + 2, found).trim();
        if (expr) { out.push({ type: 'math', value: expr }); i = found + 2; continue; }
      }
    }

    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|<>$]/.test(src[i + 1])) {
      pushText(out, src[i + 1]);
      i += 2;
      continue;
    }

    if (ch === '`') {
      let tickLen = 1;
      while (src[i + tickLen] === '`') tickLen++;
      const marker = '`'.repeat(tickLen);
      const closeIdx = src.indexOf(marker, i + tickLen);
      if (closeIdx !== -1) {
        let code = src.slice(i + tickLen, closeIdx);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        const trimmed = code.trim();
        out.push({ type: 'code', value: code, color: HEX_COLOR_RE.test(trimmed) ? trimmed : undefined });
        i = closeIdx + tickLen;
        continue;
      }
    }

    if (ch === '$' && src[i + 1] && src[i + 1] !== '$' && src[i + 1] !== ' ' && src[i + 1] !== '\t' && src[i + 1] !== '\n' && !/[0-9]/.test(src[i - 1] || '')) {
      let j = i + 1;
      let closeIdx = -1;
      while (j < src.length) {
        const c = src[j];
        if (c === '\n') break;
        if (c === '\\' && j + 1 < src.length) { j += 2; continue; }
        if (c === '$' && src[j - 1] !== ' ' && src[j - 1] !== '\t' && src[j + 1] !== '$' && !/[0-9]/.test(src[j + 1] || '')) {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1) {
        const expr = src.slice(i + 1, closeIdx);
        if (expr.trim()) { out.push({ type: 'math', value: expr }); i = closeIdx + 1; continue; }
      }
    }

    if (ch === '!' && src[i + 1] === '[') {
      const closeBracket = findClosingBracket(src, i + 1);
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(src, closeBracket + 1);
        if (dest) {
          const safe = sanitizeUrl(dest.url);
          const alt = src.slice(i + 2, closeBracket);
          if (safe) out.push({ type: 'image', src: safe, alt });
          else pushText(out, alt || dest.url);
          i = dest.endIdx + 1;
          continue;
        }
      }
    }

    if (ch === '[') {
      const closeBracket = findClosingBracket(src, i);
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(src, closeBracket + 1);
        if (dest) {
          const label = src.slice(i + 1, closeBracket);
          const safe = sanitizeUrl(dest.url);
          if (safe) out.push({ type: 'link', href: safe, children: parseInline(label) });
          else out.push(...parseInline(label));
          i = dest.endIdx + 1;
          continue;
        }
      }
    }

    if (ch === '<') {
      const autoMatch = src.slice(i).match(/^<((?:https?:\/\/|mailto:)[^<>\s]+)>/);
      if (autoMatch) {
        const safe = sanitizeUrl(autoMatch[1]);
        if (safe) {
          out.push({ type: 'link', href: safe, children: [{ type: 'text', value: autoMatch[1].replace(/^mailto:/, '') }] });
          i += autoMatch[0].length;
          continue;
        }
      }
    }

    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(src.slice(i))) {
      const rawMatch = src.slice(i).match(/^https?:\/\/[^\s<>"'`\u3000]+/i);
      if (rawMatch) {
        const url = trimBareUrl(rawMatch[0]);
        const safe = sanitizeUrl(url);
        if (safe) {
          out.push({ type: 'link', href: safe, children: [{ type: 'text', value: url }] });
          i += url.length;
          continue;
        }
      }
    }

    if (src.startsWith('***', i) && src[i + 3] && src[i + 3] !== ' ' && src[i + 3] !== '*') {
      const end = findDelimEnd(src, i + 3, '***', false);
      if (end !== -1) {
        out.push({ type: 'strong', children: [{ type: 'em', children: parseInline(src.slice(i + 3, end)) }] });
        i = end + 3;
        continue;
      }
    }
    if (src.startsWith('**', i) && src[i + 2] && src[i + 2] !== ' ' && src[i + 2] !== '*') {
      const end = findDelimEnd(src, i + 2, '**', false);
      if (end !== -1) { out.push({ type: 'strong', children: parseInline(src.slice(i + 2, end)) }); i = end + 2; continue; }
    }
    if (src.startsWith('__', i) && !WORD_CHAR_RE.test(src[i - 1] || '') && src[i + 2] && src[i + 2] !== ' ' && src[i + 2] !== '_') {
      const end = findDelimEnd(src, i + 2, '__', true);
      if (end !== -1) { out.push({ type: 'strong', children: parseInline(src.slice(i + 2, end)) }); i = end + 2; continue; }
    }
    if (src.startsWith('~~', i) && src[i + 2] && src[i + 2] !== ' ' && src[i + 2] !== '~') {
      const end = findDelimEnd(src, i + 2, '~~', false);
      if (end !== -1) { out.push({ type: 'del', children: parseInline(src.slice(i + 2, end)) }); i = end + 2; continue; }
    }
    if (ch === '*' && src[i + 1] && src[i + 1] !== ' ' && src[i + 1] !== '*') {
      const end = findDelimEnd(src, i + 1, '*', false);
      if (end !== -1) { out.push({ type: 'em', children: parseInline(src.slice(i + 1, end)) }); i = end + 1; continue; }
    }
    if (ch === '_' && !WORD_CHAR_RE.test(src[i - 1] || '') && src[i + 1] && src[i + 1] !== ' ' && src[i + 1] !== '_') {
      const end = findDelimEnd(src, i + 1, '_', true);
      if (end !== -1) { out.push({ type: 'em', children: parseInline(src.slice(i + 1, end)) }); i = end + 1; continue; }
    }

    pushText(out, ch);
    i++;
  }

  return out;
}

export function parseMarkdown(source: string): BlockNode[] {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  return parseBlocks(normalized.split('\n'), true);
}
