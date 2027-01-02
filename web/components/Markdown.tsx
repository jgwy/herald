// Dependency-free Markdown React renderer. Zero dangerouslySetInnerHTML.
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { parseMarkdown, type BlockNode, type InlineNode } from '../lib/markdown';
import { createTranslator } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

function renderInline(nodes: InlineNode[]): ReactNode[] {
  return nodes.map((n, idx) => {
    switch (n.type) {
      case 'text':
        return <Fragment key={idx}>{n.value}</Fragment>;
      case 'break':
        return <br key={idx} />;
      case 'code':
        return (
          <code key={idx} className="md-inline-code">
            {n.color && <span className="md-swatch" style={{ backgroundColor: n.color }} aria-hidden="true" />}
            {n.value}
          </code>
        );
      case 'math':
        return <code key={idx} className="md-math-inline">{n.value}</code>;
      case 'strong':
        return <strong key={idx}>{renderInline(n.children)}</strong>;
      case 'em':
        return <em key={idx}>{renderInline(n.children)}</em>;
      case 'del':
        return <del key={idx}>{renderInline(n.children)}</del>;
      case 'link': {
        const external = /^https?:\/\//i.test(n.href);
        return (
          <a
            key={idx}
            href={n.href}
            className="md-link"
            target={external ? '_blank' : undefined}
            rel={external ? 'noopener noreferrer' : undefined}
          >
            {renderInline(n.children)}
            {external && <ExternalLink size={12} className="md-link-ic" aria-hidden="true" />}
          </a>
        );
      }
      case 'image':
        return <img key={idx} src={n.src} alt={n.alt} className="md-img" loading="lazy" />;
    }
  });
}

function CodeBlock({ lang, value }: { lang: string; value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  return (
    <div className="md-code-wrap">
      <div className="md-code-bar">
        <span className="md-code-lang">{lang || tr('plainText')}</span>
        <button type="button" className="md-copy-btn" onClick={copy} aria-label={tr('copyCode')}>
          {copied ? <><Check size={12} />{tr('copied')}</> : <><Copy size={12} />{tr('copy')}</>}
        </button>
      </div>
      <pre className="md-code"><code>{value}</code></pre>
    </div>
  );
}

function renderBlocks(blocks: BlockNode[]): ReactNode[] {
  return blocks.map((b, idx) => {
    switch (b.type) {
      case 'frontmatter':
        return (
          <dl key={idx} className="md-frontmatter">
            {b.entries.map((entry, j) => (
              <div key={j} className="md-fm-item">
                <dt>{entry.key}</dt>
                <dd>{entry.value}</dd>
              </div>
            ))}
          </dl>
        );
      case 'heading': {
        const Tag = `h${b.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        return <Tag key={idx} className={`md-h md-h${b.level}`}>{renderInline(b.children)}</Tag>;
      }
      case 'paragraph':
        return <p key={idx} className="md-p">{renderInline(b.children)}</p>;
      case 'code':
        return <CodeBlock key={idx} lang={b.lang} value={b.value} />;
      case 'math':
        return <div key={idx} className="md-math-block"><code>{b.value}</code></div>;
      case 'blockquote':
        return (
          <blockquote key={idx} className={b.callout ? `md-quote md-callout md-callout-${b.callout}` : 'md-quote'}>
            {b.callout && <div className="md-callout-title">{tr(b.callout)}</div>}
            {renderBlocks(b.children)}
          </blockquote>
        );
      case 'list': {
        const ListTag = b.ordered ? 'ol' : 'ul';
        const isTaskList = !b.ordered && b.items.some(it => it.checked !== undefined);
        return (
          <ListTag
            key={idx}
            start={b.ordered && b.start !== 1 ? b.start : undefined}
            className={isTaskList ? 'md-list md-task-list' : 'md-list'}
          >
            {b.items.map((it, j) => (
              <li key={j} className={it.checked !== undefined ? 'md-task-item' : undefined}>
                {it.checked !== undefined && (
                  <span
                    className={it.checked ? 'md-checkbox is-checked' : 'md-checkbox'}
                    role="img"
                    aria-label={it.checked ? tr('completed') : tr('incomplete')}
                  >
                    {it.checked && <Check size={11} strokeWidth={2.8} />}
                  </span>
                )}
                <div className="md-li-body">
                  <span>{renderInline(it.inline)}</span>
                  {it.children.length > 0 && renderBlocks(it.children)}
                </div>
              </li>
            ))}
          </ListTag>
        );
      }
      case 'table':
        return (
          <div key={idx} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {b.headers.map((cell, c) => (
                    <th key={c} style={b.alignments[c] ? { textAlign: b.alignments[c]! } : undefined}>
                      {renderInline(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c} style={b.alignments[c] ? { textAlign: b.alignments[c]! } : undefined}>
                        {renderInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'hr':
        return <hr key={idx} className="md-hr" />;
    }
  });
}

export function Markdown({
  content,
  compact = false,
  className = '',
}: {
  content: string;
  compact?: boolean;
  className?: string;
}) {
  const blocks = useMemo(() => parseMarkdown(content || ''), [content]);
  if (!blocks.length) return null;
  return (
    <div className={`md${compact ? ' md-compact' : ''}${className ? ` ${className}` : ''}`}>
      {renderBlocks(blocks)}
    </div>
  );
}
